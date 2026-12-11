// SPDX-License-Identifier: GPL-3.0-or-later
//! Share securely: codes, PDFs locked to one person's device, and files
//! sent with a pickup code. Byte for byte the same formats as 3.x
//! (shared/lock.ts and shared/pickup.ts), so a file locked or sent by 3.x
//! opens in 4.0 and the other way round, and the website's download page
//! (website/get/) keeps working.
//!
//! Locked to a device: every copy of InkLeaf has its own key pair, and the
//! public half is its "receive code". To lock a file for someone, a one-off
//! key pair is combined with their public key (X25519), the result becomes
//! an AES-256 key (HKDF-SHA256), and the PDF is sealed with it (AES-256-GCM).
//! Only the device with the matching private key can open it.
//!
//!   "INKLOCK1" | 8-byte fingerprint of the receive code | 32-byte one-off
//!   public key | 12-byte nonce | sealed (2-byte name length, name, PDF) + tag
//!
//! Pickup codes: 24 characters, a 7-character id that says which file and a
//! 17-character secret that never leaves the two devices. The secret gives
//! the AES-256 key and a token for deleting the file from the relay.
//!
//!   "INKSEND1" | 12-byte nonce | AES-256-GCM(2-byte name length, name, file) + tag

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use hkdf::Hkdf;
use lopdf::{dictionary, Document, Object, Stream};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

const LOCK_MAGIC: &[u8; 8] = b"INKLOCK1";
const LOCK_INFO: &[u8] = b"inkleaf-lock v1";
const LOCK_HEADER: usize = 8 + 8 + 32 + 12;
const SEND_MAGIC: &[u8; 8] = b"INKSEND1";
/// Names are cut to this many bytes, as 3.x did.
const MAX_NAME: usize = 1000;

/// The page for a pickup code's QR link: opens the download page in a
/// browser, and InkLeaf reads it too.
pub const PICKUP_PAGE: &str = "https://priyanshdas.github.io/inkleaf/get/";

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|e| format!("This device couldn't make random numbers: {e}"))?;
    Ok(bytes)
}

fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

// --- codes ---------------------------------------------------------------------------------

/// Crockford's base32: no I, L, O or U, so codes are easy to read out and type.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

