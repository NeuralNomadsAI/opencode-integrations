use crate::camera::{CameraControlMode, CameraPreset, OrbitCamera};
use crate::engine::{
    CameraCommand, EngineHandle, EngineSnapshot, MarkerInput, RenderMode, RenderedFrame,
    SettingsPatch,
};
use crate::scene::UsdOp;
use crate::viewport_stream::DirectStreamInfo;
use anyhow::{Context, Result, anyhow};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use image::{ColorType, ImageEncoder, codecs::jpeg::JpegEncoder, codecs::png::PngEncoder};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};

pub const HOST_PROTOCOL: u32 = 1;
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const RPC_ID: &str = "neuralnomads.usd";
const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const RENEW_INTERVAL: Duration = Duration::from_secs(5);
const HTTP_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostEvent {
    SceneChanged { revision: u64 },
    ViewportChanged { frame_seq: u64 },
}

pub struct LinkInfo {
    pub port: u16,
    pub token: String,
    pub script_handle: String,
    pub offer_key: String,
}

#[derive(Deserialize)]
struct WireRequest {
    id: String,
    token: String,
    method: String,
    #[serde(default)]
    params: Value,
}

pub fn generate_hex_secret(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    let _ = getrandom::fill(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let inner: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap(), canonical_json(&map[k])))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        other => serde_json::to_string(other).unwrap(),
    }
}

pub fn host_capabilities() -> Value {
    json!({
        "methods": [
            "hello",
            "context",
            "tree",
            "inspect",
            "apply",
            "undo",
            "redo",
            "save",
            "camera",
            "pick_screen",
            "focus",
            "viewport_settings",
            "snapshot",
            "viewport_frame",
            "viewport_input",
            "open_scene",
            "reload",
            "shutdown"
        ],
        "operations": [
            { "name": "prim.create", "undoable": true },
            { "name": "prim.delete", "undoable": true },
            { "name": "prim.set_transform", "undoable": true },
            { "name": "prim.set_attribute", "undoable": true },
            { "name": "prim.bind_material", "undoable": true },
            { "name": "prim.set_visibility", "undoable": true },
            { "name": "prim.add_reference", "undoable": true },
            { "name": "material.create", "undoable": true },
            { "name": "stage.set_metadata", "undoable": true }
        ],
        "undo": "transactional",
        "background": false
    })
}

pub fn capability_hash(capabilities: &Value) -> String {
    let canon = canonical_json(capabilities);
    let mut hasher = Sha256::new();
    hasher.update(canon.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn sanitize_document_label(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .take(120)
        .collect();
    if clean.is_empty() {
        "scene.usda".to_string()
    } else {
        clean
    }
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub async fn start_link_server(
    engine: EngineHandle,
    events_tx: broadcast::Sender<HostEvent>,
    bind_port: u16,
    direct_stream: Option<DirectStreamInfo>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<LinkInfo> {
    let listener = TcpListener::bind(("127.0.0.1", bind_port))
        .await
        .context("bind OpenCode Link TCP loopback")?;
    let port = listener.local_addr()?.port();
    let token = generate_hex_secret(32);
    let script_handle = format!("usd-scene-{}", generate_hex_secret(8));
    let offer_key = std::env::var("OPENCODE_USD_OFFER_KEY")
        .ok()
        .filter(|k| k.len() >= 8 && k.len() <= 120)
        .unwrap_or_else(|| format!("usd-{}-{}", std::process::id(), generate_hex_secret(8)));

    let info = LinkInfo {
        port,
        token: token.clone(),
        script_handle: script_handle.clone(),
        offer_key: offer_key.clone(),
    };

    let shared_token = Arc::new(token);
    let shared_handle = Arc::new(script_handle);
    let shared_stream = Arc::new(direct_stream);
    let mut accept_shutdown = shutdown_rx.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = accept_shutdown.changed() => {
                    if *accept_shutdown.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else { break };
                    let eng = engine.clone();
                    let ev = events_tx.clone();
                    let tok = shared_token.clone();
                    let hnd = shared_handle.clone();
                    let ds = shared_stream.clone();
                    let sd = shutdown_tx.clone();
                    tokio::spawn(async move {
                        let _ = handle_connection(stream, eng, ev, tok, hnd, ds, sd).await;
                    });
                }
            }
        }
    });

    Ok(info)
}

