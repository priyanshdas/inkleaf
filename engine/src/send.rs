// SPDX-License-Identifier: GPL-3.0-or-later
//! Moving a file sent with a pickup code (see `share`). Everything here is
//! already sealed; this only carries scrambled bytes. It works with 3.x on
//! the other end, either way round (3.x's main/pickup.ts).
//!
//! Same Wi-Fi: while InkLeaf is open it answers on the local network. The
//!   other device finds it with a broadcast ("who has file K7QF2M4?") or from
//!   the addresses in the QR code, and downloads it directly. Nothing leaves
//!   the network.
//! Anywhere else: it's uploaded to the relay, which keeps it until it's
//!   picked up, or for 7 days at most.

use crate::share::Pickup;
use serde_json::json;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use ureq::tls::{RootCerts, TlsConfig};
use ureq::{Agent, SendBody};

/// Where devices ask each other who has a file. The same port as 3.x.
const DISCOVERY_PORT: u16 = 47733;
pub const DEFAULT_RELAY: &str = "https://inkleaf-relay.vercel.app";
/// The relay takes files up to 100 MB; a little more is allowed when downloading.
const MAX_DOWNLOAD: u64 = 110 * 1024 * 1024;
/// Vercel Blob's API, as used by @vercel/blob 2.8.2 (what 3.x ships).
const BLOB_API: &str = "https://vercel.com/api/blob";
const BLOB_API_VERSION: &str = "13";

static RELAY: RwLock<Option<String>> = RwLock::new(None);

/// Uses another relay (someone's own, or a test stand-in); None goes back to InkLeaf's.
pub fn set_relay(url: Option<&str>) {
    *RELAY.write().unwrap_or_else(|e| e.into_inner()) = url.map(|u| u.trim_end_matches('/').to_string());
}

fn relay() -> String {
    RELAY.read().ok().and_then(|r| r.clone()).unwrap_or_else(|| DEFAULT_RELAY.to_string())
}

/// For the internet, trusting what `trusted_roots` says.
fn agent(timeout: Duration) -> Agent {
    Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .tls_config(TlsConfig::builder().root_certs(trusted_roots()).build())
        .build()
        .into()
}

/// Which certificates to trust: the system's on desktops; Mozilla's list on
/// Android, which is what Android apps trust by default anyway.
fn trusted_roots() -> RootCerts {
    #[cfg(not(target_os = "android"))]
    return RootCerts::PlatformVerifier;
    #[cfg(target_os = "android")]
    return RootCerts::WebPki;
}

/// For the same Wi-Fi: no proxy, short waits.
fn local_agent(timeout: Duration) -> Agent {
    Agent::config_builder().timeout_global(Some(timeout)).http_status_as_error(false).proxy(None).build().into()
}

fn is_id(id: &str) -> bool {
    id.len() == 7 && id.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
}

fn is_check(check: &str) -> bool {
    check.len() == 32 && check.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// This device's addresses on its networks, with each network's broadcast address.
fn local_addresses() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let Ok(all) = if_addrs::get_if_addrs() else { return Vec::new() };
    all.into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) => Some((v4.ip, Ipv4Addr::from(u32::from(v4.ip) | !u32::from(v4.netmask)))),
            _ => None,
        })
        .collect()
}

// --- sending -------------------------------------------------------------------------------

/// What happens to a file being sent, told as it happens (from another thread).
#[derive(Debug, Clone, PartialEq)]
pub enum SendEvent {
    Uploading(u8),
    Uploaded,
    UploadFailed(String),
    /// Someone on the same Wi-Fi downloaded it.
    Taken,
}

pub type Report = Arc<dyn Fn(&str, SendEvent) + Send + Sync>;

struct Waiting {
    check: String,
    data: Arc<[u8]>,
    report: Report,
}

struct Serving {
    port: u16,
    waiting: Arc<Mutex<HashMap<String, Waiting>>>,
}

static SERVING: OnceLock<Mutex<Option<Arc<Serving>>>> = OnceLock::new();

