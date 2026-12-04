"use strict";

// Prévient le vendeur PAR E-MAIL quand une commande est PAYÉE (via l'API Resend, par HTTPS).
// Appelée une seule fois par paiement (voir finalizeIfSuccess dans common.js).
//
// Variables d'environnement (Vercel) :
//   RESEND_API_KEY      clé API Resend (re_...)
//   NOTIFY_EMAIL_TO     votre adresse de réception. Tant qu'aucun domaine n'est vérifié chez Resend,
//                       ce doit être l'adresse e-mail de VOTRE compte Resend.
//   NOTIFY_EMAIL_FROM   (facultatif) expéditeur. Défaut : "AJA's Store <onboarding@resend.dev>"
//   CURRENCY            (facultatif) devise affichée, défaut FCFA

// Pas de retours à la ligne dans l'objet du message (entêtes)
function oneLine(value, max = 150) {
    return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max);
}

function buildMessage(order, ctx, currency) {
    const montant = `${Number(order.total).toLocaleString("fr-FR")} ${currency}`;
    const categorie = order.sousCategorie ? `${order.categorie} (${order.sousCategorie})` : order.categorie;

    const subject = oneLine(`✅ Commande payée : ${order.productName} x${order.quantity} - ${montant}`);

    const lines = [
        "✅ COMMANDE PAYÉE (SasPay) — à livrer",
        "",
        `Produit : ${order.productName}`,
        `Catégorie : ${categorie}`,
        `Quantité : ${order.quantity}`,
        `Montant : ${montant}`,
        "",
        `Client : ${order.customer.name}`,
        `Téléphone MoMo : ${order.customer.phone}`,
        `E-mail : ${order.customer.email}`
    ];
    if (order.details && order.details.length) {
        lines.push("", "Infos de livraison :", ...order.details);
    }
    lines.push("", `Réf. paiement SasPay : ${ctx.paymentId}`);
    if (ctx.charged) lines.push(`Débité au client : ${ctx.charged} ${ctx.currency || ""}`.trim());
    if (ctx.netAmount) lines.push(`Net reçu : ${ctx.netAmount} ${ctx.currency || ""}`.trim());
    if (order.feeMode) lines.push(`Frais de paiement : ${order.feeMode === "ADD_ON" ? "payés par le client" : "à votre charge"}`);

    return { subject, text: lines.join("\n") };
}

async function notifySeller(order, ctx) {
    const apiKey = (process.env.RESEND_API_KEY || "").trim();
    const to = (process.env.NOTIFY_EMAIL_TO || "").trim();
    const from = (process.env.NOTIFY_EMAIL_FROM || "").trim() || "AJA's Store <onboarding@resend.dev>";
    const currency = (process.env.CURRENCY || "FCFA").trim();

    if (!apiKey || !to) {
        console.error("E-mail non configuré (RESEND_API_KEY / NOTIFY_EMAIL_TO) : commande payée non notifiée, réf.", ctx.paymentId);
        throw new Error("Configuration e-mail incomplète");
    }

    const { subject, text } = buildMessage(order, ctx, currency);

    const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `aja-order-${ctx.paymentId}` // un même paiement ne produit jamais deux e-mails
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: AbortSignal.timeout(15000)
    });

    if (!resp.ok) {
        const detail = await resp.text();
        console.error("Erreur Resend:", resp.status, detail, "réf.", ctx.paymentId);
        throw new Error("Échec de l'envoi de l'e-mail");
    }
}

module.exports = { notifySeller, buildMessage };
