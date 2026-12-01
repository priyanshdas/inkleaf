// SPDX-License-Identifier: GPL-3.0-or-later
// A small XML reader and writer for the form engine. The engine runs inside
// the script sandbox, which has no DOMParser, so it reads the form's packets
// itself. It's forgiving the way Acrobat is: a stray "&" is kept as text.

export interface XNode {
  /** Tag name as written, with any prefix ("xfa:data"). */
  tag: string;
  /** Without the prefix ("data"). */
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  /** Text directly inside, joined (for value elements). */
  text: string;
  /** Mixed content, kept as written so rich text survives (inner XML). */
  raw?: string;
  parent?: XNode;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);/g, (whole, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[e] ?? whole;
  });
}

export function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, '&quot;').replace(/\r/g, '&#xD;').replace(/\n/g, '&#xA;');
}

const localName = (tag: string) => tag.slice(tag.indexOf(':') + 1);

/** Elements whose inner XML is kept as written: rich text bodies. */
const KEEP_RAW = new Set(['exData', 'body']);

export function parseXml(src: string): XNode {
  const root: XNode = { tag: '#document', name: '#document', attrs: {}, children: [], text: '' };
  const stack: XNode[] = [root];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i) {
      const top = stack[stack.length - 1];
      top.text += decodeEntities(src.slice(i, textEnd));
    }
    if (lt < 0) break;
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      stack[stack.length - 1].text += src.slice(i + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (src.startsWith('<!', i)) {
      const end = src.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (src[i + 1] === '/') {
      const end = src.indexOf('>', i + 2);
      const tag = src.slice(i + 2, end < 0 ? n : end).trim();
      i = end < 0 ? n : end + 1;
      // close up to the matching element (forgiving with stray closers)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    // an opening tag: read its name and attributes, minding quotes
    let j = i + 1;
    while (j < n && !/[\s/>]/.test(src[j])) j++;
    const tag = src.slice(i + 1, j);
    const attrs: Record<string, string> = {};
    let selfClose = false;
    for (;;) {
      while (j < n && /\s/.test(src[j])) j++;
      if (j >= n) break;
      if (src[j] === '>') { j++; break; }
      if (src[j] === '/' && src[j + 1] === '>') { selfClose = true; j += 2; break; }
      let k = j;
      while (k < n && !/[\s=/>]/.test(src[k])) k++;
      const key = src.slice(j, k);
      j = k;
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] === '=') {
        j++;
        while (j < n && /\s/.test(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") {
          const end = src.indexOf(q, j + 1);
          attrs[key] = decodeEntities(src.slice(j + 1, end < 0 ? n : end));
          j = end < 0 ? n : end + 1;
        } else {
          let e = j;
          while (e < n && !/[\s>]/.test(src[e])) e++;
          attrs[key] = decodeEntities(src.slice(j, e));
          j = e;
        }
      } else if (key) {
        attrs[key] = '';
      } else {
        j++;
      }
    }
    const parent = stack[stack.length - 1];
    const node: XNode = { tag, name: localName(tag), attrs, children: [], text: '', parent };
    parent.children.push(node);
    i = j;
    if (selfClose) continue;
    if (KEEP_RAW.has(node.name)) {
      // rich text: keep the inner XML as it is, and its text for reading
      const close = `</${tag}`;
      const end = findClose(src, i, tag);
      node.raw = src.slice(i, end);
      node.text = decodeEntities(node.raw.replace(/<[^>]*>/g, ''));
      const after = src.indexOf('>', end + close.length - 1);
      i = after < 0 ? n : after + 1;
      continue;
    }
    stack.push(node);
  }
  return root;
}

/** Where the element named `tag` that's open at `from` closes, counting nested ones. */
function findClose(src: string, from: number, tag: string): number {
  let depth = 1;
  let i = from;
  const open = new RegExp(`<${tag.replace(/[.:]/g, '\\$&')}(?=[\\s/>])|</${tag.replace(/[.:]/g, '\\$&')}\\s*>`, 'g');
  open.lastIndex = i;
  for (let m = open.exec(src); m; m = open.exec(src)) {
    if (m[0][1] === '/') {
      depth--;
      if (depth === 0) return m.index;
    } else {
      const gt = src.indexOf('>', m.index);
      if (src[gt - 1] !== '/') depth++;
    }
    i = m.index + 1;
  }
  return src.length;
}

/** The first element child (skipping the document node's wrappers). */
export function rootElement(doc: XNode): XNode | undefined {
  return doc.children[0];
}

export function child(node: XNode | undefined, name: string): XNode | undefined {
  return node?.children.find((c) => c.name === name);
}

export function serialize(node: XNode, out: string[] = []): string[] {
  out.push('<', node.tag);
  for (const [k, v] of Object.entries(node.attrs)) out.push(' ', k, '="', escapeAttr(v), '"');
  if (node.raw !== undefined) {
    out.push('>', node.raw, '</', node.tag, '>');
    return out;
  }
  if (!node.children.length && !node.text) {
    out.push('/>');
    return out;
  }
  out.push('>');
  if (node.text) out.push(escapeText(node.text));
  for (const c of node.children) serialize(c, out);
  out.push('</', node.tag, '>');
  return out;
}

export function clone(node: XNode, parent?: XNode): XNode {
  const copy: XNode = { tag: node.tag, name: node.name, attrs: { ...node.attrs }, children: [], text: node.text, parent };
  if (node.raw !== undefined) copy.raw = node.raw;
  copy.children = node.children.map((c) => clone(c, copy));
  return copy;
}

export function element(tag: string, attrs: Record<string, string> = {}, parent?: XNode): XNode {
  return { tag, name: localName(tag), attrs, children: [], text: '', parent };
}