/// Starts answering on the local network, once.
fn serving() -> std::io::Result<Arc<Serving>> {
    let mut slot = SERVING.get_or_init(|| Mutex::new(None)).lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = slot.as_ref() {
        return Ok(s.clone());
    }
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    let port = listener.local_addr()?.port();
    let waiting: Arc<Mutex<HashMap<String, Waiting>>> = Arc::default();

    let files = waiting.clone();
    std::thread::Builder::new().name("inkleaf-wifi".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let files = files.clone();
            let _ = std::thread::Builder::new().name("inkleaf-wifi-send".into()).spawn(move || answer(stream, &files));
        }
    })?;

    // the broadcast answers are a nicety: the QR code's addresses work without them
    if let Ok(socket) = discovery_socket() {
        let files = waiting.clone();
        let _ = std::thread::Builder::new().name("inkleaf-wifi-find".into()).spawn(move || {
            let mut buf = [0u8; 512];
            while let Ok((n, from)) = socket.recv_from(&mut buf) {
                let Ok(ask) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) else { continue };
                let id = ask["id"].as_str().unwrap_or_default();
                let known = files.lock().map(|f| f.contains_key(id)).unwrap_or(false);
                if ask["t"] == "inkleaf-find" && known {
                    let reply = json!({ "t": "inkleaf-here", "id": id, "port": port }).to_string();
                    let _ = socket.send_to(reply.as_bytes(), from);
                }
            }
        });
    }
    let s = Arc::new(Serving { port, waiting });
    *slot = Some(s.clone());
    Ok(s)
}

/// The discovery port, shared with any other InkLeaf on this computer (3.x included).
fn discovery_socket() -> std::io::Result<UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(all(unix, not(any(target_os = "solaris", target_os = "illumos"))))]
    socket.set_reuse_port(true)?;
    socket.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, DISCOVERY_PORT)).into())?;
    Ok(socket.into())
}

/// One download request on the local network.
fn answer(mut stream: TcpStream, files: &Mutex<HashMap<String, Waiting>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut first = String::new();
    if reader.by_ref().take(2048).read_line(&mut first).is_err() {
        return;
    }
    // the rest of the request's headers aren't needed
    let mut line = String::new();
    for _ in 0..100 {
        line.clear();
        if reader.by_ref().take(8192).read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
            break;
        }
    }
    let mut words = first.split_whitespace();
    let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    let found = path.strip_prefix("/inkleaf-drop/").and_then(|rest| rest.split_once('/')).and_then(|(id, check)| {
        let files = files.lock().ok()?;
        let item = files.get(id).filter(|w| method == "GET" && is_id(id) && is_check(check) && w.check == check)?;
        Some((id.to_string(), item.data.clone(), item.report.clone()))
    });
    let Some((id, data, report)) = found else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", data.len());
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    if stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(&data)).and_then(|_| stream.flush()).is_ok() {
        report(&id, SendEvent::Taken);
    }
}

/// Offers a sealed file on this network straight away and uploads it to the
/// relay in the background, telling `report` how it goes. Returns this
/// device's Wi-Fi addresses, for the QR code.
pub fn start_sending(pickup: &Pickup, sealed: Vec<u8>, report: Report) -> Vec<String> {
    let data: Arc<[u8]> = sealed.into();
    let mut nearby = Vec::new();
    // no local network: the relay can still carry it
    if let Ok(server) = serving() {
        if let Ok(mut files) = server.waiting.lock() {
            files.insert(pickup.id.clone(), Waiting { check: pickup.check.clone(), data: data.clone(), report: report.clone() });
        }
        nearby = local_addresses().into_iter().map(|(ip, _)| format!("{ip}:{}", server.port)).collect();
    }
    let (id, check) = (pickup.id.clone(), pickup.check.clone());
    let _ = std::thread::Builder::new().name("inkleaf-upload".into()).spawn(move || {
        report(&id, SendEvent::Uploading(0));
        match upload(&id, &check, data, &report) {
            Ok(()) => report(&id, SendEvent::Uploaded),
            Err(message) => report(&id, SendEvent::UploadFailed(message)),
        }
    });
    nearby
}

/// Stops offering a file on this network (it may still be on the relay).
pub fn stop_sending(id: &str) {
    if let Some(Some(server)) = SERVING.get().and_then(|s| s.lock().ok()).map(|s| s.clone()) {
        if let Ok(mut files) = server.waiting.lock() {
            files.remove(id);
        }
    }
}

