-- Titres (actions, fonds) : comptes du plan comptable de base, ajoutés aux bases déjà installées.
-- Les titres sont un actif hors banque : ils comptent dans le patrimoine, jamais dans l'argent libre.
-- Rien n'est ajouté à une base vide (le plan de base complet y sera installé à la création du compte)
-- ni si le code est déjà utilisé.
WITH v(code, name, type) AS (VALUES
  ('1060', 'Titres (actions, fonds)', 'asset'),
  ('1176', 'Impôt anticipé à récupérer', 'asset'),
  ('3800', 'Dividendes et revenus de titres', 'income'),
  ('3810', 'Variations de valeur des titres', 'income'))
INSERT INTO accounts (code, name, type, is_bank)
SELECT v.code, v.name, v.type, 0 FROM v
WHERE EXISTS (SELECT 1 FROM accounts) AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.code = v.code);