async fn handle_connection(
    stream: TcpStream,
    engine: EngineHandle,
    events_tx: broadcast::Sender<HostEvent>,
    expected_token: Arc<String>,
    script_handle: Arc<String>,
    direct_stream: Arc<Option<DirectStreamInfo>>,
    shutdown_tx: watch::Sender<bool>,
) -> Result<()> {
    let (reader, mut writer) = stream.into_split();
    let mut buf_reader = BufReader::new(reader);
    let mut line = Vec::with_capacity(1024);
    let n = buf_reader.read_until(b'\n', &mut line).await?;
    if n == 0 || line.len() > MAX_REQUEST_BYTES {
        return Ok(());
    }

    let req: WireRequest = match serde_json::from_slice(&line) {
        Ok(r) => r,
        Err(e) => {
            let resp = error_envelope("", "invalid_request", &format!("Malformed JSON: {e}"), None);
            write_line(&mut writer, &resp).await?;
            return Ok(());
        }
    };

    if !constant_time_eq(&req.token, &expected_token) {
        let resp = error_envelope(&req.id, "unauthorized", "Invalid host token.", None);
        write_line(&mut writer, &resp).await?;
        return Ok(());
    }

    // Validate optional script_handle parameter when supplied
    if let Some(requested_handle) = req.params.get("script_handle").and_then(Value::as_str) {
        if requested_handle != script_handle.as_str() {
            let resp = error_envelope(
                &req.id,
                "stale_handle",
                "Attached USD scene handle no longer matches this host.",
                None,
            );
            write_line(&mut writer, &resp).await?;
            return Ok(());
        }
    }

    let resp = match dispatch_method(
        &req.method,
        req.params,
        &engine,
        &events_tx,
        &script_handle,
        direct_stream.as_ref().as_ref(),
        &shutdown_tx,
    )
    .await
    {
        Ok(result) => json!({ "id": req.id, "ok": true, "result": result }),
        Err(RpcErr { code, message, data }) => error_envelope(&req.id, code, &message, data),
    };
    write_line(&mut writer, &resp).await?;
    Ok(())
}

async fn write_line<W: AsyncWriteExt + Unpin>(writer: &mut W, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    Ok(())
}

struct RpcErr {
    code: &'static str,
    message: String,
    data: Option<Value>,
}

impl RpcErr {
    fn new(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            code,
            message: msg.into(),
            data: None,
        }
    }

    fn with_data(code: &'static str, msg: impl Into<String>, data: Value) -> Self {
        Self {
            code,
            message: msg.into(),
            data: Some(data),
        }
    }
}

fn error_envelope(id: &str, code: &str, message: &str, data: Option<Value>) -> Value {
    let mut err = Map::new();
    err.insert("code".into(), Value::String(code.to_string()));
    err.insert("message".into(), Value::String(message.to_string()));
    if let Some(d) = data {
        err.insert("data".into(), d);
    }
    json!({ "id": id, "ok": false, "error": Value::Object(err) })
}

