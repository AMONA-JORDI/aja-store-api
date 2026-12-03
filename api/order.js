// Fonction serverless (Vercel) : reçoit une commande et vous l'envoie sur WhatsApp
// via la WhatsApp Cloud API (Meta). Les clés restent dans les variables d'environnement.

const GRAPH_VERSION = "v21.0";

// ---- Anti-spam simple (par instance, "au mieux") ----
const hits = new Map();
function isRateLimited(ip) {
    const now = Date.now();
    const windowMs = 10 * 60 * 1000; // 10 minutes
    const max = 5;                   // 5 commandes max par IP / 10 min
    const recent = (hits.get(ip) || []).filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(ip, recent);
    return recent.length > max;
}

// Meta refuse les retours à la ligne / tabulations dans les variables d'un modèle
function clean(value, max = 200) {
    const s = String(value ?? "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/ {2,}/g, " ")
        .trim()
        .slice(0, max);
    return s || "-";
}

function setCors(req, res) {
    const allowed = process.env.ALLOWED_ORIGIN;
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    if (allowed && origin === allowed) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
}

async function sendWhatsApp(order) {
    const {
        WHATSAPP_TOKEN,
        WHATSAPP_PHONE_NUMBER_ID,
        WHATSAPP_TO,
        WHATSAPP_TEMPLATE_NAME,
        WHATSAPP_TEMPLATE_LANG = "fr",
        WHATSAPP_MODE = "template"
    } = process.env;

    if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !WHATSAPP_TO) {
        throw new Error("Configuration WhatsApp incomplète");
    }

    let body;
    if (WHATSAPP_MODE === "text") {
        // Pour les tests uniquement : ne marche que dans les 24 h après un message de votre part
        body = {
            messaging_product: "whatsapp",
            to: WHATSAPP_TO,
            type: "text",
            text: {
                body: [
                    "🛒 Nouvelle commande",
                    `Produit : ${order.produit}`,
                    `Catégorie : ${order.categorie}`,
                    `Montant : ${order.montant}`,
                    `Client : ${order.nom}`,
                    `Téléphone : ${order.telephone}`,
                    `Détails : ${order.details}`,
                    `Réf. transaction : ${order.txId}`
                ].join("\n")
            }
        };
    } else {
        if (!WHATSAPP_TEMPLATE_NAME) throw new Error("WHATSAPP_TEMPLATE_NAME manquant");
        const params = [
            order.produit,
            order.categorie,
            order.montant,
            order.nom,
            order.telephone,
            order.details,
            order.txId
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
            headers: {
                Authorization: `Bearer ${WHATSAPP_TOKEN}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(body)
        }
    );

    if (!resp.ok) {
        const detail = await resp.text();
        console.error("Erreur WhatsApp API:", resp.status, detail);
        throw new Error("Échec de l'envoi WhatsApp");
    }
}

module.exports = async (req, res) => {
    setCors(req, res);

    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Méthode non autorisée" });

    // Seul votre site est autorisé à appeler cette fonction depuis un navigateur
    if (process.env.ALLOWED_ORIGIN && req.headers.origin !== process.env.ALLOWED_ORIGIN) {
        return res.status(403).json({ ok: false, error: "Origine non autorisée" });
    }

    const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
    if (isRateLimited(ip)) {
        return res.status(429).json({ ok: false, error: "Trop de demandes, réessayez plus tard" });
    }

    const data = req.body && typeof req.body === "object" ? req.body : {};

    // Champ piège : un humain ne le remplit jamais
    if (data.website) return res.status(200).json({ ok: true });

    const product = data.product || {};
    const customer = data.customer || {};

    const name = String(customer.name || "").trim();
    const phoneDigits = String(customer.phone || "").replace(/\D/g, "");
    const price = Number(product.prix);

    if (!name || name.length > 80) {
        return res.status(400).json({ ok: false, error: "Nom invalide" });
    }
    if (phoneDigits.length < 6 || phoneDigits.length > 15) {
        return res.status(400).json({ ok: false, error: "Numéro invalide" });
    }
    if (!product.nom || !Number.isFinite(price) || price <= 0) {
        return res.status(400).json({ ok: false, error: "Produit invalide" });
    }

    const devise = process.env.CURRENCY || "FCFA";
    const details = Array.isArray(customer.details)
        ? customer.details.slice(0, 10).map((d) => String(d).replace(/^-\s*/, "")).join(" | ")
        : "";

    const categorie = product.sousCategorie
        ? `${product.categorie || ""} (${product.sousCategorie})`
        : product.categorie || "";

    const order = {
        produit: clean(product.nom),
        categorie: clean(categorie),
        montant: clean(`${price.toLocaleString("fr-FR")} ${devise}`),
        nom: clean(name, 80),
        telephone: clean(customer.phone, 30),
        details: clean(details, 300),
        txId: clean(customer.txId, 60)
    };

    try {
        await sendWhatsApp(order);
        return res.status(200).json({ ok: true });
    } catch (err) {
        console.error(err);
        return res.status(502).json({ ok: false, error: "Envoi impossible pour le moment" });
    }
};