pub fn base32(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 8 / 5 + 1);
    let (mut value, mut bits) = (0u32, 0u32);
    for &b in bytes {
        value = (value << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            out.push(ALPHABET[((value >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
        // only the bits not yet written matter
        value &= (1 << bits) - 1;
    }
    if bits > 0 {
        out.push(ALPHABET[((value << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn unbase32(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 5 / 8);
    let (mut value, mut bits) = (0u32, 0u32);
    for ch in text.bytes() {
        let v = ALPHABET.iter().position(|&a| a == ch)? as u32;
        value = ((value << 5) | v) & 0xffff;
        bits += 5;
        if bits >= 8 {
            out.push(((value >> (bits - 8)) & 255) as u8);
            bits -= 8;
        }
    }
    Some(out)
}

/// The letters of a typed or pasted code, forgiving the usual mix-ups (O for 0, I or L for 1).
pub fn clean_code(text: &str) -> String {
    let upper = text.to_uppercase();
    let rest = upper.strip_prefix("INKLEAF-TO:").unwrap_or(&upper);
    rest.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| match c {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect()
}

/// "K7QF2-M4TDX-8WNAP-3RJ9C": groups of five.
pub fn group_code(code: &str) -> String {
    code.as_bytes().chunks(5).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

fn is_code_text(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| ALPHABET.contains(&b))
}

/// A new code for "anyone with the code": 20 characters, 100 random bits,
/// far beyond guessing. It becomes the PDF's password.
pub fn new_share_code() -> Result<String, String> {
    Ok(group_code(&base32(&random::<13>()?)[..20]))
}

/// A share code typed with odd spacing or case, the way it was written when
/// locked; None if it isn't one.
pub fn as_share_code(typed: &str) -> Option<String> {
    let clean = clean_code(typed);
    is_code_text(&clean, 20).then(|| group_code(&clean))
}

// --- receive codes and this device's key ---------------------------------------------------

/// A device's key pair. The app keeps the private half sealed with the
/// system's keychain, and gives it back to open files locked for it.
pub struct DeviceKey {
    secret: StaticSecret,
}

impl DeviceKey {
    pub fn generate() -> Result<DeviceKey, String> {
        Ok(DeviceKey { secret: StaticSecret::from(random::<32>()?) })
    }

    /// From the 32-byte private key, or the PKCS#8 form 3.x stored (so its
    /// key can be brought across and old locked files still open).
    pub fn from_bytes(bytes: &[u8]) -> Result<DeviceKey, String> {
        // PKCS#8 for X25519 is a fixed 16-byte preamble, then the key
        const PKCS8: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20];
        let raw: [u8; 32] = match bytes.len() {
            32 => bytes.try_into().map_err(|_| "That key isn't right.")?,
            48 if bytes[..16] == PKCS8 => bytes[16..].try_into().map_err(|_| "That key isn't right.")?,
            _ => return Err("That isn't a receive key InkLeaf can use.".into()),
        };
        Ok(DeviceKey { secret: StaticSecret::from(raw) })
    }

    /// The private half, to be kept sealed by the app.
    pub fn private_bytes(&self) -> [u8; 32] {
        self.secret.to_bytes()
    }

    pub fn public_key(&self) -> [u8; 32] {
        PublicKey::from(&self.secret).to_bytes()
    }

    /// The code others lock files to: the public key and a 2-byte check, 55 characters.
    pub fn receive_code(&self) -> String {
        receive_code_for(&self.public_key())
    }
}

pub fn receive_code_for(public_key: &[u8; 32]) -> String {
    let mut all = public_key.to_vec();
    all.extend_from_slice(&sha256(public_key)[..2]);
    base32(&all)
}

/// The public key in a receive code, or None if it's mistyped or cut short.
pub fn public_key_from(code: &str) -> Option<[u8; 32]> {
    let clean = clean_code(code);
    if clean.len() != 55 {
        return None;
    }
    let bytes = unbase32(&clean)?;
    if bytes.len() < 34 {
        return None;
    }
    let key: [u8; 32] = bytes[..32].try_into().ok()?;
    (sha256(&key)[..2] == bytes[32..34]).then_some(key)
}

/// Whether some text is meant as a receive code (even a mistyped one), not a share code.
pub fn looks_like_receive_code(text: &str) -> bool {
    text.trim().to_lowercase().starts_with("inkleaf-to:") || clean_code(text).len() == 55
}

// --- locking for a device ------------------------------------------------------------------

fn named(name: &str, file: &[u8]) -> Vec<u8> {
    // cut to the limit without splitting a character
    let mut end = name.len().min(MAX_NAME);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    let name = &name.as_bytes()[..end];
    let mut plain = Vec::with_capacity(2 + name.len() + file.len());
    plain.extend_from_slice(&(name.len() as u16).to_be_bytes());
    plain.extend_from_slice(name);
    plain.extend_from_slice(file);
    plain
}

fn unnamed(plain: Vec<u8>) -> Option<(String, Vec<u8>)> {
    let length = u16::from_be_bytes(plain.get(..2)?.try_into().ok()?) as usize;
    let name = String::from_utf8_lossy(plain.get(2..2 + length)?).into_owned();
    Some((name, plain[2 + length..].to_vec()))
}

fn lock_key(shared: &[u8; 32], one_off: &[u8; 32], recipient: &[u8; 32]) -> Result<Aes256Gcm, String> {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(one_off);
    salt[32..].copy_from_slice(recipient);
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared).expand(LOCK_INFO, &mut key).map_err(|_| "Couldn't make the key.")?;
    Ok(Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key)))
}

/// Seals a PDF so only the device with this receive key can open it.
pub fn lock_for(recipient: &[u8; 32], name: &str, pdf: &[u8]) -> Result<Vec<u8>, String> {
    let one_off = StaticSecret::from(random::<32>()?);
    let one_off_public = PublicKey::from(&one_off).to_bytes();
    let shared = one_off.diffie_hellman(&PublicKey::from(*recipient));

    let mut header = Vec::with_capacity(LOCK_HEADER);
    header.extend_from_slice(LOCK_MAGIC);
    header.extend_from_slice(&sha256(recipient)[..8]);
    header.extend_from_slice(&one_off_public);
    header.extend_from_slice(&random::<12>()?);

    let cipher = lock_key(shared.as_bytes(), &one_off_public, recipient)?;
    let sealed = cipher
        .encrypt(Nonce::from_slice(&header[48..]), Payload { msg: &named(name, pdf), aad: &header })
        .map_err(|_| "Couldn't lock the file.")?;
    header.extend_from_slice(&sealed);
    Ok(header)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockedError {
    /// Locked for someone else's device.
    OtherDevice,
    Damaged,
}

/// Opens locked data with this device's key: the file's name and the PDF.
pub fn open_locked(data: &[u8], key: &DeviceKey) -> Result<(String, Vec<u8>), LockedError> {
    if data.len() < LOCK_HEADER + 16 || &data[..8] != LOCK_MAGIC {
        return Err(LockedError::Damaged);
    }
    let header = &data[..LOCK_HEADER];
    let public = key.public_key();
    if header[8..16] != sha256(&public)[..8] {
        return Err(LockedError::OtherDevice);
    }
    let one_off: [u8; 32] = header[16..48].try_into().map_err(|_| LockedError::Damaged)?;
    let shared = key.secret.diffie_hellman(&PublicKey::from(one_off));
    let cipher = lock_key(shared.as_bytes(), &one_off, &public).map_err(|_| LockedError::Damaged)?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&header[48..]), Payload { msg: &data[LOCK_HEADER..], aad: header })
        .map_err(|_| LockedError::Damaged)?;
    unnamed(plain).ok_or(LockedError::Damaged)
}

// --- the locked PDF ------------------------------------------------------------------------

/// The catalog key that holds the locked data, and marks the file as locked.
const MARK: &str = "InkleafLocked";

/// A one-page PDF saying what this is, with the locked data stored inside,
/// so other PDF apps show a helpful page and InkLeaf opens what's inside.
pub fn wrap_locked(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut doc = Document::with_version("1.7");
    // the catalog first, so the mark sits near the start of the file
    let catalog_id = doc.new_object_id();
    let pages_id = doc.new_object_id();
    let (w, h) = (595.28, 841.89);
    let mut ops = String::new();
    let rgb = |r: f64, g: f64, b: f64| format!("{r} {g} {b} rg\n");
    ops += &rgb(0.07, 0.23, 0.18);
    ops += &format!("0 {:.2} {w} 120 re f\n", h - 120.0);
    let mut text = |font: &str, size: f64, x: f64, y: f64, colour: String, line: &str| {
        let escaped = line.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
        ops += &format!("BT\n{colour}/{font} {size} Tf\n{x} {y:.2} Td\n({escaped}) Tj\nET\n");
    };
    let ink = rgb(0.08, 0.13, 0.11);
    text("F2", 22.0, 64.0, h - 74.0, rgb(0.96, 0.95, 0.92), "InkLeaf PDF");
    text("F2", 28.0, 64.0, 620.0, ink.clone(), "This PDF is locked");
    let lines = [
        "It was locked with InkLeaf PDF so that only one person's device can open it.",
        "If it was sent to you, open it in InkLeaf PDF on your phone or computer and it",
        "will open normally. Other PDF apps can only show this page.",
        "",
        "InkLeaf PDF is free and open source: priyanshdas.github.io/inkleaf",
    ];
    for (i, line) in lines.iter().enumerate() {
        let colour = if i == 4 { rgb(0.35, 0.4, 0.37) } else { ink.clone() };
        if !line.is_empty() {
            text("F1", 13.0, 64.0, 570.0 - i as f64 * 22.0, colour, line);
        }
    }
    let font = |name: &str| dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => name.to_string(), "Encoding" => "WinAnsiEncoding" };
    let content = doc.add_object(Stream::new(dictionary! {}, ops.into_bytes()));
    let page = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)],
        "Contents" => content,
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font("Helvetica"), "F2" => font("Helvetica-Bold") } },
    });
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
    // stored as it is: it's already scrambled, so squeezing it would gain nothing
    let locked = doc.add_object(Stream::new(dictionary! {}, data.to_vec()).with_compression(false));
    doc.objects.insert(catalog_id, Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => pages_id, MARK => locked }));
    doc.trailer.set("Root", catalog_id);
    let info = doc.add_object(dictionary! {
        "Title" => Object::string_literal("Locked PDF"),
        "Producer" => Object::string_literal("InkLeaf PDF"),
    });
    doc.trailer.set("Info", info);
    // a plain save, without object streams: the mark must be readable in the raw file
    let mut out = Vec::new();
    crate::pdf::clean_trailer(&mut doc);
    doc.save_to(&mut out).map_err(|e| format!("Couldn't write the PDF: {e}"))?;
    Ok(out)
}

