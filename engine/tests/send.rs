// SPDX-License-Identifier: GPL-3.0-or-later
//! Sending pickups: over the same Wi-Fi, and through a relay (a small
//! stand-in here, like 3.x's tests use). The real relay has its own test,
//! run by hand: cargo test --test send -- --ignored

use inkleaf_engine::send::{fetch, forget, set_relay, start_sending, stop_sending, FetchError, Report, SendEvent, Via};
use inkleaf_engine::share::{new_pickup, open_pickup, read_pickup, seal_for_pickup, Pickup};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// A relay that keeps files itself, as a self-hosted one can: the same three calls as the real one.
fn stand_in_relay() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
        let me = base.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (files, me) = (files.clone(), me.clone());
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    let mut length = 0;
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line.trim().is_empty() {
                            break;
                        }
                        if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                            length = v.trim().parse().unwrap();
                        }
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    let mut words = first.split_whitespace();
                    let (method, path) = (words.next().unwrap(), words.next().unwrap().to_string());
                    let json = |v: &serde_json::Value| v.to_string().into_bytes();
                    let (status, reply): (u16, Vec<u8>) = match (method, path.split('?').next().unwrap()) {
                        ("POST", "/api/drop") if path.contains("action=start") => {
                            let ask: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            if ask["size"].as_u64().unwrap() > 1_000_000 {
                                (413, json(&serde_json::json!({ "error": "too-big" })))
                            } else {
                                let key = format!("{}/{}", ask["id"].as_str().unwrap(), ask["check"].as_str().unwrap());
                                (200, json(&serde_json::json!({ "uploadUrl": format!("{me}/files/{key}"), "pathname": key })))
                            }
                        }
                        ("POST", "/api/drop") if path.contains("action=delete") => {
                            let ask: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let id = ask["id"].as_str().unwrap().to_string();
                            let mut files = files.lock().unwrap();
                            let before = files.len();
                            files.retain(|k, _| !k.starts_with(&format!("{id}/")));
                            (200, json(&serde_json::json!({ "deleted": files.len() < before })))
                        }
                        ("GET", "/api/drop") => {
                            let q: HashMap<_, _> = path.split('?').nth(1).unwrap().split('&').filter_map(|p| p.split_once('=')).collect();
                            (200, json(&serde_json::json!({ "url": format!("{me}/files/{}/{}", q["id"], q["check"]) })))
                        }
                        ("PUT", p) if p.starts_with("/files/") => {
                            files.lock().unwrap().insert(p["/files/".len()..].to_string(), body);
                            (200, b"{}".to_vec())
                        }
                        ("GET", p) if p.starts_with("/files/") => match files.lock().unwrap().get(&p["/files/".len()..]) {
                            Some(f) => (200, f.clone()),
                            None => (404, Vec::new()),
                        },
                        _ => (404, Vec::new()),
                    };
                    let mut out = stream;
                    let _ = write!(out, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", reply.len());
                    let _ = out.write_all(&reply);
                });
            }
        });
        base
    })
}

/// Collects what happens to each file sent.
fn recorder() -> (Report, Arc<Mutex<Vec<SendEvent>>>) {
    let events: Arc<Mutex<Vec<SendEvent>>> = Arc::default();
    let seen = events.clone();
    (Arc::new(move |_: &str, e: SendEvent| seen.lock().unwrap().push(e)), events)
}

