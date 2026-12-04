"use strict";

// GET /api/saspay-orders : page de suivi des commandes des 7 derniers jours.
// Sert à repérer un paiement CONFIRMÉ dont l'alerte e-mail n'est pas partie, et à la renvoyer.
//
// Protection : mot de passe (variable SASPAY_ADMIN_TOKEN). Le navigateur ouvre une fenêtre de connexion :
// identifiant au choix, mot de passe = valeur de SASPAY_ADMIN_TOKEN.

const crypto = require("crypto");
const {
    env, redis, getOrder, listRecentOrderIds, verifyPayment, finalizeIfSuccess, PAYMENT_ID_RE
} = require("./_lib/common");

const MAX_ORDERS = 50;
const MAX_VERIFY = 20; // limite d'appels SasPay par affichage (quota : 300 requêtes/minute)

function esc(value) {
    return String(value == null ? "" : value)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function sameSecret(given, expected) {
    const a = Buffer.from(String(given || ""));
    const b = Buffer.from(String(expected || ""));
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function isAuthorized(req, expected) {
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Basic ")) return false;
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const password = decoded.slice(decoded.indexOf(":") + 1);
    return sameSecret(password, expected);
}

function html(res, status, body) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.status(status).send(body);
}

function page(inner, banner) {
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Commandes - AJA's Store</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:18px;background:#f8fafc;color:#0f172a}
h1{font-size:1.25rem;margin:0 0 6px} .sub{color:#64748b;font-size:.85rem;margin-bottom:14px}
.banner{padding:10px 14px;border-radius:10px;margin-bottom:14px;font-size:.9rem;background:#eff6ff;border:1px solid #bfdbfe}
.alert{background:#fef2f2;border-color:#fecaca;color:#991b1b;font-weight:700}
table{border-collapse:collapse;width:100%;background:#fff;font-size:.85rem}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e5e9f2;vertical-align:top}
th{background:#f1f5f9;white-space:nowrap} code{font-size:.78rem;word-break:break-all}
.ok{color:#059669;font-weight:700}.warn{color:#b45309;font-weight:700}.ko{color:#dc2626;font-weight:700}
button{padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;font-size:.8rem}
.wrap{overflow-x:auto}
</style></head><body>
<h1>Commandes des 7 derniers jours</h1>
<div class="sub">Les données de commande sont supprimées automatiquement après 7 jours.</div>
${banner || ""}
${inner}
</body></html>`;
}

module.exports = async (req, res) => {
    const secret = env("SASPAY_ADMIN_TOKEN");
    if (!secret) return html(res, 503, page("<p>Variable SASPAY_ADMIN_TOKEN non définie.</p>"));

    if (!isAuthorized(req, secret)) {
        res.setHeader("WWW-Authenticate", 'Basic realm="AJA Store admin", charset="UTF-8"');
        return html(res, 401, "<p>Authentification requise.</p>");
    }

    try {
        let banner = "";

        // Action : vérifier un paiement et (re)envoyer l'alerte
        if (req.method === "POST") {
            const origin = req.headers.origin;
            if (origin) {
                let host = "";
                try { host = new URL(origin).host; } catch (_) { /* origine invalide */ }
                if (host !== req.headers.host) return html(res, 403, page("<p>Origine refusée.</p>"));
            }
            const body = (req.body && typeof req.body === "object") ? req.body : {};
            const id = String(body.retry || "");
            if (!PAYMENT_ID_RE.test(id)) {
                banner = `<div class="banner alert">Référence invalide.</div>`;
            } else {
                const order = await getOrder(id);
                if (!order) {
                    banner = `<div class="banner alert">Commande introuvable (expirée ?).</div>`;
                } else {
                    try {
                        if (body.force === "1") await redis("DEL", `delivered:${id}`);
                        const verified = await verifyPayment(id);
                        const r = await finalizeIfSuccess(id, order, verified);
                        banner = r.notified
                            ? `<div class="banner">✅ Alerte envoyée pour <code>${esc(id)}</code>.</div>`
                            : `<div class="banner">Aucune alerte envoyée : ${esc(r.reason === "not_success" ? "le paiement n'est pas confirmé (statut " + verified.status + ")" : r.reason === "already_done" ? "l'alerte avait déjà été envoyée" : r.reason)}.</div>`;
                    } catch (err) {
                        banner = `<div class="banner alert">Échec : ${esc(err && err.message)}</div>`;
                    }
                }
            }
        }

        const ids = await listRecentOrderIds(MAX_ORDERS);
        const orders = (await Promise.all(ids.map((id) => getOrder(id)))).map((o, i) => o && { ...o, _id: ids[i] }).filter(Boolean);
        const sentFlags = await Promise.all(orders.map((o) => redis("GET", `delivered:${o._id}`)));

        // Statut SasPay seulement pour les commandes SANS alerte envoyée (et dans la limite du quota)
        let verifyBudget = MAX_VERIFY;
        const statuses = await Promise.all(orders.map(async (o, i) => {
            if (sentFlags[i]) return "ALERTE_ENVOYEE";
            if (verifyBudget-- <= 0) return "NON_VERIFIE";
            try { return (await verifyPayment(o._id)).status || "PENDING"; } catch (_) { return "INDISPONIBLE"; }
        }));

        const missed = orders.filter((o, i) => !sentFlags[i] && statuses[i] === "SUCCESS").length;
        if (missed > 0) {
            banner += `<div class="banner alert">⚠️ ${missed} commande(s) payée(s) sans alerte envoyée : utilisez « Vérifier / envoyer l'alerte ».</div>`;
        }

        const rows = orders.map((o, i) => {
            const st = statuses[i];
            const label = st === "ALERTE_ENVOYEE" ? `<span class="ok">✅ Payée, alerte envoyée</span>`
                : st === "SUCCESS" ? `<span class="ko">⚠️ PAYÉE, alerte non envoyée</span>`
                : st === "PENDING" ? `<span class="warn">⏳ En attente de paiement</span>`
                : st === "FAILED" ? `<span class="ko">❌ Paiement échoué</span>`
                : `<span class="warn">${esc(st)}</span>`;
            const action = st === "ALERTE_ENVOYEE"
                ? `<button name="force" value="1">Renvoyer l'alerte</button>`
                : `<button>Vérifier / envoyer l'alerte</button>`;
            const when = o.createdAt ? new Date(o.createdAt).toLocaleString("fr-FR", { timeZone: "Africa/Brazzaville" }) : "";
            return `<tr>
<td>${esc(when)}</td>
<td>${esc(o.productName)} × ${esc(o.quantity)}<br><small>${esc(Number(o.total).toLocaleString("fr-FR"))} ${esc(o.currency)}</small></td>
<td>${esc(o.customer && o.customer.name)}<br><small>${esc(o.customer && o.customer.phone)}<br>${esc(o.customer && o.customer.email)}</small></td>
<td><small>${(o.details || []).map((d) => esc(d)).join("<br>")}</small></td>
<td>${label}</td>
<td><code>${esc(o._id)}</code></td>
<td><form method="POST"><input type="hidden" name="retry" value="${esc(o._id)}">${action}</form></td>
</tr>`;
        }).join("");

        const table = orders.length
            ? `<div class="wrap"><table><thead><tr><th>Date</th><th>Produit</th><th>Client</th><th>Livraison</th><th>Statut</th><th>Référence</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
            : "<p>Aucune commande sur les 7 derniers jours.</p>";

        return html(res, 200, page(table, banner));
    } catch (err) {
        console.error("saspay-orders", err && err.message);
        return html(res, 500, page("<p>Erreur serveur. Consultez les journaux Vercel.</p>"));
    }
};
