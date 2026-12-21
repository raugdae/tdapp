import crypto from 'node:crypto';
import { generateVapidKeys } from '../notify/webpush.ts';

// Génère les secrets à coller dans .env
const vapid = generateVapidKeys();
console.log(`MASTER_KEY=${crypto.randomBytes(32).toString('base64')}`);
console.log(`VAPID_PUBLIC_KEY=${vapid.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${vapid.privateKey}`);
