"use strict";

// OUTIL TEMPORAIRE de diagnostic : affiche les réseaux/tarifs SasPay de votre compte
// (équivalent de scripts/saspay-check.js, mais exécuté sur Vercel : rien à installer).
// Protégé par la variable SASPAY_DIAG_TOKEN. À SUPPRIMER (fichier + variable) après usage.

const crypto = require("crypto");
const { env, send, saspay, unwrap } = require("./_lib/common");

function sameToken(given, expected) {
    const a = Buffer.from(String(given || ""));
    const b = Buffer.from(String(expected || ""));
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

module.exports = async (req, res) => {
    const token = env("SASPAY_DIAG_TOKEN");
    if (!token) return send(res, 503, { ok: false, error: "SASPAY_DIAG_TOKEN non défini" });
    if (!sameToken(req.query && req.query.t, token)) return send(res, 401, { ok: false, error: "Non autorisé" });

    try {
        const [countries, rates] = await Promise.all([
            saspay("/countries/", { auth: false }),
            saspay("/pricing/my-rates/")
        ]);
        return send(res, 200, {
            config_actuelle: {
                SASPAY_NETWORK: env("SASPAY_NETWORK") || "(vide)",
                SASPAY_COUNTRY: env("SASPAY_COUNTRY") || "CG (défaut)",
                SASPAY_CURRENCY: env("SASPAY_CURRENCY") || "XAF (défaut)",
                cle_api_type: env("SASPAY_API_KEY").startsWith("sk_test_") ? "sandbox (sk_test_)"
                    : env("SASPAY_API_KEY").startsWith("sk_live_") ? "production (sk_live_)" : "inconnue ou absente"
            },
            countries: { http: countries.status, data: unwrap(countries.json) },
            my_rates: { http: rates.status, data: unwrap(rates.json) }
        });
    } catch (err) {
        console.error("saspay-rates", err && err.message);
        return send(res, 500, { ok: false, error: "Échec de l'appel SasPay" });
    }
};
