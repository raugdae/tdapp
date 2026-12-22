-- migrate: foreign_keys=off
-- Catégories de tâches personnalisables (lessive, courses…) : la liste figée (CHECK) devient une table.
-- Reconstruction de `tasks` (seule façon de retirer une contrainte CHECK en SQLite) : clés étrangères
-- désactivées pendant la migration pour préserver sous-tâches et créneaux (ON DELETE CASCADE).

CREATE TABLE task_categories (
  id          INTEGER PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE CHECK (length(key) BETWEEN 1 AND 30 AND key NOT GLOB '*[^a-z0-9-]*'),
  label       TEXT NOT NULL,
  color       TEXT,
  position    INTEGER NOT NULL DEFAULT 0,
  builtin     INTEGER NOT NULL DEFAULT 0,   -- catégories utilisées par l'application (planificateur, documents)
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO task_categories (key, label, position, builtin) VALUES
  ('admin', 'Admin', 10, 1),
  ('rangement', 'Rangement', 20, 1),
  ('finance', 'Finance', 30, 1),
  ('lessive', 'Lessive', 40, 0),
  ('courses', 'Courses', 50, 0),
  ('autre', 'Autre', 1000, 1);   -- toujours en dernier

CREATE TABLE tasks_new (
  id                INTEGER PRIMARY KEY,
  title             TEXT NOT NULL,
  description       TEXT,
  category          TEXT NOT NULL DEFAULT 'admin' REFERENCES task_categories(key),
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
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reminded_at       TEXT
);

INSERT INTO tasks_new (id, title, description, category, status, priority, due_on, remind_at, estimate_minutes,
                       project_id, parent_id, document_id, position, recurrence, completed_at, created_at, updated_at, reminded_at)
SELECT id, title, description, category, status, priority, due_on, remind_at, estimate_minutes,
       project_id, parent_id, document_id, position, recurrence, completed_at, created_at, updated_at, reminded_at
FROM tasks;

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX tasks_due ON tasks(status, due_on);
CREATE INDEX tasks_project ON tasks(project_id);
CREATE INDEX tasks_category ON tasks(category);
