# Politique de sécurité

Merci de **ne pas** ouvrir d'issue publique pour une vulnérabilité.
Utilisez « Report a vulnerability » (GitHub Security Advisories) de ce dépôt.

Rappels d'exploitation :
- ne jamais commiter `.env` ; `MASTER_KEY` doit être unique par instance et sauvegardée à part ;
- exposer l'application uniquement en HTTPS (Traefik) — `APP_URL` doit être l'URL https exacte ;
- garder Node / l'image Docker à jour (`docker compose build --pull`).
