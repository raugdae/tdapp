/**
 * Relevé camt.053.001.08 FICTIF reprenant la structure des exports Raiffeisen
 * (noms, IBAN, montants et références inventés).
 */
export const FIXTURE_IBAN = 'CH5604835012345678009';
export const OTHER_OWN_IBAN = 'CH9300762011623852957'; // IBAN du compte 1020 de la démo

export interface E { amt: string; dir: 'DBIT' | 'CRDT'; date: string; ref: string; code: [string, string, string]; info: string; tx?: string }

const entry = (e: E) => `
      <Ntry>
        <Amt Ccy="CHF">${e.amt}</Amt>
        <CdtDbtInd>${e.dir}</CdtDbtInd>
        <RvslInd>false</RvslInd>
        <Sts><Cd>BOOK</Cd></Sts>
        <BookgDt><Dt>${e.date}</Dt></BookgDt>
        <ValDt><Dt>${e.date}</Dt></ValDt>
        <AcctSvcrRef>${e.ref}</AcctSvcrRef>
        <BkTxCd><Domn><Cd>${e.code[0]}</Cd><Fmly><Cd>${e.code[1]}</Cd><SubFmlyCd>${e.code[2]}</SubFmlyCd></Fmly></Domn><Prtry><Cd>1000</Cd></Prtry></BkTxCd>
        <NtryDtls>${e.tx ?? ''}</NtryDtls>
        <AddtlNtryInf>${e.info}</AddtlNtryInf>
      </Ntry>`;

const txDtls = (amt: string, cdtr: string, iban: string, qrr?: string) => `
          <TxDtls>
            <Refs><EndToEndId>NOTPROVIDED</EndToEndId></Refs>
            <Amt Ccy="CHF">${amt}</Amt><CdtDbtInd>DBIT</CdtDbtInd>
            <RltdPties>
              <Dbtr><Pty><Nm>Titulaire Fictif</Nm></Pty></Dbtr>
              <Cdtr><Pty><Nm>${cdtr}</Nm><PstlAdr><PstCd>1000</PstCd><TwnNm>Lausanne</TwnNm><Ctry>CH</Ctry></PstlAdr></Pty></Cdtr>
              <CdtrAcct><Id><IBAN>${iban}</IBAN></Id></CdtrAcct>
            </RltdPties>
            ${qrr ? `<RmtInf><Strd><CdtrRefInf><Tp><CdOrPrtry><Prtry>QRR</Prtry></CdOrPrtry></Tp><Ref>${qrr}</Ref></CdtrRefInf></Strd></RmtInf>` : '<RmtInf><Ustrd>Facture 2026-12 &amp; frais</Ustrd></RmtInf>'}
          </TxDtls>`;

export const QRR = '210000000003139471430009017';

export const ENTRIES: E[] = [
  { amt: '47.35', dir: 'DBIT', date: '2026-12-02', ref: '90000001', code: ['PMNT', 'CCRD', 'POSD'], info: 'Achat Coop-1234 Lausanne\n01.12.2026, 18:42, No carte Debit Mastercard 5555xxxxxx0000',
    tx: '<TxDtls><Amt Ccy="CHF">47.35</Amt><CdtDbtInd>DBIT</CdtDbtInd></TxDtls>' },
  { amt: '12.5', dir: 'DBIT', date: '2026-12-03', ref: '90000002', code: ['PMNT', 'CCRD', 'POSD'], info: 'Achat TWINT, BOULANGERIE DU COIN\nNo TWINT 90000000' },
  { amt: '79.90', dir: 'DBIT', date: '2026-12-04', ref: '90000003', code: ['PMNT', 'ICDT', 'AUTT'], info: 'E-banking Ordre', tx: txDtls('79.90', 'Opérateur Télécom SA', 'CH4431999123000889012', QRR) },
  { amt: '6200.00', dir: 'CRDT', date: '2026-12-05', ref: '90000004', code: ['PMNT', 'RCDT', 'DMCT'], info: 'Crédit Employeur Fictif SA' },
  { amt: '100', dir: 'DBIT', date: '2026-12-06', ref: '90000005', code: ['PMNT', 'CCRD', 'CWDL'], info: 'Retrait Bancomat Lausanne Gare\n06.12.2026, 10:01, No carte Debit Mastercard 5555xxxxxx0000' },
  { amt: '3', dir: 'DBIT', date: '2026-12-07', ref: '90000006', code: ['ACMT', 'MDOP', 'CHRG'], info: 'Prix de la carte de débit' },
  { amt: '500', dir: 'DBIT', date: '2026-12-08', ref: '90000007', code: ['PMNT', 'ICDT', 'BOOK'], info: 'Transfert vers épargne',
    tx: `<TxDtls><Amt Ccy="CHF">500</Amt><CdtDbtInd>DBIT</CdtDbtInd><RltdPties><Cdtr><Pty><Nm>Titulaire Fictif</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${OTHER_OWN_IBAN}</IBAN></Id></CdtrAcct></RltdPties></TxDtls>` },
  { amt: '150.00', dir: 'DBIT', date: '2026-12-09', ref: '90000008', code: ['PMNT', 'ICDT', 'AUTT'], info: 'E-banking Ordre groupé',
    tx: txDtls('100.00', 'Club Sportif', 'CH0209000000100013997') + txDtls('50.00', 'Garage Exemple', 'CH3908704016075473007') },
  { amt: '23.80', dir: 'DBIT', date: '2026-12-10', ref: '90000009', code: ['PMNT', 'CCRD', 'POSD'], info: 'Achat Migros MM Exemple\n10.12.2026, 09:15, No carte Debit Mastercard 5555xxxxxx0000' },
];

export function camtXml(entries: E[] = ENTRIES, opening = '1000.00', closingOverride?: string, iban = FIXTURE_IBAN): string {
  const toC = (s: string) => Math.round(Number(s) * 100);
  const closing = closingOverride ?? ((toC(opening) + entries.reduce((s, e) => s + (e.dir === 'DBIT' ? -1 : 1) * toC(e.amt), 0)) / 100).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <BkToCstmrStmt>
    <GrpHdr><MsgId>MSG-TEST-01</MsgId><CreDtTm>2026-12-21T10:00:00.000+01:00</CreDtTm></GrpHdr>
    <Stmt>
      <Id>STM-TEST-01</Id>
      <FrToDt><FrDtTm>2026-12-01T00:00:00.000+01:00</FrDtTm><ToDtTm>2026-12-21T23:59:59.999+01:00</ToDtTm></FrToDt>
      <Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>CHF</Ccy><Ownr><Nm>Titulaire Fictif</Nm></Ownr></Acct>
      <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${opening}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-01</Dt></Dt></Bal>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-21</Dt></Dt></Bal>
${entries.map(entry).join('\n')}
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
}
