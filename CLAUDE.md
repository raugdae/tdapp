# TDApp – notes pour Claude

- Monorepo npm workspaces : `apps/api` (Node TS natif, zéro dépendance d'exécution), `apps/web` (React + Vite).
- Node exécute le `.ts` directement : syntaxe effaçable uniquement (pas d'`enum`, pas de propriétés de paramètres), imports relatifs avec extension `.ts`, `import type` pour les types.
- Ne pas ajouter de dépendance npm côté API sans raison forte (choix du propriétaire).
- Montants en centimes (INTEGER), dates `YYYY-MM-DD`, horodatages ISO UTC. Devise par défaut CHF.
- Toute nouvelle ressource : schéma dans `resources/definitions.ts` (liste blanche), migration SQL numérotée dans `db/migrations/`, test dans `apps/api/test/`.
- Écritures comptables validées = immuables (contre-passation). Jokers uniquement via l'endpoint dédié (quota mensuel).
- Extraction de photos (factures, tickets) : via Claude + MCP uniquement, pas d'appel à l'API Anthropic côté serveur.
- Vérifier : `npm run typecheck && npm test && npm run build`.
- Relevés bancaires réels : dans `data/imports/` (ignoré par Git). Ne jamais les commiter ni en copier le contenu dans des tests : utiliser `apps/api/test/fixtures/camt.ts` (fictif).
- Rapprochement : ne comptabiliser automatiquement que les certitudes ; en cas de doute → `needs_receipt` / `needs_info` + question (règle du propriétaire).
