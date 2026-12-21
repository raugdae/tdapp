/**
 * Décodeur CBOR minimal (RFC 8949) – suffisant pour WebAuthn (attestationObject, clés COSE).
 * Types majeurs 0-5 et 7 (simple/float). Pas de tags, pas de longueurs indéfinies.
 */
export type CborValue = number | bigint | Buffer | string | boolean | null | undefined | CborValue[] | Map<CborValue, CborValue>;

export function decodeCbor(buf: Buffer): CborValue {
  const [value, end] = decodeAt(buf, 0, 0);
  if (end !== buf.length) throw new Error('CBOR: octets excédentaires');
  return value;
}

/** Décode le premier élément et retourne aussi l'offset de fin (données concaténées). */
export function decodeCborFirst(buf: Buffer): [CborValue, number] {
  return decodeAt(buf, 0, 0);
}

function readLength(buf: Buffer, off: number, info: number): [number, number] {
  if (info < 24) return [info, off];
  if (info === 24) return [need(buf, off, 1).readUInt8(off), off + 1];
  if (info === 25) return [need(buf, off, 2).readUInt16BE(off), off + 2];
  if (info === 26) return [need(buf, off, 4).readUInt32BE(off), off + 4];
  if (info === 27) {
    const v = need(buf, off, 8).readBigUInt64BE(off);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR: entier trop grand');
    return [Number(v), off + 8];
  }
  throw new Error('CBOR: longueur indéfinie non supportée');
}

function need(buf: Buffer, off: number, n: number): Buffer {
  if (off + n > buf.length) throw new Error('CBOR: tronqué');
  return buf;
}

function decodeAt(buf: Buffer, off: number, depth: number): [CborValue, number] {
  if (depth > 16) throw new Error('CBOR: imbrication trop profonde');
  need(buf, off, 1);
  const ib = buf[off]!;
  const major = ib >> 5;
  const info = ib & 31;
  off++;
  switch (major) {
    case 0: { const [n, o] = readLength(buf, off, info); return [n, o]; }
    case 1: { const [n, o] = readLength(buf, off, info); return [-1 - n, o]; }
    case 2: {
      const [n, o] = readLength(buf, off, info);
      need(buf, o, n);
      return [Buffer.from(buf.subarray(o, o + n)), o + n];
    }
    case 3: {
      const [n, o] = readLength(buf, off, info);
      need(buf, o, n);
      return [buf.subarray(o, o + n).toString('utf8'), o + n];
    }
    case 4: {
      const [n, o] = readLength(buf, off, info);
      let p = o;
      const arr: CborValue[] = [];
      for (let i = 0; i < n; i++) { const [v, np] = decodeAt(buf, p, depth + 1); arr.push(v); p = np; }
      return [arr, p];
    }
    case 5: {
      const [n, o] = readLength(buf, off, info);
      let p = o;
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < n; i++) {
        const [k, p1] = decodeAt(buf, p, depth + 1);
        const [v, p2] = decodeAt(buf, p1, depth + 1);
        map.set(k, v);
        p = p2;
      }
      return [map, p];
    }
    case 7: {
      if (info === 20) return [false, off];
      if (info === 21) return [true, off];
      if (info === 22) return [null, off];
      if (info === 23) return [undefined, off];
      if (info === 25) return [need(buf, off, 2) && halfToFloat(buf.readUInt16BE(off)), off + 2];
      if (info === 26) return [need(buf, off, 4).readFloatBE(off), off + 4];
      if (info === 27) return [need(buf, off, 8).readDoubleBE(off), off + 8];
      throw new Error('CBOR: valeur simple non supportée');
    }
    default:
      throw new Error(`CBOR: type majeur ${major} non supporté`);
  }
}

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * 2 ** (e - 15) * (1 + f / 1024);
}