async fn dispatch_method(
    method: &str,
    params: Value,
    engine: &EngineHandle,
    events_tx: &broadcast::Sender<HostEvent>,
    script_handle: &str,
    direct_stream: Option<&DirectStreamInfo>,
    shutdown_tx: &watch::Sender<bool>,
) -> std::result::Result<Value, RpcErr> {
    match method {
        "hello" => {
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let caps = host_capabilities();
            let hash = capability_hash(&caps);
            Ok(json!({
                "protocol": HOST_PROTOCOL,
                "host_version": HOST_VERSION,
                "app_version": APP_VERSION,
                "capabilities": caps,
                "capability_hash": hash,
                "script_handle": script_handle,
                "revision": snap.revision,
                "document": sanitize_document_label(&snap.document),
            }))
        }
        "context" => {
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let mut out = context_json(&snap, direct_stream);
            if params.get("include_tree").and_then(Value::as_bool).unwrap_or(false) {
                if let Ok(nodes) = engine.scene_tree(None, 4).await {
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("tree".into(), json!(nodes));
                    }
                }
            }
            Ok(out)
        }
        "tree" => {
            let root = params.get("root").and_then(Value::as_str).map(String::from);
            let max_depth = params
                .get("max_depth")
                .and_then(Value::as_u64)
                .map(|d| (d as usize).min(12))
                .unwrap_or(6);
            let nodes = engine
                .scene_tree(root, max_depth)
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            Ok(json!({
                "revision": snap.revision,
                "document": sanitize_document_label(&snap.document),
                "nodes": nodes,
            }))
        }
        "inspect" => {
            let path = params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing required parameter `path`."))?;
            let detail = engine
                .inspect_prim(path.to_string())
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let screen = detail.as_ref().map(|d| {
                snap.camera.project_world_to_screen(
                    d.world_pos,
                    snap.settings.width,
                    snap.settings.height,
                )
            });
            Ok(json!({
                "revision": snap.revision,
                "found": detail.is_some(),
                "prim": detail,
                "screen": screen,
            }))
        }
        "apply" => {
            let if_revision = params.get("if_revision").and_then(Value::as_u64);
            let command_id = params
                .get("command_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing required parameter `command_id`."))?
                .to_string();
            let summary = params.get("summary").and_then(Value::as_str).map(String::from);
            let save = params.get("save").and_then(Value::as_bool).unwrap_or(false);
            let ops_val = params
                .get("operations")
                .cloned()
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing required parameter `operations`."))?;
            let operations: Vec<UsdOp> = serde_json::from_value(ops_val)
                .map_err(|e| RpcErr::new("invalid_args", format!("Invalid operations: {e}")))?;

            let res = engine
                .apply(if_revision, command_id, summary, operations, save)
                .await
                .map_err(|e| classify_engine_error(&e.to_string()))?;
            let _ = events_tx.send(HostEvent::SceneChanged {
                revision: res.revision,
            });
            serde_json::to_value(res).map_err(|e| RpcErr::new("internal", e.to_string()))
        }
        "undo" => {
            let res = engine
                .undo()
                .await
                .map_err(|e| RpcErr::new("invalid_args", e.to_string()))?;
            let _ = events_tx.send(HostEvent::SceneChanged {
                revision: res.revision,
            });
            serde_json::to_value(res).map_err(|e| RpcErr::new("internal", e.to_string()))
        }
        "redo" => {
            let res = engine
                .redo()
                .await
                .map_err(|e| RpcErr::new("invalid_args", e.to_string()))?;
            let _ = events_tx.send(HostEvent::SceneChanged {
                revision: res.revision,
            });
            serde_json::to_value(res).map_err(|e| RpcErr::new("internal", e.to_string()))
        }
        "save" => {
            let snap = engine
                .save()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            Ok(json!({
                "saved": true,
                "revision": snap.revision,
                "unsaved": snap.unsaved,
                "document": sanitize_document_label(&snap.document),
            }))
        }
        "camera" => {
            let cmd: CameraCommand = serde_json::from_value(params)
                .map_err(|e| RpcErr::new("invalid_args", format!("Invalid camera args: {e}")))?;
            let snap = engine
                .agent_camera(cmd)
                .await
                .map_err(|e| classify_engine_error(&e.to_string()))?;
            let _ = events_tx.send(HostEvent::ViewportChanged {
                frame_seq: snap.frame_seq,
            });
            Ok(json!({
                "camera": snap.camera,
                "camera_mode": snap.camera_mode,
                "bookmarks": snap.bookmarks,
                "frame_seq": snap.frame_seq,
            }))
        }
        "pick_screen" => {
            let x = params
                .get("x")
                .and_then(Value::as_f64)
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing numeric `x` in [0, 1]."))?
                .clamp(0.0, 1.0) as f32;
            let y = params
                .get("y")
                .and_then(Value::as_f64)
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing numeric `y` in [0, 1]."))?
                .clamp(0.0, 1.0) as f32;
            let highlight = params
                .get("highlight")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let hit = engine
                .pick(x, y, highlight, false)
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            if highlight {
                let _ = engine.render(None, 2).await;
            }
            serde_json::to_value(hit).map_err(|e| RpcErr::new("internal", e.to_string()))
        }
        "focus" => {
            let prim_path = params
                .get("prim_path")
                .and_then(Value::as_str)
                .map(String::from);
            let status = params
                .get("status")
                .and_then(Value::as_str)
                .map(String::from);
            let markers = match params.get("markers") {
                Some(Value::Null) => Some(Vec::new()),
                Some(v) => Some(
                    serde_json::from_value::<Vec<MarkerInput>>(v.clone())
                        .map_err(|e| RpcErr::new("invalid_args", format!("Invalid markers: {e}")))?,
                ),
                None => None,
            };
            let snap = engine
                .set_focus(prim_path, status, markers)
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = events_tx.send(HostEvent::ViewportChanged {
                frame_seq: snap.frame_seq,
            });
            Ok(json!({
                "agent_focus_prim": snap.agent_focus_prim,
                "agent_status": snap.agent_status,
                "markers": snap.markers,
                "frame_seq": snap.frame_seq,
            }))
        }
        "viewport_settings" => {
            if let Some(time_code) = params.get("time_code").and_then(Value::as_f64) {
                engine
                    .set_time(time_code)
                    .await
                    .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            }
            if params
                .get("return_camera_to_agent")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let _ = engine.set_camera_mode(CameraControlMode::Agent).await;
            }
            if let Some(sb) = params.get("show_before").and_then(Value::as_bool) {
                let _ = engine.set_show_before(sb).await;
            }
            let width = params.get("width").and_then(Value::as_u64).map(|v| v as u32);
            let height = params.get("height").and_then(Value::as_u64).map(|v| v as u32);
            let studio_light = params.get("studio_light").and_then(Value::as_bool);
            let exposure = params.get("exposure").and_then(Value::as_f64);
            let focal_length_mm = params.get("focal_length_mm").and_then(Value::as_f64);
            let denoiser = params.get("denoiser").and_then(Value::as_bool);
            let max_samples = params.get("max_samples").and_then(Value::as_u64).map(|v| v as u32);
            let dlss_mode = params.get("dlss_mode").and_then(Value::as_str).map(String::from);
            let render_mode = params.get("render_mode").and_then(Value::as_str).map(RenderMode::parse);
            let _snap = engine
                .update_settings(SettingsPatch {
                    width,
                    height,
                    render_mode,
                    dlss_mode,
                    studio_light,
                    exposure,
                    focal_length_mm,
                    denoiser,
                    max_samples,
                })
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = engine.render(None, 2).await;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = events_tx.send(HostEvent::ViewportChanged {
                frame_seq: snap.frame_seq,
            });
            Ok(context_json(&snap, direct_stream))
        }
        "snapshot" => {
            let samples = params
                .get("samples")
                .and_then(Value::as_u64)
                .unwrap_or(4)
                .clamp(1, 64) as u32;
            let frame = engine
                .render(None, samples)
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let png = encode_png(&frame).map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            Ok(json!({
                "mime": "image/png",
                "width": frame.width,
                "height": frame.height,
                "render_ms": frame.render_ms,
                "accumulated_frames": frame.accumulated_frames,
                "revision": snap.revision,
                "camera": snap.camera,
                "camera_mode": snap.camera_mode,
                "data_base64": B64.encode(png),
            }))
        }
        "viewport_frame" => {
            let format = params
                .get("format")
                .and_then(Value::as_str)
                .unwrap_or("jpeg");
            let quality = params
                .get("quality")
                .and_then(Value::as_u64)
                .unwrap_or(82)
                .clamp(35, 95) as u8;
            let before = params.get("before").and_then(Value::as_bool).unwrap_or(false);
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let want_before = before || snap.show_before;
            let frame = engine
                .latest_frame(want_before)
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            if format == "rgba_local" {
                // Local desktop clients use `direct_shm` instead of HTTP; fall back to JPEG if called directly.
                let jpeg = encode_jpeg(&frame, quality)
                    .map_err(|e| RpcErr::new("internal", e.to_string()))?;
                return Ok(json!({
                    "mime": "image/jpeg",
                    "width": frame.width,
                    "height": frame.height,
                    "frame_seq": frame.seq,
                    "render_ms": frame.render_ms,
                    "data_base64": B64.encode(jpeg),
                    "state": context_json(&snap, direct_stream),
                }));
            }
            let (mime, payload) = match format {
                "png" => (
                    "image/png",
                    encode_png(&frame).map_err(|e| RpcErr::new("internal", e.to_string()))?,
                ),
                "rgba" => ("application/octet-stream", frame.rgba.clone()),
                _ => (
                    "image/jpeg",
                    encode_jpeg(&frame, quality).map_err(|e| RpcErr::new("internal", e.to_string()))?,
                ),
            };
            Ok(json!({
                "mime": mime,
                "width": frame.width,
                "height": frame.height,
                "frame_seq": frame.seq,
                "render_ms": frame.render_ms,
                "data_base64": B64.encode(payload),
                "state": context_json(&snap, direct_stream),
            }))
        }
        "viewport_input" => {
            let kind = params
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing `kind`."))?;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let mut cam: OrbitCamera = snap.camera;
            match kind {
                "orbit" => {
                    let dx = params.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
                    let dy = params.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                    cam.orbit(dx, dy);
                    let _ = engine.render_with_owner(Some(cam), true, 1).await;
                }
                "pan" => {
                    let dx = params.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
                    let dy = params.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                    cam.pan(dx, dy);
                    let _ = engine.render_with_owner(Some(cam), true, 1).await;
                }
                "zoom" => {
                    let factor = params
                        .get("factor")
                        .and_then(Value::as_f64)
                        .unwrap_or(1.0)
                        .clamp(0.2, 5.0);
                    cam.zoom(factor);
                    let _ = engine.render_with_owner(Some(cam), true, 1).await;
                }
                "settle" => {
                    let samples = params
                        .get("samples")
                        .and_then(Value::as_u64)
                        .unwrap_or(4)
                        .clamp(1, 16) as u32;
                    let _ = engine.render(None, samples).await;
                }
                "pick" => {
                    let x = params.get("x").and_then(Value::as_f64).unwrap_or(0.5).clamp(0.0, 1.0) as f32;
                    let y = params.get("y").and_then(Value::as_f64).unwrap_or(0.5).clamp(0.0, 1.0) as f32;
                    let _ = engine.pick(x, y, true, true).await;
                    let _ = engine.render(None, 2).await;
                }
                "return_to_agent" => {
                    let _ = engine.set_camera_mode(CameraControlMode::Agent).await;
                }
                "toggle_before" => {
                    let _ = engine.set_show_before(!snap.show_before).await;
                }
                "undo" => {
                    let _ = engine.undo().await;
                }
                "redo" => {
                    let _ = engine.redo().await;
                }
                "camera_preset" => {
                    let preset = params.get("preset").and_then(Value::as_str).unwrap_or("reset");
                    if preset.eq_ignore_ascii_case("reset") {
                        let _ = engine.reset_camera().await;
                    } else {
                        let p = match preset.to_ascii_lowercase().as_str() {
                            "front" => Some(CameraPreset::Front),
                            "back" => Some(CameraPreset::Back),
                            "left" => Some(CameraPreset::Left),
                            "right" => Some(CameraPreset::Right),
                            "top" => Some(CameraPreset::Top),
                            "iso" => Some(CameraPreset::Iso),
                            "hero" => Some(CameraPreset::Hero),
                            _ => None,
                        };
                        if let Some(p) = p {
                            cam.apply_preset(p);
                            let _ = engine.set_camera(cam, true).await;
                        }
                    }
                    let _ = engine.render(None, 2).await;
                }
                "set_time" => {
                    if let Some(tc) = params.get("time_code").and_then(Value::as_f64) {
                        let _ = engine.set_time(tc).await;
                        let _ = engine.render(None, 1).await;
                    }
                }
                "resize" => {
                    let w = params.get("width").and_then(Value::as_u64).map(|v| v as u32);
                    let h = params.get("height").and_then(Value::as_u64).map(|v| v as u32);
                    let _ = engine
                        .update_settings(SettingsPatch {
                            width: w,
                            height: h,
                            ..SettingsPatch::default()
                        })
                        .await;
                    let _ = engine.render(None, 2).await;
                }
                other => return Err(RpcErr::new("invalid_args", format!("Unknown input kind: {other}"))),
            }
            let updated = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = events_tx.send(HostEvent::ViewportChanged {
                frame_seq: updated.frame_seq,
            });
            Ok(context_json(&updated, direct_stream))
        }
        "open_scene" => {
            let path = params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcErr::new("invalid_args", "Missing `path`."))?;
            let snap = engine
                .open_scene(PathBuf::from(path))
                .await
                .map_err(|e| RpcErr::new("invalid_args", e.to_string()))?;
            let _ = events_tx.send(HostEvent::SceneChanged {
                revision: snap.revision,
            });
            Ok(context_json(&snap, direct_stream))
        }
        "reload" => {
            let _snap = engine
                .reload()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = engine.render(None, 2).await;
            let snap = engine
                .snapshot()
                .await
                .map_err(|e| RpcErr::new("internal", e.to_string()))?;
            let _ = events_tx.send(HostEvent::SceneChanged {
                revision: snap.revision,
            });
            Ok(context_json(&snap, direct_stream))
        }
        "shutdown" => {
            let _ = shutdown_tx.send(true);
            Ok(json!({ "status": "stopping" }))
        }
        _ => Err(RpcErr::new("method_not_found", format!("Unknown host method: {method}"))),
    }
}