/// Whether a file is a PDF locked to a device. The mark is near the start of
/// the file (or near the end, if another app saved it again), so for big
/// files only those ends are searched.
pub fn is_device_locked(bytes: &[u8]) -> bool {
    let mark = format!("/{MARK}");
    let has = |part: &[u8]| part.windows(mark.len()).any(|w| w == mark.as_bytes());
    const EDGE: usize = 1 << 20;
    if bytes.len() <= EDGE * 4 {
        has(bytes)
    } else {
        has(&bytes[..EDGE]) || has(&bytes[bytes.len() - EDGE..])
    }
}

/// Opens a device-locked PDF with this device's key: the name it was sent
/// with, and the PDF inside.
pub fn open_device_locked(bytes: &[u8], key: &DeviceKey) -> Result<(String, Vec<u8>), LockedError> {
    let doc = Document::load_mem(bytes).map_err(|_| LockedError::Damaged)?;
    let catalog = doc.catalog().map_err(|_| LockedError::Damaged)?;
    let data = match catalog.get(MARK.as_bytes()) {
        Ok(Object::Reference(id)) => doc.get_object(*id).ok().and_then(|o| o.as_stream().ok()).map(|s| s.content.clone()),
        Ok(Object::Stream(s)) => Some(s.content.clone()),
        _ => None,
    };
    open_locked(&data.ok_or(LockedError::Damaged)?, key)
}

