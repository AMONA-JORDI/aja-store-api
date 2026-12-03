"use strict";

// GET /api/saspay-status?id=<payment_id>
// Interroge SasPay (GET /payments/{id}/verify/) et, si SUCCESS, prévient le vendeur
// une seule fois. Ne renvoie jamais de données client.

const {
    handlePreflight, send, getOrder, verifyPayment, finalizeIfSuccess, PAYMENT_ID_RE
} = require("./_lib/common");

module.exports = async (req, res) => {
    if (handlePreflight(req, res)) return;
    if (req.method !== "GET") return send(res, 405, { ok: false, error: "Méthode non autorisée" });

    const id = String((req.query && req.query.id) || "");
    if (!PAYMENT_ID_RE.test(id)) return send(res, 400, { ok: false, error: "Identifiant invalide" });

    try {
        // Seuls les paiements créés par NOTRE boutique sont consultables.
        const order = await getOrder(id);
        if (!order) return send(res, 404, { ok: false, error: "Paiement inconnu" });

        const verified = await verifyPayment(id);

        if (verified.status === "SUCCESS") {
            try {
                await finalizeIfSuccess(id, order, verified);
            } catch (err) {
                // Le client a bien payé : on ne lui montre pas d'erreur. Le verrou est
                // libéré, le webhook ou le prochain passage réessaiera la notification.
                console.error("Notification vendeur échouée", id, err && err.message);
            }
        }

        return send(res, 200, { ok: true, status: verified.status || "PENDING" });
    } catch (err) {
        console.error("saspay-status", err && err.message);
        if (err && err.httpStatus === 429) {
            res.setHeader("Retry-After", "10");
            return send(res, 429, { ok: false, error: "Trop de demandes, patientez", retryAfter: 10 });
        }
        return send(res, 502, { ok: false, error: "Statut indisponible pour le moment" });
    }
};
