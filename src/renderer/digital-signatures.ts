// SPDX-License-Identifier: GPL-3.0-or-later
// Digital signatures: signing a PDF with a certificate, and checking the
// signatures in a PDF signed anywhere.
//
// A digital signature is a CMS (PKCS #7) signature over the file's bytes,
// made with the private key of a certificate that says who you are. Anyone
// can then check two things: that the bytes haven't changed since, and
// whose certificate signed them.
//
// The certificate comes from a .pfx / .p12 file (what Windows, macOS,
// browsers and most certificate sellers export), opened with its password.
// node-forge only unwraps that file; the signing and checking are done by
// pkijs with the system's own WebCrypto, so RSA and elliptic-curve keys both
// work, on the desktop and on phones. The private key is used once, in
// memory, and never written anywhere.
//
// Signatures are made the PAdES way (ETSI.CAdES.detached, with the signing
// certificate's hash among the signed attributes), which Acrobat and EU
// validators accept. The PDF side (the field, the room for the signature,
// what it covers) is the Rust core's: core/src/sign.rs.
//
// Checking never goes online: whether a certificate has been revoked isn't
// checked, and the details say so.

import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { t } from '../shared/i18n';
import type { SignatureInfo } from './core';

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  timeStampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  rsa: '1.2.840.113549.1.1.1',
  ec: '1.2.840.10045.2.1',
  p256: '1.2.840.10045.3.1.7',
  p384: '1.3.132.0.34',
  p521: '1.3.132.0.35',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  email: '1.2.840.113549.1.9.1',
  basicConstraints: '2.5.29.19',
};

const HASHES: Record<string, string> = {
  '1.3.14.3.2.26': 'SHA-1',
  '2.16.840.1.101.3.4.2.1': 'SHA-256',
  '2.16.840.1.101.3.4.2.2': 'SHA-384',
  '2.16.840.1.101.3.4.2.3': 'SHA-512',
};

type Hash = 'SHA-256' | 'SHA-384' | 'SHA-512';

const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

function fromHex(text: string): Uint8Array {
  const out = new Uint8Array(text.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.substr(i * 2, 2), 16);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function digest(hash: string, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(hash, buf(data)));
}

function parseDer<T>(bytes: Uint8Array, make: (schema: asn1js.AsnType) => T): T {
  const parsed = asn1js.fromBER(buf(bytes));
  if (parsed.offset === -1) throw new Error('bad DER');
  return make(parsed.result);
}

// --- who a certificate is ------------------------------------------------------------

/** One part of a certificate's name: the person's name, their organisation… */
function namePart(name: pkijs.RelativeDistinguishedNames, oid: string): string {
  const found = name.typesAndValues.find((tv) => tv.type === oid);
  return found ? String((found.value as { valueBlock?: { value?: unknown } }).valueBlock?.value ?? '') : '';
}

export interface CertificateDetails {
  name: string;
  organization: string;
  email: string;
  issuer: string;
  validFrom: Date;
  validTo: Date;
  /** SHA-256 of the certificate, as hex: how InkLeaf remembers one you trust. */
  fingerprint: string;
}

async function detailsOf(cert: pkijs.Certificate): Promise<CertificateDetails> {
  const der = new Uint8Array(cert.toSchema().toBER(false));
  const issuer = namePart(cert.issuer, OID.commonName) || namePart(cert.issuer, OID.organization);
  return {
    name: namePart(cert.subject, OID.commonName) || namePart(cert.subject, OID.organization) || t('Unnamed certificate'),
    organization: namePart(cert.subject, OID.organization),
    email: namePart(cert.subject, OID.email),
    issuer,
    validFrom: cert.notBefore.value,
    validTo: cert.notAfter.value,
    fingerprint: hex(await digest('SHA-256', der)),
  };
}

function isCa(cert: pkijs.Certificate): boolean {
  const bc = cert.extensions?.find((e) => e.extnID === OID.basicConstraints)?.parsedValue as { cA?: boolean } | undefined;
  return !!bc?.cA;
}

// --- reading a certificate file ------------------------------------------------------

export interface SigningIdentity {
  key: CryptoKey;
  hash: Hash;
  signer: pkijs.Certificate;
  /** The signer's certificate first, then the ones that issued it, as the file had them. */
  chain: pkijs.Certificate[];
  details: CertificateDetails;
}

type ForgeBag = { asn1?: unknown; attributes?: Record<string, string[] | undefined> };

