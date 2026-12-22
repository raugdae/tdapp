import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer, login, ORIGIN, type Client, type TestServer } from './helpers.ts';
import { toCents } from '../src/mcp/tools.ts';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const RESOURCE = `${ORIGIN}/mcp`;

let srv: TestServer;
let c: Client;
before(async () => {
  srv = await startServer();
  c = await login(srv);
});
after(() => srv.close());

const b64url = (b: Buffer) => b.toString('base64url');

async function form(path: string, data: Record<string, string>) {
  const res = await fetch(srv.base + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });
  return { status: res.status, json: (await res.json()) as any, headers: res.headers };
}

async function register(redirect = CALLBACK) {
  const res = await fetch(`${srv.base}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

/** Parcours complet : DCR → authorize → consentement (SPA) → code → jetons. */
async function authorize(clientId: string, opts: { approve?: boolean; verifier?: string } = {}) {
  const verifier = opts.verifier ?? b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, state: 'xyz',
    code_challenge: challenge, code_challenge_method: 'S256', resource: RESOURCE, scope: 'tdapp',
  });
  const a = await fetch(`${srv.base}/oauth/authorize?${q}`, { redirect: 'manual' });
  assert.equal(a.status, 302);
  const loc = new URL(a.headers.get('location')!);
  assert.equal(loc.pathname, '/autoriser');
  const req = loc.searchParams.get('req')!;
  const info = await c.get(`/api/oauth/requests/${req}`);
  assert.equal(info.status, 200);
  assert.equal(info.json.client_name, 'Claude');
  assert.equal(info.json.redirect_host, 'claude.ai');
  assert.equal(info.json.same_ip, true);
  const d = await c.post('/api/oauth/consent', { request: req, approve: opts.approve ?? true });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const back = new URL(d.json.redirect);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), ORIGIN);
  return { code: back.searchParams.get('code'), error: back.searchParams.get('error'), verifier };
}

async function tokensFor(clientId: string) {
  const { code, verifier } = await authorize(clientId);
  const t = await form('/oauth/token', { grant_type: 'authorization_code', code: code!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  return t.json as { access_token: string; refresh_token: string; expires_in: number };
}

let rpcId = 0;
async function mcp(token: string | null, method: string, params?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${srv.base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, ...(params !== undefined ? { params } : {}) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as any) : null, headers: res.headers };
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await mcp(token, 'tools/call', { name, arguments: args });
  assert.equal(r.status, 200);
  const result = r.json.result;
  const data = result.content[0].type === 'text' && !result.isError ? JSON.parse(result.content[0].text) : result.content[0].text;
  return { result, data, isError: !!result.isError };
}

describe('Découverte OAuth', () => {
  test('métadonnées ressource protégée (racine + suffixe /mcp) et serveur d’autorisation', async () => {
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await fetch(srv.base + p);
      assert.equal(r.status, 200);
      const j = (await r.json()) as any;
      assert.equal(j.resource, RESOURCE);
      assert.deepEqual(j.authorization_servers, [ORIGIN]);
    }
    const as = (await (await fetch(`${srv.base}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.equal(as.issuer, ORIGIN);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);
    assert.equal(as.registration_endpoint, `${ORIGIN}/oauth/register`);
  });

  test('/mcp sans jeton → 401 + WWW-Authenticate resource_metadata', async () => {
    const r = await mcp(null, 'initialize', {});
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate')!, /^Bearer resource_metadata="http:\/\/localhost:5173\/\.well-known\/oauth-protected-resource\/mcp"/);
    const bad = await mcp('tdm_' + 'x'.repeat(43), 'ping');
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate')!, /error="invalid_token"/);
    assert.match(await (await fetch(`${srv.base}/.well-known/openid-configuration`)).text(), /<title>/i, 'pas de métadonnées OIDC');
  });
});

