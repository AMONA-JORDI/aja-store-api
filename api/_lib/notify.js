"use strict";

// Prévient le vendeur sur WhatsApp (WhatsApp Cloud API de Meta) quand une commande est PAYÉE.
// Appelée une seule fois par paiement (voir finalizeIfSuccess dans common.js).
// Réutilise les MÊMES variables que api/order.js : WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
// WHATSAPP_TO, WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANG, WHATSAPP_MODE, CURRENCY.

const GRAPH_VERSION = "v21.0";

// Meta refuse les retours à la ligne / tabulations dans les variables d'un modèle
function clean(value, max = 200) {
    const s = String(value ?? "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/ {2,}/g, " ")
        .trim()
        .slice(0, max);
    return s || "-";
}

async function notifySeller(order, ctx) {
    const {
        WHATSAPP_TOKEN,
        WHATSAPP_PHONE_NUMBER_ID,
        WHATSAPP_TO,
        WHATSAPP_TEMPLATE_NAME,
        WHATSAPP_TEMPLATE_LANG = "fr",
        WHATSAPP_MODE = "template",
        CURRENCY = "FCFA"
    } = process.env;

    if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !WHATSAPP_TO) {
        console.error("Configuration WhatsApp incomplète : commande payée non notifiée, réf.", ctx.paymentId);
        throw new Error("Configuration WhatsApp incomplète");
    }

    const montant = `${Number(order.total).toLocaleString("fr-FR")} ${CURRENCY}`;
    const categorie = order.sousCategorie ? `${order.categorie} (${order.sousCategorie})` : order.categorie;
    const infos = (order.details || []).map((d) => String(d).replace(/^-\s*/, ""));
    const details = [`Quantité : ${order.quantity}`, `E-mail : ${order.customer.email}`, ...infos].join(" | ");

    let body;
    if (WHATSAPP_MODE === "text") {
        // Tests uniquement : ne marche que dans les 24 h après un message de votre part
        body = {
            messaging_product: "whatsapp",
            to: WHATSAPP_TO,
            type: "text",
            text: {
                body: [
                    "✅ Commande PAYÉE (SasPay) — à livrer",
                    `Produit : ${order.productName}`,
                    `Catégorie : ${categorie}`,
                    `Montant : ${montant}`,
                    `Client : ${order.customer.name}`,
                    `Téléphone : ${order.customer.phone}`,
                    `Détails : ${details}`,
                    `Réf. paiement : ${ctx.paymentId}`
                ].join("\n")
            }
        };
    } else {
        if (!WHATSAPP_TEMPLATE_NAME) throw new Error("WHATSAPP_TEMPLATE_NAME manquant");
        // Même modèle et même ordre de variables que api/order.js (7 variables)
        const params = [
            clean(order.productName),
            clean(categorie),
            clean(montant),
            clean(order.customer.name, 80),
            clean(order.customer.phone, 30),
            clean(details, 300),
            clean(ctx.paymentId, 60)
        ].map((text) => ({ type: "text", text }));

        body = {
            messaging_product: "whatsapp",
            to: WHATSAPP_TO,
            type: "template",
            template: {
                name: WHATSAPP_TEMPLATE_NAME,
                language: { code: WHATSAPP_TEMPLATE_LANG },
                components: [{ type: "body", parameters: params }]
            }
        };
    }

    const resp = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
        {
            method: "POST",
            headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        }
    );

    if (!resp.ok) {
        const detail = await resp.text();
        console.error("Erreur WhatsApp API:", resp.status, detail, "réf.", ctx.paymentId);
        throw new Error("Échec de l'envoi WhatsApp");
    }
}

module.exports = { notifySeller };
