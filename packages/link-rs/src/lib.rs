//! OpenCode Link, application side, for Rust applications (spec/README.md, protocol 1).
//!
//! [`Link::start`] listens on `127.0.0.1` with a random token and announces the application to
//! every live OpenCode service every 5 seconds. `hello` is answered on the network thread; every
//! other request is queued for the application's own thread, which drains it with
//! [`Link::try_recv`] and answers with [`Request::reply`]. Nothing here touches application state,
//! so an application whose data lives on one thread (an editor) never shares it.

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const MAX_REQUEST_BYTES: u64 = 1024 * 1024;
const RENEW_INTERVAL: Duration = Duration::from_secs(5);
const HTTP_TIMEOUT: Duration = Duration::from_secs(4);

/// What the application announces about itself; fixed for the process.
pub struct Config {
    /// RPC ID of the plugin, for example `neuralnomads.fyrox`.
    pub rpc: String,
    pub protocol: u32,
    pub host_version: String,
    pub app_version: String,
    /// `{ methods, operations, undo, background }`, returned by `hello`.
    pub capabilities: Value,
    /// Prefix of the offer key, for example `fyrox`.
    pub offer_prefix: String,
    /// How long a request waits for the application's thread before answering `busy`.
    pub reply_timeout: Duration,
}

/// The open document, as `hello` and the announcement describe it.
#[derive(Clone, Debug, Default)]
pub struct Document {
    /// Changes when another document opens: requests naming another handle get `stale_handle`.
    pub script_handle: String,
    /// What the user sees in the list of applications (at most 120 characters).
    pub label: String,
    pub revision: u64,
    /// The document's name for people (a file name, never a path), when it has one.
    pub document: Option<String>,
}

/// An error answered to the plugin: `code` is one of the protocol's codes.
#[derive(Debug)]
pub struct Error {
    pub code: &'static str,
    pub message: String,
    pub data: Option<Value>,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), data: None }
    }

    pub fn with_data(code: &'static str, message: impl Into<String>, data: Value) -> Self {
        Self { code, message: message.into(), data: Some(data) }
    }
}

/// One request waiting for the application's thread.
pub struct Request {
    pub method: String,
    pub params: Value,
    deadline: Instant,
    reply: Sender<Result<Value, Error>>,
}

impl Request {
    /// The plugin was already told `busy`: a change must not be applied any more.
    pub fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    pub fn reply(self, result: Result<Value, Error>) {
        let _ = self.reply.send(result);
    }
}

struct Shared {
    config: Config,
    token: String,
    port: u16,
    offer_key: String,
    document: Mutex<Document>,
    queue: Mutex<Sender<Request>>,
    wake: Box<dyn Fn() + Send + Sync>,
    stopped: AtomicBool,
}

/// A running link. Dropping it withdraws the offer.
pub struct Link {
    shared: Arc<Shared>,
    requests: Receiver<Request>,
}

impl Link {
    /// Listens, then announces every 5 s. `wake` is called from other threads whenever a request
    /// is queued, so a sleeping application can drain it.
    pub fn start(
        config: Config,
        document: Document,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let (sender, requests) = mpsc::channel();
        let offer_key = format!("{}-{}-{}", config.offer_prefix, std::process::id(), hex_secret(8));
        let shared = Arc::new(Shared {
            config,
            token: hex_secret(32),
            port,
            offer_key,
            document: Mutex::new(document),
            queue: Mutex::new(sender),
            wake: Box::new(wake),
            stopped: AtomicBool::new(false),
        });

        let accept = shared.clone();
        thread::Builder::new().name("opencode-link".into()).spawn(move || {
            for stream in listener.incoming() {
                if accept.stopped.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let shared = accept.clone();
                let _ = thread::Builder::new()
                    .name("opencode-link-request".into())
                    .spawn(move || {
                        let _ = serve(stream, &shared);
                    });
            }
        })?;

        let announce = shared.clone();
        thread::Builder::new().name("opencode-link-announce".into()).spawn(move || {
            while !announce.stopped.load(Ordering::Relaxed) {
                advertise(&announce);
                let until = Instant::now() + RENEW_INTERVAL;
                while Instant::now() < until && !announce.stopped.load(Ordering::Relaxed) {
                    thread::sleep(Duration::from_millis(200));
                }
            }
        })?;

        Ok(Self { shared, requests })
    }