/**
 * The certificate and private key in a .pfx / .p12 file. Old files (3DES,
 * RC2) and new ones (AES) both open. Throws a readable error for a wrong
 * password or a file that isn't one.
 */
export async function readIdentity(file: Uint8Array, password: string): Promise<SigningIdentity> {
  const forge = (await import('node-forge')).default;
  let keys: ForgeBag[] = [];
  let certs: ForgeBag[] = [];
  // forge only unwraps the file: its own RSA and certificate parsers are kept
  // out of it (they don't handle every key, and pkijs and WebCrypto do the
  // rest), so every key and certificate comes back as raw ASN.1
  const pki = forge.pki as unknown as Record<string, unknown>;
  const saved = { key: pki.privateKeyFromAsn1, cert: pki.certificateFromAsn1 };
  pki.privateKeyFromAsn1 = () => { throw new Error('raw'); };
  pki.certificateFromAsn1 = () => { throw new Error('raw'); };
  try {
    let asn1;
    try {
      asn1 = forge.asn1.fromDer(forge.util.binary.raw.encode(file), false);
    } catch {
      throw new Error(t('That file isn’t a certificate file. Choose a .pfx or .p12 file with your certificate and its private key.'));
    }
    let p12;
    try {
      p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (/password|mac|decrypt/i.test(message)) throw new Error(t('That password isn’t right for this certificate file.'));
      throw new Error(t('That file isn’t a certificate file. Choose a .pfx or .p12 file with your certificate and its private key.'));
    }
    const oids = forge.pki.oids;
    const bags = (type: string) => (p12.getBags({ bagType: type })[type] ?? []) as ForgeBag[];
    keys = [...bags(oids.pkcs8ShroudedKeyBag), ...bags(oids.keyBag)];
    certs = bags(oids.certBag);
  } finally {
    pki.privateKeyFromAsn1 = saved.key;
    pki.certificateFromAsn1 = saved.cert;
  }
  const der = (bag: ForgeBag) => {
    const bytes = forge.asn1.toDer(bag.asn1 as never).getBytes();
    return Uint8Array.from(bytes, (c: string) => c.charCodeAt(0));
  };
  const key = keys.find((k) => k.asn1);
  if (!key) throw new Error(t('That certificate file has no private key in it, so it can’t sign. Export it again with its private key.'));
  const parsedCerts = certs.filter((c) => c.asn1).map((c) => ({ bag: c, cert: parseDer(der(c), (s) => new pkijs.Certificate({ schema: s })) }));
  if (!parsedCerts.length) throw new Error(t('That certificate file has no certificate in it.'));

  // the signer: the certificate that goes with the key, else the first that isn't a CA's
  const keyId = key.attributes?.localKeyId?.[0];
  const signer = parsedCerts.find((c) => keyId && c.bag.attributes?.localKeyId?.[0] === keyId)?.cert
    ?? parsedCerts.find((c) => !isCa(c.cert))?.cert
    ?? parsedCerts[0].cert;
  const chain = [signer, ...parsedCerts.map((c) => c.cert).filter((c) => c !== signer)];

  const pkcs8 = der(key);
  const info = parseDer(pkcs8, (s) => new pkijs.PrivateKeyInfo({ schema: s }));
  const algorithm = info.privateKeyAlgorithm.algorithmId;
  let cryptoKey: CryptoKey;
  let hash: Hash = 'SHA-256';
  try {
    if (algorithm === OID.rsa) {
      cryptoKey = await crypto.subtle.importKey('pkcs8', buf(pkcs8), { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['sign']);
    } else if (algorithm === OID.ec) {
      const curveOid = (info.privateKeyAlgorithm.algorithmParams as asn1js.ObjectIdentifier | undefined)?.valueBlock?.toString();
      const curve = curveOid === OID.p384 ? 'P-384' : curveOid === OID.p521 ? 'P-521' : curveOid === OID.p256 ? 'P-256' : null;
      if (!curve) throw new Error('curve');
      hash = curve === 'P-384' ? 'SHA-384' : curve === 'P-521' ? 'SHA-512' : 'SHA-256';
      cryptoKey = await crypto.subtle.importKey('pkcs8', buf(pkcs8), { name: 'ECDSA', namedCurve: curve }, false, ['sign']);
    } else {
      throw new Error('kind');
    }
  } catch {
    throw new Error(t('InkLeaf can’t sign with this kind of key yet. RSA and elliptic-curve (P-256, P-384, P-521) keys work.'));
  }
  return { key: cryptoKey, hash, signer, chain, details: await detailsOf(signer) };
}

// --- signing ---------------------------------------------------------------------

/**
 * The CMS signature over `data` (the bytes the PDF signature covers), DER.
 * Detached: the data itself isn't in it, only its hash.
 */
export async function signData(id: SigningIdentity, data: Uint8Array): Promise<Uint8Array> {
  const signerDer = new Uint8Array(id.signer.toSchema().toBER(false));
  const certHash = await digest('SHA-256', signerDer);
  const messageDigest = await digest(id.hash, data);
  const attributes = [
    new pkijs.Attribute({ type: OID.contentType, values: [new asn1js.ObjectIdentifier({ value: OID.data })] }),
    new pkijs.Attribute({ type: OID.messageDigest, values: [new asn1js.OctetString({ valueHex: buf(messageDigest) })] }),
    // which certificate signed, by its hash (SHA-256, the default, so the algorithm is left out)
    new pkijs.Attribute({
      type: OID.signingCertificateV2,
      values: [new asn1js.Sequence({ value: [new asn1js.Sequence({ value: [new asn1js.Sequence({ value: [new asn1js.OctetString({ valueHex: buf(certHash) })] })] })] })],
    }),
  ];
  const cms = new pkijs.SignedData({
    version: 1,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: OID.data }),
    signerInfos: [new pkijs.SignerInfo({
      version: 1,
      sid: new pkijs.IssuerAndSerialNumber({ issuer: id.signer.issuer, serialNumber: id.signer.serialNumber }),
      signedAttrs: new pkijs.SignedAndUnsignedAttributes({ type: 0, attributes }),
    })],
    certificates: id.chain,
  });
  await cms.sign(id.key, 0, id.hash);
  const content = new pkijs.ContentInfo({ contentType: OID.signedData, content: cms.toSchema(true) });
  return new Uint8Array(content.toSchema().toBER(false));
}

