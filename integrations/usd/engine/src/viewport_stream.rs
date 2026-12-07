//! Direct local binary loopback stream for native viewport rendering (zero HTTP, zero temp files).
//!
//! Wire protocol (127.0.0.1, TCP_NODELAY):
//! - Client -> Host:
//!   1. First line: `{"token":"<hex>"}\n`
//!   2. Subsequent lines: NDJSON interactive commands (`orbit`, `pan`, `zoom`, `pick`, `settings`, ...)
//! - Host -> Client:
//!   Length-prefixed binary packets: `[tag: u8][len: u32 LE][payload: len bytes]`
//!   - `tag = 1` (`FRAME_RGBA8`): `[seq: u64 LE][w: u32 LE][h: u32 LE][acc: u32 LE][ms_x100: u32 LE][converged: u8][rgba]`
//!   - `tag = 2` (`STATE_JSON`): UTF-8 JSON state snapshot

use crate::camera::{CameraControlMode, CameraPreset, OrbitCamera};
use crate::engine::{EngineHandle, RenderMode, RenderedFrame, SettingsPatch};
use crate::link::{HostEvent, constant_time_eq, context_json, generate_hex_secret, instance_id};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, watch};

const TAG_FRAME_RGBA8: u8 = 1;
const TAG_STATE_JSON: u8 = 2;
const MAX_CMD_BYTES: usize = 64 * 1024;
const SETTLE_DELAY_MS: u64 = 90;

#[derive(Clone, Debug, Serialize)]
pub struct DirectStreamInfo {
    pub port: u16,
    pub token: String,
}

#[derive(Deserialize)]
struct Handshake {
    token: String,
}

#[derive(Deserialize, Debug)]
struct StreamCommand {
    expected_instance_id: Option<String>,
    #[serde(flatten)]
    cmd: InputCmd,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum InputCmd {
    Orbit {
        dx: f64,
        dy: f64,
    },
    Pan {
        dx: f64,
        dy: f64,
    },
    Zoom {
        factor: f64,
    },
    Pick {
        x: f64,
        y: f64,
    },
    CameraPreset {
        preset: String,
    },
    ReturnToAgent,
    ToggleBefore,
    Undo,
    Redo,
    SetTime {
        time_code: f64,
    },
    Focus {
        prim_path: String,
    },
    Settings {
        width: Option<u32>,
        height: Option<u32>,
        render_mode: Option<String>,
        dlss_mode: Option<String>,
        studio_light: Option<bool>,
        exposure: Option<f64>,
        focal_length_mm: Option<f64>,
        denoiser: Option<bool>,
        max_samples: Option<u32>,
    },
    Refresh,
    Stop,
}

pub async fn start_viewport_stream(
    engine: EngineHandle,
    events_tx: broadcast::Sender<HostEvent>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<DirectStreamInfo> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .context("bind direct viewport stream TCP loopback")?;
    let port = listener.local_addr()?.port();
    let token = generate_hex_secret(32);

    let info = DirectStreamInfo {
        port,
        token: token.clone(),
    };

    let shared_token = Arc::new(token);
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
                    let _ = stream.set_nodelay(true);
                    let eng = engine.clone();
                    let ev = events_tx.clone();
                    let tok = shared_token.clone();
                    let stx = shutdown_tx.clone();
                    let shut = shutdown_rx.clone();
                    tokio::spawn(async move {
                        let _ = handle_client(stream, eng, ev, tok, stx, shut).await;
                    });
                }
            }
        }
    });

    Ok(info)
}

async fn write_frame_packet(
    writer: &mut tokio::net::tcp::OwnedWriteHalf,
    frame: &RenderedFrame,
) -> Result<()> {
    let rgba_len = (frame.width as usize)
        .saturating_mul(frame.height as usize)
        .saturating_mul(4);
    if rgba_len == 0 || frame.rgba.len() < rgba_len {
        return Ok(());
    }
    let payload_len = (25 + rgba_len) as u32;
    let ms_x100 = (frame.render_ms.max(0.0) * 100.0).round() as u32;

    let mut hdr = [0u8; 30];
    hdr[0] = TAG_FRAME_RGBA8;
    hdr[1..5].copy_from_slice(&payload_len.to_le_bytes());
    hdr[5..13].copy_from_slice(&frame.seq.to_le_bytes());
    hdr[13..17].copy_from_slice(&frame.width.to_le_bytes());
    hdr[17..21].copy_from_slice(&frame.height.to_le_bytes());
    hdr[21..25].copy_from_slice(&frame.accumulated_frames.to_le_bytes());
    hdr[25..29].copy_from_slice(&ms_x100.to_le_bytes());
    hdr[29] = u8::from(frame.converged);

    writer.write_all(&hdr).await?;
    writer.write_all(&frame.rgba[..rgba_len]).await?;
    writer.flush().await?;
    Ok(())
}

async fn write_state_packet(
    writer: &mut tokio::net::tcp::OwnedWriteHalf,
    state: &Value,
) -> Result<()> {
    let bytes = serde_json::to_vec(state)?;
    let mut hdr = [0u8; 5];
    hdr[0] = TAG_STATE_JSON;
    hdr[1..5].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    writer.write_all(&hdr).await?;
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    Ok(())
}

