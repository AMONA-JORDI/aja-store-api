"use strict";

// Catalogue de référence côté SERVEUR : le montant d'une commande est recalculé ici, jamais lu dans le navigateur.
// Source unique : le fichier js/produits.json du SITE (le site l'affiche, le serveur le lit).
//
// Adresse du fichier :
//   - CATALOG_URL (facultatif) : adresse complète de produits.json
//   - sinon : <premier ALLOWED_ORIGIN>/js/produits.json

const CACHE_MS = 60 * 1000; // un changement de prix est pris en compte en moins d'une minute
let cache = { at: 0, map: null };

function catalogUrl() {
    const explicit = (process.env.CATALOG_URL || "").trim();
    if (explicit) return explicit;
    const first = (process.env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean)[0];
    if (!first) return "";
    return first.replace(/\/+$/, "") + "/js/produits.json";
}

function buildMap(data) {
    if (!Array.isArray(data)) throw new Error("produits.json : tableau attendu");
    const map = new Map();
    for (const p of data) {
        const prix = Number(p && p.prix);
        if (!p || !Number.isFinite(Number(p.id)) || typeof p.nom !== "string" || !Number.isInteger(prix) || prix <= 0) {
            continue; // ligne invalide ignorée : elle ne sera pas vendable
        }
        map.set(String(p.id), {
            id: String(p.id),
            nom: p.nom.trim(),
            categorie: String(p.categorie || ""),
            sousCategorie: String(p.sousCategorie || ""),
            prix
        });
    }
    if (map.size === 0) throw new Error("produits.json : aucun produit valide");
    return map;
}

async function loadMap() {
    const now = Date.now();
    if (cache.map && now - cache.at < CACHE_MS) return cache.map;

    const url = catalogUrl();
    if (!url) throw new Error("Catalogue : définissez ALLOWED_ORIGIN ou CATALOG_URL");

    try {
        const resp = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const map = buildMap(await resp.json());
        cache = { at: now, map };
        return map;
    } catch (err) {
        if (cache.map) {
            console.error("Catalogue : rechargement impossible, ancienne copie utilisée :", err && err.message);
            return cache.map; // mieux vaut un prix d'il y a quelques minutes que pas de vente
        }
        throw err;
    }
}

// Retourne le produit, ou null s'il n'existe pas. Lève une erreur si le catalogue est injoignable.
async function getProduct(id) {
    const map = await loadMap();
    return map.get(String(id)) || null;
}

module.exports = { getProduct, buildMap, catalogUrl };
