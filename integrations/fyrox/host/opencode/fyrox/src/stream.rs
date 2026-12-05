//! The editor's scene view, streamed to CodeNomad's `ui.viewport` (same wire as the USD engine).
//!
//! 127.0.0.1 with TCP_NODELAY. The client sends `{"token":"<hex>"}\n`, then one JSON command per line
//! (`orbit`, `pan`, `zoom`, `pick`, `frame`, `refresh`). The host sends packets `[tag: u8][len: u32 LE]
//! [payload]`: tag 1 an RGBA8 frame (`[seq: u64][w: u32][h: u32][acc: u32][ms_x100: u32][converged: u8]`
//! then the pixels), tag 2 the JSON state. Sockets live on their own threads; the editor's thread
//! takes the commands and publishes frames.

use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;

const TAG_FRAME_RGBA8: u8 = 1;
const TAG_STATE_JSON: u8 = 2;
const MAX_COMMAND_BYTES: u64 = 64 * 1024;

type Packet = Arc<Vec<u8>>;

pub struct Stream {
    pub port: u16,
    pub token: String,
    clients: Arc<Mutex<Vec<SyncSender<Packet>>>>,
    commands: Receiver<Value>,
    seq: u64,
}

impl Stream {
    /// `wake` runs on a socket thread whenever a client connects or sends a command.
    pub fn start(token: String, wake: Arc<dyn Fn() + Send + Sync>) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let clients: Arc<Mutex<Vec<SyncSender<Packet>>>> = Default::default();
        let (command_sender, commands) = mpsc::channel();
        let (expected, accepted) = (token.clone(), clients.clone());
        thread::Builder::new().name("opencode-viewport".into()).spawn(move || {
            for stream in listener.incoming().flatten() {
                let (expected, clients, commands, wake) =
                    (expected.clone(), accepted.clone(), command_sender.clone(), wake.clone());
                let _ = thread::Builder::new().name("opencode-viewport-client".into()).spawn(move || {
                    let _ = serve(stream, &expected, &clients, commands, wake);
                });
            }
        })?;
        Ok(Self { port, token, clients, commands, seq: 0 })
    }

    pub fn has_clients(&self) -> bool {
        !self.clients.lock().unwrap().is_empty()
    }

    pub fn take_commands(&self) -> Vec<Value> {
        self.commands.try_iter().collect()
    }

    pub fn publish_frame(&mut self, width: u32, height: u32, rgba: &[u8]) {
        self.seq += 1;
        let mut packet = Vec::with_capacity(30 + rgba.len());
        packet.push(TAG_FRAME_RGBA8);
        packet.extend_from_slice(&((25 + rgba.len()) as u32).to_le_bytes());
        packet.extend_from_slice(&self.seq.to_le_bytes());
        packet.extend_from_slice(&width.to_le_bytes());
        packet.extend_from_slice(&height.to_le_bytes());
        packet.extend_from_slice(&1u32.to_le_bytes());
        packet.extend_from_slice(&0u32.to_le_bytes());
        packet.push(1);
        packet.extend_from_slice(rgba);
        self.broadcast(packet);
    }

    pub fn publish_state(&self, state: &Value) {
        let body = state.to_string().into_bytes();
        let mut packet = Vec::with_capacity(5 + body.len());
        packet.push(TAG_STATE_JSON);
        packet.extend_from_slice(&(body.len() as u32).to_le_bytes());
        packet.extend_from_slice(&body);
        self.broadcast(packet);
    }

    // A client still sending the previous frame skips this one; a closed client is forgotten.
    fn broadcast(&self, packet: Vec<u8>) {
        let packet = Arc::new(packet);
        self.clients.lock().unwrap().retain(|client| !matches!(client.try_send(packet.clone()), Err(TrySendError::Disconnected(_))));
    }
}

fn serve(
    stream: TcpStream,
    expected: &str,
    clients: &Mutex<Vec<SyncSender<Packet>>>,
    commands: mpsc::Sender<Value>,
    wake: Arc<dyn Fn() + Send + Sync>,
) -> std::io::Result<()> {
    stream.set_nodelay(true)?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    (&mut reader).take(MAX_COMMAND_BYTES).read_until(b'\n', &mut line)?;
    let token = serde_json::from_slice::<Value>(&line).ok().and_then(|v| v["token"].as_str().map(String::from));
    if token.as_deref().is_none_or(|token| !equal(token, expected)) {
        return Ok(());
    }
    let (sender, packets) = mpsc::sync_channel::<Packet>(2);
    clients.lock().unwrap().push(sender);
    let _ = commands.send(serde_json::json!({ "kind": "refresh" }));
    wake();
    thread::spawn(move || {
        for packet in packets {
            if writer.write_all(&packet).is_err() {
                break;
            }
        }
    });
    loop {
        line.clear();
        if (&mut reader).take(MAX_COMMAND_BYTES).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if let Ok(command) = serde_json::from_slice::<Value>(&line) {
            if commands.send(command).is_err() {
                return Ok(());
            }
            wake();
        }
    }
}

fn equal(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}
