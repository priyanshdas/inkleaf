// SPDX-License-Identifier: GPL-3.0-or-later
// An XFA form's data on its own: the answers as an XML file, in and out.
//
// Export writes what's filled in now as the XML file Acrobat's Export Data
// makes: the form's data element (say <form1>…</form1>) on its own, or as an
// XDP package with the .xdp ending. Offices that take forms by data, and
// people filling the same form again and again, use these.
//
// Import puts an XML file's data into the form. The data goes into the file
// the way a filled form is saved (core/src/xfa.rs), then the form is opened
// again from it, so pdf.js lays it out with the new answers: rows and
// sections that repeat come out as many times as the data has them.

import { t } from '../shared/i18n';
import { core } from './core';
import type { EditorDoc } from './document';
import { xfaOf } from './xfa';
import { scriptsOf } from './xfa/scripting';

export const XFA_NS = 'http://www.xfa.org/schema/xfa-data/1.0/';
const XDP_NS = 'http://ns.adobe.com/xdp/';

/** The form's packets from file bytes: one XDP document split into its parts when that's how it's kept. */
export async function readPackets(bytes: Uint8Array): Promise<Map<string, string>> {
  const list = await core.xfaPackets(bytes);
  const packets = new Map<string, string>();
  if (list.length === 1 && list[0].name === 'xdp') {
    const xdp = parseXml(list[0].xml);
    for (const el of Array.from(xdp.documentElement.children)) packets.set(el.localName, new XMLSerializer().serializeToString(el));
    return packets;
  }
  for (const p of list) packets.set(p.name, p.xml);
  return packets;
}

/**
 * Real forms aren't always strict XML: a bare "&" in a list of choices
 * ("Humanitarian & Compassionate") is common, and Acrobat takes it. So a
 * second try fixes those, and drops control characters XML doesn't allow.
 */
