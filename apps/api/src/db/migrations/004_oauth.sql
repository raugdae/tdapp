-- Phase 4 : serveur d'autorisation OAuth 2.1 pour le connecteur MCP (claude.ai, Claude Desktop)

-- Clients enregistrés dynamiquement (RFC 7591) — clients publics, PKCE obligatoire
CREATE TABLE oauth_clients (
  id            INTEGER PRIMARY KEY,
  client_id     TEXT NOT NULL UNIQUE,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,           -- JSON
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at  TEXT
);

-- Codes d'autorisation (usage unique, 5 min)
CREATE TABLE oauth_codes (
  id             INTEGER PRIMARY KEY,
  code_hash      TEXT NOT NULL UNIQUE,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  family         TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT
);

-- Jetons d'accès et de rafraîchissement (hachés). Une « famille » = une autorisation ;
-- la réutilisation d'un jeton de rafraîchissement déjà échangé révoque toute la famille.
CREATE TABLE oauth_tokens (
  id          INTEGER PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  family      TEXT NOT NULL,
  client_id   TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource    TEXT NOT NULL,
  scope       TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at  TEXT NOT NULL,
  rotated_at  TEXT,
  revoked_at  TEXT
);
CREATE INDEX oauth_tokens_family ON oauth_tokens(family);
CREATE INDEX oauth_tokens_client ON oauth_tokens(client_id);
