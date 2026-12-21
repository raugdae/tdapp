import path from 'node:path';

function str(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Variable d'environnement manquante: ${name}`);
  }
  return v;
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} doit être un entier`);
  return n;
}

export interface Config {
  env: 'development' | 'production' | 'test';
  isProd: boolean;
  appUrl: URL;
  appOrigin: string;
  port: number;
  dataDir: string;
  dbPath: string;
  filesDir: string;
  masterKey: Buffer;
  trustProxy: boolean;
  cookieSecure: boolean;
  rpId: string;
  sessionIdleMs: number;
  sessionMaxMs: number;
  currency: string;
  jokersPerMonth: number;
  webDist: string;
  tz: string;
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
}

let cached: Config | undefined;

export function loadConfig(): Config {
  if (cached) return cached;
  const env = (process.env.NODE_ENV ?? 'development') as Config['env'];
  const isProd = env === 'production';
  const appUrl = new URL(str('APP_URL', 'http://localhost:5173'));
  const dataDir = path.resolve(str('DATA_DIR', './data'));

  const keyB64 = process.env.MASTER_KEY ?? '';
  let masterKey: Buffer;
  if (keyB64) {
    masterKey = Buffer.from(keyB64, 'base64');
    if (masterKey.length !== 32) throw new Error('MASTER_KEY doit faire 32 octets (base64). Utilisez: npm run gen:key');
  } else if (isProd) {
    throw new Error('MASTER_KEY est obligatoire en production');
  } else {
    // Dev/test uniquement : clé déterministe NON SECRÈTE.
    masterKey = Buffer.alloc(32, 7);
    if (env !== 'test') console.warn('[config] MASTER_KEY absente: clé de développement utilisée (jamais en prod).');
  }

  cached = {
    env,
    isProd,
    appUrl,
    appOrigin: appUrl.origin,
    port: int('PORT', 3000),
    dataDir,
    dbPath: process.env.DB_PATH ?? path.join(dataDir, 'tdapp.db'),
    filesDir: path.join(dataDir, 'files'),
    masterKey,
    trustProxy: process.env.TRUST_PROXY === 'true',
    cookieSecure: appUrl.protocol === 'https:',
    rpId: process.env.WEBAUTHN_RP_ID || appUrl.hostname,
    sessionIdleMs: int('SESSION_IDLE_HOURS', 168) * 3600_000,
    sessionMaxMs: int('SESSION_MAX_DAYS', 30) * 86400_000,
    currency: str('CURRENCY', 'CHF'),
    jokersPerMonth: int('JOKERS_PER_MONTH', 2),
    tz: process.env.TZ || 'Europe/Zurich',
    vapid: process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
      ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT || `mailto:admin@${appUrl.hostname}` }
      : null,
    webDist: path.resolve(process.env.WEB_DIST ?? path.join(import.meta.dirname, '../../web/dist')),
  };
  return cached;
}

/** Tests uniquement. */
export function resetConfig(): void {
  cached = undefined;
}
