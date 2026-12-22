import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, login, ORIGIN, type Client, type TestServer } from './helpers.ts';
import { planSchedule } from '../src/schedule/planner.ts';
import { zonedToUtc, localParts } from '../src/util/tz.ts';
import { encryptPayload, vapidAuthHeader, generateVapidKeys, isAllowedEndpoint } from '../src/notify/webpush.ts';
import { generateReminders } from '../src/notify/reminders.ts';

let srv: TestServer;
let c: Client;
before(async () => {
  srv = await startServer();
  c = await login(srv);
});
after(() => srv.close());

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2000)]);

async function upload(pathQ: string, body: Buffer, headers: Record<string, string>) {
  const res = await fetch(srv.base + pathQ, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream', ...headers } });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

describe('Pièces jointes chiffrées', () => {
  test('dépôt dans la boîte de réception, relecture identique, chiffré sur disque', async () => {
    const r = await upload('/api/inbox?kind=invoice&title=Facture%20test&filename=photo.jpg', JPEG, { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1' });
    assert.equal(r.status, 201);
    const doc = (await c.get(`/api/documents/${r.json.id}`)).json;
    assert.equal(doc.status, 'inbox');
    assert.ok(doc.file_id);
    const f = await fetch(`${srv.base}/api/files/${doc.file_id}`, { headers: { cookie: c.cookie } });
    assert.equal(f.status, 200);
    assert.equal(f.headers.get('content-type'), 'image/jpeg');
    assert.match(f.headers.get('content-security-policy')!, /sandbox/);
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), JPEG);
    const row = srv.db.prepare('SELECT storage_name FROM files WHERE id = ?').get(doc.file_id) as { storage_name: string };
    const onDisk = fs.readFileSync(path.join(process.env.DATA_DIR!, 'files', row.storage_name.slice(0, 2), row.storage_name));
    assert.equal(onDisk.indexOf(JPEG.subarray(4, 64)), -1, 'le contenu en clair ne doit pas apparaître sur disque');
  });

  test('type réel vérifié (pas de confiance au Content-Type)', async () => {
    const r = await upload('/api/inbox', Buffer.from('<script>alert(1)</script>'.repeat(5)), { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'image/jpeg' });
    assert.equal(r.status, 415);
  });

  test('envoi sans session ni jeton refusé', async () => {
    assert.equal((await upload('/api/inbox', JPEG, { origin: ORIGIN, 'x-tdapp-csrf': '1' })).status, 401);
  });
});

describe('Jeton « upload » (Raccourci iOS)', () => {
  let token = '';
  test('création soumise à ré-authentification', async () => {
    srv.db.prepare('UPDATE sessions SET reauth_at = NULL').run();
    assert.equal((await c.post('/api/auth/tokens', { name: 'iPhone', scope: 'upload' })).status, 403);
    srv.db.prepare('UPDATE sessions SET reauth_at = ?').run(new Date().toISOString());
    const r = await c.post('/api/auth/tokens', { name: 'iPhone', scope: 'upload' });
    assert.equal(r.status, 201);
    token = r.json.token;
    assert.match(token, /^tdp_/);
  });

  test('le jeton permet le dépôt (sans cookie ni en-tête CSRF)…', async () => {
    const r = await upload('/api/inbox?kind=receipt', Buffer.concat([JPEG, Buffer.from('raccourci')]), { authorization: `Bearer ${token}` });
    assert.equal(r.status, 201);
    const a = srv.db.prepare("SELECT channel FROM audit_log WHERE action = 'upload' ORDER BY id DESC LIMIT 1").get() as { channel: string };
    assert.equal(a.channel, 'shortcut');
  });

  test('… et rien d’autre', async () => {
    for (const p of ['/api/tasks', '/api/journal', '/api/files/1', '/api/auth/me']) {
      const r = await fetch(srv.base + p, { headers: { authorization: `Bearer ${token}` } });
      assert.ok(r.status === 403, `${p} → ${r.status}`);
    }
  });

  test('jeton invalide puis révoqué', async () => {
    assert.equal((await upload('/api/inbox', JPEG, { authorization: `Bearer tdp_${'x'.repeat(43)}` })).status, 401);
    const list = (await c.get('/api/auth/tokens')).json;
    assert.equal((await c.del(`/api/auth/tokens/${list[0].id}`)).status, 200);
    assert.equal((await upload('/api/inbox', JPEG, { authorization: `Bearer ${token}` })).status, 401);
  });
});

describe('Planificateur', () => {
  test('fuseau Europe/Zurich (heure d’été / d’hiver)', () => {
    assert.equal(new Date(zonedToUtc('2027-07-01', '09:00', 'Europe/Zurich')).toISOString(), '2027-07-01T07:00:00.000Z');
    assert.equal(new Date(zonedToUtc('2026-12-21', '09:00', 'Europe/Zurich')).toISOString(), '2026-12-21T08:00:00.000Z');
    assert.equal(localParts(Date.parse('2027-03-28T01:30:00Z'), 'Europe/Zurich').time, '03:30');
  });

  test('blocs dans les créneaux, sans chevauchement, ordre des projets respecté', () => {
    const now = Date.parse('2026-12-21T07:00:00Z'); // lundi
    const res = planSchedule(srv.db, { now, tz: 'Europe/Zurich', days: 21 });
    assert.ok(res.blocks.length > 0);
    const windows = srv.db.prepare('SELECT weekday, start_time, end_time FROM availability WHERE weekday IS NOT NULL').all() as { weekday: number; start_time: string; end_time: string }[];
    const sorted = [...res.blocks].sort((a, b) => a.start_at.localeCompare(b.start_at));
    for (let i = 0; i < sorted.length; i++) {
      const b = sorted[i]!;
      const s = localParts(Date.parse(b.start_at), 'Europe/Zurich');
      const e = localParts(Date.parse(b.end_at), 'Europe/Zurich');
      assert.ok(windows.some((w) => w.weekday === s.weekday && w.start_time <= s.time && e.time <= w.end_time), `bloc hors créneau: ${b.title} ${s.date} ${s.time}-${e.time}`);
      if (i > 0) assert.ok(sorted[i - 1]!.end_at <= b.start_at, 'chevauchement');
    }
    // Ordre intra-projet : « Trier les cartons » avant « Déchetterie » avant « Étagère »
    const first = (t: string) => res.blocks.filter((b) => b.title.startsWith(t)).map((b) => b.start_at).sort()[0]!;
    const last = (t: string) => res.blocks.filter((b) => b.title.startsWith(t)).map((b) => b.end_at).sort().at(-1)!;
    assert.ok(last('Trier les cartons') <= first('Apporter les déchets'));
    assert.ok(last('Apporter les déchets') <= first('Monter'));
    // Les tâches terminées ne sont pas planifiées
    assert.ok(!res.blocks.some((b) => b.title.startsWith('Vider le tiroir')));
  });

  test('tâche trop longue → découpée en modules', () => {
    const t = srv.db.prepare("INSERT INTO tasks (title, category, estimate_minutes, priority) VALUES ('Grand tri garage', 'rangement', 300, 1)").run();
    const res = planSchedule(srv.db, { now: Date.parse('2026-12-21T07:00:00Z'), tz: 'Europe/Zurich', days: 21, dryRun: true });
    const parts = res.blocks.filter((b) => b.task_id === Number(t.lastInsertRowid));
    assert.ok(parts.length >= 2, 'découpage attendu (créneau max 3 h)');
    assert.equal(parts.reduce((s, b) => s + (Date.parse(b.end_at) - Date.parse(b.start_at)) / 60_000, 0), 300);
    assert.ok(parts.every((b) => Date.parse(b.end_at) - Date.parse(b.start_at) >= 15 * 60_000));
  });

  test('API : planifier puis lire l’agenda', async () => {
    const r = await c.post('/api/schedule/plan', { days: 14 });
    assert.equal(r.status, 200);
    const agenda = await c.get('/api/schedule');
    assert.equal(agenda.status, 200);
    assert.ok(Array.isArray(agenda.json));
  });
});

describe('Rappels & Web Push', () => {
  test('rappels dédoublonnés', () => {
    srv.db.prepare("UPDATE tasks SET remind_at = '2026-12-01T08:00:00.000Z' WHERE id = 1").run();
    const at = Date.parse('2026-12-21T09:00:00Z'); // 10 h à Zurich
    const n1 = generateReminders(srv.db, 'Europe/Zurich', at);
    assert.ok(n1 >= 2);
    assert.equal(generateReminders(srv.db, 'Europe/Zurich', at), 0, 'pas de doublon');
    const night = generateReminders(srv.db, 'Europe/Zurich', Date.parse('2026-12-22T02:00:00Z'));
    assert.equal(night, 0, 'pas d’échéances la nuit');
  });

  test('filtre des notifications non lues', async () => {
    const all = (await c.get('/api/notifications')).json.total;
    const first = (await c.get('/api/notifications')).json.items[0];
    await c.patch(`/api/notifications/${first.id}`, { read_at: new Date().toISOString() });
    assert.equal((await c.get('/api/notifications?read_at=null')).json.total, all - 1);
  });

  test('chiffrement RFC 8291 déchiffrable côté navigateur', () => {
    // Simule l'abonnement du navigateur
    const ua = crypto.createECDH('prime256v1');
    const uaPub = ua.generateKeys();
    const auth = crypto.randomBytes(16);
    const body = encryptPayload(Buffer.from('{"title":"Bonjour"}'), { endpoint: '', p256dh: uaPub.toString('base64url'), auth: auth.toString('base64url') });
    // Déchiffrement (côté navigateur)
    const salt = body.subarray(0, 16);
    const idlen = body[20]!;
    const asPub = body.subarray(21, 21 + idlen);
    const ct = body.subarray(21 + idlen);
    const shared = ua.computeSecret(asPub);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    assert.equal(plain.subarray(0, -1).toString(), '{"title":"Bonjour"}');
    assert.equal(plain.at(-1), 2);
  });

  test('VAPID : JWT ES256 vérifiable avec la clé publique', () => {
    const keys = { ...generateVapidKeys(), subject: 'mailto:test@example.ch' };
    const h = vapidAuthHeader('https://web.push.apple.com/abc', keys);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    const pub = Buffer.from(m[4]!, 'base64url');
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url')));
    assert.equal(JSON.parse(Buffer.from(m[2]!, 'base64url').toString()).aud, 'https://web.push.apple.com');
  });

  test('SSRF : seuls les services push connus sont acceptés', async () => {
    assert.ok(isAllowedEndpoint('https://web.push.apple.com/QWERTY'));
    assert.ok(!isAllowedEndpoint('https://169.254.169.254/latest'));
    assert.ok(!isAllowedEndpoint('http://web.push.apple.com/x'));
    assert.ok(!isAllowedEndpoint('https://web.push.apple.com.evil.example/x'));
    const r = await c.post('/api/push/subscribe', { endpoint: 'https://localhost:3000/x', keys: { p256dh: 'a', auth: 'b' } });
    assert.equal(r.status, 400);
  });
});

describe('Import de plusieurs factures', () => {
  const pdf = (n: number) => Buffer.from(`%PDF-1.4\n% facture fictive ${n}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`);
  const send = async (body: Buffer, filename: string) => {
    const res = await fetch(`${srv.base}/api/inbox?kind=invoice&filename=${encodeURIComponent(filename)}`, {
      method: 'POST', body, headers: { cookie: c.cookie, origin: ORIGIN, 'x-tdapp-csrf': '1', 'content-type': 'application/pdf' },
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  test('titre tiré du nom de fichier, doublons ignorés', async () => {
    const a = await send(pdf(1), 'Facture_Swisscom_2026-12.pdf');
    assert.equal(a.status, 201);
    assert.equal(a.json.title, 'Facture Swisscom 2026-12');
    const b = await send(pdf(2), 'Assurance  menage.PDF');
    assert.equal(b.json.title, 'Assurance menage');
    const again = await send(pdf(1), 'copie.pdf');
    assert.equal(again.status, 200);
    assert.equal(again.json.duplicate, true);
    assert.equal(again.json.id, a.json.id);
    const n = srv.db.prepare("SELECT COUNT(*) n FROM documents WHERE title LIKE 'Facture Swisscom%'").get() as { n: number };
    assert.equal(n.n, 1);
  });
});