export function lenientXml(text: string): string {
  return text
    .replace(/&(?!(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z_][\w.-]*);)/g, '&amp;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

/** The usual XFA prefixes, for files that use one without saying what it is. */
const KNOWN_PREFIXES: Record<string, string> = {
  xfa: XFA_NS,
  xdp: XDP_NS,
  xsi: 'http://www.w3.org/2001/XMLSchema-instance',
  xhtml: 'http://www.w3.org/1999/xhtml',
  dd: 'http://ns.adobe.com/data-description/',
};

/** Declares, on the root element, any of those prefixes the text uses but never declares. */
export function declarePrefixes(text: string): string {
  const missing = Object.entries(KNOWN_PREFIXES)
    .filter(([p]) => new RegExp(`[<\\s]${p}:`).test(text) && !text.includes(`xmlns:${p}=`))
    .map(([p, ns]) => ` xmlns:${p}="${ns}"`)
    .join('');
  if (!missing) return text;
  // after the root element's name (past any <?xml …?> and comments before it)
  const root = /<(?![?!])[A-Za-z_][\w.:-]*/.exec(text);
  if (!root) return text;
  const at = root.index + root[0].length;
  return text.slice(0, at) + missing + text.slice(at);
}

function parseXml(text: string): XMLDocument {
  const clean = text.replace(/^\uFEFF/, '').trimStart();
  const failed = (xml: XMLDocument) => xml.getElementsByTagName('parsererror').length > 0;
  let xml = new DOMParser().parseFromString(clean, 'application/xml');
  if (failed(xml)) xml = new DOMParser().parseFromString(declarePrefixes(lenientXml(clean)), 'application/xml');
  if (failed(xml)) throw new Error(t('That file isn’t readable XML.'));
  return xml;
}

const elements = (el: Element) => Array.from(el.children);
const byName = (el: Element | null | undefined, local: string) => (el ? elements(el).find((c) => c.localName === local) ?? null : null);

/** The <xfa:data> element of a datasets packet, or null. */
function dataElement(datasets: XMLDocument): Element | null {
  const root = datasets.documentElement;
  return root.localName === 'data' ? root : byName(root, 'data');
}

/** The root of the answers in a file someone picked: bare data, <xfa:data>, <xfa:datasets> or a whole XDP. */
export function importedRoot(text: string): Element {
  let el: Element | null = parseXml(text).documentElement;
  if (el.localName === 'xdp') el = byName(el, 'datasets');
  if (el?.localName === 'datasets') el = byName(el, 'data');
  if (el?.localName === 'data' && el.namespaceURI === XFA_NS) el = elements(el)[0] ?? null;
  if (!el) throw new Error(t('That file has no form data in it.'));
  return el;
}

/** The answers in the form as filled in now, as the datasets packet the file would be saved with. */
async function currentDatasets(doc: EditorDoc): Promise<XMLDocument | null> {
  const pdf = xfaOf(doc);
  if (!pdf) return null;
  // with the form's scripts running, their engine has the data, scripts' changes included
  const running = await scriptsOf(pdf)?.datasets();
  if (running) return parseXml(running);
  const packets = await readPackets(await pdf.saveDocument());
  const text = packets.get('datasets');
  return text ? parseXml(text) : null;
}

/** The form's data as an XML file: the bare data, or an XDP package when `xdp`. */
export async function exportXfaData(doc: EditorDoc, xdp: boolean): Promise<Uint8Array> {
  const datasets = await currentDatasets(doc);
  const root = datasets && dataElement(datasets) ? elements(dataElement(datasets)!)[0] : null;
  if (!datasets || !root) throw new Error(t('Nothing has been filled in on this form yet.'));
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
  if (xdp) {
    const body = new XMLSerializer().serializeToString(datasets.documentElement);
    return new TextEncoder().encode(`${head}<xdp:xdp xmlns:xdp="${XDP_NS}">${body}</xdp:xdp>\n`);
  }
  // the data root keeps the xfa prefix it may use (xfa:dataNode="dataGroup")
  const copy = root.cloneNode(true) as Element;
  if (!copy.hasAttribute('xmlns:xfa') && new XMLSerializer().serializeToString(copy).includes('xfa:')) {
    copy.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:xfa', XFA_NS);
  }
  return new TextEncoder().encode(`${head}${new XMLSerializer().serializeToString(copy)}\n`);
}

/** The name the form's data starts with (its top subform's), to tell if data is meant for it. */
export async function formDataName(bytes: Uint8Array): Promise<string | null> {
  const packets = await readPackets(bytes);
  const datasets = packets.get('datasets');
  const holder = datasets ? dataElement(parseXml(datasets)) : null;
  const root = holder ? elements(holder)[0] : null;
  if (root) return root.localName;
  const template = packets.get('template');
  if (!template) return null;
  const top = elements(parseXml(template).documentElement).find((el) => el.localName === 'subform');
  return top?.getAttribute('name') ?? null;
}

/**
 * The file bytes with `data` (the root of the answers) as the form's data. The
 * rest of the datasets packet (a data description, say) is kept as it was.
 */
export async function withXfaData(bytes: Uint8Array, data: Element): Promise<Uint8Array> {
  const packets = await readPackets(bytes);
  const old = packets.get('datasets');
  const datasets = old ? parseXml(old) : parseXml(`<xfa:datasets xmlns:xfa="${XFA_NS}"><xfa:data/></xfa:datasets>`);
  let holder = dataElement(datasets);
  if (!holder) {
    holder = datasets.createElementNS(XFA_NS, 'xfa:data');
    datasets.documentElement.prepend(holder);
  }
  holder.replaceChildren(datasets.importNode(data, true));
  return core.xfaSetData(bytes, new XMLSerializer().serializeToString(datasets.documentElement));
}

/**
 * Asks for nothing and changes nothing on screen: returns the form's file
 * with the picked data in it, plus whether the data seems to be for another
 * form (its top element has a different name).
 */
export async function importXfaData(doc: EditorDoc, text: string): Promise<{ bytes: Uint8Array; otherForm: boolean }> {
  const source = doc.sources.get(doc.mainSource);
  if (!source || !xfaOf(doc)) throw new Error(t('This isn’t an XFA form.'));
  const data = importedRoot(text);
  // from the file as it was: a copy laid out for the form's scripts isn't what's saved
  const base = doc.xfaSaveBase ?? source.bytes;
  const expected = await formDataName(base);
  const bytes = await withXfaData(base, data);
  return { bytes, otherForm: !!expected && expected !== data.localName };
}
