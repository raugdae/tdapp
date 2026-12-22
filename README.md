# TDApp

Organisation personnelle auto-hébergée : **administratif** (factures, courrier, votations, échéances), **rangement** (projets découpés en petits modules, planifiés dans des créneaux) et **finances** (grand journal en partie double, budget par enveloppes, rapprochement bancaire avec les tickets de caisse).

Conçue pour un seul utilisateur par instance, consultable sur desktop et mobile (PWA), et pilotable depuis Claude (claude.ai / Claude Desktop) via un serveur MCP intégré ([mode d'emploi](docs/claude-mcp.md)).

## Stack

| Couche | Choix | Dépendances tierces |
|---|---|---|
| API | Node ≥ 24, TypeScript exécuté nativement (type stripping), `node:http` | **aucune à l'exécution** |
| Base | SQLite intégré (`node:sqlite`), mode WAL | aucune |
| Crypto | `node:crypto` : scrypt, AES-256-GCM, HKDF, TOTP, WebAuthn | aucune |
| Tests | `node:test` | aucune |
| Front | React 19 + Vite, PWA | `react`, `react-dom` |
| Déploiement | Docker multi-stage, derrière Traefik | — |

```
apps/
  api/   src/{auth,crypto,db,finance,http,resources,seed,cli}  test/
  web/   src/{pages,components}  public/{manifest,sw.js}
```

## Démarrage (développement)

```bash
npm install
cp .env.example .env            # puis: npm run gen:key → coller MASTER_KEY et VAPID_* dans .env
npm run seed                    # données de démo (utilisateur « demo »)
npm run dev:api                 # http://localhost:3000
npm run dev:web                 # http://localhost:5173  ← ouvrir celle-ci
```

Connexion démo : `demo` / valeur de `DEMO_PASSWORD`, puis le code TOTP :
ajoutez la clé affichée par le seed dans votre application d'authentification, ou en dev `npm run totp:now -w apps/api`.

`npm run seed -- --reset` recrée la base de démo. `npm test` lance les tests de l'API, `npm run typecheck` vérifie les types.

## Déploiement (VPS + Docker + Traefik)

```bash
git clone <repo> tdapp && cd tdapp
cp .env.example .env
# Renseigner : APP_URL=https://<sous-domaine>, TDAPP_HOST=<sous-domaine>,
#              MASTER_KEY + VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY (npm run gen:key, ou après le build :
#              docker compose run --rm tdapp node src/cli/gen-key.ts), VAPID_SUBJECT=mailto:vous@…
#              TRAEFIK_NETWORK / TRAEFIK_CERTRESOLVER selon votre Traefik
docker compose up -d --build
docker compose exec tdapp node src/cli/create-user.ts     # création du compte + TOTP + codes de récupération
```

Authenticator perdu ou code refusé : depuis le serveur uniquement (aucune route web), diagnostic de la `MASTER_KEY` puis nouveau secret TOTP et, au choix, nouveaux codes de récupération :

```bash
docker compose exec tdapp node src/cli/reset-totp.ts
```

Sauvegarde (à mettre dans un cron de l'hôte) :

```bash
docker compose exec tdapp node src/cli/backup.ts --keep 14   # → volume /data/backups
```

> ⚠️ Sauvegardez **`MASTER_KEY` séparément** des sauvegardes de la base : sans elle, les secrets TOTP et les pièces jointes chiffrées sont irrécupérables ; avec elle *et* la base, un tiers aurait tout.

## Sécurité

- **Authentification forte** : mot de passe (scrypt, 64 Mo) **+ TOTP obligatoire** (Microsoft/Google Authenticator, Aegis, 1Password…), ou **passkey** (WebAuthn, vérification biométrique exigée). 10 codes de récupération à usage unique.
- Anti-rejeu TOTP, verrouillage après 10 échecs (15 min), limitation de débit, pas d'énumération des comptes.
- Sessions : jeton aléatoire 256 bits stocké haché (SHA-256), cookie `__Host-` `HttpOnly` `Secure` `SameSite=Strict`, rotation à la connexion, expiration d'inactivité + absolue, révocation depuis l'interface.
- **Ré-authentification** exigée pour les opérations sensibles (passkeys, mot de passe, codes de récupération).
- **CSRF** : en-tête personnalisé obligatoire + contrôle `Origin` / `Sec-Fetch-Site`.
- **CRUD** : validation stricte par schéma, liste blanche des colonnes (champs inconnus refusés → pas d'assignation de masse), requêtes préparées uniquement, intégrité référentielle SQLite, **journal d'audit** de chaque création / modification (avec diff) / suppression.
- **Comptabilité** : écritures équilibrées obligatoires, écritures validées immuables (correction par contre-passation) ; un mouvement bancaire n'est « rapproché » qu'avec son écriture.
- **Relevés bancaires** : analyseur XML maison sans DTD ni entités externes (pas de XXE) ; les vrais relevés sont exclus du dépôt (`data/`, `*camt*.xml`).
- Chiffrement AES-256-GCM (sous-clés HKDF) des secrets TOTP et des pièces jointes ; en-têtes CSP stricts, HSTS, `frame-ancestors 'none'`.
- **Pièces jointes** : type réel vérifié par signature binaire, 15 Mo max, chiffrées sur disque, servies avec `CSP: sandbox`.
- **Jetons d'API** (Raccourci iOS) : portée `upload` uniquement (dépôt, aucune lecture), révocables, hachés en base.
- **Web Push** : VAPID + chiffrement RFC 8291 implémentés sans dépendance ; seuls les services push connus (Apple, Google, Mozilla, Microsoft) sont contactés (anti-SSRF).
- Conteneur : utilisateur non-root, système de fichiers en lecture seule, `cap_drop: ALL`, `no-new-privileges`.
- Secrets uniquement via `.env` (jamais commité).

## Feuille de route

- [x] **Phase 1** — socle : monorepo, auth forte, modèle de données complet, CRUD sécurisé, grand journal, enveloppes, jokers, données de démo, Docker, CI
- [x] **Phase 2** — pièces jointes chiffrées (photo de facture/courrier), [Raccourci iPhone](docs/raccourci-ios.md) avec jeton à portée limitée, planificateur de rangement dans les créneaux (découpage en modules), rappels et notifications Web Push
- [x] **Phase 3** — import ISO 20022 camt.053 (testé sur l'export Raiffeisen : 2980 mouvements en ~0,1 s), contrôle des soldes, dédoublonnage, historique, rapprochement automatique *des seules certitudes* (référence QR, paiement planifié, ticket au montant exact, retraits, frais, virements internes), sinon ticket réclamé ou question + suggestions apprises
- [x] **Phase 4** — [connecteur Claude](docs/claude-mcp.md) : serveur MCP + serveur OAuth 2.1 intégrés (DCR, PKCE, audience, rotation des jetons), 16 outils (lecture des photos « À trier » → document, tâche avec rappel, paiement planifié ; tickets ventilés et rapprochement ; questions ; jokers), page de consentement, révocation, audit canal `mcp`

## Licence

MIT
