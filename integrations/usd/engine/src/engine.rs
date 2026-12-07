use crate::camera::{CameraBookmark, CameraControlMode, CameraPreset, OrbitCamera};
use crate::scene::{ApplySummary, PrimDetail, PrimTreeNode, SceneDocument, UsdOp, VisiblePrim};
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::ffi::{CStr, CString, c_char, c_int};
use std::path::{Path, PathBuf};
use tokio::sync::{mpsc, oneshot};

#[repr(C)]
struct PrevisEngine {
    _private: [u8; 0],
}

#[repr(C)]
struct PrevisFrameC {
    width: u32,
    height: u32,
    rgba_ptr: *const u8,
    rgba_len: usize,
    render_ms: f64,
    accumulated_frames: u32,
    converged: u8,
}

#[repr(C)]
struct PrevisPickHitC {
    hit: u8,
    prim_path: [c_char; 512],
    world_pos: [f64; 3],
    world_normal: [f64; 3],
}

unsafe extern "C" {
    fn previs_create(
        ovrtx_root: *const c_char,
        ovstage_root: *const c_char,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> *mut PrevisEngine;
    fn previs_destroy(engine: *mut PrevisEngine);
    fn previs_load_usda_string(
        engine: *mut PrevisEngine,
        usda_utf8: *const c_char,
        usda_len: usize,
        render_product_path: *const c_char,
        render_var_path: *const c_char,
        camera_prim_path: *const c_char,
        time_code: f64,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn previs_set_camera_xform(
        engine: *mut PrevisEngine,
        matrix16: *const f64,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn previs_set_time_code(
        engine: *mut PrevisEngine,
        time_code: f64,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn previs_set_selection(
        engine: *mut PrevisEngine,
        prim_path_or_null: *const c_char,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn previs_render_frame(
        engine: *mut PrevisEngine,
        steps: u32,
        out_frame: *mut PrevisFrameC,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
    fn previs_pick(
        engine: *mut PrevisEngine,
        ndc_x: f32,
        ndc_y: f32,
        width: u32,
        height: u32,
        out_hit: *mut PrevisPickHitC,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> c_int;
}

const RENDER_PRODUCT_PATH: &str = "/__Previs/Render/Product";
const RENDER_VAR_PATH: &str = "/__Previs/Render/LdrColor";
const CAMERA_PRIM_PATH: &str = "/__Previs/Camera";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RenderMode {
    RealTimePathTracing,
    PathTracing,
    MinimalRendering,
}

impl RenderMode {
    pub fn as_usd_token(self) -> &'static str {
        match self {
            Self::RealTimePathTracing => "RealTimePathTracing",
            Self::PathTracing => "PathTracing",
            Self::MinimalRendering => "MinimalRendering",
        }
    }

    pub fn parse(raw: &str) -> Self {
        let lower = raw.trim().to_ascii_lowercase();
        match lower.as_str() {
            "pathtracing" | "pt" => Self::PathTracing,
            "minimalrendering" | "minimal" => Self::MinimalRendering,
            _ => Self::RealTimePathTracing,
        }
    }
}

pub fn normalize_dlss_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "performance" | "perf" => "performance",
        "balanced" | "bal" => "balanced",
        "quality" | "qual" => "quality",
        "rtxaa" => "rtxaa",
        _ => "auto",
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SceneSettings {
    pub width: u32,
    pub height: u32,
    pub render_mode: RenderMode,
    pub dlss_mode: String,
    pub studio_light: bool,
    pub exposure: f64,
    pub denoiser: bool,
    pub max_samples: u32,
    pub time_code: f64,
    pub start_time_code: f64,
    pub end_time_code: f64,
    pub up_axis: String,
    pub meters_per_unit: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SettingsPatch {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub render_mode: Option<RenderMode>,
    pub dlss_mode: Option<String>,
    pub studio_light: Option<bool>,
    pub exposure: Option<f64>,
    pub focal_length_mm: Option<f64>,
    pub denoiser: Option<bool>,
    pub max_samples: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PickResult {
    pub hit: bool,
    pub prim_path: Option<String>,
    pub world_pos: [f64; 3],
    pub world_normal: [f64; 3],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ViewportMarker {
    pub label: String,
    pub prim_path: Option<String>,
    pub world_pos: [f64; 3],
    pub screen_x: f64,
    pub screen_y: f64,
    pub visible: bool,
}

#[derive(Clone, Debug)]
pub struct RenderedFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub render_ms: f64,
    pub accumulated_frames: u32,
    pub converged: bool,
    pub seq: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineSnapshot {
    pub scene_path: String,
    pub document: String,
    pub unsaved: bool,
    pub revision: u64,
    pub frame_seq: u64,
    pub camera: OrbitCamera,
    pub camera_mode: CameraControlMode,
    pub bookmarks: Vec<CameraBookmark>,
    pub settings: SceneSettings,
    pub picked: Option<PickResult>,
    pub agent_status: Option<String>,
    pub agent_focus_prim: Option<String>,
    pub markers: Vec<ViewportMarker>,
    pub visible_prims: Vec<VisiblePrim>,
    pub undo_depth: usize,
    pub redo_depth: usize,
    pub has_before_frame: bool,
    pub show_before: bool,
    pub last_render_ms: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct CameraCommand {
    pub eye: Option<[f64; 3]>,
    pub target: Option<[f64; 3]>,
    pub yaw_rad: Option<f64>,
    pub pitch_rad: Option<f64>,
    pub distance: Option<f64>,
    pub focal_length_mm: Option<f64>,
    pub preset: Option<CameraPreset>,
    pub frame_prim: Option<String>,
    pub frame_radius: Option<f64>,
    pub bookmark_save: Option<String>,
    pub bookmark_load: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct MarkerInput {
    pub label: String,
    #[serde(default)]
    pub prim_path: Option<String>,
    #[serde(default)]
    pub world_pos: Option<[f64; 3]>,
}

#[derive(Clone, Debug, Serialize)]
pub struct UndoRedoResult {
    pub revision: u64,
    pub summary: String,
    pub undo_depth: usize,
    pub redo_depth: usize,
    pub unsaved: bool,
}

enum WorkerCmd {
    Render {
        camera: Option<OrbitCamera>,
        user_driven: bool,
        steps: u32,
        reply: oneshot::Sender<Result<RenderedFrame>>,
    },
    LatestFrame {
        before: bool,
        reply: oneshot::Sender<Result<RenderedFrame>>,
    },
    Pick {
        ndc_x: f32,
        ndc_y: f32,
        highlight: bool,
        user_driven: bool,
        reply: oneshot::Sender<Result<PickResult>>,
    },
    SetCamera {
        camera: OrbitCamera,
        user_driven: bool,
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    AgentCamera {
        cmd: CameraCommand,
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    SetCameraMode {
        mode: CameraControlMode,
        reply: oneshot::Sender<EngineSnapshot>,
    },
    SetFocus {
        prim_path: Option<String>,
        status: Option<String>,
        markers: Option<Vec<MarkerInput>>,
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    SetTime {
        time_code: f64,
        reply: oneshot::Sender<Result<()>>,
    },
    SetShowBefore {
        show_before: bool,
        reply: oneshot::Sender<EngineSnapshot>,
    },
    ResetCamera {
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    UpdateSettings {
        patch: SettingsPatch,
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    SceneTree {
        root: Option<String>,
        max_depth: usize,
        reply: oneshot::Sender<Vec<PrimTreeNode>>,
    },
    InspectPrim {
        path: String,
        reply: oneshot::Sender<Option<PrimDetail>>,
    },
    Apply {
        if_revision: Option<u64>,
        command_id: String,
        summary: Option<String>,
        operations: Vec<UsdOp>,
        save: bool,
        reply: oneshot::Sender<Result<ApplySummary>>,
    },
    Undo {
        reply: oneshot::Sender<Result<UndoRedoResult>>,
    },
    Redo {
        reply: oneshot::Sender<Result<UndoRedoResult>>,
    },
    Save {
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    OpenScene {
        path: PathBuf,
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    Reload {
        reply: oneshot::Sender<Result<EngineSnapshot>>,
    },
    GetSnapshot {
        reply: oneshot::Sender<EngineSnapshot>,
    },
}

#[derive(Clone)]
pub struct EngineHandle {
    tx: mpsc::Sender<WorkerCmd>,
}

pub struct EngineWorker {
    rx: mpsc::Receiver<WorkerCmd>,
    state: WorkerState,
}

impl EngineWorker {
    pub fn render_once(&mut self, steps: u32) -> Result<RenderedFrame> {
        self.state.render(steps)
    }

    pub fn pick_once(&mut self, ndc_x: f32, ndc_y: f32) -> Result<PickResult> {
        self.state.pick(ndc_x, ndc_y, true, false)
    }

    pub fn run_loop(mut self) {
        let state = &mut self.state;
        while let Some(cmd) = self.rx.blocking_recv() {
            match cmd {
                WorkerCmd::Render {
                    camera,
                    user_driven,
                    steps,
                    reply,
                } => {
                    let res = (|| -> Result<RenderedFrame> {
                        if let Some(cam) = camera {
                            if user_driven {
                                state.camera_mode = CameraControlMode::User;
                            }
                            state.apply_camera(state.user_lens(cam, user_driven))?;
                        }
                        state.render(steps)
                    })();
                    let _ = reply.send(res);
                }
                WorkerCmd::LatestFrame { before, reply } => {
                    let res = if before {
                        state
                            .before_frame
                            .clone()
                            .ok_or_else(|| anyhow!("aucune frame avant modification disponible"))
                    } else if let Some(ref f) = state.latest_frame {
                        Ok(f.clone())
                    } else {
                        state.render(2)
                    };
                    let _ = reply.send(res);
                }
                WorkerCmd::Pick {
                    ndc_x,
                    ndc_y,
                    highlight,
                    user_driven,
                    reply,
                } => {
                    let _ = reply.send(state.pick(ndc_x, ndc_y, highlight, user_driven));
                }
                WorkerCmd::SetCamera {
                    camera,
                    user_driven,
                    reply,
                } => {
                    if user_driven {
                        state.camera_mode = CameraControlMode::User;
                    }
                    let camera = state.user_lens(camera, user_driven);
                    let res = state.apply_camera(camera).map(|()| state.snapshot());
                    let _ = reply.send(res);
                }
                WorkerCmd::AgentCamera { cmd, reply } => {
                    let _ = reply.send(state.handle_agent_camera(cmd));
                }
                WorkerCmd::SetCameraMode { mode, reply } => {
                    state.camera_mode = mode;
                    let _ = reply.send(state.snapshot());
                }
                WorkerCmd::SetFocus {
                    prim_path,
                    status,
                    markers,
                    reply,
                } => {
                    let _ = reply.send(state.set_focus(prim_path, status, markers));
                }
                WorkerCmd::SetTime { time_code, reply } => {
                    let _ = reply.send(state.set_time(time_code));
                }
                WorkerCmd::SetShowBefore { show_before, reply } => {
                    state.show_before = show_before && state.before_frame.is_some();
                    let _ = reply.send(state.snapshot());
                }
                WorkerCmd::ResetCamera { reply } => {
                    let cam = state.default_camera;
                    state.camera_mode = CameraControlMode::Agent;
                    let res = state.apply_camera(cam).map(|()| state.snapshot());
                    let _ = reply.send(res);
                }
                WorkerCmd::UpdateSettings { patch, reply } => {
                    let mut changed = false;
                    if let Some(w) = patch.width {
                        let w = w.clamp(160, 2560) & !1;
                        if w != state.settings.width {
                            state.settings.width = w;
                            changed = true;
                        }
                    }
                    if let Some(h) = patch.height {
                        let h = h.clamp(90, 1440) & !1;
                        if h != state.settings.height {
                            state.settings.height = h;
                            changed = true;
                        }
                    }
                    if let Some(m) = patch.render_mode {
                        if m != state.settings.render_mode {
                            state.settings.render_mode = m;
                            changed = true;
                        }
                    }
                    if let Some(ref dlss) = patch.dlss_mode {
                        let norm = normalize_dlss_mode(dlss);
                        if norm != state.settings.dlss_mode {
                            state.settings.dlss_mode = norm.to_string();
                            changed = true;
                        }
                    }
                    if let Some(l) = patch.studio_light {
                        if l != state.settings.studio_light {
                            state.settings.studio_light = l;
                            changed = true;
                        }
                    }
                    if let Some(ev) = patch.exposure {
                        let ev = ev.clamp(-6.0, 6.0);
                        if (ev - state.settings.exposure).abs() > 1e-4 {
                            state.settings.exposure = ev;
                            changed = true;
                        }
                    }
                    if let Some(f) = patch.focal_length_mm {
                        let f = f.clamp(12.0, 200.0);
                        if (f - state.camera.focal_length_mm).abs() > 1e-3 {
                            state.camera.focal_length_mm = f;
                            changed = true;
                        }
                    }
                    if let Some(d) = patch.denoiser {
                        if d != state.settings.denoiser {
                            state.settings.denoiser = d;
                            changed = true;
                        }
                    }
                    if let Some(spp) = patch.max_samples {
                        let spp = spp.clamp(1, 128);
                        if spp != state.settings.max_samples {
                            state.settings.max_samples = spp;
                            changed = true;
                        }
                    }
                    let res = if changed {
                        state.reload_stage().map(|()| state.snapshot())
                    } else {
                        Ok(state.snapshot())
                    };
                    let _ = reply.send(res);
                }
                WorkerCmd::SceneTree {
                    root,
                    max_depth,
                    reply,
                } => {
                    let _ = reply.send(state.doc.tree(root.as_deref(), max_depth));
                }
                WorkerCmd::InspectPrim { path, reply } => {
                    let _ = reply.send(state.doc.inspect_prim(&path));
                }
                WorkerCmd::Apply {
                    if_revision,
                    command_id,
                    summary,
                    operations,
                    save,
                    reply,
                } => {
                    let res = state.apply_ops(
                        if_revision,
                        &command_id,
                        summary.as_deref(),
                        &operations,
                        save,
                    );
                    let _ = reply.send(res);
                }
                WorkerCmd::Undo { reply } => {
                    let _ = reply.send(state.undo());
                }
                WorkerCmd::Redo { reply } => {
                    let _ = reply.send(state.redo());
                }
                WorkerCmd::Save { reply } => {
                    let res = state
                        .doc
                        .save_to_disk()
                        .map(|()| state.snapshot());
                    let _ = reply.send(res);
                }
                WorkerCmd::OpenScene { path, reply } => {
                    let _ = reply.send(state.open_scene(path));
                }
                WorkerCmd::Reload { reply } => {
                    let res = state
                        .doc
                        .reload_from_disk()
                        .and_then(|()| state.reload_stage())
                        .map(|()| state.snapshot());
                    let _ = reply.send(res);
                }
                WorkerCmd::GetSnapshot { reply } => {
                    let _ = reply.send(state.snapshot());
                }
            }
        }
    }
}

impl EngineHandle {
    pub fn init_on_current_thread(
        ovrtx_root: PathBuf,
        ovstage_root: PathBuf,
        scene_path: PathBuf,
        width: u32,
        height: u32,
    ) -> Result<(Self, EngineWorker)> {
        let (tx, rx) = mpsc::channel::<WorkerCmd>(64);

        let mut err = [0 as c_char; 1024];
        let c_rtx = CString::new(ovrtx_root.to_string_lossy().as_ref())?;
        let c_stage = CString::new(ovstage_root.to_string_lossy().as_ref())?;
        let ptr =
            unsafe { previs_create(c_rtx.as_ptr(), c_stage.as_ptr(), err.as_mut_ptr(), err.len()) };
        if ptr.is_null() {
            return Err(anyhow!("{}", read_c_err(&err)));
        }

        let doc = SceneDocument::load(scene_path)?;
        let camera = initial_camera_for_doc(&doc);
        let settings = SceneSettings {
            width: width.clamp(160, 2560) & !1,
            height: height.clamp(90, 1440) & !1,
            render_mode: RenderMode::RealTimePathTracing,
            dlss_mode: "auto".to_string(),
            studio_light: false,
            exposure: 0.0,
            denoiser: true,
            max_samples: 16,
            time_code: doc.metadata.start_time_code,
            start_time_code: doc.metadata.start_time_code,
            end_time_code: doc.metadata.end_time_code,
            up_axis: doc.metadata.up_axis.clone(),
            meters_per_unit: doc.metadata.meters_per_unit,
        };

        let mut state = WorkerState {
            ptr,
            doc,
            camera,
            default_camera: camera,
            camera_mode: CameraControlMode::Agent,
            bookmarks: Vec::new(),
            settings,
            revision: 0,
            frame_seq: 0,
            picked: None,
            agent_status: None,
            agent_focus_prim: None,
            raw_markers: Vec::new(),
            latest_frame: None,
            before_frame: None,
            show_before: false,
            last_render_ms: 0.0,
        };
        state.reload_stage()?;

        Ok((Self { tx }, EngineWorker { rx, state }))
    }

    pub async fn render(&self, camera: Option<OrbitCamera>, steps: u32) -> Result<RenderedFrame> {
        self.render_with_owner(camera, false, steps).await
    }

    pub async fn render_with_owner(
        &self,
        camera: Option<OrbitCamera>,
        user_driven: bool,
        steps: u32,
    ) -> Result<RenderedFrame> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Render {
                camera,
                user_driven,
                steps,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn latest_frame(&self, before: bool) -> Result<RenderedFrame> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::LatestFrame { before, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn pick(
        &self,
        ndc_x: f32,
        ndc_y: f32,
        highlight: bool,
        user_driven: bool,
    ) -> Result<PickResult> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Pick {
                ndc_x,
                ndc_y,
                highlight,
                user_driven,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn set_camera(&self, camera: OrbitCamera, user_driven: bool) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SetCamera {
                camera,
                user_driven,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn agent_camera(&self, cmd: CameraCommand) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::AgentCamera { cmd, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn set_camera_mode(&self, mode: CameraControlMode) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SetCameraMode { mode, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))
    }

    pub async fn set_focus(
        &self,
        prim_path: Option<String>,
        status: Option<String>,
        markers: Option<Vec<MarkerInput>>,
    ) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SetFocus {
                prim_path,
                status,
                markers,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn set_time(&self, time_code: f64) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SetTime { time_code, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn set_show_before(&self, show_before: bool) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SetShowBefore { show_before, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))
    }

    pub async fn reset_camera(&self) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::ResetCamera { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn update_settings(&self, patch: SettingsPatch) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::UpdateSettings { patch, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn scene_tree(&self, root: Option<String>, max_depth: usize) -> Result<Vec<PrimTreeNode>> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::SceneTree {
                root,
                max_depth,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))
    }

    pub async fn inspect_prim(&self, path: String) -> Result<Option<PrimDetail>> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::InspectPrim { path, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))
    }

    pub async fn apply(
        &self,
        if_revision: Option<u64>,
        command_id: String,
        summary: Option<String>,
        operations: Vec<UsdOp>,
        save: bool,
    ) -> Result<ApplySummary> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Apply {
                if_revision,
                command_id,
                summary,
                operations,
                save,
                reply,
            })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn undo(&self) -> Result<UndoRedoResult> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Undo { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn redo(&self) -> Result<UndoRedoResult> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Redo { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn save(&self) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Save { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn open_scene(&self, path: PathBuf) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::OpenScene { path, reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn reload(&self) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::Reload { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))?
    }

    pub async fn snapshot(&self) -> Result<EngineSnapshot> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(WorkerCmd::GetSnapshot { reply })
            .await
            .map_err(|_| anyhow!("worker RTX arrêté"))?;
        rx.await.map_err(|_| anyhow!("worker RTX fermé"))
    }
}

struct StoredMarker {
    label: String,
    prim_path: Option<String>,
    world_pos: [f64; 3],
}

struct WorkerState {
    ptr: *mut PrevisEngine,
    doc: SceneDocument,
    camera: OrbitCamera,
    default_camera: OrbitCamera,
    camera_mode: CameraControlMode,
    bookmarks: Vec<CameraBookmark>,
    settings: SceneSettings,
    revision: u64,
    frame_seq: u64,
    picked: Option<PickResult>,
    agent_status: Option<String>,
    agent_focus_prim: Option<String>,
    raw_markers: Vec<StoredMarker>,
    latest_frame: Option<RenderedFrame>,
    before_frame: Option<RenderedFrame>,
    show_before: bool,
    last_render_ms: f64,
}

impl Drop for WorkerState {
    fn drop(&mut self) {
        self.doc.cleanup_live_layer();
        if !self.ptr.is_null() {
            unsafe { previs_destroy(self.ptr) };
            self.ptr = std::ptr::null_mut();
        }
    }
}

impl WorkerState {
    fn snapshot(&self) -> EngineSnapshot {
        let document = self
            .doc
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("scene.usda")
            .to_string();
        let markers = self
            .raw_markers
            .iter()
            .map(|m| {
                let p = self.camera.project_world_to_screen(
                    m.world_pos,
                    self.settings.width,
                    self.settings.height,
                );
                ViewportMarker {
                    label: m.label.clone(),
                    prim_path: m.prim_path.clone(),
                    world_pos: m.world_pos,
                    screen_x: (p.x * 1000.0).round() / 1000.0,
                    screen_y: (p.y * 1000.0).round() / 1000.0,
                    visible: p.visible,
                }
            })
            .collect();
        let visible_prims =
            self.doc
                .visible_prims(&self.camera, self.settings.width, self.settings.height);
        EngineSnapshot {
            scene_path: self.doc.path.to_string_lossy().into_owned(),
            document,
            unsaved: self.doc.unsaved,
            revision: self.revision,
            frame_seq: self.frame_seq,
            camera: self.camera,
            camera_mode: self.camera_mode,
            bookmarks: self.bookmarks.clone(),
            settings: self.settings.clone(),
            picked: self.picked.clone(),
            agent_status: self.agent_status.clone(),
            agent_focus_prim: self.agent_focus_prim.clone(),
            markers,
            visible_prims,
            undo_depth: self.doc.undo_depth(),
            redo_depth: self.doc.redo_depth(),
            has_before_frame: self.before_frame.is_some(),
            show_before: self.show_before,
            last_render_ms: self.last_render_ms,
        }
    }

    fn reload_stage(&mut self) -> Result<()> {
        let layer_path = self.doc.live_layer_path()?;
        self.settings.up_axis = self.doc.metadata.up_axis.clone();
        self.settings.meters_per_unit = self.doc.metadata.meters_per_unit;
        self.settings.start_time_code = self.doc.metadata.start_time_code;
        self.settings.end_time_code = self.doc.metadata.end_time_code;
        self.camera.z_up = self.settings.up_axis == "Z";

        let usda = compose_wrapper_usda(&layer_path, &self.camera, &self.settings);
        let mut err = [0 as c_char; 1024];
        let c_rp = CString::new(RENDER_PRODUCT_PATH)?;
        let c_rv = CString::new(RENDER_VAR_PATH)?;
        let c_cam = CString::new(CAMERA_PRIM_PATH)?;
        let rc = unsafe {
            previs_load_usda_string(
                self.ptr,
                usda.as_ptr() as *const c_char,
                usda.len(),
                c_rp.as_ptr(),
                c_rv.as_ptr(),
                c_cam.as_ptr(),
                self.settings.time_code,
                err.as_mut_ptr(),
                err.len(),
            )
        };
        if rc != 0 {
            return Err(anyhow!("{}", read_c_err(&err)));
        }
        self.revision += 1;
        let mat = self.camera.to_usd_row_major_matrix();
        let _ =
            unsafe { previs_set_camera_xform(self.ptr, mat.as_ptr(), err.as_mut_ptr(), err.len()) };

        let selected = self
            .agent_focus_prim
            .clone()
            .or_else(|| self.picked.as_ref().and_then(|p| p.prim_path.clone()));
        self.apply_selection_outline(selected.as_deref());
        Ok(())
    }

    fn apply_selection_outline(&self, prim_path: Option<&str>) {
        let mut err = [0 as c_char; 1024];
        if let Some(p) = prim_path.filter(|p| !p.is_empty()) {
            if let Ok(cp) = CString::new(p) {
                let _ = unsafe {
                    previs_set_selection(self.ptr, cp.as_ptr(), err.as_mut_ptr(), err.len())
                };
            }
        } else {
            let _ = unsafe {
                previs_set_selection(self.ptr, std::ptr::null(), err.as_mut_ptr(), err.len())
            };
        }
    }

    /// User gestures move the camera, never the lens: keep the current focal length (a setting another client
    /// may just have changed) over the gesture's cached copy.
    fn user_lens(&self, mut camera: OrbitCamera, user_driven: bool) -> OrbitCamera {
        if user_driven {
            camera.focal_length_mm = self.camera.focal_length_mm;
        }
        camera
    }

    fn apply_camera(&mut self, camera: OrbitCamera) -> Result<()> {
        self.camera = camera;
        let mat = self.camera.to_usd_row_major_matrix();
        let mut err = [0 as c_char; 1024];
        let rc =
            unsafe { previs_set_camera_xform(self.ptr, mat.as_ptr(), err.as_mut_ptr(), err.len()) };
        if rc != 0 {
            return Err(anyhow!("{}", read_c_err(&err)));
        }
        Ok(())
    }

    fn handle_agent_camera(&mut self, cmd: CameraCommand) -> Result<EngineSnapshot> {
        if let Some(name) = cmd.bookmark_save.as_deref() {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                self.bookmarks.retain(|b| b.name != trimmed);
                self.bookmarks.push(CameraBookmark {
                    name: trimmed.to_string(),
                    camera: self.camera,
                });
            }
            return Ok(self.snapshot());
        }

        if self.camera_mode == CameraControlMode::User && !cmd.force {
            bail!("mode_conflict: l'utilisateur a pris la caméra (camera_mode=user); demandez-lui de rendre la caméra ou passez force=true");
        }

        let mut cam = self.camera;
        if let Some(name) = cmd.bookmark_load.as_deref() {
            if let Some(bm) = self.bookmarks.iter().find(|b| b.name == name) {
                cam = bm.camera;
            } else {
                bail!("signet caméra introuvable: {name}");
            }
        } else if let Some(prim) = cmd.frame_prim.as_deref() {
            let pos = self
                .doc
                .prim_world_pos(prim)
                .or_else(|| {
                    self.picked
                        .as_ref()
                        .filter(|p| p.prim_path.as_deref() == Some(prim))
                        .map(|p| p.world_pos)
                })
                .ok_or_else(|| anyhow!("impossible de localiser le prim {prim} pour le cadrer"))?;
            let radius = cmd
                .frame_radius
                .unwrap_or_else(|| if self.settings.meters_per_unit <= 0.02 { 120.0 } else { 1.4 });
            cam.frame_point(pos, radius);
            if let Some(preset) = cmd.preset {
                cam.apply_preset(preset);
            }
        } else if let (Some(eye), Some(target)) = (cmd.eye, cmd.target) {
            cam = OrbitCamera::from_eye_target(
                eye,
                target,
                cmd.focal_length_mm.or(Some(cam.focal_length_mm)),
                cam.z_up,
            );
        } else {
            if let Some(preset) = cmd.preset {
                cam.apply_preset(preset);
            }
            if let Some(t) = cmd.target {
                cam.target = t;
            }
            if let Some(y) = cmd.yaw_rad {
                cam.yaw_rad = y;
            }
            if let Some(p) = cmd.pitch_rad {
                cam.pitch_rad = p;
            }
            if let Some(d) = cmd.distance {
                cam.distance = d;
            }
            if let Some(f) = cmd.focal_length_mm {
                cam.focal_length_mm = f;
            }
        }

        if cmd.force {
            self.camera_mode = CameraControlMode::Agent;
        }
        self.apply_camera(cam)?;
        let _ = self.render(2);
        Ok(self.snapshot())
    }

    fn set_focus(
        &mut self,
        prim_path: Option<String>,
        status: Option<String>,
        markers: Option<Vec<MarkerInput>>,
    ) -> Result<EngineSnapshot> {
        self.agent_focus_prim = prim_path.filter(|p| !p.is_empty());
        self.agent_status = status.filter(|s| !s.is_empty());
        if let Some(list) = markers {
            self.raw_markers = list
                .into_iter()
                .filter_map(|m| {
                    let pos = m.world_pos.or_else(|| {
                        m.prim_path
                            .as_deref()
                            .and_then(|p| self.doc.prim_world_pos(p))
                    })?;
                    Some(StoredMarker {
                        label: m.label,
                        prim_path: m.prim_path,
                        world_pos: pos,
                    })
                })
                .collect();
        }
        self.apply_selection_outline(self.agent_focus_prim.as_deref());
        let _ = self.render(2);
        Ok(self.snapshot())
    }

    fn set_time(&mut self, time_code: f64) -> Result<()> {
        self.settings.time_code = time_code;
        let mut err = [0 as c_char; 1024];
        let rc = unsafe { previs_set_time_code(self.ptr, time_code, err.as_mut_ptr(), err.len()) };
        if rc != 0 {
            return Err(anyhow!("{}", read_c_err(&err)));
        }
        Ok(())
    }

    fn apply_ops(
        &mut self,
        if_revision: Option<u64>,
        command_id: &str,
        summary: Option<&str>,
        operations: &[UsdOp],
        save: bool,
    ) -> Result<ApplySummary> {
        if let Some(expected) = if_revision {
            if expected != self.revision {
                bail!("stale_revision: attendu {expected}, révision courante {}", self.revision);
            }
        }
        // Snapshot the current rendered frame as "before" for instant Before/After comparison
        if let Some(f) = self.latest_frame.clone() {
            self.before_frame = Some(f);
        } else if let Ok(f) = self.render(2) {
            self.before_frame = Some(f);
        }
        self.show_before = false;

        let next_rev = self.revision + 1;
        let res = self
            .doc
            .apply(command_id, summary, operations, save, next_rev)?;
        if !res.replayed {
            self.reload_stage()?;
            let _ = self.render(2);
        }
        Ok(ApplySummary {
            revision: self.revision,
            ..res
        })
    }

    fn undo(&mut self) -> Result<UndoRedoResult> {
        let summary = self.doc.undo()?;
        self.show_before = false;
        self.reload_stage()?;
        let _ = self.render(2);
        Ok(UndoRedoResult {
            revision: self.revision,
            summary,
            undo_depth: self.doc.undo_depth(),
            redo_depth: self.doc.redo_depth(),
            unsaved: self.doc.unsaved,
        })
    }

    fn redo(&mut self) -> Result<UndoRedoResult> {
        let summary = self.doc.redo()?;
        self.show_before = false;
        self.reload_stage()?;
        let _ = self.render(2);
        Ok(UndoRedoResult {
            revision: self.revision,
            summary,
            undo_depth: self.doc.undo_depth(),
            redo_depth: self.doc.redo_depth(),
            unsaved: self.doc.unsaved,
        })
    }

    fn open_scene(&mut self, path: PathBuf) -> Result<EngineSnapshot> {
        if !path.exists() {
            bail!("fichier scène introuvable: {}", path.display());
        }
        self.doc.cleanup_live_layer();
        self.doc = SceneDocument::load(path)?;
        self.camera = initial_camera_for_doc(&self.doc);
        self.default_camera = self.camera;
        self.camera_mode = CameraControlMode::Agent;
        self.picked = None;
        self.agent_focus_prim = None;
        self.agent_status = None;
        self.raw_markers.clear();
        self.before_frame = None;
        self.show_before = false;
        self.reload_stage()?;
        let _ = self.render(2);
        Ok(self.snapshot())
    }

    fn render(&mut self, steps: u32) -> Result<RenderedFrame> {
        let mut err = [0 as c_char; 1024];
        let mut frame = PrevisFrameC {
            width: 0,
            height: 0,
            rgba_ptr: std::ptr::null(),
            rgba_len: 0,
            render_ms: 0.0,
            accumulated_frames: 0,
            converged: 0,
        };
        let rc = unsafe {
            previs_render_frame(self.ptr, steps, &mut frame, err.as_mut_ptr(), err.len())
        };
        if rc != 0 {
            return Err(anyhow!("{}", read_c_err(&err)));
        }
        let rgba = unsafe { std::slice::from_raw_parts(frame.rgba_ptr, frame.rgba_len) }.to_vec();
        self.last_render_ms = frame.render_ms;
        self.frame_seq += 1;
        let out = RenderedFrame {
            width: frame.width,
            height: frame.height,
            rgba,
            render_ms: frame.render_ms,
            accumulated_frames: frame.accumulated_frames,
            converged: frame.converged != 0,
            seq: self.frame_seq,
        };
        self.latest_frame = Some(out.clone());
        Ok(out)
    }

    fn pick(
        &mut self,
        ndc_x: f32,
        ndc_y: f32,
        highlight: bool,
        user_driven: bool,
    ) -> Result<PickResult> {
        let mut err = [0 as c_char; 1024];
        let mut hit = PrevisPickHitC {
            hit: 0,
            prim_path: [0; 512],
            world_pos: [0.0; 3],
            world_normal: [0.0; 3],
        };
        let rc = unsafe {
            previs_pick(
                self.ptr,
                ndc_x,
                ndc_y,
                self.settings.width,
                self.settings.height,
                &mut hit,
                err.as_mut_ptr(),
                err.len(),
            )
        };
        if rc != 0 {
            return Err(anyhow!("{}", read_c_err(&err)));
        }

        let result = if hit.hit != 0 {
            let path = unsafe { CStr::from_ptr(hit.prim_path.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            if highlight {
                self.apply_selection_outline(Some(&path));
            }
            PickResult {
                hit: true,
                prim_path: Some(path),
                world_pos: hit.world_pos,
                world_normal: hit.world_normal,
            }
        } else {
            if highlight {
                self.apply_selection_outline(None);
            }
            PickResult {
                hit: false,
                prim_path: None,
                world_pos: [0.0; 3],
                world_normal: [0.0; 3],
            }
        };
        if user_driven || highlight {
            self.picked = if result.hit { Some(result.clone()) } else { None };
        }
        Ok(result)
    }
}

fn initial_camera_for_doc(doc: &SceneDocument) -> OrbitCamera {
    let meta = &doc.metadata;
    let z_up = meta.up_axis == "Z";
    if let (Some(pos), Some(tgt)) = (meta.persp_pos, meta.persp_target) {
        OrbitCamera::from_eye_target(pos, tgt, Some(35.0), z_up)
    } else {
        let default_dist = if meta.meters_per_unit <= 0.02 { 650.0 } else { 6.5 };
        let default_h = if meta.meters_per_unit <= 0.02 { 60.0 } else { 0.8 };
        OrbitCamera {
            target: if z_up {
                [0.0, 0.0, default_h]
            } else {
                [0.0, default_h, 0.0]
            },
            distance: default_dist,
            z_up,
            ..OrbitCamera::default()
        }
    }
}

fn read_c_err(buf: &[c_char]) -> String {
    unsafe { CStr::from_ptr(buf.as_ptr()) }
        .to_string_lossy()
        .into_owned()
}

fn compose_wrapper_usda(scene_path: &Path, cam: &OrbitCamera, settings: &SceneSettings) -> String {
    let abs = std::fs::canonicalize(scene_path).unwrap_or_else(|_| scene_path.to_path_buf());
    let mut path_str = abs.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = path_str.strip_prefix("//?/") {
        path_str = stripped.to_string();
    }

    let m = cam.to_usd_row_major_matrix();
    let near = if settings.meters_per_unit <= 0.02 { 1.0 } else { 0.05 };
    let far = if settings.meters_per_unit <= 0.02 {
        10_000_000.0
    } else {
        100_000.0
    };
    let vert_ap = 36.0 * (settings.height.max(1) as f64) / (settings.width.max(1) as f64);

    let studio_dome = if settings.studio_light {
        r#"
    def DomeLight "StudioLight"
    {
        float inputs:intensity = 900
        color3f inputs:color = (0.96, 0.97, 1.0)
    }
"#
    } else {
        ""
    };

    let denoiser_int = if settings.denoiser { 1 } else { 0 };
    let direct_denoise = if settings.denoiser { "OptiX" } else { "None" };

    format!(
        r#"#usda 1.0
(
    upAxis = "{up}"
    metersPerUnit = {mpu}
    subLayers = [@{path}@]
)

def Scope "__Previs"
{{
    def Camera "Camera" (
        prepend apiSchemas = ["OmniRtxCameraAutoExposureAPI_1", "OmniRtxCameraExposureAPI_1"]
    )
    {{
        float2 clippingRange = ({near}, {far})
        float exposure = {exposure:.3}
        float focalLength = {focal}
        float horizontalAperture = 36.0
        float verticalAperture = {vert_ap:.4}
        custom bool omni:rtx:autoExposure:enabled = 0
        token projection = "perspective"
        matrix4d xformOp:transform = ( ({m0}, {m1}, {m2}, {m3}), ({m4}, {m5}, {m6}, {m7}), ({m8}, {m9}, {m10}, {m11}), ({m12}, {m13}, {m14}, {m15}) )
        uniform token[] xformOpOrder = ["xformOp:transform"]
    }}
{studio_dome}
    def Scope "Render"
    {{
        def RenderProduct "Product" (
            prepend apiSchemas = ["OmniRtxSettingsCommonAPI_1", "OmniRtxSettingsCommonAdvancedAPI_1", "OmniRtxSettingsRtAPI_1", "OmniRtxSettingsRtAdvancedAPI_1", "OmniRtxSettingsPtAPI_1", "OmniRtxSettingsPtAdvancedAPI_1", "OmniRtxSettingsMinimalAPI_1"]
        )
        {{
            uniform int2 resolution = ({w}, {h})
            rel camera = </__Previs/Camera>
            rel orderedVars = [</__Previs/Render/LdrColor>]
            token omni:rtx:rendermode = "{mode}"
            token omni:rtx:post:dlss:execMode = "{dlss_mode}"
            token omni:rtx:minimal:dlss:execMode = "{dlss_mode}"
            bool omni:rtx:scene:hydra:mdlMaterialWarmup = 1
            bool omni:rtx:indirectDiffuse:denoiser:enabled = {denoiser_int}
            bool omni:rtx:reflections:denoiser:enabled = {denoiser_int}
            bool omni:rtx:pt:denoising:enabled = {denoiser_int}
            token omni:rtx:directLighting:sampledLighting:denoisingTechnique = "{direct_denoise}"
            uint omni:rtx:pt:samplesPerPixel = {max_samples}
        }}

        def RenderVar "LdrColor"
        {{
            uniform string sourceName = "LdrColor"
        }}
    }}
}}
"#,
        up = settings.up_axis,
        mpu = settings.meters_per_unit,
        path = path_str,
        near = near,
        far = far,
        exposure = settings.exposure,
        focal = cam.focal_length_mm,
        vert_ap = vert_ap,
        m0 = m[0],
        m1 = m[1],
        m2 = m[2],
        m3 = m[3],
        m4 = m[4],
        m5 = m[5],
        m6 = m[6],
        m7 = m[7],
        m8 = m[8],
        m9 = m[9],
        m10 = m[10],
        m11 = m[11],
        m12 = m[12],
        m13 = m[13],
        m14 = m[14],
        m15 = m[15],
        studio_dome = studio_dome,
        w = settings.width,
        h = settings.height,
        mode = settings.render_mode.as_usd_token(),
        dlss_mode = settings.dlss_mode,
        denoiser_int = denoiser_int,
        direct_denoise = direct_denoise,
        max_samples = settings.max_samples,
    )
}
