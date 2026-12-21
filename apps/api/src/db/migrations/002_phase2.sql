-- Phase 2 : pièces jointes, jetons d'API (Raccourcis iOS), rappels, notifications push

-- Jetons d'API à portée limitée (ex: 'upload' pour le Raccourci iOS : dépôt de documents uniquement)
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL CHECK (scope IN ('upload')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT,
  expires_at   TEXT
);

ALTER TABLE tasks ADD COLUMN reminded_at TEXT;

-- Clé de dédoublonnage : un même rappel n'est créé qu'une fois
ALTER TABLE notifications ADD COLUMN dedupe_key TEXT;
ALTER TABLE notifications ADD COLUMN pushed_at TEXT;
CREATE UNIQUE INDEX notifications_dedupe ON notifications(dedupe_key) WHERE dedupe_key IS NOT NULL;

ALTER TABLE push_subscriptions ADD COLUMN last_error TEXT;
ALTER TABLE push_subscriptions ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;

CREATE INDEX schedule_blocks_start ON schedule_blocks(start_at);
