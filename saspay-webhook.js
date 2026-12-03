"use strict";

// POST /api/saspay-webhook   (URL à déclarer dans app.saspay.me > Développeur > Webhooks)
// Événement utile : transaction.success. Le traitement est idempotent : un même
// événement livré plusieurs fois ne prévient le vendeur qu'une fois.

const crypto = require("crypto");
const {
    env, send, readRawBody, getOrder, verifyPayment, finalizeIfSuccess, PAYMENT_ID_RE
} = require("./_lib/common");

function webhookIsValid(rawBody, signature, timestamp, secret) {
    const ts = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(ts)) return false;
    if (Math.abs(Date.now() / 1000 - ts) > 300) return false; // trop ancien / horloge décalée

    const signed = Buffer.concat([Buffer.from(`${ts}.`), rawBody]);
    const expected = crypto.createHmac("sha256", secret).update(signed).digest("hex");
    const received = String(signature || "").trim().toLowerCase();

    const a = Buffer.from(expected);
    const b = Buffer.from(received);
    return a.length === b.length && crypto.timingSafeEqual(a, b); // comparaison en temps constant
}

// La forme exacte de `data` n'est pas détaillée dans le skill : on essaie les noms
// probables, puis on confirme TOUJOURS par verify. À valider avec l'événement webhook.test
// et la section « webhook-logs » du tableau de bord.
function extractPaymentId(data) {
    if (!data || typeof data !== "object") return "";
    const candidates = [data.id, data.payment_id, data.payment && data.payment.id];
    const found = candidates.find(v => typeof v === "string" && PAYMENT_ID_RE.test(v));
    return found || "";
}

module.exports = async (req, res) => {
    if (req.method !== "POST") return send(res, 405, { ok: false });

    const secret = env("SASPAY_WEBHOOK_SECRET");
    if (!secret) {
        console.error("SASPAY_WEBHOOK_SECRET manquant");
        return send(res, 500, { ok: false });
    }

    try {
        // Corps BRUT : on ne touche pas à req.body avant la vérification de signature.
        const raw = await readRawBody(req);
        const signature = req.headers["x-webhook-signature"];
        const timestamp = req.headers["x-webhook-timestamp"];
        const event = String(req.headers["x-webhook-event"] || "");

        if (!webhookIsValid(raw, signature, timestamp, secret)) {
            return send(res, 401, { ok: false, error: "Signature invalide" });
        }

        let body = {};
        try { body = JSON.parse(raw.toString("utf8")); } catch (_) { return send(res, 400, { ok: false }); }
        const eventName = String(body.event || event);

        if (eventName !== "transaction.success") {
            return send(res, 200, { ok: true, ignored: eventName }); // webhook.test, transaction.failed, etc.
        }

        const paymentId = extractPaymentId(body.data);
        if (!paymentId) {
            console.error("Webhook sans identifiant exploitable. Clés de data :",
                Object.keys(body.data || {}).join(","));
            return send(res, 200, { ok: true, note: "id introuvable" }); // 2xx pour éviter les relances infinies
        }

        const order = await getOrder(paymentId);
        if (!order) return send(res, 200, { ok: true, note: "commande inconnue" });

        const verified = await verifyPayment(paymentId); // on ne se fie pas au seul webhook
        const result = await finalizeIfSuccess(paymentId, order, verified);
        return send(res, 200, { ok: true, ...result });
    } catch (err) {
        console.error("saspay-webhook", err && err.message);
        return send(res, 500, { ok: false }); // SasPay pourra relancer
    }
};