/** The bytes a signature covers, from its /ByteRange. */
export function coveredBytes(file: Uint8Array, range: number[]): Uint8Array {
  const [a, b, c, d] = range;
  return concat([file.subarray(a, a + b), file.subarray(c, c + d)]);
}

/** Writes the CMS signature, as hex, into the room the core left for it. */
export function placeSignature(file: Uint8Array, range: number[], cms: Uint8Array): Uint8Array {
  const start = range[1] + 1;
  const room = range[2] - 1 - start;
  const text = hex(cms);
  if (text.length > room) throw new Error('too big');
  const out = file.slice();
  out.set(new TextEncoder().encode(text), start);
  return out;
}

// --- checking -------------------------------------------------------------------

export type SignatureStatus =
  /** The signed bytes are unchanged and the signature is the certificate's. */
  | 'valid'
  /** Changed since it was signed, or the signature doesn't match. */
  | 'invalid'
  /** InkLeaf couldn't read it (a kind it doesn't know, or damaged). */
  | 'unknown';

export interface SignatureCheck {
  info: SignatureInfo;
  status: SignatureStatus;
  /** A document timestamp rather than a person's signature. */
  timestampOnly: boolean;
  signer: CertificateDetails | null;
  /** When it says it was signed: from a timestamp authority if it has one, else the signer's own clock. */
  signedAt: Date | null;
  /** A timestamp authority vouches for signedAt. */
  timestamped: boolean;
  /** It covers the whole file; otherwise more was added after it (more signatures, filled-in fields…). */
  coversWholeFile: boolean;
  /** The certificate leads to one the system or the person trusts. */
  trusted: boolean;
  /** The certificate wasn't valid when it signed (expired, or not yet valid). */
  certificateOutOfDate: boolean;
  /** Why it's invalid or unknown, for the details. */
  problem?: string;
}

/** Certificates the person has said they trust, by fingerprint. */
const TRUST_KEY = 'inkleaf.trustedSigners';

export function trustedFingerprints(): Set<string> {
  try {
    const list = JSON.parse(localStorage.getItem(TRUST_KEY) ?? '[]') as { fingerprint: string }[];
    return new Set(list.map((x) => x.fingerprint));
  } catch {
    return new Set();
  }
}

export function trustSigner(details: CertificateDetails) {
  try {
    const list = JSON.parse(localStorage.getItem(TRUST_KEY) ?? '[]') as { fingerprint: string; name: string }[];
    if (!list.some((x) => x.fingerprint === details.fingerprint)) list.push({ fingerprint: details.fingerprint, name: details.name });
    localStorage.setItem(TRUST_KEY, JSON.stringify(list));
  } catch {
    // storage refused: it's trusted for now only
  }
}