fn classify_engine_error(msg: &str) -> RpcErr {
    if msg.starts_with("stale_revision") {
        RpcErr::with_data("stale_revision", msg, json!({}))
    } else if msg.starts_with("mode_conflict") {
        RpcErr::new("mode_conflict", msg)
    } else {
        RpcErr::new("invalid_args", msg)
    }
}

pub fn instance_id() -> &'static str {
    static INSTANCE_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    INSTANCE_ID
        .get_or_init(|| format!("usd_{}", generate_hex_secret(8)))
        .as_str()
}

pub fn context_json(snap: &EngineSnapshot, direct_stream: Option<&DirectStreamInfo>) -> Value {
    let mut obj = json!({
        "instance_id": instance_id(),
        "document": sanitize_document_label(&snap.document),
        "scene_path": snap.scene_path,
        "unsaved": snap.unsaved,
        "revision": snap.revision,
        "frame_seq": snap.frame_seq,
        "camera": snap.camera,
        "camera_mode": snap.camera_mode,
        "bookmarks": snap.bookmarks,
        "settings": snap.settings,
        "picked": snap.picked,
        "agent_status": snap.agent_status,
        "agent_focus_prim": snap.agent_focus_prim,
        "markers": snap.markers,
        "visible_prims": snap.visible_prims,
        "undo_depth": snap.undo_depth,
        "redo_depth": snap.redo_depth,
        "has_before_frame": snap.has_before_frame,
        "show_before": snap.show_before,
        "last_render_ms": snap.last_render_ms,
    });
    if let (Some(ds), Some(map)) = (direct_stream, obj.as_object_mut()) {
        map.insert(
            "direct_stream".into(),
            json!({
                "port": ds.port,
                "token": ds.token,
            }),
        );
    }
    obj
}

