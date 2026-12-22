import { parseXml, child, children, text, type XmlNode } from '../util/xml.ts';
import { sha256Hex } from '../crypto/secretbox.ts';

/**
 * Lecture des relevés ISO 20022 camt.053 (versions 001.04 à 001.10), testé sur l'export Raiffeisen 001.08.
 */

export interface CamtTxDetail {
  amount_cents: number;           // signé (négatif = débit)
  counterparty: string | null;
  counterparty_iban: string | null;
  reference: string | null;       // référence structurée (QRR, SCOR) ou communication libre
  info: string | null;
}

export interface CamtEntry {
  ref: string;                    // AcctSvcrRef (unique par banque) ou empreinte de repli
  booked_on: string;
  value_on: string | null;
  amount_cents: number;           // signé
  status: string;
  reversal: boolean;
  bank_code: string | null;
  info: string | null;            // AddtlNtryInf (libellé banque)
  counterparty: string | null;
  counterparty_iban: string | null;
  reference: string | null;
  payment_method: 'card' | 'twint' | 'transfer' | 'direct_debit' | 'cash' | 'fee' | 'other';
  purchased_at: string | null;    // 'YYYY-MM-DD HH:MM' (achats carte)
  details: CamtTxDetail[];
}

export interface CamtStatement {
  id: string | null;
  iban: string | null;
  currency: string;
  owner: string | null;
  period_from: string | null;
  period_to: string | null;
  opening: { cents: number; on: string } | null;
  closing: { cents: number; on: string } | null;
  entries: CamtEntry[];
}

export interface CamtDocument {
  format: string;
  message_id: string | null;
  statements: CamtStatement[];
}

/** '19.5' → 1950 sans passer par les flottants. */
export function toCents(s: string | undefined): number {
  if (!s || !/^\d+(\.\d{1,5})?$/.test(s.trim())) throw new Error(`Montant invalide : ${s}`);
  const [int, frac = ''] = s.trim().split('.');
  const f = (frac + '00').slice(0, 2);
  const rest = frac.slice(2);
  let cents = Number(int) * 100 + Number(f);
  if (rest && Number(rest[0]) >= 5) cents += 1; // arrondi commercial
  return cents;
}

function dateOf(node: XmlNode | undefined): string | null {
  const d = text(node, 'Dt') ?? text(node, 'DtTm');
  return d ? d.slice(0, 10) : null;
}

function signed(node: XmlNode | undefined): number {
  const cents = toCents(text(node, 'Amt'));
  return text(node, 'CdtDbtInd') === 'DBIT' ? -cents : cents;
}

function partyName(p: XmlNode | undefined): string | null {
  // v08+: Cdtr/Pty/Nm ; v04: Cdtr/Nm
  return text(p, 'Pty', 'Nm') ?? text(p, 'Nm') ?? null;
}

function iban(acct: XmlNode | undefined): string | null {
  return text(acct, 'Id', 'IBAN') ?? text(acct, 'Id', 'Othr', 'Id') ?? null;
}

function bankCode(ntry: XmlNode): string | null {
  const d = child(ntry, 'BkTxCd', 'Domn');
  if (!d) return text(ntry, 'BkTxCd', 'Prtry', 'Cd') ?? null;
  return [text(d, 'Cd'), text(d, 'Fmly', 'Cd'), text(d, 'Fmly', 'SubFmlyCd')].filter(Boolean).join('/');
}

function remittance(tx: XmlNode): string | null {
  const rmt = child(tx, 'RmtInf');
  if (!rmt) return null;
  const strd = children(rmt, 'Strd').map((s) => text(s, 'CdtrRefInf', 'Ref')).filter(Boolean);
  if (strd.length) return strd.join(' ');
  const ustrd = children(rmt, 'Ustrd').map((u) => u.text.trim()).filter(Boolean);
  return ustrd.length ? ustrd.join(' ') : null;
}