    pub fn try_recv(&self) -> Option<Request> {
        self.requests.try_recv().ok()
    }

    pub fn document(&self) -> Document {
        self.shared.document.lock().unwrap().clone()
    }

    pub fn set_document(&self, document: Document) {
        *self.shared.document.lock().unwrap() = document;
    }

    pub fn set_revision(&self, revision: u64) {
        self.shared.document.lock().unwrap().revision = revision;
    }

    pub fn port(&self) -> u16 {
        self.shared.port
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.shared.stopped.store(true, Ordering::Relaxed);
        // Unblocks the accept loop.
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.shared.port)),
            Duration::from_millis(200),
        );
        withdraw(&self.shared);
    }
}

fn serve(stream: TcpStream, shared: &Shared) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut writer = stream.try_clone()?;
    let mut line = Vec::new();
    BufReader::new(stream.take(MAX_REQUEST_BYTES + 1)).read_until(b'\n', &mut line)?;
    if line.is_empty() {
        return Ok(());
    }
    let answer = match serde_json::from_slice::<Value>(&line) {
        Ok(request) => {
            let id = request.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let envelope = |result: Result<Value, Error>| match result {
                Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                Err(error) => error_envelope(&id, error),
            };
            envelope(handle(request, shared))
        }
        Err(_) => error_envelope("", Error::new("invalid_request", "The request is not one line of JSON.")),
    };
    let mut bytes = serde_json::to_vec(&answer)?;
    bytes.push(b'\n');
    writer.write_all(&bytes)?;
    writer.flush()
}

fn handle(request: Value, shared: &Shared) -> Result<Value, Error> {
    let token = request.get("token").and_then(Value::as_str).unwrap_or("");
    if !constant_time_eq(token, &shared.token) {
        return Err(Error::new("unauthorized", "Invalid host token."));
    }
    let method = request.get("method").and_then(Value::as_str).unwrap_or("").to_string();
    let params = request.get("params").cloned().unwrap_or(Value::Null);
    let document = shared.document.lock().unwrap().clone();
    if let Some(handle) = params.get("script_handle").and_then(Value::as_str)
        && handle != document.script_handle
    {
        return Err(Error::new("stale_handle", "Another document is open in this application."));
    }
    if method == "hello" {
        return Ok(hello(shared, &document));
    }
    let (reply, answer) = mpsc::channel();
    let deadline = Instant::now() + shared.config.reply_timeout;
    shared
        .queue
        .lock()
        .unwrap()
        .send(Request { method, params, deadline, reply })
        .map_err(|_| Error::new("internal", "The application stopped listening."))?;
    (shared.wake)();
    answer.recv_timeout(shared.config.reply_timeout).unwrap_or_else(|_| {
        Err(Error::new(
            "busy",
            "The application did not answer in time: it is busy or its window is asleep. Try again shortly.",
        ))
    })
}

fn hello(shared: &Shared, document: &Document) -> Value {
    let config = &shared.config;
    let mut answer = json!({
        "protocol": config.protocol,
        "host_version": config.host_version,
        "app_version": config.app_version,
        "capabilities": config.capabilities,
        "capability_hash": capability_hash(&config.capabilities),
        "script_handle": document.script_handle,
        "revision": document.revision,
    });
    if let Some(name) = &document.document {
        answer["document"] = Value::String(name.clone());
    }
    answer
}

fn error_envelope(id: &str, error: Error) -> Value {
    let mut body = Map::new();
    body.insert("code".into(), Value::String(error.code.into()));
    body.insert("message".into(), Value::String(error.message));
    if let Some(data) = error.data {
        body.insert("data".into(), data);
    }
    json!({ "id": id, "ok": false, "error": Value::Object(body) })
}