pub fn encode_png(frame: &RenderedFrame) -> Result<Vec<u8>> {
    let mut png = Vec::new();
    let enc = PngEncoder::new(&mut png);
    enc.write_image(&frame.rgba, frame.width, frame.height, ColorType::Rgba8.into())?;
    Ok(png)
}

pub fn encode_jpeg(frame: &RenderedFrame, quality: u8) -> Result<Vec<u8>> {
    let mut rgb = Vec::with_capacity((frame.width * frame.height * 3) as usize);
    for px in frame.rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut jpg = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut jpg, quality);
    enc.encode(&rgb, frame.width, frame.height, ColorType::Rgb8.into())?;
    Ok(jpg)
}

// ---------------------------------------------------------------------------
// OpenCode Service Discovery & Advertiser (pure Rust, loopback-only, no proxy)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct DiscoveredService {
    host: String,
    port: u16,
    password: Option<String>,
}

pub fn spawn_advertiser(
    engine: EngineHandle,
    info: LinkInfo,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    if std::env::var("OPENCODE_USD_OFFER").ok().as_deref() == Some("0") {
        return;
    }

    tokio::spawn(async move {
        let mut tick = tokio::time::interval(RENEW_INTERVAL);
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        withdraw_all(&info.offer_key, &info.token).await;
                        break;
                    }
                }
                _ = tick.tick() => {
                    if let Ok(snap) = engine.snapshot().await {
                        let label = sanitize_document_label(&snap.document);
                        advertise_all(&info, &label).await;
                    }
                }
            }
        }
    });
}

