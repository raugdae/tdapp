-- Épargne par arrondi (Raiffeisen) : le débit carte est arrondi aux 5 CHF supérieurs, la différence part sur l'épargne.
-- Sur la ligne de crédit d'arrondi : l'achat d'origine. Sur l'achat : le montant de l'arrondi (net = |débit| − arrondi).
ALTER TABLE bank_transactions ADD COLUMN roundup_of INTEGER REFERENCES bank_transactions(id) ON DELETE SET NULL;
ALTER TABLE bank_transactions ADD COLUMN roundup_cents INTEGER;
CREATE UNIQUE INDEX btx_roundup_of ON bank_transactions(roundup_of) WHERE roundup_of IS NOT NULL;
