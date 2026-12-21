import crypto from 'node:crypto';

/**
 * Chiffrement authentifié AES-256-GCM.
 * Format: version(1) | iv(12) | tag(16) | ciphertext
 * Une sous-clé est dérivée par usage (HKDF) pour ne jamais réutiliser la clé maître telle quelle.
 */
const VERSION = 1;

function subKey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), `tdapp:${purpose}`, 32));
}

export function seal(master: Buffer, purpose: string, plain: Buffer, aad = ''): Buffer {
  const key = subKey(master, purpose);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ct]);
}

export function open(master: Buffer, purpose: string, sealed: Buffer, aad = ''): Buffer {
  if (sealed.length < 29 || sealed[0] !== VERSION) throw new Error('Données chiffrées invalides');
  const key = subKey(master, purpose);
  const iv = sealed.subarray(1, 13);
  const tag = sealed.subarray(13, 29);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]);
}

export function sealString(master: Buffer, purpose: string, plain: string, aad = ''): string {
  return seal(master, purpose, Buffer.from(plain, 'utf8'), aad).toString('base64');
}

export function openString(master: Buffer, purpose: string, sealed: string, aad = ''): string {
  return open(master, purpose, Buffer.from(sealed, 'base64'), aad).toString('utf8');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(data: string | Buffer): Buffer {
  return crypto.createHash('sha256').update(data).digest();
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function safeEqual(a: Buffer | string, b: Buffer | string): boolean {
  const ab = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