fn user_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn opencode_state_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home().map(|h| h.join(".local").join("state")))?;
    Some(base.join("opencode"))
}

fn opencode_config_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home().map(|h| h.join(".config")))?;
    Some(base.join("opencode"))
}

async fn discover_services() -> Vec<DiscoveredService> {
    let Some(dir) = opencode_state_dir() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let valid = name == "service.json"
            || (name.starts_with("service-") && name.ends_with(".json") && name.len() <= 80);
        if !valid {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(url) = val.get("url").and_then(Value::as_str) else {
            continue;
        };
        let Some(pid) = val.get("pid").and_then(Value::as_u64) else {
            continue;
        };
        let Some(version) = val.get("version").and_then(Value::as_str) else {
            continue;
        };
        let Some((host, port)) = parse_loopback_url(url) else {
            continue;
        };
        let password = val.get("password").and_then(Value::as_str).map(String::from);
        let svc = DiscoveredService {
            host,
            port,
            password,
        };
        if let Ok((200, info)) = http_json(&svc, "GET", "/api/info", None).await {
            let info_pid = info.get("pid").and_then(Value::as_u64);
            let info_ver = info.get("version").and_then(Value::as_str);
            if info_pid == Some(pid) && info_ver == Some(version) {
                found.push(svc);
            }
        }
    }
    found
}

