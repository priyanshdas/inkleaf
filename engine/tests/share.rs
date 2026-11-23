// SPDX-License-Identifier: GPL-3.0-or-later
//! Share securely. The files in tests/fixtures/share were made by 3.x's own
//! lock.ts, pickup.ts and secure-share.ts, so these tests prove 4.0 opens
//! what 3.x locked and sent. (The other way round was checked by running
//! 3.x's code on files the engine made.)

mod common;

use common::fixture;
use inkleaf_engine::share::*;

fn vectors() -> serde_json::Value {
    serde_json::from_slice(&fixture("share/vectors.json")).unwrap()
}

fn device_from_3x() -> DeviceKey {
    use base64_decode as b64;
    DeviceKey::from_bytes(&b64(vectors()["devicePkcs8"].as_str().unwrap())).unwrap()
}

/// Plain base64, enough for the test files.
fn base64_decode(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let (mut out, mut value, mut bits) = (Vec::new(), 0u32, 0);
    for c in text.bytes().filter(|&c| c != b'=') {
        value = (value << 6) | ALPHABET.iter().position(|&a| a == c).unwrap() as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((value >> bits) as u8);
        }
    }
    out
}

#[test]
fn codes_are_written_as_3x_writes_them() {
    let v = vectors();
    for pair in v["base32"].as_array().unwrap() {
        assert_eq!(base32(&base64_decode(pair[0].as_str().unwrap())), pair[1].as_str().unwrap());
    }
    assert_eq!(clean_code("inkleaf-to: abco-il12 x"), v["cleaned"].as_str().unwrap());
    assert_eq!(group_code("ABCDEFGHJKMNPQRSTVWX12"), v["grouped"].as_str().unwrap());

    let code = new_share_code().unwrap();
    assert_eq!(code.len(), 23, "{code}");
    assert_eq!(as_share_code(&code.to_lowercase().replace('-', " ")), Some(code.clone()));
    assert_eq!(as_share_code("too short"), None);
    assert_ne!(new_share_code().unwrap(), code, "a new one every time");
}

#[test]
fn this_device_has_the_same_receive_code_as_in_3x() {
    let v = vectors();
    let key = device_from_3x();
    assert_eq!(key.receive_code(), v["receiveCode"].as_str().unwrap(), "3.x's key, brought across, keeps its code");
    let code = v["receiveCode"].as_str().unwrap();
    assert_eq!(public_key_from(code), Some(key.public_key()));
    assert_eq!(public_key_from(&format!("inkleaf-to:{}", group_code(&code.to_lowercase()))), Some(key.public_key()), "typed loosely");
    // one wrong letter is caught by the check
    let mut wrong = code.to_string();
    wrong.replace_range(10..11, if &code[10..11] == "A" { "B" } else { "A" });
    assert_eq!(public_key_from(&wrong), None);
    assert!(looks_like_receive_code(&wrong) && !looks_like_receive_code("K7QF2-M4TDX-8WNAP-3RJ9C"));
    // and a key round-trips through what the app stores
    let fresh = DeviceKey::generate().unwrap();
    assert_eq!(DeviceKey::from_bytes(&fresh.private_bytes()).unwrap().receive_code(), fresh.receive_code());
    assert!(DeviceKey::from_bytes(&[1, 2, 3]).is_err());
}

#[test]
fn files_3x_locked_open_here() {
    let key = device_from_3x();
    let (name, pdf) = open_locked(&fixture("share/locked-by-3x.bin"), &key).unwrap();
    assert_eq!(name, "Menu – carta dei vini.pdf");
    assert_eq!(pdf, fixture("sample.pdf"));

    // and the same in its wrapper PDF, which 3.x saved
    let wrapped = fixture("share/locked-by-3x.pdf");
    assert!(is_device_locked(&wrapped));
    assert_eq!(open_device_locked(&wrapped, &key).unwrap().1, fixture("sample.pdf"));
    assert!(!is_device_locked(&fixture("sample.pdf")));

    // someone else's device is told so; a damaged file is told so
    let other = DeviceKey::generate().unwrap();
    assert_eq!(open_locked(&fixture("share/locked-by-3x.bin"), &other).unwrap_err(), LockedError::OtherDevice);
    let mut damaged = fixture("share/locked-by-3x.bin");
    let last = damaged.len() - 1;
    damaged[last] ^= 1;
    assert_eq!(open_locked(&damaged, &key).unwrap_err(), LockedError::Damaged);
}

#[test]
fn locking_here_opens_here() {
    let key = DeviceKey::generate().unwrap();
    let recipient = public_key_from(&key.receive_code()).unwrap();
    let locked = lock_for(&recipient, "Ricevuta.pdf", b"%PDF-1.7 tiny").unwrap();
    assert_ne!(lock_for(&recipient, "Ricevuta.pdf", b"%PDF-1.7 tiny").unwrap(), locked, "a fresh one-off key each time");
    let wrapped = wrap_locked(&locked).unwrap();
    assert!(is_device_locked(&wrapped));
    assert_eq!(open_device_locked(&wrapped, &key).unwrap(), ("Ricevuta.pdf".to_string(), b"%PDF-1.7 tiny".to_vec()));

    // the wrapper is a real PDF that other apps show as a page explaining it
    let p = common::pdfium().open(wrapped.into(), None).unwrap();
    assert_eq!(p.page_count(), 1);
    assert!(p.text(0).unwrap().text().contains("This PDF is locked"));
}

#[test]
fn pickups_3x_sent_open_here() {
    let v = vectors();
    let (pickup, nearby) = read_pickup(v["pickupLink"].as_str().unwrap()).unwrap();
    assert_eq!(nearby, ["192.168.1.20:52114"]);
    assert_eq!(pickup.code, v["pickupCode"].as_str().unwrap());
    assert_eq!(pickup.id, v["pickupId"].as_str().unwrap());
    assert_eq!(pickup.check, v["pickupCheck"].as_str().unwrap(), "the relay finds it at the same place");
    assert_eq!(pickup.delete_token, v["pickupDeleteToken"].as_str().unwrap());
    assert_eq!(pickup_link(&pickup, &nearby), v["pickupLink"].as_str().unwrap());

    let (name, file) = open_pickup(&pickup, &fixture("share/pickup-by-3x.bin")).unwrap();
    assert_eq!((name.as_str(), file), ("Ricevuta.pdf", fixture("sample.pdf")));

    // the code typed by hand works too; another code doesn't open it
    let typed = v["pickupCode"].as_str().unwrap().to_lowercase().replace('-', " ");
    assert!(open_pickup(&read_pickup(&typed).unwrap().0, &fixture("share/pickup-by-3x.bin")).is_some());
    assert!(open_pickup(&new_pickup().unwrap(), &fixture("share/pickup-by-3x.bin")).is_none());
    assert!(read_pickup("not a code").is_none());
}

#[test]
fn a_pickup_sealed_here_opens_here() {
    let pickup = new_pickup().unwrap();
    assert_eq!(pickup.code.len(), 28, "24 letters in groups of five: {}", pickup.code);
    let sealed = seal_for_pickup(&pickup, "Bill.pdf", b"hello").unwrap();
    let (again, _) = read_pickup(&pickup.code).unwrap();
    assert_eq!(open_pickup(&again, &sealed), Some(("Bill.pdf".into(), b"hello".to_vec())));
}
