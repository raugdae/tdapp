import type { DB } from '../db/index.ts';

/**
 * Plan comptable personnel de base (inspiré du plan suisse PME, simplifié) et enveloppes standard.
 * Installé à la création du compte (et par la démo). Tout est modifiable ensuite.
 */
export const BASE_ACCOUNTS: [code: string, name: string, type: string, isBank: number][] = [
  ['1000', 'Caisse (espèces)', 'asset', 0],
  ['1020', 'Compte courant', 'asset', 1],
  ['1050', 'Badge Bell', 'asset', 0],
  ['1021', 'Compte épargne', 'asset', 1],
  ['1060', 'Titres (actions, fonds)', 'asset', 0],
  ['1176', 'Impôt anticipé à récupérer', 'asset', 0],
  ['2000', 'Carte de crédit', 'liability', 0],
  ['2900', "Capital / soldes d'ouverture", 'equity', 0],
  ['3000', 'Salaire', 'income', 0],
  ['3800', 'Dividendes et revenus de titres', 'income', 0],
  ['3810', 'Variations de valeur des titres', 'income', 0],
  ['3900', 'Autres revenus', 'income', 0],
  ['6000', 'Logement (loyer, charges)', 'expense', 0],
  ['6100', 'Alimentation', 'expense', 0],
  ['6200', 'Transports', 'expense', 0],
  ['6300', 'Assurances', 'expense', 0],
  ['6400', 'Impôts', 'expense', 0],
  ['6500', 'Télécom & redevances', 'expense', 0],
  ['6600', 'Loisirs & sorties', 'expense', 0],
  ['6700', 'Santé', 'expense', 0],
  ['6800', 'Ménage & divers', 'expense', 0],
  ['6900', 'Frais bancaires', 'expense', 0],
];

export const BASE_ENVELOPES: [name: string, kind: string, account: string, color: string][] = [
  ['Loyer', 'bill', '6000', '#6366f1'],
  ['Courses', 'spending', '6100', '#22c55e'],
  ['Transports', 'spending', '6200', '#06b6d4'],
  ['Assurance maladie', 'bill', '6300', '#f97316'],
  ['Impôts', 'reserve', '6400', '#ef4444'],
  ['Télécom & Serafe', 'bill', '6500', '#a855f7'],
  ['Loisirs', 'spending', '6600', '#eab308'],
  ['Santé', 'spending', '6700', '#14b8a6'],
  ['Ménage', 'spending', '6800', '#64748b'],
  ["Fonds d'urgence", 'savings', '6800', '#0ea5e9'],
];

/** Installe le plan comptable et les enveloppes si la base n'en a pas encore. Retourne code → id. */
export function installBaseChart(db: DB, withEnvelopes = true): Record<string, number> {
  const ids: Record<string, number> = {};
  const has = (db.prepare('SELECT COUNT(*) n FROM accounts').get() as { n: number }).n;
  if (Number(has) === 0) {
    const ins = db.prepare('INSERT INTO accounts (code, name, type, is_bank) VALUES (?, ?, ?, ?)');
    for (const [code, name, type, isBank] of BASE_ACCOUNTS) ids[code] = Number(ins.run(code, name, type, isBank).lastInsertRowid);
    if (withEnvelopes) {
      const env = db.prepare('INSERT INTO envelopes (name, kind, expense_account_id, color, position) VALUES (?, ?, ?, ?, ?)');
      BASE_ENVELOPES.forEach(([name, kind, account, color], i) => env.run(name, kind, ids[account]!, color, i));
    }
    installBadge(db, ids['1050']!);
  } else {
    for (const r of db.prepare('SELECT id, code FROM accounts').all() as { id: number; code: string }[]) ids[r.code] = r.id;
  }
  return ids;
}

/** Badge repas Bell (porte-monnaie prépayé) : suivi dès le 01.01.2027, boutons à prix fixe (voir migration 011). */
function installBadge(db: DB, accountId: number): void {
  if ((db.prepare('SELECT COUNT(*) n FROM wallets').get() as { n: number }).n) return;
  const cantine = db.prepare("SELECT id FROM envelopes WHERE name = 'Cantine' AND archived = 0 ORDER BY id LIMIT 1").get() as { id: number } | undefined;
  const w = Number(db.prepare("INSERT INTO wallets (name, account_id, start_on, adjust_envelope_id, recharge_pattern) VALUES ('Badge Bell', ?, '2027-01-01', ?, 'Bell-5871 Cheseaux R')")
    .run(accountId, cantine?.id ?? null).lastInsertRowid);
  const ins = db.prepare('INSERT INTO wallet_buttons (wallet_id, label, price_cents, envelope_id, position) VALUES (?, ?, ?, ?, ?)');
  ([['Repas', 650], ['Café', 100], ['Petit-déj', null], ['Dessert', null]] as [string, number | null][])
    .forEach(([label, price], i) => ins.run(w, label, price, cantine?.id ?? null, i));
}