fn parse_loopback_url(url: &str) -> Option<(String, u16)> {
    let rest = url.strip_prefix("http://")?;
    let authority = rest.split('/').next()?;
    if let Some(bracketed) = authority.strip_prefix("[::1]:") {
        let port = bracketed.parse::<u16>().ok()?;
        return Some(("::1".to_string(), port));
    }
    let (host, port_s) = authority.rsplit_once(':')?;
    if host != "127.0.0.1" {
        return None;
    }
    let port = port_s.parse::<u16>().ok()?;
    Some((host.to_string(), port))
}

fn url_encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

async fn advertise_all(info: &LinkInfo, label: &str) {
    let Some(cfg_dir) = opencode_config_dir() else {
        return;
    };
    let dir_str = cfg_dir.to_string_lossy().into_owned();
    let query = format!("location%5Bdirectory%5D={}", url_encode_component(&dir_str));
    let offer = json!({
        "input": {
            "host": "127.0.0.1",
            "port": info.port,
            "token": info.token,
            "script_handle": info.script_handle,
            "label": label,
            "protocol": HOST_PROTOCOL,
            "offer_key": info.offer_key,
        }
    });
    for svc in discover_services().await {
        let status_path = format!("/api/rpc/{RPC_ID}/status?{query}");
        if let Ok((200, body)) = http_json(&svc, "POST", &status_path, Some(&json!({ "input": {} }))).await {
            if body.get("output").is_some() {
                let adv_path = format!("/api/rpc/{RPC_ID}/advertise?{query}");
                let _ = http_json(&svc, "POST", &adv_path, Some(&offer)).await;
            }
        }
    }
}

