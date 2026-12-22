-- Indisponibilités : un créneau peut retirer du temps (vacances, rendez-vous…) au lieu d'en ajouter.
-- Un créneau ponctuel peut couvrir plusieurs jours consécutifs (on_date → until_on).
ALTER TABLE availability ADD COLUMN kind TEXT NOT NULL DEFAULT 'available' CHECK (kind IN ('available','unavailable'));
ALTER TABLE availability ADD COLUMN until_on TEXT;
