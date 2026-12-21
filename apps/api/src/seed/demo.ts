/**
 * Jeu de données de démonstration (fictif), relatif à la date du jour.
 * Toutes les entités sont inventées ; l'IBAN est l'IBAN d'exemple officiel suisse.
 */
import type { DB } from '../db/index.ts';
import { tx } from '../db/index.ts';
import type { Config } from '../config.ts';
import { createUser } from '../auth/service.ts';
import { createEntry } from '../finance/ledger.ts';
import { addDays, addMonths, monthOf } from '../util/dates.ts';

const CHF = (n: number) => Math.round(n * 100);

export async function seedDemo(db: DB, config: Config, today: string, password: string) {
  const user = await createUser(db, config, { username: 'demo', displayName: 'Compte démo', password });

  const ins = (table: string, data: Record<string, unknown>): number => {
    const cols = Object.keys(data);
    const r = db
      .prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...(Object.values(data) as (string | number | null)[]));
    return Number(r.lastInsertRowid);
  };

  const curMonth = monthOf(today);
  const prevMonth = addMonths(`${curMonth}-01`, -1).slice(0, 7);
  const nextMonth = addMonths(`${curMonth}-01`, 1).slice(0, 7);
  const d = (month: string, day: number) => {
    const s = `${month}-${String(day).padStart(2, '0')}`;
    return s > today ? null : s; // jamais dans le futur pour les écritures réelles
  };

  tx(db, () => {
    // ---------------------------------------------------------------- Plan comptable
    const acc: Record<string, number> = {};
    const accounts: [string, string, string, number, string | null][] = [
      ['1000', 'Caisse (espèces)', 'asset', 0, null],
      ['1020', 'Compte courant', 'asset', 1, 'CH9300762011623852957'],
      ['1021', 'Compte épargne', 'asset', 1, null],
      ['2000', 'Carte de crédit', 'liability', 0, null],
      ['2900', "Capital / soldes d'ouverture", 'equity', 0, null],
      ['3000', 'Salaire', 'income', 0, null],
      ['3900', 'Autres revenus', 'income', 0, null],
      ['6000', 'Logement (loyer, charges)', 'expense', 0, null],
      ['6100', 'Alimentation', 'expense', 0, null],
      ['6200', 'Transports', 'expense', 0, null],
      ['6300', 'Assurances', 'expense', 0, null],
      ['6400', 'Impôts', 'expense', 0, null],
      ['6500', 'Télécom & redevances', 'expense', 0, null],
      ['6600', 'Loisirs & sorties', 'expense', 0, null],
      ['6700', 'Santé', 'expense', 0, null],
      ['6800', 'Ménage & divers', 'expense', 0, null],
      ['6900', 'Frais bancaires', 'expense', 0, null],
    ];
    for (const [code, name, type, isBank, iban] of accounts) {
      acc[code] = ins('accounts', { code, name, type, is_bank: isBank, iban });
    }

    // ---------------------------------------------------------------- Enveloppes
    const env: Record<string, number> = {};
    const envelopes: [string, string, number, number | null, string, string][] = [
      ['Loyer', 'bill', 1650, null, '6000', '#6366f1'],
      ['Courses', 'spending', 650, null, '6100', '#22c55e'],
      ['Transports', 'spending', 120, null, '6200', '#06b6d4'],
      ['Assurance maladie', 'bill', 420, null, '6300', '#f97316'],
      ['Impôts', 'reserve', 550, 6600, '6400', '#ef4444'],
      ['Télécom & Serafe', 'bill', 110, null, '6500', '#a855f7'],
      ['Loisirs', 'spending', 200, null, '6600', '#eab308'],
      ['Santé', 'spending', 60, null, '6700', '#14b8a6'],
      ['Ménage', 'spending', 100, null, '6800', '#64748b'],
      ["Fonds d'urgence", 'savings', 300, 15000, '6800', '#0ea5e9'],
      ['Vacances', 'savings', 250, 3000, '6600', '#ec4899'],
    ];
    envelopes.forEach(([name, kind, monthly, target, account, color], i) => {
      env[name] = ins('envelopes', {
        name, kind, monthly_cents: CHF(monthly), target_cents: target === null ? null : CHF(target),
        expense_account_id: acc[account]!, color, position: i,
      });
    });
    for (const month of [prevMonth, curMonth]) {
      for (const [name, , monthly] of envelopes) {
        // Démo : le mois courant n'est pas encore totalement alimenté
        if (month === curMonth && (name === 'Vacances' || name === 'Loisirs')) continue;
        ins('envelope_allocations', { envelope_id: env[name]!, month, amount_cents: CHF(monthly), note: 'Apport mensuel' });
      }
    }
    ins('envelope_allocations', { envelope_id: env["Fonds d'urgence"]!, month: prevMonth, amount_cents: CHF(10000), note: 'Reprise du solde épargne' });
    ins('envelope_allocations', { envelope_id: env['Impôts']!, month: prevMonth, amount_cents: CHF(2200), note: 'Reprise réserve impôts' });

    // ---------------------------------------------------------------- Journal
    const post = (date: string | null, description: string, lines: [string, number, number, string?][], source = 'manual') => {
      if (!date) return null;
      const e = createEntry(db, {
        entry_date: date, description, status: 'posted', source,
        lines: lines.map(([code, debit, credit, envName]) => ({
          account_id: acc[code]!, debit_cents: CHF(debit), credit_cents: CHF(credit),
          ...(envName ? { envelope_id: env[envName]! } : {}),
        })),
      });
      return Number(e.id);
    };
    const expense = (date: string | null, description: string, account: string, envName: string, amount: number, from = '1020') =>
      post(date, description, [[account, amount, 0, envName], [from, 0, amount]], 'bank');

    post(`${prevMonth}-01`, "Soldes d'ouverture", [
      ['1000', 150, 0], ['1020', 4200, 0], ['1021', 12200, 0], ['2900', 0, 16550],
    ], 'opening');

    type Tx = { date: string | null; label: string; cp: string; amount: number; account: string; env: string; status: string; note?: string; receipt?: [string, string][] };
    const bankMoves: Tx[] = [];
    for (const m of [prevMonth, curMonth]) {
      const salary = d(m, 25);
      const salEntry = post(salary, 'Salaire', [['1020', 6200, 0], ['3000', 0, 6200]], 'bank');
      if (salEntry && salary) {
        ins('bank_transactions', { account_id: acc['1020']!, booked_on: salary, amount_cents: CHF(6200), counterparty: 'Employeur SA', description: `Salaire ${m}`, external_id: `demo-sal-${m}`, status: 'matched', entry_id: salEntry });
      }
      bankMoves.push(
        { date: d(m, 1), label: 'Loyer', cp: 'Régie Immobilière Exemple', amount: 1650, account: '6000', env: 'Loyer', status: 'matched' },
        { date: d(m, 5), label: 'Prime assurance maladie', cp: 'Caisse maladie Exemple', amount: 418.6, account: '6300', env: 'Assurance maladie', status: 'matched' },
        { date: d(m, 10), label: 'Acompte impôts', cp: 'Administration fiscale', amount: 550, account: '6400', env: 'Impôts', status: 'matched' },
        { date: d(m, 15), label: 'Abonnement mobile + internet', cp: 'Opérateur Télécom', amount: 79.9, account: '6500', env: 'Télécom & Serafe', status: 'matched' },
        { date: d(m, 3), label: 'Courses', cp: 'Migros', amount: 87.45, account: '6100', env: 'Courses', status: 'matched', receipt: [['Fruits & légumes', '24.30'], ['Produits laitiers', '18.90'], ['Pain', '6.40'], ['Viande', '27.85'], ['Lessive', '10.00']] },
        { date: d(m, 9), label: 'Courses', cp: 'Coop', amount: 63.2, account: '6100', env: 'Courses', status: 'matched', receipt: [['Épicerie', '41.60'], ['Boissons', '21.60']] },
        { date: d(m, 12), label: 'Abonnement transports', cp: 'Transports publics', amount: 85, account: '6200', env: 'Transports', status: 'matched' },
        { date: d(m, 14), label: 'Pharmacie', cp: 'Pharmacie du Centre', amount: 32.4, account: '6700', env: 'Santé', status: 'matched' },
        { date: d(m, 16), label: 'Courses', cp: 'Lidl', amount: 54.1, account: '6100', env: 'Courses', status: 'matched' },
        { date: d(m, 18), label: 'Cinéma', cp: 'Cinéma Exemple', amount: 38, account: '6600', env: 'Loisirs', status: 'matched' },
      );
    }
    // Mouvements récents encore à traiter (démontrent le rapprochement)
    const recent: Tx[] = [
      { date: addDays(today, -1), label: 'Achat carte', cp: 'Coop Pronto', amount: 47.35, account: '6100', env: 'Courses', status: 'needs_receipt' },
      { date: addDays(today, -2), label: 'Achat en ligne', cp: 'Boutique en ligne', amount: 129, account: '6800', env: 'Ménage', status: 'needs_info' },
      { date: addDays(today, -3), label: 'Achat carte', cp: 'Bar du Lac', amount: 18.5, account: '6600', env: 'Loisirs', status: 'joker', note: 'Verre imprévu avec des collègues' },
      { date: addDays(today, -1), label: 'TWINT', cp: 'TWINT – Marché', amount: 22, account: '6100', env: 'Courses', status: 'unmatched' },
    ];

    let n = 0;
    for (const t of [...bankMoves, ...recent]) {
      if (!t.date) continue;
      n++;
      const matched = t.status === 'matched' || t.status === 'joker';
      const entryId = matched ? expense(t.date, `${t.label} – ${t.cp}`, t.account, t.env, t.amount) : null;
      const btx = ins('bank_transactions', {
        account_id: acc['1020']!, booked_on: t.date, amount_cents: -CHF(t.amount), counterparty: t.cp,
        description: t.label, external_id: `demo-${n}`, status: t.status, entry_id: entryId,
        joker_month: t.status === 'joker' ? monthOf(t.date) : null, note: t.note ?? null,
      });
      if (t.receipt) {
        const rid = ins('receipts', { merchant: t.cp, purchased_on: t.date, total_cents: CHF(t.amount), payment_method: 'card', bank_tx_id: btx });
        for (const [label, amount] of t.receipt) ins('receipt_items', { receipt_id: rid, label, total_cents: CHF(Number(amount)), envelope_id: env[t.env]! });
      }
      if (t.status === 'needs_info') {
        ins('questions', { entity: 'bank_transaction', entity_id: btx, question: `Débit de CHF ${t.amount.toFixed(2)} chez « ${t.cp} » le ${t.date} : de quoi s'agit-il ? (ménage, loisirs, cadeau… ?) Un justificatif est-il disponible ?` });
      }
      if (t.status === 'needs_receipt') {
        ins('questions', { entity: 'bank_transaction', entity_id: btx, question: `Il manque le ticket de caisse pour « ${t.cp} » (CHF ${t.amount.toFixed(2)}, ${t.date}). Peux-tu le photographier ?` });
      }
    }
    // Virement vers l'épargne (mois précédent)
    post(d(prevMonth, 26), "Virement vers l'épargne", [['1021', 550, 0], ['1020', 0, 550]], 'bank');
    // Brouillon en attente de validation
    createEntry(db, {
      entry_date: addDays(today, -1), description: 'Retrait bancomat (à valider)', status: 'draft',
      lines: [{ account_id: acc['1000']!, debit_cents: CHF(100) }, { account_id: acc['1020']!, credit_cents: CHF(100) }],
    });

    // ---------------------------------------------------------------- Documents & paiements planifiés
    const docSwisscom = ins('documents', { kind: 'invoice', title: 'Facture mobile + internet', issuer: 'Opérateur Télécom', received_on: addDays(today, -6), due_on: addDays(today, 9), amount_cents: CHF(79.9), reference: '21 00000 00003 13947 14300 09017', status: 'todo' });
    const docSerafe = ins('documents', { kind: 'invoice', title: 'Redevance radio-TV annuelle', issuer: 'Organe de perception', received_on: addDays(today, -2), due_on: addDays(today, 28), amount_cents: CHF(335), status: 'inbox' });
    const docVote = ins('documents', { kind: 'vote', title: 'Matériel de vote – votation fédérale', issuer: 'Commune', received_on: addDays(today, -4), due_on: addDays(today, 40), status: 'todo', notes: 'Date fictive (démo). Vote par correspondance possible jusqu’au mercredi précédent.' });
    const docTax = ins('documents', { kind: 'tax', title: `Déclaration d'impôts ${today.slice(0, 4)}`, issuer: 'Administration fiscale', due_on: `${Number(today.slice(0, 4)) + 1}-03-31`, status: 'todo' });
    ins('documents', { kind: 'letter', title: 'Courrier banque : nouvelles conditions', issuer: 'Banque Exemple', received_on: addDays(today, -1), status: 'inbox' });
    const docRC = ins('documents', { kind: 'invoice', title: 'Assurance ménage & RC – prime annuelle', issuer: 'Assurance Exemple', received_on: addDays(today, -10), due_on: `${nextMonth}-28`, amount_cents: CHF(289.4), status: 'todo' });

    ins('planned_payments', { title: 'Loyer', envelope_id: env['Loyer']!, account_id: acc['1020']!, amount_cents: CHF(1650), due_on: `${nextMonth}-01`, recurrence: 'monthly' });
    ins('planned_payments', { title: 'Prime assurance maladie', envelope_id: env['Assurance maladie']!, account_id: acc['1020']!, amount_cents: CHF(418.6), due_on: `${nextMonth}-05`, recurrence: 'monthly' });
    ins('planned_payments', { title: 'Acompte impôts', envelope_id: env['Impôts']!, account_id: acc['1020']!, amount_cents: CHF(550), due_on: `${nextMonth}-10`, recurrence: 'monthly' });
    ins('planned_payments', { title: 'Mobile + internet', envelope_id: env['Télécom & Serafe']!, account_id: acc['1020']!, amount_cents: CHF(79.9), due_on: addDays(today, 9), recurrence: 'monthly', document_id: docSwisscom });
    ins('planned_payments', { title: 'Redevance radio-TV', envelope_id: env['Télécom & Serafe']!, account_id: acc['1020']!, amount_cents: CHF(335), due_on: addDays(today, 28), recurrence: 'yearly', document_id: docSerafe });
    ins('planned_payments', { title: 'Assurance ménage & RC', envelope_id: env['Ménage']!, account_id: acc['1020']!, amount_cents: CHF(289.4), due_on: `${nextMonth}-28`, recurrence: 'yearly', document_id: docRC });

    // ---------------------------------------------------------------- Tâches admin
    const task = (data: Record<string, unknown>) => ins('tasks', { category: 'admin', priority: 2, ...data });
    task({ title: 'Payer la facture télécom', due_on: addDays(today, 7), priority: 2, document_id: docSwisscom, estimate_minutes: 5 });
    task({ title: 'Voter (votation fédérale)', due_on: addDays(today, 34), priority: 1, document_id: docVote, estimate_minutes: 20 });
    task({ title: "Remplir la déclaration d'impôts", due_on: `${Number(today.slice(0, 4)) + 1}-03-15`, priority: 2, document_id: docTax, estimate_minutes: 180, description: 'Rassembler: certificat de salaire, attestations 3e pilier, frais médicaux.' });
    task({ title: 'Classer le courrier de la banque', due_on: addDays(today, 3), priority: 3, estimate_minutes: 10 });
    task({ title: 'Renouveler la carte d’identité', due_on: addDays(today, -2), priority: 2, estimate_minutes: 30 });
    task({ title: 'Importer le relevé bancaire et rapprocher', category: 'finance', due_on: `${nextMonth}-02`, priority: 2, estimate_minutes: 20, recurrence: 'monthly' });
    task({ title: 'Payer la redevance radio-TV', category: 'finance', due_on: addDays(today, 25), priority: 3, document_id: docSerafe, estimate_minutes: 5 });
    task({ title: 'Résilier l’abonnement fitness inutilisé', status: 'done', completed_at: new Date().toISOString(), priority: 3 });

    // ---------------------------------------------------------------- Rangement
    const project = (title: string, area: string, description: string) => ins('projects', { title, kind: 'rangement', area, description });
    const pCave = project('Désencombrer la cave', 'Cave', 'Faire de la place pour le vélo et les skis.');
    const pBureau = project('Bureau & papiers', 'Bureau', 'Un classement simple : à traiter / à garder / archives.');
    const pArmoire = project('Armoire de la chambre', 'Chambre', 'Tri saisonnier et dons.');
    const sub = (project_id: number, title: string, minutes: number, position: number, status = 'todo') =>
      ins('tasks', { title, category: 'rangement', project_id, estimate_minutes: minutes, position, status, priority: 3 });
    sub(pCave, 'Trier les cartons du fond (garder / donner / jeter)', 45, 1);
    sub(pCave, 'Apporter les déchets à la déchetterie', 60, 2);
    sub(pCave, 'Monter l’étagère métallique', 90, 3);
    sub(pBureau, 'Vider le tiroir « fourre-tout »', 20, 1, 'done');
    sub(pBureau, 'Classer les papiers 2025 (30 min)', 30, 2);
    sub(pBureau, 'Classer les papiers 2026 (30 min)', 30, 3);
    sub(pBureau, 'Scanner les documents importants', 45, 4);
    sub(pArmoire, 'Trier les vêtements d’été', 40, 1);
    sub(pArmoire, 'Déposer le sac de dons', 30, 2);

    ins('availability', { label: 'Samedi matin', weekday: 6, start_time: '09:00', end_time: '12:00' });
    ins('availability', { label: 'Mercredi soir', weekday: 3, start_time: '19:00', end_time: '20:30' });
    ins('availability', { label: 'Dimanche après-midi', weekday: 0, start_time: '14:00', end_time: '16:00' });

    // ---------------------------------------------------------------- Notifications
    ins('notifications', { title: 'Facture télécom à payer dans 9 jours', body: 'CHF 79.90 – Opérateur Télécom', url: '/documents' });
    ins('notifications', { title: 'Ticket manquant', body: 'Coop Pronto, CHF 47.35', url: '/finances/rapprochement' });
  });

  return user;
}
