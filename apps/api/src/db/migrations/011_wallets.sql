-- Porte-monnaie prépayés (badge repas Bell) : un compte d'actif hors banque alimenté par des recharges
-- (débit bancaire = virement vers le badge, pas une dépense) et débité par les achats (dépense sur une enveloppe).
CREATE TABLE wallets (
  id                  INTEGER PRIMARY KEY,
  name                TEXT NOT NULL,
  account_id          INTEGER NOT NULL UNIQUE REFERENCES accounts(id),
  start_on            TEXT NOT NULL,                 -- suivi à partir de cette date (solde d'ouverture à cette date)
  adjust_envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL, -- écart de solde (ticket) : Cantine
  recharge_pattern    TEXT,                          -- contrepartie bancaire des recharges (ex. « Bell-5871 Cheseaux R »)
  recharge_step_cents INTEGER NOT NULL DEFAULT 1000, -- une recharge est un montant rond (multiple de 10 CHF)
  opened_at           TEXT,                          -- solde d'ouverture saisi
  opening_entry_id    INTEGER REFERENCES journal_entries(id),
  archived            INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Boutons à prix fixe (prix NULL = à définir : le montant est demandé au clic)
CREATE TABLE wallet_buttons (
  id           INTEGER PRIMARY KEY,
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  price_cents  INTEGER CHECK (price_cents IS NULL OR price_cents > 0),
  envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  position     INTEGER NOT NULL DEFAULT 0,
  archived     INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX wallet_buttons_wallet ON wallet_buttons(wallet_id, position);

-- Écritures passées depuis le badge (débits, ajustements, ouverture) : annulation du dernier clic
CREATE TABLE wallet_movements (
  id           INTEGER PRIMARY KEY,
  wallet_id    INTEGER NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  entry_id     INTEGER NOT NULL UNIQUE REFERENCES journal_entries(id),
  kind         TEXT NOT NULL CHECK (kind IN ('debit','adjust','opening')),
  label        TEXT,
  button_id    INTEGER REFERENCES wallet_buttons(id) ON DELETE SET NULL,
  reversal_id  INTEGER REFERENCES journal_entries(id),
  channel      TEXT NOT NULL DEFAULT 'web',
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX wallet_movements_wallet ON wallet_movements(wallet_id, id);

-- Badge Bell sur une base déjà installée (une base vide le reçoit avec le plan de base)
INSERT INTO accounts (code, name, type, is_bank)
SELECT '1050', 'Badge Bell', 'asset', 0
WHERE EXISTS (SELECT 1 FROM accounts) AND NOT EXISTS (SELECT 1 FROM accounts WHERE code = '1050');

INSERT INTO wallets (name, account_id, start_on, adjust_envelope_id, recharge_pattern)
SELECT 'Badge Bell', a.id, '2027-01-01',
       (SELECT id FROM envelopes WHERE name = 'Cantine' AND archived = 0 ORDER BY id LIMIT 1), 'Bell-5871 Cheseaux R'
FROM accounts a WHERE a.code = '1050' AND a.name = 'Badge Bell' AND NOT EXISTS (SELECT 1 FROM wallets);

WITH v(label, price, pos) AS (VALUES ('Repas', 650, 0), ('Café', 100, 1), ('Petit-déj', NULL, 2), ('Dessert', NULL, 3))
INSERT INTO wallet_buttons (wallet_id, label, price_cents, envelope_id, position)
SELECT w.id, v.label, v.price, w.adjust_envelope_id, v.pos FROM wallets w, v WHERE w.name = 'Badge Bell';
