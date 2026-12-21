/**
 * Analyseur XML minimal et sûr, suffisant pour ISO 20022 (camt.053).
 * - Refuse DOCTYPE / ENTITY (aucune attaque XXE ou « billion laughs » possible)
 * - Gère : éléments, attributs, texte, CDATA, commentaires, instructions de traitement,
 *   entités prédéfinies et références numériques
 * - Les préfixes d'espace de noms sont retirés des noms d'éléments (Document, Ntry, ...)
 */
export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const MAX_DEPTH = 64;

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    switch (e) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) throw new Error('Référence de caractère invalide');
        return String.fromCodePoint(cp);
      }
    }
  });
}

const localName = (n: string) => n.slice(n.indexOf(':') + 1);

export function parseXml(src: string): XmlNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(src)) throw new Error('XML : DOCTYPE/ENTITY interdits');
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i) {
      const t = src.slice(i, textEnd);
      if (t.trim()) stack.at(-1)!.text += decodeEntities(t);
    }
    if (lt < 0) break;
    i = lt;

    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) throw new Error('XML : commentaire non fermé');
      i = end + 3;
    } else if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end < 0) throw new Error('XML : CDATA non fermé');
      stack.at(-1)!.text += src.slice(i + 9, end);
      i = end + 3;
    } else if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end < 0) throw new Error('XML : instruction non fermée');
      i = end + 2;
    } else if (src.startsWith('</', i)) {
      const end = src.indexOf('>', i);
      if (end < 0) throw new Error('XML : balise fermante non terminée');
      const name = localName(src.slice(i + 2, end).trim());
      const top = stack.pop();
      if (!top || top.name !== name || stack.length === 0) throw new Error(`XML : fermeture inattendue </${name}>`);
      i = end + 1;
    } else {
      // Balise ouvrante (les valeurs d'attributs peuvent contenir « > » entre guillemets)
      let j = i + 1;
      let quote = '';
      while (j < n) {
        const ch = src[j];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
        j++;
      }
      if (j >= n) throw new Error('XML : balise non terminée');
      let inner = src.slice(i + 1, j);
      const selfClosing = inner.endsWith('/');
      if (selfClosing) inner = inner.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(inner);
      if (!m) throw new Error('XML : nom de balise manquant');
      const node: XmlNode = { name: localName(m[1]!), attrs: {}, children: [], text: '' };
      for (const a of inner.slice(m[1]!.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
        node.attrs[localName(a[1]!)] = decodeEntities(a[3] ?? a[4] ?? '');
      }
      stack.at(-1)!.children.push(node);
      if (!selfClosing) {
        stack.push(node);
        if (stack.length > MAX_DEPTH) throw new Error('XML : imbrication trop profonde');
      }
      i = j + 1;
    }
  }
  if (stack.length !== 1) throw new Error(`XML : élément <${stack.at(-1)!.name}> non fermé`);
  if (root.children.length !== 1) throw new Error('XML : un seul élément racine attendu');
  return root.children[0]!;
}

// ------------------------------------------------------------------ Navigation
export function child(node: XmlNode | undefined, ...path: string[]): XmlNode | undefined {
  let cur = node;
  for (const p of path) {
    cur = cur?.children.find((c) => c.name === p);
    if (!cur) return undefined;
  }
  return cur;
}

export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}

export function text(node: XmlNode | undefined, ...path: string[]): string | undefined {
  const t = child(node, ...path)?.text.trim();
  return t === undefined || t === '' ? undefined : t;
}
