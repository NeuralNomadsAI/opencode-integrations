//! The editor's scene view: what it shows (read back from the renderer) and how the panel moves it.

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use fyroxed_base::{
    Editor, Message,
    fyrox::{
        core::{algebra::Vector2, pool::Handle},
        graph::SceneGraph,
        engine::GraphicsContext,
        graphics::{framebuffer::ReadTarget, gpu_texture::GpuTextureKind},
        scene::{camera::Projection, node::Node},
    },
    game_scene::{
        GameScene,
        camera::{PickMethod, PickingOptions},
    },
};
use opencode_link::Error;
use serde_json::{Value, json};

const ORBIT_SPEED: f32 = 0.01;

fn number(command: &Value, name: &str) -> f32 {
    command.get(name).and_then(Value::as_f64).unwrap_or(0.0) as f32
}

/// Applies one command from the panel: orbit, pan, zoom, pick, frame, select, and the editor's
/// undo, redo, save, play and stop. Unknown ones only refresh.
pub fn apply(editor: &mut Editor, command: &Value) -> Value {
    let kind = command.get("kind").and_then(Value::as_str).unwrap_or("refresh");
    let entry = editor.scenes.current_scene_entry_mut();
    let message = match kind {
        "undo" => Some(Message::UndoCurrentSceneCommand),
        "redo" => Some(Message::RedoCurrentSceneCommand),
        "save" => entry.path.clone().map(|path| Message::SaveScene { id: entry.id, path }),
        "play" => Some(Message::SwitchToBuildMode { play_after_build: true }),
        "stop" => Some(Message::SwitchToEditMode),
        "select" => command
            .get("node")
            .and_then(Value::as_str)
            .and_then(crate::value::parse_handle)
            .map(|(index, generation)| Message::SelectObject { handle: Handle::<Node>::new(index, generation).into() }),
        _ => None,
    };
    if let Some(message) = message {
        editor.message_sender.send(message);
        return Value::Null;
    }
    let Some(game_scene) = entry.controller.downcast_mut::<GameScene>() else { return Value::Null };
    let scene = &mut editor.engine.scenes[game_scene.scene];
    let controller = &mut game_scene.camera_controller;
    let perspective = scene.graph[controller.camera].projection().is_perspective();
    let (dx, dy) = (number(command, "dx"), number(command, "dy"));
    match kind {
        "orbit" if perspective => {
            controller.set_yaw(controller.yaw() - dx * ORBIT_SPEED);
            let limit = std::f32::consts::FRAC_PI_2;
            controller.set_pitch((controller.pitch() + dy * ORBIT_SPEED).clamp(-limit, limit));
        }
        // A 2D view has nothing to orbit: dragging it pans.
        "orbit" | "pan" => {
            // dx and dy are in the panel's units: the panel's size, else the editor view's.
            let size = controller.screen_size;
            let width = Some(number(command, "width")).filter(|w| *w > 1.0).unwrap_or(size.x.max(1.0));
            let height = Some(number(command, "height")).filter(|h| *h > 1.0).unwrap_or(size.y.max(1.0));
            let camera = &scene.graph[controller.camera];
            let extent = match camera.projection() {
                Projection::Perspective(p) => 2.0 * p.fov.tan() * controller.z_offset.abs().max(1.0),
                Projection::Orthographic(o) => 2.0 * o.vertical_size,
            };
            let side = camera.side_vector().try_normalize(f32::EPSILON).unwrap_or_default();
            let up = camera.up_vector().try_normalize(f32::EPSILON).unwrap_or_default();
            let offset = side.scale(extent * dx / width) - up.scale(extent * dy / height);
            let pivot = &mut scene.graph[controller.pivot];
            let position = **pivot.local_transform().position();
            pivot.local_transform_mut().set_position(position - offset);
        }
        "zoom" => {
            let factor = number(command, "factor");
            if factor > 0.0 {
                match scene.graph[controller.camera].projection_mut() {
                    Projection::Perspective(_) => controller.z_offset = (controller.z_offset / factor).min(-0.1),
                    Projection::Orthographic(o) => o.vertical_size = (o.vertical_size / factor).max(0.01),
                }
            }
        }
        "pick" => {
            // Fyrox's ray/box test misses everything when a ray direction component is -0.0, which
            // the exact centre of the view gives: nudge it by a hundredth of a pixel.
            let nudge = |v: f32| if (v - 0.5).abs() < 1e-6 { v + 1e-5 } else { v };
            let at = Vector2::new(nudge(number(command, "x")), nudge(number(command, "y")));
            let cursor = at.component_mul(&controller.screen_size);
            let picked = controller.pick(
                &scene.graph,
                PickingOptions {
                    cursor_pos: cursor,
                    editor_only: false,
                    filter: None,
                    ignore_back_faces: false,
                    use_picking_loop: false,
                    method: PickMethod::default(),
                    settings: &editor.settings.selection,
                },
            );
            let node = picked.map(|picked| picked.node);
            if let Some(node) = node {
                editor.message_sender.send(Message::SelectObject { handle: node.into() });
            }
            return json!({ "picked": node.map(|h| format!("{}:{}", h.index(), h.generation())) });
        }
        "frame" => {
            let target = command
                .get("node")
                .and_then(Value::as_str)
                .and_then(crate::value::parse_handle)
                .map(|(index, generation)| Handle::new(index, generation))
                .or_else(|| entry.selection.as_graph().and_then(|s| s.nodes().first().copied()))
                .unwrap_or(game_scene.scene_content_root);
            if scene.graph.is_valid_handle(target) {
                controller.fit_object(scene, target, None);
            }
        }
        _ => {}
    }
    Value::Null
}

/// The last image the editor rendered of the current game scene: width, height, RGBA8 top-down.
pub fn read_frame(editor: &Editor) -> Option<(u32, u32, Vec<u8>)> {
    let entry = editor.scenes.current_scene_entry_ref();
    let game_scene = entry.controller.downcast_ref::<GameScene>()?;
    let GraphicsContext::Initialized(graphics) = &editor.engine.graphics_context else { return None };
    let data = &graphics.renderer.scene_data_map.get(&game_scene.scene)?.scene_data;
    let GpuTextureKind::Rectangle { width, height } = data.ldr_scene_frame_texture().kind() else { return None };
    let pixels = data.ldr_scene_framebuffer.read_pixels(ReadTarget::Color(0))?;
    let row = width * 4;
    if width == 0 || height == 0 || pixels.len() < row * height {
        return None;
    }
    // OpenGL rows go bottom-up.
    let rgba = pixels[..row * height].chunks_exact(row).rev().flatten().copied().collect();
    Some((width as u32, height as u32, rgba))
}

/// The view for the agent: RGBA8 as base64, at most `max_width` pixels wide (default 1280).
pub fn snapshot(editor: &Editor, max_width: Option<u64>) -> Result<Value, Error> {
    let (width, height, rgba) = read_frame(editor)
        .ok_or_else(|| Error::new("busy", "The editor has not drawn the scene yet: try again in a moment."))?;
    let step = (width as u64).div_ceil(max_width.unwrap_or(1280).max(64)) as u32;
    let (out_width, out_height) = (width / step, height / step);
    let mut out = Vec::with_capacity((out_width * out_height * 4) as usize);
    for y in 0..out_height {
        for x in 0..out_width {
            let at = (((y * step) * width + x * step) * 4) as usize;
            out.extend_from_slice(&rgba[at..at + 4]);
        }
    }
    Ok(json!({ "width": out_width, "height": out_height, "rgba_base64": B64.encode(out) }))
}