/// Reads the sealed file, telling how much has gone (whole percents, each once).
struct Progress {
    data: Arc<[u8]>,
    at: usize,
    told: u8,
    tell: Box<dyn Fn(u8) + Send>,
}

impl Read for Progress {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = buf.len().min(self.data.len() - self.at).min(64 * 1024);
        buf[..n].copy_from_slice(&self.data[self.at..self.at + n]);
        self.at += n;
        // 100 is said by Uploaded, once the relay has it
        let percent = (self.at * 100 / self.data.len().max(1)).min(99) as u8;
        if percent > self.told {
            self.told = percent;
            (self.tell)(percent);
        }
        Ok(n)
    }
}

fn offline(e: ureq::Error) -> String {
    match e {
        ureq::Error::Timeout(_) => "The upload took too long. The connection may be slow; try again.".into(),
        ureq::Error::Io(_) | ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => "This device seems to be offline.".into(),
        e => format!("Couldn't reach the relay: {e}"),
    }
}

fn upload(id: &str, check: &str, data: Arc<[u8]>, report: &Report) -> Result<(), String> {
    let web = agent(Duration::from_secs(30));
    let mut res = web
        .post(format!("{}/api/drop?action=start", relay()))
        .header("content-type", "application/json")
        .send(json!({ "id": id, "check": check, "size": data.len() }).to_string())
        .map_err(offline)?;
    if res.status() == 413 {
        return Err("It's too big to send over the internet (100 MB at most). People on the same Wi-Fi can still get it.".into());
    }
    if !res.status().is_success() {
        return Err(format!("The relay didn't accept it ({}).", res.status().as_u16()));
    }
    let ticket = json_body(&mut res).ok_or("The relay sent back something unexpected.")?;

    let progress = {
        let (report, id) = (report.clone(), id.to_string());
        Progress { data: data.clone(), at: 0, told: 0, tell: Box::new(move |p| report(&id, SendEvent::Uploading(p))) }
    };
    // big files over slow connections: allow about a minute a megabyte, at least ten
    let slow = agent(Duration::from_secs((60 * (data.len() as u64 >> 20)).max(600)));
    let sent = if let Some(url) = ticket["uploadUrl"].as_str() {
        // a relay that takes the file itself (self-hosted, or the tests' stand-in)
        slow.put(url).header("content-length", data.len().to_string()).send(SendBody::from_owned_reader(progress))
    } else if let (Some(token), Some(pathname)) = (ticket["clientToken"].as_str(), ticket["pathname"].as_str()) {
        let store = token.split('_').nth(3).unwrap_or_default();
        let random: [u8; 8] = {
            let mut b = [0u8; 8];
            let _ = getrandom::fill(&mut b);
            b
        };
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let request_id = format!("{store}:{stamp}:{}", random.iter().map(|b| format!("{b:02x}")).collect::<String>());
        slow.put(format!("{BLOB_API}/?pathname={}", encode_component(pathname)))
            .header("authorization", format!("Bearer {token}"))
            .header("x-api-version", BLOB_API_VERSION)
            .header("x-vercel-blob-store-id", store)
            .header("x-api-blob-request-id", request_id)
            .header("x-api-blob-request-attempt", "0")
            .header("x-vercel-blob-access", "public")
            .header("x-content-type", "application/octet-stream")
            .header("x-content-length", data.len().to_string())
            .header("content-length", data.len().to_string())
            .send(SendBody::from_owned_reader(progress))
    } else {
        return Err("The relay sent back something unexpected.".into());
    };
    let mut put = sent.map_err(offline)?;
    if !put.status().is_success() {
        let detail = put.body_mut().read_to_string().ok().and_then(|b| serde_json::from_str::<serde_json::Value>(&b).ok());
        let why = detail.as_ref().and_then(|d| d["error"]["message"].as_str()).unwrap_or("");
        return Err(format!("The upload didn't finish ({}). {why}", put.status().as_u16()).trim().to_string());
    }
    Ok(())
}