describe('Enregistrement et autorisation', () => {
  test('DCR : URI de retour hors liste refusée, Claude et boucle locale acceptés', async () => {
    assert.equal((await register('https://evil.example/cb')).status, 400);
    assert.equal((await register('http://evil.example/cb')).status, 400);
    assert.equal((await register('http://127.0.0.1:33418/callback')).status, 201);
    const ok = await register();
    assert.equal(ok.status, 201);
    assert.match(ok.json.client_id, /^mcp_/);
    assert.equal(ok.json.token_endpoint_auth_method, 'none');
  });

  test('authorize : client inconnu ou redirect_uri différente → pas de redirection (anti open-redirect)', async () => {
    const { json: cl } = await register();
    const base = { response_type: 'code', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' };
    const r1 = await fetch(`${srv.base}/oauth/authorize?${new URLSearchParams({ ...base, client_id: 'mcp_nope', redirect_uri: CALLBACK })}`, { redirect: 'manual' });
    assert.equal(r1.status, 400);
    const r2 = await fetch(`${srv.base}/oauth/authorize?${new URLSearchParams({ ...base, client_id: cl.client_id, redirect_uri: 'https://evil.example/cb' })}`, { redirect: 'manual' });
    assert.equal(r2.status, 400);
    // PKCE absent → erreur renvoyée au client enregistré
    const r3 = await fetch(`${srv.base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: cl.client_id, redirect_uri: CALLBACK, state: 's' })}`, { redirect: 'manual' });
    assert.equal(r3.status, 302);
    const loc = new URL(r3.headers.get('location')!);
    assert.equal(loc.searchParams.get('error'), 'invalid_request');
    assert.equal(loc.searchParams.get('state'), 's');
    // Mauvaise ressource
    const r4 = await fetch(`${srv.base}/oauth/authorize?${new URLSearchParams({ ...base, client_id: cl.client_id, redirect_uri: CALLBACK, resource: 'https://autre.example/mcp' })}`, { redirect: 'manual' });
    assert.equal(new URL(r4.headers.get('location')!).searchParams.get('error'), 'invalid_target');
  });

  test('consentement : session requise, refus → access_denied', async () => {
    const { json: cl } = await register();
    const anon = await fetch(`${srv.base}/api/oauth/consent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tdapp-csrf': '1', origin: ORIGIN }, body: JSON.stringify({ request: 'x', approve: true }) });
    assert.equal(anon.status, 401);
    const r = await authorize(cl.client_id, { approve: false });
    assert.equal(r.error, 'access_denied');
    assert.equal(r.code, null);
  });

  test('échange du code : PKCE vérifié, usage unique, rejeu révoque les jetons', async () => {
    const { json: cl } = await register();
    const { code, verifier } = await authorize(cl.client_id);
    const base = { grant_type: 'authorization_code', code: code!, redirect_uri: CALLBACK, client_id: cl.client_id, resource: RESOURCE };
    const wrong = await form('/oauth/token', { ...base, code_verifier: b64url(crypto.randomBytes(32)) });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error, 'invalid_grant');
    const ok = await form('/oauth/token', { ...base, code_verifier: verifier });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.token_type, 'Bearer');
    assert.match(ok.json.access_token, /^tdm_/);
    assert.equal((await mcp(ok.json.access_token, 'ping')).status, 200);
    const replay = await form('/oauth/token', { ...base, code_verifier: verifier });
    assert.equal(replay.json.error, 'invalid_grant');
    assert.equal((await mcp(ok.json.access_token, 'ping')).status, 401, 'jetons révoqués après rejeu du code');
  });

  test('rafraîchissement : rotation, et réutilisation d’un ancien jeton → révocation de la famille', async () => {
    const { json: cl } = await register();
    const t1 = await tokensFor(cl.client_id);
    const r1 = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: cl.client_id });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.json.refresh_token, t1.refresh_token);
    assert.equal((await mcp(r1.json.access_token, 'ping')).status, 200);
    // Nouvel essai immédiat (réponse perdue) : refusé, mais l'autorisation reste valide
    const retry = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: cl.client_id });
    assert.equal(retry.json.error, 'invalid_grant');
    assert.equal((await mcp(r1.json.access_token, 'ping')).status, 200);
    // Réutilisation tardive : vol probable → révocation de toute la famille
    srv.db.prepare("UPDATE oauth_tokens SET rotated_at = '2020-01-01T00:00:00.000Z' WHERE rotated_at IS NOT NULL AND client_id = ?").run(cl.client_id);
    const reuse = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: cl.client_id });
    assert.equal(reuse.json.error, 'invalid_grant');
    assert.equal((await mcp(r1.json.access_token, 'ping')).status, 401);
    const r2 = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: r1.json.refresh_token, client_id: cl.client_id });
    assert.equal(r2.json.error, 'invalid_grant');
  });

  test('audience : un jeton émis pour une autre ressource est refusé', async () => {
    const { json: cl } = await register();
    const t = await tokensFor(cl.client_id);
    srv.db.prepare("UPDATE oauth_tokens SET resource = 'https://autre.example/mcp' WHERE kind = 'access' AND client_id = ?").run(cl.client_id);
    assert.equal((await mcp(t.access_token, 'ping')).status, 401);
  });

  test('applications connectées : liste et révocation depuis les paramètres', async () => {
    const { json: cl } = await register();
    const t = await tokensFor(cl.client_id);
    const list = await c.get('/api/oauth/clients');
    const row = list.json.find((x: any) => x.client_name === 'Claude' && x.id);
    assert.ok(row);
    const before = list.json.length;
    const mine = srv.db.prepare('SELECT id FROM oauth_clients WHERE client_id = ?').get(cl.client_id) as { id: number };
    assert.equal((await c.del(`/api/oauth/clients/${mine.id}`)).status, 200);
    assert.equal((await mcp(t.access_token, 'ping')).status, 401);
    assert.equal((await c.get('/api/oauth/clients')).json.length, before - 1);
  });
});

describe('Serveur MCP', () => {
  let token: string;
  before(async () => {
    const { json: cl } = await register();
    token = (await tokensFor(cl.client_id)).access_token;
  });

  test('initialize, notifications, ping, GET → 405, version inconnue → 400, origine étrangère → 403', async () => {
    const init = await mcp(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    assert.ok(init.json.result.capabilities.tools);
    assert.match(init.json.result.instructions, /TOUJOURS demander/);
    const unknownV = await mcp(token, 'initialize', { protocolVersion: '2099-01-01' });
    assert.equal(unknownV.json.result.protocolVersion, '2025-11-25');
    const notif = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    assert.equal(notif.status, 202);
    assert.equal((await mcp(token, 'ping')).json.result && true, true);
    const get = await fetch(`${srv.base}/mcp`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } });
    assert.equal(get.status, 405);
    assert.equal((await mcp(token, 'ping', undefined, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
    assert.equal((await mcp(token, 'ping', undefined, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await mcp(token, 'ping', undefined, { origin: 'https://claude.ai' })).status, 200);
    const unk = await mcp(token, 'server/discover');
    assert.equal(unk.json.error.code, -32601);
  });

  test('tools/list : outils annotés, schémas objets', async () => {
    const r = await mcp(token, 'tools/list');
    const tools = r.json.result.tools as any[];
    assert.ok(tools.length >= 15);
    for (const t of tools) {
      assert.match(t.name, /^[a-z_]{1,64}$/);
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
    }
    assert.equal(tools.find((t) => t.name === 'book_transaction').annotations.destructiveHint, true);
    const unknown = await mcp(token, 'tools/call', { name: 'drop_database', arguments: {} });
    assert.equal(unknown.json.error.code, -32602);
  });

  test('montants CHF → centimes', () => {
    assert.equal(toCents(12.5, 'x'), 1250);
    assert.equal(toCents('47,35', 'x'), 4735);
    assert.equal(toCents("1'250.05", 'x'), 125005);
    assert.equal(toCents(0.1 + 0.2, 'x'), 30);
    assert.throws(() => toCents('-3', 'x'));
    assert.throws(() => toCents('abc', 'x'));
  });

  test('vue d’ensemble et données de référence', async () => {
    const o = await tool(token, 'get_overview');
    assert.equal(o.isError, false);
    assert.ok(o.result.structuredContent);
    const ref = await tool(token, 'list_reference_data');
    assert.ok(ref.data.accounts.some((a: any) => a.code === '6100'));
    assert.ok(ref.data.envelopes.some((e: any) => e.name === 'Courses'));
  });

  test('photo de facture : lecture de l’image puis création document + tâche + paiement planifié', async () => {
    const doc = await tool(token, 'save_document', { kind: 'invoice', title: 'Photo à trier' });
    const docId = doc.data.id;
    // PNG 1×1
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64');
    const up = await fetch(`${srv.base}/api/documents/${docId}/file`, { method: 'POST', body: png, headers: { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'image/png' } });
    assert.equal(up.status, 200, await up.text());
    await tool(token, 'save_document', { id: docId, status: 'inbox' });
    const inbox = await tool(token, 'list_documents', {});
    const listed = inbox.data.documents.find((d: any) => d.id === docId);
    assert.equal(listed.has_file, true);
    const view = await tool(token, 'view_document_file', { document_id: docId });
    const img = view.result.content.find((x: any) => x.type === 'image');
    assert.equal(img.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(img.data, 'base64'), png);

    const upd = await tool(token, 'save_document', { id: docId, issuer: 'Électricité Exemple SA', title: 'Facture électricité T4', amount_chf: 184.35, due_on: '2027-01-20', reference: '210000000003139471430009017', status: 'todo' });
    assert.equal(upd.data.amount_chf, 184.35);
    const pp = await tool(token, 'plan_payment', { title: 'Électricité T4', amount_chf: '184.35', due_on: '2027-01-20', envelope: 'logement', document_id: docId });
    assert.equal(pp.isError, true, 'enveloppe inexistante → erreur explicite');
    assert.match(pp.data, /Enveloppe inconnue/);
    const envs = (await tool(token, 'list_reference_data')).data.envelopes;
    const pp2 = await tool(token, 'plan_payment', { title: 'Électricité T4', amount_chf: '184.35', due_on: '2027-01-20', envelope: envs[0].name.toUpperCase(), document_id: docId });
    assert.equal(pp2.isError, false, pp2.data);
    assert.equal(pp2.data.amount_chf, 184.35);
    const task = await tool(token, 'save_task', { title: 'Payer facture électricité', category: 'admin', due_on: '2027-01-20', remind_at: '2027-01-15T09:00:00+01:00', document_id: docId });
    assert.equal(task.isError, false, task.data);
    const tasks = await tool(token, 'list_tasks', { query: 'électricité' });
    assert.equal(tasks.data.total, 1);
  });

  test('rapprochement : ticket → comptabilisation automatique ; joker limité ; questions', async () => {
    const todo = await tool(token, 'list_transactions_to_process', {});
    const coop = todo.data.transactions.find((t: any) => t.counterparty === 'Coop Pronto');
    assert.equal(coop.status, 'needs_receipt');
    assert.equal(coop.amount_chf, -47.35);

    // Ventilation incomplète ou enveloppe inconnue → rien n'est créé (pas de comptabilisation sur supposition)
    const nReceipts = () => (srv.db.prepare('SELECT COUNT(*) n FROM receipts').get() as { n: number }).n;
    const n0 = nReceipts();
    const partial = await tool(token, 'add_receipt', { merchant: 'Coop Pronto', purchased_on: coop.booked_on, total_chf: 47.35, items: [{ label: 'Courses', amount_chf: 40 }] });
    assert.equal(partial.isError, true);
    assert.match(partial.data, /ne correspond pas au total/);
    const badEnv = await tool(token, 'add_receipt', { merchant: 'Coop Pronto', purchased_on: coop.booked_on, total_chf: 47.35, items: [{ label: 'X', amount_chf: 47.35, envelope: 'Inexistante' }] });
    assert.equal(badEnv.isError, true);
    assert.equal(nReceipts(), n0);

    const rec = await tool(token, 'add_receipt', {
      merchant: 'Coop Pronto', purchased_on: coop.booked_on, total_chf: 47.35, payment_method: 'card',
      items: [{ label: 'Courses', amount_chf: 40, envelope: 'Courses' }, { label: 'Ampoules', amount_chf: 7.35 }],
    });
    assert.equal(rec.isError, false, rec.data);
    assert.equal(rec.data.matched_bank_transaction, coop.id);
    const tx = srv.db.prepare('SELECT status, entry_id FROM bank_transactions WHERE id = ?').get(coop.id) as any;
    assert.equal(tx.status, 'matched');
    assert.ok(tx.entry_id);
    const again = await tool(token, 'add_receipt', { merchant: 'Coop Pronto', purchased_on: coop.booked_on, total_chf: 47.35 });
    assert.equal(again.isError, true, 'doublon refusé');
    assert.match(again.data, /identique/);

    // Joker : la démo en a déjà 1 en décembre → 1 de plus, puis refus
    const online = todo.data.transactions.find((t: any) => t.counterparty === 'Boutique en ligne');
    const j1 = await tool(token, 'use_joker', { transaction_id: online.id, note: 'Cadeau imprévu' });
    assert.equal(j1.isError, false, j1.data);
    const twint = todo.data.transactions.find((t: any) => t.counterparty === 'TWINT – Marché');
    const j2 = await tool(token, 'use_joker', { transaction_id: twint.id });
    assert.equal(j2.isError, true);
    assert.match(j2.data, /Quota de jokers/);

    // Comptabilisation après précision
    const booked = await tool(token, 'book_transaction', { transaction_id: twint.id, account_code: '6100', envelope: 'Courses', memo: 'Légumes au marché' });
    assert.equal(booked.isError, false, booked.data);
    const bad = await tool(token, 'book_transaction', { transaction_id: twint.id, account_code: '9999' });
    assert.equal(bad.isError, true);

    const qs = await tool(token, 'list_open_questions', {});
    if (qs.data.total > 0) {
      const ans = await tool(token, 'answer_question', { question_id: qs.data.questions[0].id, answer: 'Réglé' });
      assert.equal(ans.isError, false, ans.data);
    }
  });

  test('accès limité : routes d’authentification inaccessibles, audit sur le canal mcp', async () => {
    const { callApi } = await import('../src/mcp/dispatch.ts');
    const { buildRouter } = await import('../src/app.ts');
    const { loadConfig } = await import('../src/config.ts');
    const caller = { db: srv.db, config: loadConfig(), router: buildRouter(), userId: 1, ip: 'x' };
    await assert.rejects(callApi(caller, 'GET', '/api/auth/tokens'), /non accessible/);
    await assert.rejects(callApi(caller, 'POST', '/api/bank/import'), /non accessible/);
    await assert.rejects(callApi(caller, 'GET', '/api/files/1'), /non accessible/);
    await assert.rejects(callApi(caller, 'DELETE', '/api/journal/1'), /non accessible/);
    await assert.rejects(callApi(caller, 'POST', '/api/documents/1/file'), /non accessible/);
    await assert.rejects(callApi(caller, 'GET', '/api/tasks/../auth/tokens'), /non accessible/);
    const n = srv.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE channel = 'mcp' AND action IN ('create','update','book','joker')").get() as { n: number };
    assert.ok(n.n >= 5, `audit mcp : ${n.n}`);
  });
});

describe('Révocation et plafonds', () => {
  test('changement de mot de passe → accès des applications révoqués', async () => {
    const { json: cl } = await register();
    const t = await tokensFor(cl.client_id);
    assert.equal((await mcp(t.access_token, 'ping')).status, 200);
    const r = await c.post('/api/auth/password', { newPassword: 'Another-Strong-Passphrase-42' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await mcp(t.access_token, 'ping')).status, 401);
    const rf = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: cl.client_id });
    assert.equal(rf.json.error, 'invalid_grant');
  });

  test('enregistrements plafonnés sans évincer les clients récents', async () => {
    let last = 201;
    const ids: string[] = [];
    for (let i = 0; i < 60 && last === 201; i++) {
      const r = await register();
      last = r.status;
      if (r.status === 201) ids.push(r.json.client_id);
    }
    assert.equal(last, 429);
    assert.ok(srv.db.prepare('SELECT 1 FROM oauth_clients WHERE client_id = ?').get(ids[0]!), 'le premier client récent est conservé');
    const long = await register(`http://127.0.0.1:1/${'a'.repeat(400)}`);
    assert.notEqual(long.status, 201);
  });
});

