"use strict";

// Prévient le vendeur qu'une commande est PAYÉE et prête à livrer.
// Appelée une seule fois par paiement (voir finalizeIfSuccess dans common.js).
//
// À BRANCHER : je n'ai pas le code de votre api/order existant, donc je ne sais pas
// comment il envoie le message WhatsApp. Deux options :
//   1) Définir NOTIFY_WEBHOOK_URL (Make, n8n, Zapier...) : on y POSTe {"text": "..."}.
//   2) Remplacer le bloc "OPTION 2" par le même appel WhatsApp que dans api/order.

function buildMessage(order, ctx) {
    const lignes = [
        "✅ PAIEMENT CONFIRMÉ (SasPay) — à livrer",
        "",
        `Produit : ${order.productName}`,
        `Catégorie : ${order.categorie}${order.sousCategorie ? " • " + order.sousCategorie : ""}`,
        `Quantité : ${order.quantity}`,
        `Total : ${Number(order.total).toLocaleString("fr-FR")} ${order.currency}`,
        "",
        `Client : ${order.customer.name}`,
        `Téléphone MoMo : ${order.customer.phone}`,
        `E-mail : ${order.customer.email}`
    ];
    if (order.details && order.details.length) {
        lignes.push("", "Infos de livraison :", ...order.details);
    }
    lignes.push("", `Réf. paiement : ${ctx.paymentId}`);
    if (ctx.netAmount) lignes.push(`Net reçu : ${ctx.netAmount} ${ctx.currency || ""}`.trim());
    return lignes.join("\n");
}

async function notifySeller(order, ctx) {
    const text = buildMessage(order, ctx);

    // OPTION 1 : webhook générique
    const url = (process.env.NOTIFY_WEBHOOK_URL || "").trim();
    if (url) {
        const resp = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, paymentId: ctx.paymentId, order }),
            signal: AbortSignal.timeout(15000)
        });
        if (!resp.ok) throw new Error(`Notification vendeur : HTTP ${resp.status}`);
        return;
    }

    // OPTION 2 : brancher ici votre envoi WhatsApp existant.

    // Rien de configuré : on échoue bruyamment plutôt que de perdre une commande payée.
    console.error("NOTIFICATION NON CONFIGURÉE — commande payée à traiter :\n" + text);
    throw new Error("Aucun canal de notification vendeur configuré");
}

module.exports = { notifySeller, buildMessage };
