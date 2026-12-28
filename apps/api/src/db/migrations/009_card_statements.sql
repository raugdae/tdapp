-- Relevés de carte de crédit (compte de dettes, ex. 2000) comptabilisés via le MCP.
-- Un relevé n'est passé qu'une fois par compte et par date (sauf s'il a été annulé) ;
-- un ticket repris par un relevé n'est plus rapproché avec un débit bancaire.
CREATE TABLE card_statements (
  id                     INTEGER PRIMARY KEY,
  account_id             INTEGER NOT NULL REFERENCES accounts(id),
  statement_date         TEXT NOT NULL,
  document_id            INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  previous_balance_cents INTEGER NOT NULL,
  total_cents            INTEGER NOT NULL,
  opening_entry_id       INTEGER REFERENCES journal_entries(id),
  status                 TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','cancelled')),
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cancelled_at           TEXT
);
CREATE UNIQUE INDEX card_statement_once ON card_statements(account_id, statement_date) WHERE status = 'posted';

CREATE TABLE card_statement_lines (
  id           INTEGER PRIMARY KEY,
  statement_id INTEGER NOT NULL REFERENCES card_statements(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('purchase','refund','interest','fee','payment')),
  line_date    TEXT NOT NULL,
  merchant     TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  account_id   INTEGER REFERENCES accounts(id),
  envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  entry_id     INTEGER REFERENCES journal_entries(id),
  receipt_id   INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
  bank_tx_id   INTEGER REFERENCES bank_transactions(id) ON DELETE SET NULL,
  note         TEXT
);
CREATE INDEX csl_statement ON card_statement_lines(statement_id);
CREATE INDEX csl_entry ON card_statement_lines(entry_id);

ALTER TABLE receipts ADD COLUMN card_statement_id INTEGER REFERENCES card_statements(id) ON DELETE SET NULL;