/// sha256 of the capabilities as JSON with sorted keys and no whitespace.
pub fn capability_hash(capabilities: &Value) -> String {
    hex(&Sha256::digest(canonical_json(capabilities).as_bytes()))
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical_json).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let fields: Vec<String> = keys
                .into_iter()
                .map(|key| format!("{}:{}", Value::String(key.clone()), canonical_json(&map[key])))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A random secret of ytes bytes, as hex.
pub fn hex_secret(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).expect("operating system random source");
    hex(&buffer)
}

// --- Announcement -------------------------------------------------------------------------------

struct Service {
    port: u16,
    password: Option<String>,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

fn xdg(variable: &str, fallback: &[&str]) -> Option<PathBuf> {
    let base = std::env::var_os(variable)
        .map(PathBuf::from)
        .or_else(|| home().map(|home| fallback.iter().fold(home, |path, part| path.join(part))))?;
    Some(base.join("opencode"))
}

/// The registrations whose `/api/info` answers the same pid and version.
fn services() -> Vec<Service> {
    let Some(dir) = xdg("XDG_STATE_HOME", &[".local", "state"]) else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name == "service.json" || (name.starts_with("service-") && name.ends_with(".json"))) {
            continue;
        }
        let Some(registration) = std::fs::read_to_string(entry.path())
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        else {
            continue;
        };
        let (Some(url), Some(pid), Some(version)) = (
            registration.get("url").and_then(Value::as_str),
            registration.get("pid").and_then(Value::as_u64),
            registration.get("version").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(port) = loopback_port(url) else { continue };
        let service = Service {
            port,
            password: registration.get("password").and_then(Value::as_str).map(String::from),
        };
        if let Ok((200, info)) = http(&service, "GET", "/api/info", None)
            && info.get("pid").and_then(Value::as_u64) == Some(pid)
            && info.get("version").and_then(Value::as_str) == Some(version)
        {
            found.push(service);
        }
    }
    found
}

fn loopback_port(url: &str) -> Option<u16> {
    let authority = url.strip_prefix("http://")?.split('/').next()?;
    let (host, port) = authority.rsplit_once(':')?;
    (host == "127.0.0.1").then(|| port.parse().ok()).flatten()
}

fn rpc_path(shared: &Shared, method: &str) -> Option<String> {
    let directory = xdg("XDG_CONFIG_HOME", &[".config"])?;
    let encoded: String = directory
        .to_string_lossy()
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect();
    Some(format!("/api/rpc/{}/{method}?location%5Bdirectory%5D={encoded}", shared.config.rpc))
}

fn advertise(shared: &Shared) {
    let (Some(status), Some(path)) = (rpc_path(shared, "status"), rpc_path(shared, "advertise")) else {
        return;
    };
    let document = shared.document.lock().unwrap().clone();
    let label: String = document.label.chars().filter(|c| !c.is_control()).take(120).collect();
    let offer = json!({ "input": {
        "host": "127.0.0.1",
        "port": shared.port,
        "token": shared.token,
        "script_handle": document.script_handle,
        "label": label,
        "protocol": shared.config.protocol,
        "offer_key": shared.offer_key,
    }});
    for service in services() {
        // Only services that load this plugin answer its status.
        if let Ok((200, body)) = http(&service, "POST", &status, Some(&json!({ "input": {} })))
            && body.get("output").is_some()
        {
            let _ = http(&service, "POST", &path, Some(&offer));
        }
    }
}

fn withdraw(shared: &Shared) {
    let Some(path) = rpc_path(shared, "withdraw") else { return };
    let body = json!({ "input": { "offer_key": shared.offer_key, "token": shared.token } });
    for service in services() {
        let _ = http(&service, "POST", &path, Some(&body));
    }
}

