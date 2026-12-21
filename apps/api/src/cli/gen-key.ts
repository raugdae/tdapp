import crypto from 'node:crypto';

// Génère une clé maître AES-256 pour MASTER_KEY.
console.log(crypto.randomBytes(32).toString('base64'));
