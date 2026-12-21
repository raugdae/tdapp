import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = 'test';
process.env.APP_URL = 'http://localhost:5173';
process.env.DB_PATH = ':memory:';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'tdapp-test-'));
process.env.WEB_DIST = new URL('./fixtures/web', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const { loadConfig, resetConfig } = await import('../src/config.ts');
const { openDatabase } = await import('../src/db/index.ts');
const { createApp } = await import('../src/app.ts');
const { seedDemo } = await import('../src/seed/demo.ts');
const { totpNow } = await import('../src/auth/totp.ts');

export const ORIGIN = 'http://localhost:5173';
export const PASSWORD = 'Correct-Horse-Battery-9';

export interface TestServer {
  base: string;
  db: ReturnType<typeof openDatabase>;
  totpSecret: string;
  recoveryCodes: string[];
  close: () => Promise<void>;
}

export async function startServer(today = '2026-12-21'): Promise<TestServer> {
  resetConfig();
  const config = loadConfig();
  const db = openDatabase(':memory:');
  const { totpSecret, recoveryCodes } = await seedDemo(db, config, today, PASSWORD);
  const server = http.createServer(createApp(db, config));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    db,
    totpSecret,
    recoveryCodes,
    close: () => new Promise((r) => server.close(() => { db.close(); r(); })),
  };
}

/** Client HTTP minimal avec cookie jar. */
export class Client {
  cookie = '';
  base: string;
  constructor(base: string) {
    this.base = base;
  }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { origin: ORIGIN, ...headers };
    if (method !== 'GET') h['x-tdapp-csrf'] ??= '1';
    if (body !== undefined) h['content-type'] = 'application/json';
    if (this.cookie) h.cookie = this.cookie;
    const res = await fetch(this.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [pair] = c.split(';');
      const [name, value] = pair!.split('=');
      this.cookie = value ? `${name}=${value}` : '';
    }
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: unknown, h?: Record<string, string>) { return this.req('POST', p, b ?? {}, h); }
  patch(p: string, b: unknown) { return this.req('PATCH', p, b); }
  del(p: string) { return this.req('DELETE', p); }
}

export { totpNow };

export async function login(srv: TestServer): Promise<Client> {
  const c = new Client(srv.base);
  const r1 = await c.post('/api/auth/login', { username: 'demo', password: PASSWORD });
  if (r1.status !== 200) throw new Error(`login: ${r1.status} ${JSON.stringify(r1.json)}`);
  // code de récupération : évite les collisions de pas TOTP entre tests
  const code = srv.recoveryCodes.pop()!;
  const r2 = await c.post('/api/auth/mfa', { code });
  if (r2.status !== 200) throw new Error(`mfa: ${r2.status} ${JSON.stringify(r2.json)}`);
  return c;
}