let roots: Promise<pkijs.Certificate[]> | null = null;

/** The trusted root certificates: the system's list, read once. */
function trustedRoots(source: () => Promise<string[]>): Promise<pkijs.Certificate[]> {
  roots ??= source().then((pems) => pems.flatMap((pem) => {
    const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    try {
      return [parseDer(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)), (s) => new pkijs.Certificate({ schema: s }))];
    } catch {
      return [];
    }
  })).catch(() => []);
  return roots;
}

/** "D:20261202153000+05'30'" as a date. */
export function pdfDate(text: string): Date | null {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?/.exec(text.trim());
  if (!m) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00', sign, oh = '00', om = '00'] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  if (sign === '+' || sign === '-') ms -= (sign === '+' ? 1 : -1) * (+oh * 60 + +om) * 60000;
  return new Date(ms);
}

/** The PDF way of writing a date and time, in local time with its offset. */
export function toPdfDate(at: Date): string {
  const pad = (n: number) => String(Math.abs(n)).padStart(2, '0');
  const offset = -at.getTimezoneOffset();
  const zone = offset === 0 ? 'Z' : `${offset > 0 ? '+' : '-'}${pad(Math.trunc(offset / 60))}'${pad(offset % 60)}'`;
  return `D:${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}${zone}`;
}

function attribute(info: pkijs.SignerInfo, oid: string, unsigned = false): asn1js.AsnType | undefined {
  const list = unsigned ? info.unsignedAttrs : info.signedAttrs;
  return list?.attributes.find((a) => a.type === oid)?.values[0];
}

/** A timestamp token: whether it's genuine for `imprint`, and the time it vouches for. */
async function checkTimestamp(token: pkijs.ContentInfo, data: Uint8Array): Promise<{ ok: boolean; at: Date | null; by: CertificateDetails | null }> {
  try {
    const signed = new pkijs.SignedData({ schema: token.content });
    const eContent = signed.encapContentInfo.eContent;
    if (!eContent || signed.encapContentInfo.eContentType !== OID.tstInfo) return { ok: false, at: null, by: null };
    const tstBytes = new Uint8Array(eContent.getValue());
    const tst = parseDer(tstBytes, (s) => new pkijs.TSTInfo({ schema: s }));
    const hashName = HASHES[tst.messageImprint.hashAlgorithm.algorithmId];
    if (!hashName) return { ok: false, at: null, by: null };
    const expected = await digest(hashName, data);
    const imprint = new Uint8Array(tst.messageImprint.hashedMessage.valueBlock.valueHexView);
    const same = expected.length === imprint.length && expected.every((b, i) => b === imprint[i]);
    const verified = await signed.verify({ signer: 0, data: buf(data), checkChain: false, extendedMode: true }).catch(() => ({ signatureVerified: false }));
    const ok = same && !!(verified as { signatureVerified?: boolean }).signatureVerified;
    const cert = (verified as { signerCertificate?: pkijs.Certificate }).signerCertificate;
    return { ok, at: tst.genTime, by: cert ? await detailsOf(cert) : null };
  } catch {
    return { ok: false, at: null, by: null };
  }
}

/**
 * Checks one signature against the file it's in. `systemRoots` gives the
 * system's trusted root certificates (PEM), asked for only the first time.
 */