fn http(service: &Service, method: &str, path: &str, body: Option<&Value>) -> std::io::Result<(u16, Value)> {
    let address = SocketAddr::from(([127, 0, 0, 1], service.port));
    let mut stream = TcpStream::connect_timeout(&address, HTTP_TIMEOUT)?;
    stream.set_read_timeout(Some(HTTP_TIMEOUT))?;
    stream.set_write_timeout(Some(HTTP_TIMEOUT))?;
    let payload = body.map(|body| body.to_string()).unwrap_or_default();
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        service.port,
        payload.len()
    );
    if let Some(password) = &service.password {
        head.push_str(&format!("Authorization: Basic {}\r\n", B64.encode(format!("opencode:{password}"))));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(payload.as_bytes())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let answer = parse_response(&raw);
    if std::env::var_os("OPENCODE_LINK_DEBUG").is_some() {
        eprintln!("opencode-link: {method} {path} -> {:?}", answer.as_ref().map(|(status, body)| (status, body.to_string())));
    }
    answer
}

fn parse_response(raw: &[u8]) -> std::io::Result<(u16, Value)> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "no HTTP header"))?;
    let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body = &raw[split + 4..];
    let body = if head.contains("transfer-encoding: chunked") { dechunk(body) } else { body.to_vec() };
    Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
}

fn dechunk(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(end) = input.windows(2).position(|w| w == b"\r\n") {
        let size = std::str::from_utf8(&input[..end]).unwrap_or("").split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size, 16) else { break };
        let start = end + 2;
        if size == 0 || start + size > input.len() {
            break;
        }
        out.extend_from_slice(&input[start..start + size]);
        input = input[start + size..].strip_prefix(b"\r\n").unwrap_or(&input[start + size..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            rpc: "neuralnomads.test".into(),
            protocol: 1,
            host_version: "0.1.0".into(),
            app_version: "2.0.0".into(),
            capabilities: json!({ "methods": ["hello", "echo"], "operations": [], "undo": "none", "background": false }),
            offer_prefix: "test".into(),
            reply_timeout: Duration::from_millis(300),
        }
    }

    fn call(port: u16, token: &str, method: &str, params: Value) -> Value {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let line = json!({ "id": "1", "token": token, "method": method, "params": params });
        stream.write_all(format!("{line}\n").as_bytes()).unwrap();
        let mut answer = String::new();
        BufReader::new(stream).read_line(&mut answer).unwrap();
        serde_json::from_str(&answer).unwrap()
    }

    fn document() -> Document {
        Document { script_handle: "h1".into(), label: "scene.rgs".into(), revision: 3, document: None }
    }

    #[test]
    fn hello_needs_the_token_and_reports_the_document() {
        let link = Link::start(config(), document(), || {}).unwrap();
        let (port, token) = (link.port(), link.shared.token.clone());
        assert_eq!(call(port, "wrong", "hello", json!({}))["error"]["code"], "unauthorized");
        let hello = call(port, &token, "hello", json!({}));
        assert_eq!(hello["result"]["revision"], 3);
        assert_eq!(hello["result"]["capability_hash"], capability_hash(&config().capabilities));
        assert_eq!(call(port, &token, "hello", json!({ "script_handle": "h2" }))["error"]["code"], "stale_handle");
    }

    #[test]
    fn requests_reach_the_application_thread_or_answer_busy() {
        let link = Link::start(config(), document(), || {}).unwrap();
        let (port, token) = (link.port(), link.shared.token.clone());
        assert_eq!(call(port, &token, "echo", json!({ "x": 1 }))["error"]["code"], "busy");
        assert!(link.try_recv().expect("queued").expired());

        let worker = thread::spawn(move || {
            loop {
                if let Some(request) = link.try_recv() {
                    let params = request.params.clone();
                    request.reply(Ok(params));
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        });
        assert_eq!(call(port, &token, "echo", json!({ "x": 2 }))["result"]["x"], 2);
        worker.join().unwrap();
    }

    #[test]
    fn capability_hash_ignores_key_order() {
        assert_eq!(capability_hash(&json!({ "a": 1, "b": [true] })), capability_hash(&json!({ "b": [true], "a": 1 })));
    }

    #[test]
    fn chunked_bodies_are_decoded() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}\r\n0\r\n\r\n";
        assert_eq!(parse_response(raw).unwrap(), (200, json!({ "a": 1 })));
    }
}
