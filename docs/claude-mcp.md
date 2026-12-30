# Connecter Claude (claude.ai, Claude Desktop, iPhone) à TDApp

TDApp intègre un **serveur MCP** (`https://VOTRE-SOUS-DOMAINE/mcp`) protégé par son propre **serveur OAuth 2.1**.
Aucune clé d'API Anthropic n'est nécessaire : c'est Claude, dans votre abonnement, qui lit vos photos et appelle TDApp.

## Ajouter le connecteur (une seule fois)

1. TDApp doit être joignable en HTTPS depuis Internet (Claude se connecte depuis les serveurs d'Anthropic, pas depuis votre appareil).
2. claude.ai → **Paramètres → Connecteurs → Ajouter un connecteur personnalisé**
   - Nom : `TDApp`
   - URL : `https://VOTRE-SOUS-DOMAINE/mcp`
   - Laisser vides les champs « Client ID / secret » (enregistrement automatique).
3. **Se connecter** → Claude ouvre TDApp sur la page **Autoriser** (connexion + TOTP/passkey si besoin, ré-authentification si la session date de plus de 15 min) → **Autoriser**.
4. Le connecteur est partagé avec Claude Desktop et l'app iPhone (même compte).

Révocation : TDApp → **Paramètres → Claude (connecteur MCP) → Déconnecter**.

## Ce que Claude peut faire

| Outil | Rôle |
|---|---|
| `get_overview` | tableau de bord (retards, à trier, questions, jokers, enveloppes) |
| `list_reference_data` | plan comptable, enveloppes et catégories de tâches |
| `list_documents`, `view_document_file`, `save_document` | lire les photos « À trier » et les compléter (émetteur, montant, échéance, référence QR) |
| `list_tasks`, `save_task`, `save_task_category`, `get_agenda` | tâches par catégorie (admin, rangement, lessive, courses… personnalisables), rappels (notification), planification du rangement |
| `list_availability`, `save_availability`, `delete_availability` | créneaux de rangement (récurrents, ponctuels) et indisponibilités (absences, vacances), replanification automatique |
| `pin_block` | verrouiller, déplacer ou réserver un bloc de l’agenda : il ne bougera plus |
| `list_projects`, `save_project` | projets de rangement et leurs étapes estimées (ajoutées dans l’ordre, puis planifiées) |
| `plan_payment`, `get_envelopes`, `save_envelope` | paiements planifiés, budgets du mois (épargne approvisionnée à la main), patrimoine net, détail des dépenses d’une enveloppe, création d’enveloppes (avec l’accord de l’utilisateur) |
| `list_transactions_to_process`, `book_transaction`, `add_receipt` | rapprochement bancaire, tickets ventilés |
| `get_account_ledger`, `post_manual_entry`, `set_securities_value`, `reverse_entry` | écritures hors banque : grand livre d’un compte, écriture manuelle (ni banque, ni charge, ni enveloppe ; doublon refusé), valeur des titres fixée à une date (écart contre 3810, ou 2900 pour une reprise), annulation par contre-passation. Toujours un aperçu d’abord, écriture seulement avec `confirmed=true` après accord |
| `post_card_statement`, `cancel_card_statement` | relevé de carte de crédit (2000) : achats à leur date dans leur enveloppe, intérêts et frais en 6900, paiement repris du relevé bancaire (jamais inventé, jamais une dépense), contrôle solde précédent − paiements + intérêts + achats = total, tickets déjà saisis repris sans doublon, relevé déjà repris par une écriture d’ouverture reclassé contre 2900 ; annulation globale par contre-passation. Aperçu d’abord, `confirmed=true` après accord |
| `get_entry_allocation`, `correct_entry_allocation` | ventilation (compte de charge/produit + enveloppe) d’une écriture du rapprochement, d’un ticket ou d’un relevé de carte ; correction sans changer le total ni le lien bancaire : écriture de reclassement à la date d’origine (seule la différence), tracée avec motif et canal (`entry_corrections` + audit). Contre-passer l’écriture d’origine annule aussi ses corrections. Aperçu d’abord, `confirmed=true` après accord. Aussi dans l’app : Grand journal et Rapprochement → « Corriger la ventilation » |
| `unbook_transaction`, `link_roundup` | annuler le rapprochement d’un mouvement (contre-passation à la date de l’écriture, mouvement « à traiter », tickets libérés) ; rattacher un crédit d’épargne par arrondi à son achat par la date et l’heure, sur le compte débité cité par la banque (l’arrondi passé seul est contre-passé, l’achat recomptabilisé au net + épargne). Un arrondi ne passe jamais par `book_transaction`. Aperçu d’abord, `confirmed=true` après accord. Aussi dans l’app : Rapprochement → « Rattacher à l’achat » / « Annuler le rapprochement » |
| `list_duplicate_transfers`, `merge_transfer_leg` | virements entre ses comptes : les deux jambes (une par relevé camt) partagent une seule écriture, quel que soit l’ordre des imports ; contrôle des virements comptés deux fois et fusion (écriture en double contre-passée à sa date, jambe rattachée à l’écriture conservée). Aperçu d’abord, `confirmed=true` après accord. Aussi dans l’app : Rapprochement → « Virements internes comptés deux fois » |
| `get_badge`, `add_badge_debit`, `undo_badge_debit`, `adjust_badge_balance` | badge repas Bell (porte-monnaie prépayé, compte 1050, suivi dès le 01.01.2027) : solde, boutons à prix fixe et mouvements ; débit (bouton ou saisie libre avec enveloppe, daté du jour) ; annulation du dernier débit par contre-passation ; ajustement au solde du ticket (écart → Cantine, ou rendu à Cantine si positif ; le premier ajustement fixe le solde d’ouverture, contrepartie 2900). Annulation et ajustement : aperçu d’abord, `confirmed=true` après accord. Les recharges bancaires « Bell-5871 Cheseaux R » (multiples de 10 CHF) sont passées automatiquement en virement vers le badge. Aussi dans l’app : Finances → Badge |
| `use_joker` | joker (max 2/mois, contrôlé par le serveur ; uniquement sur demande explicite) |
| `list_open_questions`, `answer_question` | questions en suspens |

Claude **n'a pas** accès : à l'authentification (mots de passe, passkeys, sessions, jetons), à l'import de relevés, aux fichiers bruts autrement que par `view_document_file`, ni à la suppression d'écritures validées (seulement la contre-passation des écritures hors banque).
Chaque action est journalisée avec le canal `mcp` (Paramètres → Journal d'audit).

Les règles « en cas de doute, demander » et « joker uniquement sur demande » sont transmises à Claude dans les instructions du serveur et dans la description des outils.

## Exemples de demandes

- « J'ai envoyé 3 photos, traite-les. »
- « Fais le point sur mes dépenses de la semaine. »
- « Quelles factures arrivent à échéance ce mois-ci ? »
- « Replanifie mon rangement sur les 2 prochaines semaines. »

## Détails techniques

- Transport *Streamable HTTP* sans état : `POST /mcp` (JSON-RPC, réponse JSON) ; `GET`/`DELETE` → 405. Versions : 2025-11-25, 2025-06-18, 2025-03-26.
- Découverte : `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) et `/.well-known/oauth-authorization-server` (RFC 8414).
- Enregistrement dynamique (RFC 7591), clients publics, PKCE S256 obligatoire, paramètre `resource` (RFC 8707) lié au jeton, `iss` dans la réponse (RFC 9207).
- URI de retour admises : `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, boucle locale `http://localhost:*` / `127.0.0.1` (Claude Code), plus `MCP_REDIRECT_URIS`.
- Jetons opaques hachés en base : accès 60 min, rafraîchissement 30 jours avec rotation ; réutilisation d'un ancien jeton ou rejeu d'un code ⇒ révocation de toute l'autorisation.
- Photos transmises à Claude : JPEG/PNG/WebP/PDF ≤ 3,5 Mo. Le Raccourci iPhone réduit les photos (voir [raccourci-ios.md](raccourci-ios.md)).

## Tester sans Claude

```bash
npx @modelcontextprotocol/inspector   # URL : https://VOTRE-SOUS-DOMAINE/mcp, transport Streamable HTTP
```