export async function checkSignature(file: Uint8Array, info: SignatureInfo, systemRoots: () => Promise<string[]>): Promise<SignatureCheck> {
  const range = info.byteRange;
  const result: SignatureCheck = {
    info,
    status: 'unknown',
    timestampOnly: info.subFilter === 'ETSI.RFC3161' || info.kind === 'DocTimeStamp',
    signer: null,
    signedAt: pdfDate(info.date),
    timestamped: false,
    coversWholeFile: range.length === 4 && range[2] + range[3] === file.length,
    trusted: false,
    certificateOutOfDate: false,
  };
  if (range.length !== 4 || range[0] !== 0 || range[2] + range[3] > file.length || !info.contents) {
    result.problem = t('The signature is damaged: it doesn’t say which part of the file it covers.');
    return result;
  }
  const known = ['adbe.pkcs7.detached', 'ETSI.CAdES.detached', 'ETSI.RFC3161', 'adbe.pkcs7.sha1'];
  if (!known.includes(info.subFilter)) {
    result.problem = t('InkLeaf can’t check this kind of signature ({kind}).', { kind: info.subFilter || '?' });
    return result;
  }
  const data = coveredBytes(file, range);
  let content: pkijs.ContentInfo;
  try {
    content = parseDer(fromHex(info.contents), (s) => new pkijs.ContentInfo({ schema: s }));
  } catch {
    result.status = 'invalid';
    result.problem = t('The signature is damaged and can’t be read.');
    return result;
  }

  if (result.timestampOnly) {
    const stamp = await checkTimestamp(content, data);
    result.status = stamp.ok ? 'valid' : 'invalid';
    result.signedAt = stamp.at;
    result.timestamped = stamp.ok;
    result.signer = stamp.by;
    if (!stamp.ok) result.problem = t('The document was changed after it was timestamped, or the timestamp is damaged.');
  } else {
    let signed: pkijs.SignedData;
    try {
      signed = new pkijs.SignedData({ schema: content.content });
    } catch {
      result.status = 'invalid';
      result.problem = t('The signature is damaged and can’t be read.');
      return result;
    }
    const signerInfo = signed.signerInfos[0];
    let verified = false;
    try {
      // adbe.pkcs7.sha1 signs the SHA-1 hash of the bytes, kept inside the signature
      const verifyData = info.subFilter === 'adbe.pkcs7.sha1' ? undefined : buf(data);
      const r = await signed.verify({ signer: 0, data: verifyData, checkChain: false, extendedMode: true });
      verified = !!r.signatureVerified;
      if (r.signerCertificate) result.signer = await detailsOf(r.signerCertificate);
      if (verified && info.subFilter === 'adbe.pkcs7.sha1') {
        const inside = signed.encapContentInfo.eContent ? new Uint8Array(signed.encapContentInfo.eContent.getValue()) : new Uint8Array();
        const sha1 = await digest('SHA-1', data);
        verified = inside.length === sha1.length && inside.every((b, i) => b === sha1[i]);
      }
    } catch (err) {
      const r = err as { signatureVerified?: boolean; signerCertificate?: pkijs.Certificate };
      verified = false;
      if (r?.signerCertificate) result.signer = await detailsOf(r.signerCertificate);
    }
    result.status = verified ? 'valid' : 'invalid';
    if (!verified) result.problem = t('The document was changed after it was signed, or the signature doesn’t match the certificate.');

    // when: a timestamp authority's word if there is one, then the signer's own
    const own = attribute(signerInfo, OID.signingTime) as { toDate?: () => Date } | undefined;
    if (own?.toDate) result.signedAt = own.toDate();
    const token = attribute(signerInfo, OID.timeStampToken, true);
    if (token) {
      const stamp = await checkTimestamp(new pkijs.ContentInfo({ schema: token }), new Uint8Array(signerInfo.signature.valueBlock.valueHexView));
      if (stamp.ok && stamp.at) {
        result.signedAt = stamp.at;
        result.timestamped = true;
      }
    }

    // who: is the certificate one the system or the person trusts?
    if (result.signer) {
      const at = result.signedAt ?? new Date();
      result.certificateOutOfDate = at < result.signer.validFrom || at > result.signer.validTo;
      const mine = trustedFingerprints();
      const certs = (signed.certificates ?? []).filter((c): c is pkijs.Certificate => c instanceof pkijs.Certificate);
      const prints = await Promise.all(certs.map(async (c) => (await detailsOf(c)).fingerprint));
      const signerAt = prints.indexOf(result.signer.fingerprint);
      if (mine.has(result.signer.fingerprint)) {
        result.trusted = true;
      } else if (signerAt >= 0) {
        try {
          const engine = new pkijs.CertificateChainValidationEngine({
            trustedCerts: [...(await trustedRoots(systemRoots)), ...certs.filter((_, i) => mine.has(prints[i]))],
            // the certificate being checked goes last
            certs: [...certs.filter((_, i) => i !== signerAt), certs[signerAt]],
            checkDate: at,
          });
          result.trusted = !!(await engine.verify()).result;
        } catch {
          result.trusted = false;
        }
      }
    }
  }
  return result;
}

/** A quick look for signatures before reading the file properly: "/ByteRange" somewhere in it. */
export function mayHaveSignatures(file: Uint8Array): boolean {
  const needle = [0x2f, 0x42, 0x79, 0x74, 0x65, 0x52, 0x61, 0x6e, 0x67, 0x65]; // "/ByteRange"
  outer: for (let i = file.indexOf(0x2f); i !== -1 && i <= file.length - needle.length; i = file.indexOf(0x2f, i + 1)) {
    for (let j = 1; j < needle.length; j++) if (file[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}