async fn withdraw_all(offer_key: &str, token: &str) {
    let Some(cfg_dir) = opencode_config_dir() else {
        return;
    };
    let dir_str = cfg_dir.to_string_lossy().into_owned();
    let query = format!("location%5Bdirectory%5D={}", url_encode_component(&dir_str));
    let payload = json!({
        "input": {
            "offer_key": offer_key,
            "token": token,
        }
    });
    for svc in discover_services().await {
        let path = format!("/api/rpc/{RPC_ID}/withdraw?{query}");
        let _ = http_json(&svc, "POST", &path, Some(&payload)).await;
    }
}

async fn http_json(
    svc: &DiscoveredService,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<(u16, Value)> {
    let addr = if svc.host == "::1" {
        format!("[::1]:{}", svc.port)
    } else {
        format!("{}:{}", svc.host, svc.port)
    };
    let mut stream = tokio::time::timeout(HTTP_TIMEOUT, TcpStream::connect(&addr))
        .await
        .map_err(|_| anyhow!("connect timeout"))??;
    let payload = match body {
        Some(v) => serde_json::to_vec(v)?,
        None => Vec::new(),
    };
    let host_hdr = if svc.host == "::1" {
        format!("[::1]:{}", svc.port)
    } else {
        format!("{}:{}", svc.host, svc.port)
    };
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        payload.len()
    );
    if let Some(pw) = &svc.password {
        let auth = B64.encode(format!("opencode:{pw}"));
        req.push_str(&format!("Authorization: Basic {auth}\r\n"));
    }
    req.push_str("\r\n");

    let resp = tokio::time::timeout(HTTP_TIMEOUT, async {
        stream.write_all(req.as_bytes()).await?;
        if !payload.is_empty() {
            stream.write_all(&payload).await?;
        }
        stream.flush().await?;
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await?;
        Ok::<Vec<u8>, std::io::Error>(resp)
    })
    .await
    .map_err(|_| anyhow!("http timeout"))??;
    Ok(parse_http_response(&resp)?)
}

fn parse_http_response(raw: &[u8]) -> std::io::Result<(u16, Value)> {
    let Some(sep) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "missing HTTP header separator",
        ));
    };
    let header_str = std::str::from_utf8(&raw[..sep]).unwrap_or("");
    let status = header_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let is_chunked = header_str
        .lines()
        .any(|l| l.to_ascii_lowercase().contains("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked"));
    let body_raw = &raw[sep + 4..];
    let decoded;
    let body_bytes = if is_chunked {
        decoded = decode_chunked(body_raw);
        &decoded[..]
    } else {
        body_raw
    };
    let val = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
    Ok((status, val))
}

fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(pos) = input.windows(2).position(|w| w == b"\r\n") {
        let size_line = std::str::from_utf8(&input[..pos]).unwrap_or("").trim();
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(hex, 16) else {
            break;
        };
        if size == 0 {
            break;
        }
        let start = pos + 2;
        if start + size > input.len() {
            break;
        }
        out.extend_from_slice(&input[start..start + size]);
        let next = start + size;
        input = if input.get(next..next + 2) == Some(b"\r\n") {
            &input[next + 2..]
        } else {
            &input[next..]
        };
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_json_sorts_keys_deterministically() {
        let caps = host_capabilities();
        let canon = canonical_json(&caps);
        assert!(canon.starts_with("{\"background\":false,\"methods\":["));
        let hash = capability_hash(&caps);
        assert_eq!(hash.len(), 64);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parses_loopback_urls_strictly() {
        assert_eq!(
            parse_loopback_url("http://127.0.0.1:4096"),
            Some(("127.0.0.1".into(), 4096))
        );
        assert_eq!(
            parse_loopback_url("http://[::1]:4096/api"),
            Some(("::1".into(), 4096))
        );
        assert_eq!(parse_loopback_url("http://localhost:4096"), None);
        assert_eq!(parse_loopback_url("https://127.0.0.1:4096"), None);
        assert_eq!(parse_loopback_url("http://192.168.1.5:4096"), None);
    }
}