fn wait_for(events: &Mutex<Vec<SendEvent>>, done: impl Fn(&SendEvent) -> bool) -> Vec<SendEvent> {
    let until = Instant::now() + Duration::from_secs(20);
    while Instant::now() < until {
        let now = events.lock().unwrap().clone();
        if now.iter().any(&done) {
            return now;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("timed out: {:?}", events.lock().unwrap());
}

fn sealed(pickup: &Pickup, size: usize) -> (Vec<u8>, Vec<u8>) {
    let file: Vec<u8> = (0..size).map(|i| (i * 7 % 251) as u8).collect();
    (seal_for_pickup(pickup, "Menu.pdf", &file).unwrap(), file)
}

#[test]
fn over_the_same_wifi_and_through_the_relay() {
    set_relay(Some(stand_in_relay()));
    let pickup = new_pickup().unwrap();
    let (data, file) = sealed(&pickup, 300_000);
    let (report, events) = recorder();
    let nearby = start_sending(&pickup, data.clone(), report);

    // the relay gets it, step by step
    let told = wait_for(&events, |e| *e == SendEvent::Uploaded);
    assert!(told.iter().any(|e| matches!(e, SendEvent::Uploading(p) if *p > 0 && *p < 100)), "{told:?}");

    // on the same Wi-Fi it comes straight from this device, by the QR code's addresses...
    let (receiver, from_link) = read_pickup(&inkleaf_engine::share::pickup_link(&pickup, &nearby)).unwrap();
    if !from_link.is_empty() {
        let (got, via) = fetch(&receiver, &from_link).unwrap();
        assert_eq!((got, via), (data.clone(), Via::Wifi));
        wait_for(&events, |e| *e == SendEvent::Taken);
    }
    // ...or by asking around, with only the typed code
    let (got, via) = fetch(&read_pickup(&pickup.code).unwrap().0, &[]).unwrap();
    assert_eq!(via, Via::Wifi, "found by the broadcast");
    assert_eq!(open_pickup(&receiver, &got).unwrap().1, file);

    // once this device stops offering it, it comes from the relay
    stop_sending(&pickup.id);
    let (got, via) = fetch(&receiver, &[]).unwrap();
    assert_eq!((got, via), (data, Via::Internet));

    // and once it's opened and forgotten, it's gone
    forget(&receiver);
    assert_eq!(fetch(&receiver, &[]).unwrap_err(), FetchError::Gone);
}

#[test]
fn a_file_too_big_for_the_relay_still_goes_over_wifi() {
    set_relay(Some(stand_in_relay()));
    let pickup = new_pickup().unwrap();
    let (data, _) = sealed(&pickup, 1_200_000);
    let (report, events) = recorder();
    let nearby = start_sending(&pickup, data.clone(), report);
    let told = wait_for(&events, |e| matches!(e, SendEvent::UploadFailed(_)));
    assert!(told.iter().any(|e| matches!(e, SendEvent::UploadFailed(m) if m.contains("100 MB"))), "{told:?}");
    assert_eq!(fetch(&pickup, &nearby).unwrap().0, data);
    stop_sending(&pickup.id);
}

#[test]
fn a_code_nobody_sent_is_gone() {
    set_relay(Some(stand_in_relay()));
    assert_eq!(fetch(&new_pickup().unwrap(), &["127.0.0.1:9".into()]).unwrap_err(), FetchError::Gone);
}

/// The real relay and Vercel Blob, end to end. Sends a few MB of random-looking
/// test data and deletes it at the end.
#[test]
#[ignore]
fn through_the_real_relay() {
    set_relay(None);
    let pickup = new_pickup().unwrap();
    let (data, file) = sealed(&pickup, 12 * 1024 * 1024);
    let (report, events) = recorder();
    start_sending(&pickup, data.clone(), report);
    // only the relay this time
    stop_sending(&pickup.id);
    let until = Instant::now() + Duration::from_secs(180);
    loop {
        let now = events.lock().unwrap().clone();
        if let Some(SendEvent::UploadFailed(m)) = now.iter().find(|e| matches!(e, SendEvent::UploadFailed(_))) {
            panic!("upload failed: {m}");
        }
        if now.contains(&SendEvent::Uploaded) {
            break;
        }
        assert!(Instant::now() < until, "timed out: {now:?}");
        std::thread::sleep(Duration::from_millis(200));
    }
    let (got, via) = fetch(&pickup, &[]).unwrap();
    assert_eq!(via, Via::Internet);
    assert_eq!(open_pickup(&pickup, &got).unwrap().1, file);
    forget(&pickup);
    assert_eq!(fetch(&pickup, &[]).unwrap_err(), FetchError::Gone);
}
