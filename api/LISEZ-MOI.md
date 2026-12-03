# SasPay pour AJA's Store : mise en service

## Ce qui a été ajouté

```
site/                       -> à déployer comme votre site actuel
  index.html                   encadré « Paiement en ligne », e-mail, quantité, total
  css/style.css                styles ajoutés en bas du fichier
  js/config.js                 bloc CONFIG.saspay (+ id dupliqué 24 corrigé, champ « nombre de produits » retiré)
  js/catalog.js                2 lignes (ouverture/fermeture de la fenêtre)
  js/checkout.js               simplifié : le formulaire déclenche le paiement SasPay
  js/saspay.js                 NOUVEAU : envoi, attente de confirmation
api/                        -> à copier dans le projet Vercel aja-store-api
  saspay-pay.js                lance le paiement (clé API ici, jamais dans le navigateur)
  saspay-status.js             suivi du paiement + alerte vendeur (une seule fois)
  saspay-webhook.js            webhook signé (HMAC sur le corps brut)
  _lib/common.js, catalog.js, notify.js
scripts/saspay-check.js     -> vérifie votre configuration
.env.example                -> liste des variables d'environnement
```

Le dépôt MoMo manuel est **retiré** : SasPay est maintenant le seul moyen de paiement. Le site n'appelle plus `api/order` (vous pouvez le garder ou le supprimer côté Vercel).

## À faire de votre côté (tableau de bord app.saspay.me > Développeur)

1. Créer le compte, vérifier l'e-mail, compléter le KYC, créer le marchand.
2. Générer une clé **sk_test_...** (sandbox).
3. Créer le webhook : URL `https://aja-store-api.vercel.app/api/saspay-webhook`, événement `transaction.success`. Copier le `signing_secret` tout de suite (affiché une seule fois).
4. Dans Vercel > Storage, ajouter une base **Upstash Redis** (elle sert à retenir les commandes et à ne prévenir qu'une fois).
5. Dans Vercel > Settings > Environment Variables, renseigner toutes les variables de `.env.example`.
6. Lancer `node --env-file=.env scripts/saspay-check.js` et lire le code réseau MTN de votre pays dans `/pricing/my-rates/`, puis le mettre dans `SASPAY_NETWORK`.
7. Redéployer l'API, puis le site.

## Points NON vérifiés (je n'avais pas accès au réseau ni à votre compte)

- **Disponibilité** : le skill donne l'exemple MTN Bénin. Que SasPay supporte MTN dans votre pays, avec la devise `XAF` et le pays `CG`, doit être confirmé par le script de vérification. Sinon, le site ne pourra pas encaisser : sans dépôt manuel, il n'y a plus de solution de repli. Ne déployez pas avant d'avoir confirmé que SasPay fonctionne pour vous.
- **Format du téléphone** : `normalizePhone` (api/saspay-pay.js) produit `+242` + numéro tel que saisi. Confirmez avec `/api-reference/reference/formats`.
- **Forme de `data` dans le webhook** : le skill ne la détaille pas. `extractPaymentId` essaie `id` / `payment_id` ; testez avec « webhook.test » et la page webhook-logs.
- **Notification vendeur** : je n'ai pas votre `api/order`. Définissez `NOTIFY_WEBHOOK_URL`, ou collez ici le code WhatsApp de `api/order` pour que je le branche dans `api/_lib/notify.js`.
- **Réseaux avec code OTP** (`otp_required`) : non gérés.
- Testé : le flux serveur avec des appels simulés (montant recalculé côté serveur, clé d'idempotence, signature webhook valide/invalide/expirée, une seule notification). Pas testé : les vrais appels SasPay, ni le rendu dans un navigateur.

## Réglages à connaître

- `SASPAY_FEE_MODE=DEDUCTED` : les frais SasPay sont prélevés sur votre prix, le client paie le prix du catalogue. `ADD_ON` : le client paie les frais en plus.
- Les prix du serveur sont dans `api/_lib/catalog.js` (copie de `js/config.js`) : mettez-le à jour quand vous changez un prix.
- Passage en production : seulement après un paiement sandbox et un `webhook.test` réussis ; premier paiement réel avec un petit montant, clé `sk_live_...`.
- Si votre `package.json` contient `"type": "module"`, ces fichiers (CommonJS) doivent être renommés en `.cjs`.
