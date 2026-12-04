"use strict";

// POST /api/saspay-pay
// Le navigateur envoie le produit, la quantité et les infos client. Le MONTANT est
// recalculé ici depuis le catalogue serveur : un client ne peut pas payer moins.

const { getProduct } = require("./_lib/produits");
const {
    env, handlePreflight, send, saspay, unwrap, redis, rateLimited, clientIp, saveOrder
} = require("./_lib/common");

function clean(value, max) {
    return String(value == null ? "" : value).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

// À CONFIRMER dans /api-reference/reference/formats : format exact attendu pour "phone".
// Ici : chiffres seulement, préfixe 242 ajouté si absent, forme "+242...".
function normalizePhone(raw) {
    let d = String(raw || "").replace(/[^\d+]/g, "");
    if (d.startsWith("+")) d = d.slice(1);
    else if (d.startsWith("00")) d = d.slice(2);
    if (!d.startsWith("242")) d = "242" + d;
    return /^\d{10,15}$/.test(d) ? "+" + d : "";
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

module.exports = async (req, res) => {
    if (handlePreflight(req, res)) return;
    if (req.method !== "POST") return send(res, 405, { ok: false, error: "Méthode non autorisée" });

    // Seul votre site peut appeler cette route depuis un navigateur (comme api/order.js)
    const allowedOrigins = env("ALLOWED_ORIGIN").split(",").map(s => s.trim()).filter(Boolean);
    if (allowedOrigins.length && !allowedOrigins.includes(req.headers.origin || "")) {
        return send(res, 403, { ok: false, error: "Origine non autorisée" });
    }

    try {
        if (await rateLimited(`pay:${clientIp(req)}`, 8, 600)) {
            return send(res, 429, { ok: false, error: "Trop de demandes, réessayez dans quelques minutes." });
        }

        const b = (req.body && typeof req.body === "object") ? req.body : {};

        if (b.website) return send(res, 400, { ok: false, error: "Requête refusée" }); // anti-robot

        const idemKey = String(b.idempotencyKey || "");
        if (!/^[A-Za-z0-9-]{16,64}$/.test(idemKey)) {
            return send(res, 400, { ok: false, error: "Requête invalide (clé manquante)" });
        }

        let product;
        try {
            product = await getProduct(b.productId);
        } catch (err) {
            console.error("Catalogue indisponible", err && err.message);
            return send(res, 503, { ok: false, error: "Catalogue momentanément indisponible. Réessayez dans un instant." });
        }
        if (!product) return send(res, 400, { ok: false, error: "Produit introuvable" });

        const quantity = Number.parseInt(b.quantity, 10);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
            return send(res, 400, { ok: false, error: "Quantité invalide (1 à 20)" });
        }

        const c = b.customer || {};
        const name = clean(c.name, 80);
        const email = clean(c.email, 120);
        const phone = normalizePhone(c.phone);
        if (!name) return send(res, 400, { ok: false, error: "Nom requis" });
        if (!EMAIL_RE.test(email)) return send(res, 400, { ok: false, error: "Adresse e-mail invalide" });
        if (!phone) return send(res, 400, { ok: false, error: "Numéro de téléphone invalide" });

        const details = (Array.isArray(b.details) ? b.details : [])
            .slice(0, 10).map(x => clean(x, 200)).filter(Boolean);

        // Configuration serveur (sans valeur par défaut inventée pour le réseau)
        const network = env("SASPAY_NETWORK");
        if (!network || !env("SASPAY_API_KEY")) {
            console.error("Configuration SasPay incomplète : SASPAY_API_KEY / SASPAY_NETWORK");
            return send(res, 503, { ok: false, error: "Paiement en ligne indisponible. Utilisez le dépôt MoMo manuel." });
        }
        const currency = env("SASPAY_CURRENCY") || "XAF";
        const country = env("SASPAY_COUNTRY") || "CG";
        // ADD_ON (défaut) : les frais de paiement sont payés par le client en plus du prix. DEDUCTED : à votre charge.
        const feeMode = (env("SASPAY_FEE_MODE") || "ADD_ON").toUpperCase();
        if (!["ADD_ON", "DEDUCTED"].includes(feeMode)) {
            console.error("SASPAY_FEE_MODE doit valoir ADD_ON ou DEDUCTED");
            return send(res, 503, { ok: false, error: "Paiement en ligne indisponible." });
        }

        // Garde-fou : on ne débite personne si on ne peut pas mémoriser la commande.
        await redis("PING");

        const total = product.prix * quantity;
        const parts = name.split(/\s+/);
        const firstName = parts[0];
        const lastName = parts.slice(1).join(" ") || parts[0];

        const payload = {
            amount: `${total}.00`,          // chaîne décimale, jamais un flottant
            currency,
            country,
            network,
            description: `${product.nom} x${quantity}`.slice(0, 120),
            fee_charge_mode: feeMode,
            customer: { email, first_name: firstName, last_name: lastName, phone },
            metadata: { product_id: String(b.productId), quantity }
        };

        const r = await saspay("/payments/softpay/", { method: "POST", body: payload, idempotencyKey: idemKey });

        if (!r.ok) {
            console.error("SasPay softpay", r.status, JSON.stringify(r.json));
            const code = r.json && r.json.error && r.json.error.code ? String(r.json.error.code) : "";
            if (r.status === 409) {
                return send(res, 409, { ok: false, error: "Une demande identique est déjà en cours. Patientez quelques secondes puis réessayez." });
            }
            if (r.status === 429) {
                return send(res, 429, { ok: false, error: "Trop de demandes. Réessayez dans une minute." });
            }
            if (r.status === 400 || r.status === 422) {
                return send(res, 422, { ok: false, error: `Paiement impossible avec ces informations${code ? " (" + code + ")" : ""}. Vérifiez votre numéro MTN MoMo et votre solde, puis réessayez.` });
            }
            if (r.status === 401 || r.status === 403) {
                return send(res, 503, { ok: false, error: "Paiement en ligne indisponible. Utilisez le dépôt MoMo manuel." });
            }
            return send(res, 502, { ok: false, error: `Le paiement n'a pas pu être lancé${code ? " (" + code + ")" : ""}. Vérifiez votre numéro puis réessayez.` });
        }

        const data = unwrap(r.json);
        const paymentId = data.id ? String(data.id) : "";
        if (!paymentId) {
            console.error("SasPay softpay : réponse sans id", JSON.stringify(r.json));
            return send(res, 502, { ok: false, error: "Réponse inattendue du service de paiement." });
        }

        // Même clé d'idempotence = même paiement : ce SET est donc sûr à rejouer.
        await saveOrder(paymentId, {
            paymentId,
            productId: String(b.productId),
            productName: product.nom,
            categorie: product.categorie,
            sousCategorie: product.sousCategorie,
            quantity,
            unitPrice: product.prix,
            total,
            currency,
            feeMode,
            customer: { name, phone, email },
            details,
            createdAt: new Date().toISOString()
        });

        const checkoutUrl = typeof data.checkout_url === "string" && data.checkout_url.startsWith("https://")
            ? data.checkout_url : "";

        return send(res, 200, {
            ok: true,
            paymentId,
            status: String(data.status || "PENDING").toUpperCase(),
            checkoutUrl
        });
    } catch (err) {
        console.error("saspay-pay", err && err.message);
        return send(res, 500, { ok: false, error: "Erreur serveur. Réessayez dans un instant." });
    }
};
