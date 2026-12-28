-- Corrections de ventilation (compte de charge / enveloppe) d'une écriture issue du rapprochement bancaire,
-- d'un ticket ou d'un relevé de carte. L'écriture d'origine reste intacte et liée à son mouvement : la correction
-- est une écriture de reclassement séparée, à la même date, qui ne touche que les lignes de charge/produit.
CREATE TABLE entry_corrections (
  id                   INTEGER PRIMARY KEY,
  entry_id             INTEGER NOT NULL REFERENCES journal_entries(id),
  correction_entry_id  INTEGER NOT NULL UNIQUE REFERENCES journal_entries(id),
  reason               TEXT,
  before_json          TEXT NOT NULL,   -- ventilation effective avant la correction
  after_json           TEXT NOT NULL,   -- ventilation demandée
  channel              TEXT NOT NULL DEFAULT 'web',
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX entry_corrections_entry ON entry_corrections(entry_id);
