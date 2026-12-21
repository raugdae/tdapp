import crypto from 'node:crypto';

/**
 * Web Push sans dépendance :
 * - authentification VAPID (RFC 8292) : JWT ES256
 * - chiffrement du message « aes128gcm » (RFC 8188 + RFC 8291)
 * Fonctionne avec Apple (iOS ≥ 16.4, PWA ajoutée à l'écran d'accueil), Google/Chrome, Mozilla, Microsoft.
 */

export interface VapidKeys {
  publicKey: string; // point P-256 non compressé (65 octets), base64url
  privateKey: string; // scalaire d (32 octets), base64url
  subject: string; // mailto:... ou https://...
}

export interface PushSubscription {
  endpoint: string;
  p256dh: string; // base64url
  auth: string; // base64url
}

/** Liste blanche des services push (protection SSRF : on n'envoie jamais de requête vers un hôte arbitraire). */
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function isAllowedEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((r) => r.test(u.hostname));
  } catch {
    return false;
  }
}

export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  return { publicKey: pub.toString('base64url'), privateKey: jwk.d! };
}

function vapidPrivateKey(keys: VapidKeys): crypto.KeyObject {
  const pub = Buffer.from(keys.publicKey, 'base64url');
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY invalide');
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
    format: 'jwk',
  });
}

export function vapidAuthHeader(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: keys.subject,
  })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: vapidPrivateKey(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${sig.toString('base64url')}, k=${keys.publicKey}`;
}

/** Chiffre la charge utile pour un abonné (RFC 8291). */
export function encryptPayload(payload: Buffer, sub: PushSubscription, salt = crypto.randomBytes(16)): Buffer {
  const uaPublic = Buffer.from(sub.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.auth, 'base64url');
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('Clés d’abonnement invalides');
  if (payload.length > 3800) throw new Error('Message push trop long');

  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

export interface PushMessage { title: string; body?: string; url?: string; tag?: string }

/** Envoie un message. Retourne le code HTTP du service push (201 = OK, 404/410 = abonnement expiré). */
export async function sendPush(sub: PushSubscription, msg: PushMessage, keys: VapidKeys): Promise<number> {
  if (!isAllowedEndpoint(sub.endpoint)) throw new Error('Service push non autorisé');
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthHeader(sub.endpoint, keys),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(24 * 3600),
      Urgency: 'normal',
    },
    body: encryptPayload(Buffer.from(JSON.stringify(msg)), sub),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}