fn parse_preset(raw: &str) -> Option<CameraPreset> {
    match raw.to_ascii_lowercase().as_str() {
        "front" => Some(CameraPreset::Front),
        "back" => Some(CameraPreset::Back),
        "left" => Some(CameraPreset::Left),
        "right" => Some(CameraPreset::Right),
        "top" => Some(CameraPreset::Top),
        "iso" => Some(CameraPreset::Iso),
        "hero" => Some(CameraPreset::Hero),
        _ => None,
    }
}

async fn handle_client(
    stream: TcpStream,
    engine: EngineHandle,
    events_tx: broadcast::Sender<HostEvent>,
    expected_token: Arc<String>,
    shutdown_tx: watch::Sender<bool>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<()> {
    let (reader, mut writer) = stream.into_split();
    let mut buf_reader = BufReader::new(reader);

    // 1. Handshake line: {"token":"..."}
    let mut line = Vec::with_capacity(256);
    let n = buf_reader.read_until(b'\n', &mut line).await?;
    if n == 0 || line.len() > MAX_CMD_BYTES {
        return Ok(());
    }
    let Ok(hs) = serde_json::from_slice::<Handshake>(&line) else {
        return Ok(());
    };
    if !constant_time_eq(&hs.token, &expected_token) {
        return Ok(());
    }

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<InputCmd>();
    let expected_id = instance_id();
    let reader_task = tokio::spawn(async move {
        let mut buf = Vec::with_capacity(512);
        loop {
            buf.clear();
            let Ok(n) = buf_reader.read_until(b'\n', &mut buf).await else {
                break;
            };
            if n == 0 || buf.len() > MAX_CMD_BYTES {
                break;
            }
            if let Ok(env) = serde_json::from_slice::<StreamCommand>(&buf) {
                if env
                    .expected_instance_id
                    .as_deref()
                    .is_some_and(|id| id != expected_id)
                {
                    continue;
                }
                if cmd_tx.send(env.cmd).is_err() {
                    break;
                }
            }
        }
    });

    let mut events_rx = events_tx.subscribe();

    // Push initial frame + state immediately.
    let snap = engine.snapshot().await?;
    let mut cam: OrbitCamera = snap.camera;
    let initial_frame = engine.latest_frame(snap.show_before).await?;
    write_frame_packet(&mut writer, &initial_frame).await?;
    write_state_packet(&mut writer, &context_json(&snap, None)).await?;

    let mut pending_refine = !snap.show_before && !initial_frame.converged;
    let mut refine_deadline = tokio::time::Instant::now() + Duration::from_millis(SETTLE_DELAY_MS);
    let mut current_acc = initial_frame.accumulated_frames;
    let mut max_samples = snap.settings.max_samples;
    let mut show_before = snap.show_before;

    loop {
        let sleep_refine = async {
            if pending_refine && !show_before && current_acc < max_samples {
                tokio::time::sleep_until(refine_deadline).await;
            } else {
                std::future::pending::<()>().await;
            }
        };

        tokio::select! {
            biased;
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            maybe_cmd = cmd_rx.recv() => {
                let Some(first) = maybe_cmd else { break };
                let mut batch = vec![first];
                while let Ok(next) = cmd_rx.try_recv() {
                    batch.push(next);
                }

                let mut cam_dirty = false;
                let mut state_dirty = false;
                let mut latest_frame: Option<RenderedFrame> = None;

                for cmd in batch {
                    match cmd {
                        InputCmd::Orbit { dx, dy } => {
                            cam.orbit(dx, dy);
                            cam_dirty = true;
                        }
                        InputCmd::Pan { dx, dy } => {
                            cam.pan(dx, dy);
                            cam_dirty = true;
                        }
                        InputCmd::Zoom { factor } => {
                            cam.zoom(factor.clamp(0.2, 5.0));
                            cam_dirty = true;
                        }
                        InputCmd::Pick { x, y } => {
                            if cam_dirty {
                                let _ = engine.set_camera(cam, true).await;
                                cam_dirty = false;
                            }
                            let _ = engine
                                .pick(x.clamp(0.0, 1.0) as f32, y.clamp(0.0, 1.0) as f32, true, true)
                                .await;
                            if let Ok(f) = engine.render(None, 1).await {
                                latest_frame = Some(f);
                            }
                            state_dirty = true;
                        }
                        InputCmd::CameraPreset { preset } => {
                            if preset.eq_ignore_ascii_case("reset") {
                                if let Ok(s) = engine.reset_camera().await {
                                    cam = s.camera;
                                }
                            } else if let Some(p) = parse_preset(&preset) {
                                cam.apply_preset(p);
                                let _ = engine.set_camera(cam, true).await;
                            }
                            cam_dirty = false;
                            if let Ok(f) = engine.render(None, 2).await {
                                latest_frame = Some(f);
                            }
                            state_dirty = true;
                        }
                        InputCmd::ReturnToAgent => {
                            let _ = engine.set_camera_mode(CameraControlMode::Agent).await;
                            state_dirty = true;
                        }
                        InputCmd::ToggleBefore => {
                            if let Ok(s) = engine.snapshot().await {
                                if let Ok(updated) = engine.set_show_before(!s.show_before).await {
                                    show_before = updated.show_before;
                                    if let Ok(f) = engine.latest_frame(show_before).await {
                                        latest_frame = Some(f);
                                    }
                                }
                            }
                            state_dirty = true;
                        }
                        InputCmd::Undo => {
                            if engine.undo().await.is_ok() {
                                if let Ok(s) = engine.snapshot().await {
                                    cam = s.camera;
                                    show_before = s.show_before;
                                }
                                if let Ok(f) = engine.latest_frame(false).await {
                                    latest_frame = Some(f);
                                }
                                state_dirty = true;
                            }
                        }
                        InputCmd::Redo => {
                            if engine.redo().await.is_ok() {
                                if let Ok(s) = engine.snapshot().await {
                                    cam = s.camera;
                                    show_before = s.show_before;
                                }
                                if let Ok(f) = engine.latest_frame(false).await {
                                    latest_frame = Some(f);
                                }
                                state_dirty = true;
                            }
                        }
                        InputCmd::SetTime { time_code } => {
                            if engine.set_time(time_code).await.is_ok() {
                                if let Ok(f) = engine.render(None, 1).await {
                                    latest_frame = Some(f);
                                }
                                state_dirty = true;
                            }
                        }
                        InputCmd::Focus { prim_path } => {
                            let _ = engine.set_focus(Some(prim_path), None, None).await;
                            if let Ok(f) = engine.latest_frame(false).await {
                                latest_frame = Some(f);
                            }
                            state_dirty = true;
                        }
                        InputCmd::Settings {
                            width,
                            height,
                            render_mode,
                            dlss_mode,
                            studio_light,
                            exposure,
                            focal_length_mm,
                            denoiser,
                            max_samples: req_samples,
                        } => {
                            let patch = SettingsPatch {
                                width,
                                height,
                                render_mode: render_mode.as_deref().map(RenderMode::parse),
                                dlss_mode,
                                studio_light,
                                exposure,
                                focal_length_mm,
                                denoiser,
                                max_samples: req_samples,
                            };
                            if let Ok(s) = engine.update_settings(patch).await {
                                cam = s.camera;
                                max_samples = s.settings.max_samples;
                                if let Ok(f) = engine.render(None, 2).await {
                                    latest_frame = Some(f);
                                }
                                state_dirty = true;
                            }
                        }
                        InputCmd::Refresh => {
                            if let Ok(s) = engine.snapshot().await {
                                cam = s.camera;
                                max_samples = s.settings.max_samples;
                                show_before = s.show_before;
                                if let Ok(f) = engine.latest_frame(show_before).await {
                                    latest_frame = Some(f);
                                }
                                state_dirty = true;
                            }
                        }
                        InputCmd::Stop => {
                            let _ = shutdown_tx.send(true);
                            reader_task.abort();
                            return Ok(());
                        }
                    }
                }

                if cam_dirty {
                    if let Ok(f) = engine.render_with_owner(Some(cam), true, 1).await {
                        latest_frame = Some(f);
                    }
                    state_dirty = true;
                }

                if let Some(frame) = latest_frame {
                    current_acc = frame.accumulated_frames;
                    pending_refine = !show_before && !frame.converged && current_acc < max_samples;
                    refine_deadline = tokio::time::Instant::now() + Duration::from_millis(SETTLE_DELAY_MS);
                    if write_frame_packet(&mut writer, &frame).await.is_err() {
                        break;
                    }
                }

                if state_dirty {
                    if let Ok(s) = engine.snapshot().await {
                        max_samples = s.settings.max_samples;
                        show_before = s.show_before;
                        if write_state_packet(&mut writer, &context_json(&s, None)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            evt = events_rx.recv() => {
                if evt.is_ok() {
                    if let Ok(s) = engine.snapshot().await {
                        cam = s.camera;
                        max_samples = s.settings.max_samples;
                        show_before = s.show_before;
                        if let Ok(frame) = engine.latest_frame(show_before).await {
                            current_acc = frame.accumulated_frames;
                            pending_refine = !show_before && !frame.converged && current_acc < max_samples;
                            refine_deadline = tokio::time::Instant::now() + Duration::from_millis(SETTLE_DELAY_MS);
                            if write_frame_packet(&mut writer, &frame).await.is_err() {
                                break;
                            }
                        }
                        if write_state_packet(&mut writer, &context_json(&s, None)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            _ = sleep_refine => {
                match engine.render(None, 1).await {
                    Ok(frame) => {
                        current_acc = frame.accumulated_frames;
                        pending_refine = !show_before && !frame.converged && current_acc < max_samples;
                        refine_deadline = tokio::time::Instant::now() + Duration::from_millis(12);
                        if write_frame_packet(&mut writer, &frame).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        pending_refine = false;
                    }
                }
            }
        }
    }

    reader_task.abort();
    Ok(())
}
