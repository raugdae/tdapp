import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { hotp, base32Encode, base32Decode, verifyTotp, totpNow } from '../src/auth/totp.ts';
import { seal, open } from '../src/crypto/secretbox.ts';
import { decodeCbor } from '../src/auth/cbor.ts';
import { verifyRegistration, verifyAssertion } from '../src/auth/webauthn.ts';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../src/auth/password.ts';
import { addMonths, nextOccurrence } from '../src/util/dates.ts';
import { validate } from '../src/resources/validate.ts';

test('HOTP – vecteurs RFC 4226', () => {
  const secret = Buffer.from('12345678901234567890');
  const expected = ['755224', '287082', '359152', '969429', '338314'];
  expected.forEach((code, i) => assert.equal(hotp(secret, i), code));
});

test('TOTP – vecteur RFC 6238 (T=59s) et anti-rejeu', () => {
  const b32 = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(totpNow(b32, 59_000), '287082');
  const step = verifyTotp(b32, '287082', 0, 59_000);
  assert.equal(step, 1);
  assert.equal(verifyTotp(b32, '287082', step!, 59_000), null, 'un code déjà utilisé est refusé');
  assert.equal(verifyTotp(b32, '000000', 0, 59_000), null);
  assert.equal(verifyTotp(b32, 'abc', 0, 59_000), null);
});

test('Base32 aller-retour', () => {
  const b = crypto.randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(b)), b);
});

test('AES-GCM : aller-retour, falsification détectée, AAD lié', () => {
  const key = crypto.randomBytes(32);
  const sealed = seal(key, 'files', Buffer.from('secret'), 'aad1');
  assert.equal(open(key, 'files', sealed, 'aad1').toString(), 'secret');
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1]! ^= 1;
  assert.throws(() => open(key, 'files', tampered, 'aad1'));
  assert.throws(() => open(key, 'files', sealed, 'aad2'));
  assert.throws(() => open(key, 'totp', sealed, 'aad1'), 'sous-clé différente par usage');
});

test('Mot de passe : scrypt + robustesse', async () => {
  const h = await hashPassword('Un-Mot-De-Passe-1');
  assert.ok(await verifyPassword('Un-Mot-De-Passe-1', h));
  assert.ok(!(await verifyPassword('un-mot-de-passe-1', h)));
  assert.ok(checkPasswordStrength('court'));
  assert.equal(checkPasswordStrength('une phrase de passe assez longue'), null);
});

test('Dates : fin de mois et récurrences', () => {
  assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(nextOccurrence('2026-12-15', 'monthly'), '2027-01-15');
  assert.equal(nextOccurrence('2026-12-15', 'weekly'), '2026-12-22');
});

test('Validation : champs inconnus refusés, types contrôlés', () => {
  const shape = { title: { type: 'string', required: true }, due_on: { type: 'date', nullable: true } } as const;
  assert.throws(() => validate(shape, { title: 'x', is_admin: true }, 'create'), /inconnu/);
  assert.throws(() => validate(shape, {}, 'create'), /obligatoire/);
  assert.throws(() => validate(shape, { title: 'x', due_on: '2026-02-30' }, 'create'), /date/);
  assert.deepEqual(validate(shape, { title: ' ok ', due_on: null }, 'create'), { title: 'ok', due_on: null });
});

// ------------------------------------------------------------ WebAuthn
// Encodeur CBOR minimal pour fabriquer des réponses d'authentificateur de test
function cborEnc(v: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Map) {
    return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, val]) => [cborEnc(k), cborEnc(val)])]);
  }
  throw new Error('type non supporté');
}

test('CBOR : décodage', () => {
  const m = decodeCbor(cborEnc(new Map<unknown, unknown>([[1, 2], [-1, 'x'], ['k', Buffer.from([1, 2])]]))) as Map<unknown, unknown>;
  assert.equal(m.get(1), 2);
  assert.equal(m.get(-1), 'x');
  assert.deepEqual(m.get('k'), Buffer.from([1, 2]));
});

test('WebAuthn : enregistrement + assertion ES256, refus origine/compteur', () => {
  const rp = { rpId: 'localhost', origin: 'http://localhost:5173' };
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const rpHash = crypto.createHash('sha256').update(rp.rpId).digest();
  const cose = new Map<unknown, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]);
  const lenBuf = Buffer.alloc(2); lenBuf.writeUInt16BE(credId.length);
  const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), lenBuf, credId, cborEnc(cose)]);
  const challenge = crypto.randomBytes(32).toString('base64url');
  const clientData = (type: string, origin = rp.origin) => Buffer.from(JSON.stringify({ type, challenge, origin })).toString('base64url');

  const reg = verifyRegistration({
    id: credId.toString('base64url'), rawId: credId.toString('base64url'), type: 'public-key',
    response: { clientDataJSON: clientData('webauthn.create'), attestationObject: cborEnc(new Map<unknown, unknown>([['fmt', 'none'], ['authData', authData]])).toString('base64url') },
  }, challenge, rp);
  assert.equal(reg.credentialId, credId.toString('base64url'));

  const counter = Buffer.alloc(4); counter.writeUInt32BE(1);
  const adGet = Buffer.concat([rpHash, Buffer.from([0x05]), counter]);
  const cdj = clientData('webauthn.get');
  const sig = crypto.sign('sha256', Buffer.concat([adGet, crypto.createHash('sha256').update(Buffer.from(cdj, 'base64url')).digest()]), privateKey);
  const assertion = {
    id: reg.credentialId, rawId: reg.credentialId, type: 'public-key',
    response: { clientDataJSON: cdj, authenticatorData: adGet.toString('base64url'), signature: sig.toString('base64url') },
  };
  assert.equal(verifyAssertion(assertion, challenge, rp, { jwk: reg.jwk, alg: reg.alg, signCount: 0 }).signCount, 1);
  assert.throws(() => verifyAssertion(assertion, challenge, rp, { jwk: reg.jwk, alg: reg.alg, signCount: 5 }), /Compteur/);
  assert.throws(() => verifyAssertion(assertion, 'autre-challenge', rp, { jwk: reg.jwk, alg: reg.alg, signCount: 0 }), /Challenge/);
  assert.throws(() => verifyAssertion(assertion, challenge, { ...rp, origin: 'https://evil.example' }, { jwk: reg.jwk, alg: reg.alg, signCount: 0 }), /Origine/);
});