fn json_body(res: &mut ureq::http::Response<ureq::Body>) -> Option<serde_json::Value> {
    serde_json::from_str(&res.body_mut().read_to_string().ok()?).ok()
}

/// URL-encodes a query value as URLSearchParams does.
fn encode_component(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => (b as char).to_string(),
            b' ' => "+".into(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

// --- receiving -------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Wifi,
    Internet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchError {
    /// Picked up already, deleted, past 7 days, or never sent.
    Gone,
    Offline,
}

fn fetch_within(agent: &Agent, url: &str) -> Option<Vec<u8>> {
    let mut res = agent.get(url).call().ok()?;
    if !res.status().is_success() {
        return None;
    }
    res.body_mut().with_config().limit(MAX_DOWNLOAD).read_to_vec().ok()
}

/// Asks the local network who has this file.
fn find_nearby(id: &str, wait: Duration) -> Option<SocketAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.set_broadcast(true).ok()?;
    let ask = json!({ "t": "inkleaf-find", "id": id }).to_string();
    let mut targets = vec![Ipv4Addr::BROADCAST];
    targets.extend(local_addresses().into_iter().map(|(_, broadcast)| broadcast));
    targets.dedup();
    for target in targets {
        let _ = socket.send_to(ask.as_bytes(), (target, DISCOVERY_PORT));
    }
    let until = Instant::now() + wait;
    let mut buf = [0u8; 512];
    while let Some(left) = until.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) {
        socket.set_read_timeout(Some(left)).ok()?;
        let Ok((n, from)) = socket.recv_from(&mut buf) else { return None };
        let Ok(reply) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) else { continue };
        if reply["t"] == "inkleaf-here" && reply["id"] == id {
            if let Some(port) = reply["port"].as_u64().and_then(|p| u16::try_from(p).ok()) {
                return Some(SocketAddr::new(from.ip(), port));
            }
        }
    }
    None
}

/// Gets a sealed file: from the same Wi-Fi if it's there, otherwise from the relay.
pub fn fetch(pickup: &Pickup, nearby: &[String]) -> Result<(Vec<u8>, Via), FetchError> {
    let path = format!("/inkleaf-drop/{}/{}", pickup.id, pickup.check);
    let quick = local_agent(Duration::from_millis(2500));
    for address in nearby.iter().take(4) {
        if let Some(data) = fetch_within(&quick, &format!("http://{address}{path}")) {
            return Ok((data, Via::Wifi));
        }
    }
    if let Some(found) = find_nearby(&pickup.id, Duration::from_millis(1500)) {
        if let Some(data) = fetch_within(&local_agent(Duration::from_secs(60)), &format!("http://{found}{path}")) {
            return Ok((data, Via::Wifi));
        }
    }
    let mut res = agent(Duration::from_secs(15))
        .get(format!("{}/api/drop?id={}&check={}", relay(), pickup.id, pickup.check))
        .call()
        .map_err(|_| FetchError::Offline)?;
    if !res.status().is_success() {
        return Err(FetchError::Gone);
    }
    let found = json_body(&mut res).ok_or(FetchError::Gone)?;
    let url = found["url"].as_str().ok_or(FetchError::Gone)?;
    // a fresh copy, never a cached one: once it's picked up it should be gone
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let mut file = agent(Duration::from_secs(5 * 60))
        .get(format!("{url}?fresh={stamp}"))
        .header("cache-control", "no-store")
        .call()
        .map_err(|_| FetchError::Offline)?;
    if !file.status().is_success() {
        return Err(FetchError::Gone);
    }
    let data = file.body_mut().with_config().limit(MAX_DOWNLOAD).read_to_vec().map_err(|_| FetchError::Offline)?;
    Ok((data, Via::Internet))
}

/// Once it's safely opened: removes it from the relay, so nobody else can
/// fetch even the scrambled copy. Best effort: it expires on its own anyway.
pub fn forget(pickup: &Pickup) {
    let _ = agent(Duration::from_secs(15))
        .post(format!("{}/api/drop?action=delete", relay()))
        .header("content-type", "application/json")
        .send(json!({ "id": pickup.id, "token": pickup.delete_token }).to_string());
}
