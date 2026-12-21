-- TDApp – schéma initial
-- Conventions: montants en centimes (INTEGER), dates 'YYYY-MM-DD', horodatages ISO-8601 UTC.

-- =========================== Sécurité ===========================
CREATE TABLE users (
  id               INTEGER PRIMARY KEY,
  username         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name     TEXT NOT NULL,
  password_hash    TEXT NOT NULL,
  totp_secret_enc  TEXT,               -- secret TOTP chiffré (AES-GCM, clé maître)
  totp_last_step   INTEGER NOT NULL DEFAULT 0, -- anti-rejeu
  failed_logins    INTEGER NOT NULL DEFAULT 0,
  locked_until     TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE recovery_codes (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TEXT
);

CREATE TABLE webauthn_credentials (
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id  TEXT NOT NULL UNIQUE,  -- base64url
  public_key     TEXT NOT NULL,         -- JWK JSON
  alg            INTEGER NOT NULL,
  sign_count     INTEGER NOT NULL DEFAULT 0,
  name           TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at   TEXT
);

CREATE TABLE sessions (
  id           INTEGER PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,    -- sha256 du jeton du cookie
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stage        TEXT NOT NULL CHECK (stage IN ('mfa_pending','active')),
  auth_method  TEXT,                    -- 'password+totp' | 'password+recovery' | 'passkey'
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  reauth_at    TEXT,                    -- dernière preuve d'identité forte (opérations sensibles)
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  ts         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  user_id    INTEGER,
  action     TEXT NOT NULL,            -- create|update|delete|login|login_failed|...
  entity     TEXT,
  entity_id  INTEGER,
  details    TEXT,                     -- JSON (avant/après)
  ip         TEXT,
  channel    TEXT NOT NULL DEFAULT 'web' -- web|mcp|cli
);
CREATE INDEX audit_ts ON audit_log(ts);

-- =========================== Fichiers ===========================
CREATE TABLE files (
  id             INTEGER PRIMARY KEY,
  sha256         TEXT NOT NULL,
  mime           TEXT NOT NULL,
  size           INTEGER NOT NULL,
  original_name  TEXT,
  storage_name   TEXT NOT NULL UNIQUE,  -- nom sur disque (chiffré)
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- =========================== Admin / Rangement ===========================
CREATE TABLE projects (
  id           INTEGER PRIMARY KEY,
  title        TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'rangement' CHECK (kind IN ('rangement','admin','autre')),
  area         TEXT,                     -- pièce / lieu
  description  TEXT,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done','archived')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE documents (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('invoice','letter','receipt','vote','contract','tax','other')),
  title         TEXT NOT NULL,
  issuer        TEXT,
  received_on   TEXT,
  due_on        TEXT,
  amount_cents  INTEGER,
  currency      TEXT NOT NULL DEFAULT 'CHF',
  reference     TEXT,                    -- n° facture / QR-référence
  status        TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox','todo','done','archived')),
  file_id       INTEGER REFERENCES files(id) ON DELETE SET NULL,
  extracted     TEXT,                    -- JSON extrait (via Claude/MCP)
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE tasks (
  id                INTEGER PRIMARY KEY,
  title             TEXT NOT NULL,
  description       TEXT,
  category          TEXT NOT NULL DEFAULT 'admin' CHECK (category IN ('admin','rangement','finance','autre')),
  status            TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','done','cancelled')),
  priority          INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 4), -- 1=urgent 4=bas
  due_on            TEXT,
  remind_at         TEXT,
  estimate_minutes  INTEGER,
  project_id        INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  parent_id         INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  document_id       INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  position          INTEGER NOT NULL DEFAULT 0,
  recurrence        TEXT CHECK (recurrence IN ('weekly','monthly','quarterly','yearly')),
  completed_at      TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX tasks_due ON tasks(status, due_on);
CREATE INDEX tasks_project ON tasks(project_id);

-- Fenêtres de disponibilité : récurrentes (weekday 0=dimanche..6) ou ponctuelles (date)
CREATE TABLE availability (
  id          INTEGER PRIMARY KEY,
  label       TEXT,
  weekday     INTEGER CHECK (weekday BETWEEN 0 AND 6),
  on_date     TEXT,
  start_time  TEXT NOT NULL,   -- 'HH:MM'
  end_time    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((weekday IS NULL) <> (on_date IS NULL)),
  CHECK (start_time < end_time)
);

-- Blocs planifiés (sortie du planificateur ou manuels)
CREATE TABLE schedule_blocks (
  id         INTEGER PRIMARY KEY,
  task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  start_at   TEXT NOT NULL,
  end_at     TEXT NOT NULL,
  locked     INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- =========================== Finances ===========================
CREATE TABLE accounts (
  id         INTEGER PRIMARY KEY,
  code       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  is_bank    INTEGER NOT NULL DEFAULT 0,
  iban       TEXT,
  currency   TEXT NOT NULL DEFAULT 'CHF',
  archived   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE envelopes (
  id              INTEGER PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL CHECK (kind IN ('spending','bill','reserve','savings')),
  monthly_cents   INTEGER NOT NULL DEFAULT 0,   -- apport mensuel cible
  target_cents    INTEGER,                      -- objectif (réserve/épargne)
  expense_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  color           TEXT,
  position        INTEGER NOT NULL DEFAULT 0,
  archived        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Apports de fonds vers une enveloppe pour un mois donné (peut être négatif = retrait)
CREATE TABLE envelope_allocations (
  id           INTEGER PRIMARY KEY,
  envelope_id  INTEGER NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  month        TEXT NOT NULL,     -- 'YYYY-MM'
  amount_cents INTEGER NOT NULL,
  note         TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX alloc_env_month ON envelope_allocations(envelope_id, month);

-- Grand journal (partie double). Une écriture validée (posted) est immuable : correction par contre-passation.
CREATE TABLE journal_entries (
  id            INTEGER PRIMARY KEY,
  entry_date    TEXT NOT NULL,
  description   TEXT NOT NULL,
  reference     TEXT,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  source        TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','bank','receipt','mcp','opening','reversal')),
  reverses_id   INTEGER REFERENCES journal_entries(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_at     TEXT
);
CREATE INDEX je_date ON journal_entries(entry_date);

CREATE TABLE journal_lines (
  id           INTEGER PRIMARY KEY,
  entry_id     INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id   INTEGER NOT NULL REFERENCES accounts(id),
  debit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  memo         TEXT,
  CHECK ((debit_cents = 0) <> (credit_cents = 0))
);
CREATE INDEX jl_entry ON journal_lines(entry_id);
CREATE INDEX jl_account ON journal_lines(account_id);

-- Paiements planifiés (factures récurrentes, échéances)
CREATE TABLE planned_payments (
  id            INTEGER PRIMARY KEY,
  title         TEXT NOT NULL,
  envelope_id   INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  account_id    INTEGER REFERENCES accounts(id) ON DELETE SET NULL, -- compte de paiement
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  due_on        TEXT NOT NULL,
  recurrence    TEXT CHECK (recurrence IN ('monthly','quarterly','yearly')),
  document_id   INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','paid','cancelled')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Mouvements bancaires importés (CSV / CAMT.053) à rapprocher
CREATE TABLE bank_transactions (
  id             INTEGER PRIMARY KEY,
  account_id     INTEGER NOT NULL REFERENCES accounts(id),
  booked_on      TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL,          -- négatif = débit
  counterparty   TEXT,
  description    TEXT,
  external_id    TEXT,                      -- id banque pour dédoublonnage
  status         TEXT NOT NULL DEFAULT 'unmatched'
                   CHECK (status IN ('unmatched','matched','needs_receipt','needs_info','joker','ignored')),
  joker_month    TEXT,                      -- 'YYYY-MM' si joker
  entry_id       INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  note           TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (account_id, external_id)
);
CREATE INDEX btx_status ON bank_transactions(status, booked_on);

CREATE TABLE receipts (
  id             INTEGER PRIMARY KEY,
  merchant       TEXT NOT NULL,
  purchased_on   TEXT NOT NULL,
  total_cents    INTEGER NOT NULL,
  currency       TEXT NOT NULL DEFAULT 'CHF',
  payment_method TEXT CHECK (payment_method IN ('card','cash','twint','transfer','other')),
  bank_tx_id     INTEGER REFERENCES bank_transactions(id) ON DELETE SET NULL,
  document_id    INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  file_id        INTEGER REFERENCES files(id) ON DELETE SET NULL,
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE receipt_items (
  id           INTEGER PRIMARY KEY,
  receipt_id   INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  quantity     REAL NOT NULL DEFAULT 1,
  total_cents  INTEGER NOT NULL,
  envelope_id  INTEGER REFERENCES envelopes(id) ON DELETE SET NULL,
  category     TEXT
);

-- Questions ouvertes (« en cas de doute, toujours demander une précision »)
CREATE TABLE questions (
  id          INTEGER PRIMARY KEY,
  entity      TEXT NOT NULL,        -- 'bank_transaction' | 'receipt' | 'document' | ...
  entity_id   INTEGER NOT NULL,
  question    TEXT NOT NULL,
  answer      TEXT,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','dismissed')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  answered_at TEXT
);

-- =========================== Notifications ===========================
CREATE TABLE notifications (
  id         INTEGER PRIMARY KEY,
  title      TEXT NOT NULL,
  body       TEXT,
  url        TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  read_at    TEXT
);

CREATE TABLE push_subscriptions (
  id         INTEGER PRIMARY KEY,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  label      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