/** Interprète le libellé banque (formats Raiffeisen) : méthode de paiement, commerçant, date d'achat. */
/** Crédit d'épargne par arrondi (Raiffeisen). */
export const ROUNDUP_RE = /^Crédit issu de l['’]épargne par arrondi/i;

export function interpretInfo(info: string | null, code: string | null, amount: number): Pick<CamtEntry, 'payment_method' | 'purchased_at'> & { counterparty: string | null } {
  const lines = (info ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? '';
  let m: RegExpExecArray | null;
  if (ROUNDUP_RE.test(first)) {
    // « Crédit issu de l'épargne par arrondi » suivi de la ligne de l'achat d'origine
    const parent = interpretInfo(lines.slice(1).join('\n'), null, -1);
    return { payment_method: 'transfer', counterparty: parent.counterparty ? `Arrondi – ${parent.counterparty}` : first, purchased_at: parent.purchased_at };
  }
  if ((m = /^Achat TWINT,\s*(.+)$/i.exec(first))) return { payment_method: 'twint', counterparty: m[1]!, purchased_at: null };
  if ((m = /^Achat\s+(.+)$/i.exec(first))) {
    const when = /(\d{2})\.(\d{2})\.(\d{4}),\s*(\d{2}:\d{2})/.exec(lines[1] ?? '');
    return {
      payment_method: 'card', counterparty: m[1]!,
      purchased_at: when ? `${when[3]}-${when[2]}-${when[1]} ${when[4]}` : null,
    };
  }
  if (/^Retrait/i.test(first)) return { payment_method: 'cash', counterparty: first, purchased_at: null };
  if ((m = /^Crédit\s+(.+)$/i.exec(first))) return { payment_method: 'transfer', counterparty: m[1]!, purchased_at: null };
  if (/^(Prix|Taxe|Frais|Total|Cotisation)\b/i.test(first) || code?.startsWith('ACMT') || code?.startsWith('LDAS')) {
    return { payment_method: 'fee', counterparty: first || null, purchased_at: null };
  }
  if (/^(Débit|LSV|Recouvrement)/i.test(first) || code?.includes('/DD') || code?.includes('/PMDD')) {
    return { payment_method: 'direct_debit', counterparty: first.replace(/^Débit\s+/i, '') || null, purchased_at: null };
  }
  if (code?.includes('CCRD')) return { payment_method: 'card', counterparty: first || null, purchased_at: null };
  return { payment_method: amount !== 0 && (code?.includes('ICDT') || code?.includes('RCDT')) ? 'transfer' : 'other', counterparty: first || null, purchased_at: null };
}

function parseEntry(ntry: XmlNode): CamtEntry {
  const amount = signed(ntry);
  const booked = dateOf(child(ntry, 'BookgDt'));
  if (!booked) throw new Error('Mouvement sans date de comptabilisation');
  const status = text(ntry, 'Sts', 'Cd') ?? text(ntry, 'Sts') ?? 'BOOK';
  const info = child(ntry, 'AddtlNtryInf')?.text.trim() || null;
  const code = bankCode(ntry);

  const details: CamtTxDetail[] = [];
  for (const dtls of children(ntry, 'NtryDtls')) {
    for (const tx of children(dtls, 'TxDtls')) {
      const amtNode = child(tx, 'Amt') ? tx : child(tx, 'AmtDtls', 'TxAmt');
      let txAmount = amount;
      if (amtNode && text(amtNode, 'Amt')) {
        const c = toCents(text(amtNode, 'Amt'));
        const ind = text(tx, 'CdtDbtInd') ?? (amount < 0 ? 'DBIT' : 'CRDT');
        txAmount = ind === 'DBIT' ? -c : c;
      }
      const debit = txAmount < 0;
      const parties = child(tx, 'RltdPties');
      details.push({
        amount_cents: txAmount,
        counterparty: partyName(child(parties, debit ? 'Cdtr' : 'Dbtr')) ?? partyName(child(parties, debit ? 'UltmtCdtr' : 'UltmtDbtr')),
        counterparty_iban: iban(child(parties, debit ? 'CdtrAcct' : 'DbtrAcct')),
        reference: remittance(tx),
        info: text(tx, 'AddtlTxInf') ?? null,
      });
    }
  }

  const interp = interpretInfo(info, code, amount);
  const single = details.length === 1 ? details[0]! : null;
  const ref = text(ntry, 'AcctSvcrRef') ?? text(ntry, 'NtryRef')
    ?? `h:${sha256Hex(`${booked}|${amount}|${info ?? ''}|${code ?? ''}`).slice(0, 32)}`;

  return {
    ref,
    booked_on: booked,
    value_on: dateOf(child(ntry, 'ValDt')),
    amount_cents: amount,
    status,
    reversal: text(ntry, 'RvslInd') === 'true',
    bank_code: code,
    info,
    counterparty: (single?.counterparty ?? interp.counterparty)?.slice(0, 200) ?? null,
    counterparty_iban: single?.counterparty_iban ?? null,
    reference: single?.reference?.slice(0, 140) ?? null,
    payment_method: interp.payment_method,
    purchased_at: interp.purchased_at,
    details: details.length > 1 ? details : [],
  };
}

function balance(stmt: XmlNode, codes: string[]): { cents: number; on: string } | null {
  for (const b of children(stmt, 'Bal')) {
    const cd = text(b, 'Tp', 'CdOrPrtry', 'Cd');
    if (cd && codes.includes(cd)) {
      const on = dateOf(child(b, 'Dt'));
      if (!on) continue;
      return { cents: signed(b), on };
    }
  }
  return null;
}

export function parseCamt053(xml: string): CamtDocument {
  const doc = parseXml(xml);
  if (doc.name !== 'Document') throw new Error('Racine <Document> attendue');
  const ns = doc.attrs.xmlns ?? '';
  const fm = /camt\.053\.(\d{3}\.\d{2})/.exec(ns);
  if (!fm) throw new Error('Ce fichier n’est pas un relevé camt.053');
  const body = child(doc, 'BkToCstmrStmt');
  if (!body) throw new Error('<BkToCstmrStmt> manquant');
  const statements = children(body, 'Stmt').map((stmt): CamtStatement => ({
    id: text(stmt, 'Id') ?? null,
    iban: text(stmt, 'Acct', 'Id', 'IBAN')?.replace(/\s/g, '') ?? null,
    currency: text(stmt, 'Acct', 'Ccy') ?? 'CHF',
    owner: text(stmt, 'Acct', 'Ownr', 'Nm') ?? null,
    period_from: text(stmt, 'FrToDt', 'FrDtTm')?.slice(0, 10) ?? null,
    period_to: text(stmt, 'FrToDt', 'ToDtTm')?.slice(0, 10) ?? null,
    opening: balance(stmt, ['OPBD', 'PRCD']),
    closing: balance(stmt, ['CLBD']),
    entries: children(stmt, 'Ntry').map(parseEntry),
  }));
  return { format: `camt.053.${fm[1]}`, message_id: text(body, 'GrpHdr', 'MsgId') ?? null, statements };
}

/** Contrepartie normalisée pour les règles (« Denner Satellit 5234 » → « denner satellit »). */
export function normalizeCounterparty(s: string | null | undefined): string | null {
  if (!s) return null;
  const words = s
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !['sa', 'ag', 'gmbh', 'sarl', 'the', 'de', 'du', 'la', 'le'].includes(w));
  return words.length ? words.slice(0, 2).join(' ') : null;
}
