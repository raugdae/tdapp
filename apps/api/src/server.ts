import http from 'node:http';
import { loadConfig } from './config.ts';
import { openDatabase } from './db/index.ts';
import { createApp } from './app.ts';
import { purgeExpiredSessions, userCount } from './auth/service.ts';
import { generateReminders, pushPending } from './notify/reminders.ts';
import { purgeOrphanFiles } from './files/service.ts';
import { purgeOAuth } from './oauth/service.ts';

const config = loadConfig();
const db = openDatabase(config.dbPath);
const server = http.createServer(createApp(db, config));

// Durcissement: délais de lecture pour limiter les connexions lentes
server.requestTimeout = 120_000; // envoi de photos depuis un mobile
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

const purge = setInterval(() => {
  purgeExpiredSessions(db);
  purgeOrphanFiles(db, config);
  purgeOAuth(db);
}, 15 * 60_000);
purge.unref();

// Rappels + envoi push, chaque minute
async function tick() {
  try {
    generateReminders(db, config.tz);
    await pushPending(db, config);
  } catch (e) {
    console.error('[tdapp] rappels:', e);
  }
}
const reminders = setInterval(tick, 60_000);
reminders.unref();
setTimeout(tick, 5_000).unref();

server.listen(config.port, () => {
  console.log(`[tdapp] API en écoute sur :${config.port} (${config.env}) – origine attendue ${config.appOrigin}`);
  if (!config.vapid) console.log('[tdapp] Notifications push désactivées (VAPID_* absents, voir npm run gen:key).');
  if (userCount(db) === 0) {
    console.log('[tdapp] Aucun utilisateur. Créez-le avec: npm run user:create (ou npm run seed pour la démo).');
  }
});

function shutdown(sig: string) {
  console.log(`[tdapp] ${sig} reçu, arrêt...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
