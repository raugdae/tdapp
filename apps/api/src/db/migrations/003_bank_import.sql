-- Phase 3 : import ISO 20022 camt.053 et rapprochement

-- Lots d'import (un relevé importé = une ligne). Le même fichier peut être réimporté sans doublon.
CREATE TABLE import_batches (
  id               INTEGER PRIMARY KEY,
  account_id       INTEGER NOT NULL REFERENCES accounts(id),
  format           TEXT NOT NULL,             -- 'camt.053.001.08', ...
  file_sha256      TEXT NOT NULL,
  statement_id     TEXT,
  period_from      TEXT,
  period_to        TEXT,
  opening_cents    INTEGER,
  opening_on       TEXT,
  closing_cents    INTEGER,
  closing_on       TEXT,
  entries          INTEGER NOT NULL,
  inserted         INTEGER NOT NULL,
  duplicates       INTEGER NOT NULL,
  balance_ok       INTEGER NOT NULL,           -- solde d'ouverture + mouvements = solde de clôture
  reconcile_from   TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

ALTER TABLE bank_transactions ADD COLUMN value_on TEXT;
ALTER TABLE bank_transactions ADD COLUMN bank_code TEXT;           -- ex: PMNT/CCRD/POSD
ALTER TABLE bank_transactions ADD COLUMN payment_method TEXT;      -- card|twint|transfer|direct_debit|cash|fee|other
ALTER TABLE bank_transactions ADD COLUMN counterparty_iban TEXT;
ALTER TABLE bank_transactions ADD COLUMN reference TEXT;           -- référence QR / SCOR / communication
ALTER TABLE bank_transactions ADD COLUMN purchased_at TEXT;        -- date/heure d'achat indiquée par la banque (carte)
ALTER TABLE bank_transactions ADD COLUMN details TEXT;             -- JSON : détail des paiements groupés
ALTER TABLE bank_transactions ADD COLUMN import_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL;
ALTER TABLE bank_transactions ADD COLUMN suggestion TEXT;          -- JSON : proposition de comptabilisation

-- Règles apprises : « cette contrepartie → ce compte de charge / cette enveloppe ».
-- Elles servent de SUGGESTION uniquement : une dépense n'est jamais comptabilisée sur une supposition.
CREATE TABLE counterparty_rules (
  id           INTEGER PRIMARY KEY,
  pattern      TEXT NOT NULL UNIQUE,         -- contrepartie normalisée
  account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  needs_receipt INTEGER NOT NULL DEFAULT 1,  -- exiger un ticket pour cette contrepartie
  uses         INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