// --- pickup codes --------------------------------------------------------------------------

#[derive(Clone)]
pub struct Pickup {
    /// "K7QF2-M4TDX-…": what people type.
    pub code: String,
    /// Which file, for the relay and the Wi-Fi search.
    pub id: String,
    /// A hash of the delete token, part of where the file is stored.
    pub check: String,
    /// Proves to the relay that you may delete it.
    pub delete_token: String,
    key: [u8; 32],
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn derive(id: &str, secret: &str) -> Result<Pickup, String> {
    let salt = format!("inkleaf-send:{id}");
    let hk = Hkdf::<Sha256>::new(Some(salt.as_bytes()), secret.as_bytes());
    let mut key = [0u8; 32];
    let mut token = [0u8; 16];
    hk.expand(b"key", &mut key).map_err(|_| "Couldn't make the key.")?;
    hk.expand(b"delete", &mut token).map_err(|_| "Couldn't make the key.")?;
    Ok(Pickup {
        code: group_code(&format!("{id}{secret}")),
        id: id.to_string(),
        check: hex(&sha256(&token)[..16]),
        delete_token: hex(&token),
        key,
    })
}

pub fn new_pickup() -> Result<Pickup, String> {
    let all = base32(&random::<15>()?);
    derive(&all[..7], &all[7..24])
}

/// Reads a pickup code as typed or pasted, or the link from its QR code.
/// Any Wi-Fi addresses in the link (for a quicker direct transfer) come back too.
pub fn read_pickup(text: &str) -> Option<(Pickup, Vec<String>)> {
    let mut code = text.trim().to_string();
    let mut nearby = Vec::new();
    let lower = code.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        if let Some(hash) = code.find('#') {
            let after = code[hash + 1..].to_string();
            let mut parts = after.split('&');
            code = parts.next().unwrap_or_default().to_string();
            for part in parts {
                if let Some(list) = part.strip_prefix("l=") {
                    nearby = list.split(',').filter(|a| is_address(a)).map(str::to_string).collect();
                }
            }
        }
    }
    let clean = clean_code(&code);
    if !is_code_text(&clean, 24) {
        return None;
    }
    Some((derive(&clean[..7], &clean[7..]).ok()?, nearby))
}

/// "192.168.1.20:52114", as 3.x's QR links carry them.
fn is_address(a: &str) -> bool {
    let Some((ip, port)) = a.split_once(':') else { return false };
    !ip.is_empty() && ip.bytes().all(|b| b.is_ascii_digit() || b == b'.') && !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
}

/// The link in the QR code.
pub fn pickup_link(pickup: &Pickup, nearby: &[String]) -> String {
    let code = pickup.code.replace('-', "");
    if nearby.is_empty() { format!("{PICKUP_PAGE}#{code}") } else { format!("{PICKUP_PAGE}#{code}&l={}", nearby.join(",")) }
}

pub fn seal_for_pickup(pickup: &Pickup, name: &str, file: &[u8]) -> Result<Vec<u8>, String> {
    let nonce = random::<12>()?;
    let aad = format!("INKSEND1{}", pickup.id);
    let sealed = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&pickup.key))
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: &named(name, file), aad: aad.as_bytes() })
        .map_err(|_| "Couldn't seal the file.")?;
    let mut out = Vec::with_capacity(8 + 12 + sealed.len());
    out.extend_from_slice(SEND_MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// The name and file in sealed pickup data, or None if it isn't for this code or is damaged.
pub fn open_pickup(pickup: &Pickup, data: &[u8]) -> Option<(String, Vec<u8>)> {
    if data.len() < 8 + 12 + 16 || &data[..8] != SEND_MAGIC {
        return None;
    }
    let aad = format!("INKSEND1{}", pickup.id);
    let plain = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&pickup.key))
        .decrypt(Nonce::from_slice(&data[8..20]), Payload { msg: &data[20..], aad: aad.as_bytes() })
        .ok()?;
    unnamed(plain)
}
