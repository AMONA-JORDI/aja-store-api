"use strict";

// Bibliothèque commune aux routes SasPay.
// Le dossier api/_lib/ n'est PAS exposé comme route par Vercel (préfixe "_").

const { notifySeller } = require("./notify");

const API_BASE = "https://api.saspay.me/api/v1";
// Conservation des données de commande : 7 jours, puis suppression automatique (voir conditions.html)
const ORDER_TTL_SECONDS = 60 * 60 * 24 * 7;

function env(name) {
    return (process.env[name] || "").trim();
}

// ---------------------------------------------------------------
// CORS + réponses
// ---------------------------------------------------------------
function applyCors(req, res) {
    const allowed = env("ALLOWED_ORIGIN").split(",").map(s => s.trim()).filter(Boolean);
    const origin = req.headers.origin || "";

    if (allowed.length === 0) {
        // Pas de restriction configurée : à éviter en production (voir .env.example)
        res.setHeader("Access-Control-Allow-Origin", "*");
    } else if (allowed.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

// Retourne true si la requête était un préflight (déjà traité).
function handlePreflight(req, res) {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
        res.status(204).end();
        return true;
    }
    return false;
}

function send(res, status, body) {
    res.status(status).json(body);
}

// ---------------------------------------------------------------
// Corps brut (indispensable pour la signature du webhook)
// ---------------------------------------------------------------
async function readRawBody(req) {
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks);
}

// ---------------------------------------------------------------
// Appels SasPay (clé API lue dans l'environnement, jamais loguée)
// ---------------------------------------------------------------
async function saspay(path, { method = "GET", body, idempotencyKey, auth = true } = {}) {
    const headers = { Accept: "application/json" };
    if (auth) {
        const key = env("SASPAY_API_KEY");
        if (!key) throw new Error("SASPAY_API_KEY manquante dans l'environnement");
        headers.Authorization = `Bearer ${key}`;
    }
    if (body) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    const resp = await fetch(API_BASE + path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000)
    });

    let json = null;
    try { json = await resp.json(); } catch (_) { /* corps vide ou non JSON */ }
    return { ok: resp.ok, status: resp.status, json };
}

// Enveloppe de succès : {"success": true, "data": {...}, "code": 200}
function unwrap(json) {
    if (json && typeof json === "object" && json.data !== undefined) return json.data;
    return json || {};
}

// ---------------------------------------------------------------
// Redis (Upstash REST) : mémoire des commandes + contrôle d'unicité
// ---------------------------------------------------------------
async function redis(...command) {
    const url = env("UPSTASH_REDIS_REST_URL") || env("KV_REST_API_URL");
    const token = env("UPSTASH_REDIS_REST_TOKEN") || env("KV_REST_API_TOKEN");
    if (!url || !token) throw new Error("Redis non configuré (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)");

    const resp = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(command),
        signal: AbortSignal.timeout(10000)
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || json.error) throw new Error(`Redis : ${json.error || resp.status}`);
    return json.result;
}

// Anti-abus : une demande de paiement fait apparaître une invite sur le téléphone du numéro saisi.
async function rateLimited(key, max, windowSeconds) {
    const k = `rl:${key}`;
    const n = await redis("INCR", k);
    if (n === 1) await redis("EXPIRE", k, windowSeconds);
    return n > max;
}

function clientIp(req) {
    return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
}

async function saveOrder(paymentId, order) {
    await redis("SET", `order:${paymentId}`, JSON.stringify(order), "EX", ORDER_TTL_SECONDS);
    // Index des commandes récentes (page d'administration) : nettoyé au-delà de 7 jours
    const now = Date.now();
    await redis("ZADD", "orders:index", String(now), paymentId);
    await redis("ZREMRANGEBYSCORE", "orders:index", "-inf", String(now - ORDER_TTL_SECONDS * 1000));
}

async function listRecentOrderIds(limit = 50) {
    const ids = await redis("ZREVRANGE", "orders:index", "0", String(limit - 1));
    return Array.isArray(ids) ? ids : [];
}

async function getOrder(paymentId) {
    const raw = await redis("GET", `order:${paymentId}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
}

// ---------------------------------------------------------------
// Vérification du statut réel (source de vérité)
// ---------------------------------------------------------------
const PAYMENT_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;

async function verifyPayment(paymentId) {
    if (!PAYMENT_ID_RE.test(paymentId)) throw new Error("Identifiant de paiement invalide");

    const r = await saspay(`/payments/${encodeURIComponent(paymentId)}/verify/`);
    if (!r.ok) {
        console.error("SasPay verify", r.status, JSON.stringify(r.json));
        const err = new Error(`verify HTTP ${r.status}`);
        err.httpStatus = r.status;
        throw err;
    }
    const d = unwrap(r.json);
    return {
        status: String(d.status || "").toUpperCase(), // PENDING | SUCCESS | FAILED
        currency: d.currency || "",
        netAmount: d.net_amount || "",
        charged: d.charged || ""
    };
}

// ---------------------------------------------------------------
// Livraison : une seule fois, même si le webhook ET le navigateur
// constatent le SUCCESS en même temps (SET NX côté base).
// ---------------------------------------------------------------
async function finalizeIfSuccess(paymentId, order, verified) {
    if (verified.status !== "SUCCESS") return { notified: false, reason: "not_success" };

    if (verified.currency && order.currency && verified.currency !== order.currency) {
        console.error("Devise inattendue", paymentId, verified.currency, order.currency);
        return { notified: false, reason: "currency_mismatch" };
    }

    const first = await redis("SET", `delivered:${paymentId}`, "1", "NX", "EX", ORDER_TTL_SECONDS);
    if (first !== "OK") return { notified: false, reason: "already_done" };

    try {
        await notifySeller(order, { paymentId, netAmount: verified.netAmount, charged: verified.charged, currency: verified.currency });
    } catch (err) {
        // On libère le verrou : le prochain passage (webhook relancé, nouveau polling) réessaiera.
        await redis("DEL", `delivered:${paymentId}`).catch(() => {});
        throw err;
    }
    return { notified: true };
}

module.exports = {
    env, applyCors, handlePreflight, send, readRawBody,
    saspay, unwrap, redis, rateLimited, clientIp, saveOrder, getOrder, listRecentOrderIds,
    verifyPayment, finalizeIfSuccess, PAYMENT_ID_RE
};
