import crypto from 'node:crypto';
import { decodeCbor, decodeCborFirst, type CborValue } from './cbor.ts';
import { sha256, safeEqual } from '../crypto/secretbox.ts';

/**
 * WebAuthn (passkeys) – implémentation serveur minimale, sans dépendance.
 * - attestation 'none' (on ne vérifie pas le fabricant de l'authentificateur)
 * - user verification exigée (biométrie / code de l'appareil) → facteur fort à lui seul
 * - algorithmes: ES256 (-7) et RS256 (-257)
 */

export const ALG_ES256 = -7;
export const ALG_RS256 = -257;

export interface RpInfo {
  rpId: string;
  origin: string;
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

interface ParsedAuthData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId?: Buffer;
  cosePublicKey?: Map<CborValue, CborValue>;
}

export function parseAuthData(ad: Buffer): ParsedAuthData {
  if (ad.length < 37) throw new Error('authenticatorData trop court');
  const rpIdHash = ad.subarray(0, 32);
  const flags = ad[32]!;
  const signCount = ad.readUInt32BE(33);
  const out: ParsedAuthData = { rpIdHash, flags, signCount };
  if (flags & FLAG_AT) {
    let p = 37 + 16; // aaguid
    const credLen = ad.readUInt16BE(p);
    p += 2;
    out.credentialId = Buffer.from(ad.subarray(p, p + credLen));
    p += credLen;
    const [key] = decodeCborFirst(ad.subarray(p));
    if (!(key instanceof Map)) throw new Error('Clé COSE invalide');
    out.cosePublicKey = key;
  }
  return out;
}

/** Convertit une clé publique COSE en JWK utilisable par node:crypto. */
export function coseToJwk(cose: Map<CborValue, CborValue>): { jwk: crypto.JsonWebKey; alg: number } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b64 = (v: CborValue) => {
    if (!Buffer.isBuffer(v)) throw new Error('Clé COSE: champ binaire attendu');
    return v.toString('base64url');
  };
  if (kty === 2 && alg === ALG_ES256) {
    if (cose.get(-1) !== 1) throw new Error('Courbe non supportée (P-256 attendue)');
    return { jwk: { kty: 'EC', crv: 'P-256', x: b64(cose.get(-2)), y: b64(cose.get(-3)) }, alg: ALG_ES256 };
  }
  if (kty === 3 && alg === ALG_RS256) {
    return { jwk: { kty: 'RSA', n: b64(cose.get(-1)), e: b64(cose.get(-2)) }, alg: ALG_RS256 };
  }
  throw new Error('Algorithme de clé non supporté');
}

function checkClientData(clientDataJSON: Buffer, type: string, expectedChallenge: string, rp: RpInfo): void {
  let cd: { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
  try {
    cd = JSON.parse(clientDataJSON.toString('utf8'));
  } catch {
    throw new Error('clientDataJSON invalide');
  }
  if (cd.type !== type) throw new Error('Type de cérémonie inattendu');
  if (!cd.challenge || !safeEqual(cd.challenge, expectedChallenge)) throw new Error('Challenge invalide');
  if (cd.origin !== rp.origin) throw new Error('Origine invalide');
  if (cd.crossOrigin) throw new Error('crossOrigin refusé');
}

function checkAuthData(ad: ParsedAuthData, rp: RpInfo): void {
  if (!safeEqual(ad.rpIdHash, sha256(rp.rpId))) throw new Error('rpIdHash invalide');
  if (!(ad.flags & FLAG_UP)) throw new Error('Présence utilisateur requise');
  if (!(ad.flags & FLAG_UV)) throw new Error('Vérification utilisateur requise');
}

const b64u = (s: unknown, field: string): Buffer => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error(`${field} invalide`);
  return Buffer.from(s, 'base64url');
};

export interface RegistrationResponse {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string };
}

export interface VerifiedRegistration {
  credentialId: string;
  jwk: crypto.JsonWebKey;
  alg: number;
  signCount: number;
}

export function verifyRegistration(body: RegistrationResponse, expectedChallenge: string, rp: RpInfo): VerifiedRegistration {
  if (body?.type !== 'public-key') throw new Error('Type de credential invalide');
  const clientDataJSON = b64u(body.response?.clientDataJSON, 'clientDataJSON');
  checkClientData(clientDataJSON, 'webauthn.create', expectedChallenge, rp);
  const att = decodeCbor(b64u(body.response?.attestationObject, 'attestationObject'));
  if (!(att instanceof Map)) throw new Error('attestationObject invalide');
  const authData = att.get('authData');
  if (!Buffer.isBuffer(authData)) throw new Error('authData manquant');
  const ad = parseAuthData(authData);
  checkAuthData(ad, rp);
  if (!ad.credentialId || !ad.cosePublicKey) throw new Error('Données de credential absentes');
  const credentialId = ad.credentialId.toString('base64url');
  if (credentialId !== body.id) throw new Error('Identifiant de credential incohérent');
  const { jwk, alg } = coseToJwk(ad.cosePublicKey);
  crypto.createPublicKey({ key: jwk, format: 'jwk' }); // valide la clé
  return { credentialId, jwk, alg, signCount: ad.signCount };
}

export interface AssertionResponse {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

export function verifyAssertion(
  body: AssertionResponse,
  expectedChallenge: string,
  rp: RpInfo,
  stored: { jwk: crypto.JsonWebKey; alg: number; signCount: number },
): { signCount: number } {
  if (body?.type !== 'public-key') throw new Error('Type de credential invalide');
  const clientDataJSON = b64u(body.response?.clientDataJSON, 'clientDataJSON');
  checkClientData(clientDataJSON, 'webauthn.get', expectedChallenge, rp);
  const authData = b64u(body.response?.authenticatorData, 'authenticatorData');
  const ad = parseAuthData(authData);
  checkAuthData(ad, rp);
  const signature = b64u(body.response?.signature, 'signature');
  const data = Buffer.concat([authData, sha256(clientDataJSON)]);
  const key = crypto.createPublicKey({ key: stored.jwk, format: 'jwk' });
  const ok =
    stored.alg === ALG_ES256
      ? crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature)
      : crypto.verify('sha256', data, key, signature);
  if (!ok) throw new Error('Signature invalide');
  // Compteur: s'il est utilisé (≠0), il doit augmenter (détection de clonage)
  if ((ad.signCount !== 0 || stored.signCount !== 0) && ad.signCount <= stored.signCount) {
    throw new Error('Compteur de signature incohérent (authentificateur cloné ?)');
  }
  return { signCount: ad.signCount };
}
