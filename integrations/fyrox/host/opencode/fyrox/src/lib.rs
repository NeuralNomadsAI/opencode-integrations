//! OpenCode Link in the Fyrox editor: lets OpenCode read and change the open scene.
//!
//! Requests arrive on the link's threads and wait in a queue; the editor's own thread answers
//! them in `on_update`. Changes go through the editor's command stack (undo included) and are
//! answered in `on_post_update`, once the editor has executed them, with the value read back.
//! The scene view is streamed to CodeNomad while a client watches it (see `stream`).
//!
//! Register it in the project's `editor/src/main.rs`, before `editor.run(event_loop)`:
//! `editor.add_editor_plugin(opencode_link_fyrox::OpenCodeLink::new(&event_loop));`

mod stream;
mod value;
mod view;

use fyroxed_base::{
    Editor, Message, Mode,
    command::{AddCollectionItemCommand, SetPropertyCommand},
    fyrox::{
        self,
        core::{
            pool::Handle,
            reflect::{Reflect, ResolvePath},
        },
        engine::ApplicationLoopController,
        event_loop::{EventLoop, EventLoopProxy},
        graph::{NodeWrapper, SceneGraph},
        scene::{base::ScriptRecord, node::Node},
    },
    game_scene::{
        GameScene,
        commands::{
            GameSceneContext,
            graph::{AddNodeCommand, DeleteSubGraphCommand, LinkNodesCommand},
        },
    },
    plugin::EditorPlugin,
};
use opencode_link::{Config, Document, Error, Link, Request};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use stream::Stream;

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_TREE_NODES: usize = 500;
/// Frames to stream after a change: the editor renders it on the next frame.
const FRAMES_AFTER_CHANGE: u32 = 3;

/// What a change waits for before its answer.
enum After {
    /// The node's value at `path`, read back.
    Set { node: Handle<Node>, path: String },
    /// The node the command selected (the one it created).
    Created,
    Revision,
    Saved,
    Mode,
}

pub struct OpenCodeLink {
    proxy: Arc<Mutex<EventLoopProxy<()>>>,
    link: Option<Link>,
    stream: Option<Stream>,
    revision: u64,
    stack_mark: (String, usize, Option<usize>),
    waiting: Vec<(Request, After)>,
    frames_owed: u32,
    last_state: Value,
}

impl OpenCodeLink {
    pub fn new(event_loop: &EventLoop<()>) -> Self {
        Self {
            proxy: Arc::new(Mutex::new(event_loop.create_proxy())),
            link: None,
            stream: None,
            revision: 0,
            stack_mark: Default::default(),
            waiting: Vec::new(),
            frames_owed: 0,
            last_state: Value::Null,
        }
    }

    fn waker(&self) -> Arc<dyn Fn() + Send + Sync> {
        let proxy = self.proxy.clone();
        Arc::new(move || {
            let _ = proxy.lock().unwrap().send_event(());
        })
    }

    fn context(&self, editor: &Editor) -> Value {
        let mut out = context(editor, self.revision);
        if let Some(stream) = &self.stream {
            out["direct_stream"] = json!({ "port": stream.port, "token": stream.token });
        }
        out
    }
}

fn capabilities() -> Value {
    json!({
        "methods": ["hello", "context", "tree", "inspect", "set", "create", "delete", "reparent",
                    "add_script", "types", "undo", "redo", "save", "open_scene", "play", "stop",
                    "viewport_frame", "viewport_input"],
        "operations": [],
        // Each change is one command of the editor's undo stack.
        "undo": "transactional",
        "background": false,
    })
}

fn document(editor: &Editor) -> Document {
    let entry = editor.scenes.current_scene_entry_ref();
    let project = std::env::current_dir().unwrap_or_default();
    let project_name = project.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let scene = entry
        .path
        .as_ref()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "unsaved scene".into());
    Document {
        script_handle: entry.id.to_string(),
        label: format!("{project_name} — {scene}"),
        revision: 0,
        document: entry.path.as_ref().map(|_| scene),
    }
}

impl EditorPlugin for OpenCodeLink {
    fn on_start(&mut self, editor: &mut Editor) {
        let config = Config {
            rpc: "neuralnomads.fyrox".into(),
            protocol: 1,
            host_version: HOST_VERSION.into(),
            app_version: env!("FYROX_VERSION").into(),
            capabilities: capabilities(),
            offer_prefix: "fyrox".into(),
            reply_timeout: Duration::from_secs(10),
        };
        let wake = self.waker();
        match Link::start(config, document(editor), move || wake()) {
            Ok(link) => self.link = Some(link),
            Err(error) => fyrox::core::log::Log::err(format!("OpenCode Link could not listen: {error}")),
        }
        match Stream::start(opencode_link::hex_secret(32), self.waker()) {
            Ok(stream) => self.stream = Some(stream),
            Err(error) => fyrox::core::log::Log::err(format!("OpenCode viewport could not listen: {error}")),
        }
    }

    fn on_scene_changed(&mut self, editor: &mut Editor) {
        if let Some(link) = &self.link {
            let mut document = document(editor);
            document.revision = self.revision;
            link.set_document(document);
        }
        self.frames_owed = FRAMES_AFTER_CHANGE;
    }

    fn on_update(&mut self, editor: &mut Editor, _: ApplicationLoopController) {
        if let Some(stream) = &self.stream {
            for command in stream.take_commands() {
                // A new client (its first command is refresh) needs the state too.
                if command.get("kind").and_then(Value::as_str) == Some("refresh") {
                    self.last_state = Value::Null;
                }
                view::apply(editor, &command);
                self.frames_owed = FRAMES_AFTER_CHANGE;
            }
        }
        let Some(link) = &self.link else { return };
        let mut requests = Vec::new();
        while let Some(request) = link.try_recv() {
            requests.push(request);
        }
        for request in requests {
            if request.expired() {
                continue;
            }
            match request.method.as_str() {
                "context" => {
                    let mut answer = self.context(editor);
                    if request.params.get("include_tree").and_then(Value::as_bool) == Some(true) {
                        answer["tree"] = scene_tree(editor, 6);
                    }
                    request.reply(Ok(answer));
                }
                "viewport_frame" => {
                    let answer = view::snapshot(editor, request.params.get("max_width").and_then(Value::as_u64));
                    request.reply(answer);
                }
                "viewport_input" => {
                    let result = view::apply(editor, &request.params);
                    self.frames_owed = FRAMES_AFTER_CHANGE;
                    request.reply(Ok(json!({ "status": "ok", "result": result })));
                }
                _ => match handle(editor, &request, self.revision) {
                    Ok(Ok(answer)) => request.reply(Ok(answer)),
                    Ok(Err(after)) => self.waiting.push((request, after)),
                    Err(error) => request.reply(Err(error)),
                },
            }
        }
    }

    fn on_post_update(&mut self, editor: &mut Editor, _: ApplicationLoopController) {
        let entry = editor.scenes.current_scene_entry_ref();
        let mark = (entry.id.to_string(), entry.command_stack.commands.len(), entry.command_stack.top);
        if mark != self.stack_mark {
            self.stack_mark = mark;
            self.revision += 1;
            self.frames_owed = FRAMES_AFTER_CHANGE;
            if let Some(link) = &self.link {
                link.set_revision(self.revision);
            }
        }
        for (request, after) in std::mem::take(&mut self.waiting) {
            let answer = settle(editor, after, self.revision);
            request.reply(answer);
        }
        self.stream_view(editor);
    }
}

impl OpenCodeLink {
    // Streams the state when it changes, and the view for a few frames after each change.
    fn stream_view(&mut self, editor: &Editor) {
        let state = self.context(editor);
        let Some(stream) = &mut self.stream else { return };
        if !stream.has_clients() {
            return;
        }
        if state != self.last_state {
            stream.publish_state(&state);
            self.last_state = state;
        }
        if self.frames_owed == 0 {
            return;
        }
        self.frames_owed -= 1;
        if let Some((width, height, rgba)) = view::read_frame(editor) {
            stream.publish_frame(width, height, &rgba);
        }
        if self.frames_owed > 0 {
            (self.waker())();
        }
    }
}

// --- Requests -----------------------------------------------------------------------------------

fn invalid(message: impl Into<String>) -> Error {
    Error::new("invalid_args", message)
}

fn param<'a>(params: &'a Value, name: &str) -> Result<&'a str, Error> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| invalid(format!("missing {name}")))
}

fn node_param(params: &Value, name: &str) -> Result<Handle<Node>, Error> {
    let text = param(params, name)?;
    let (index, generation) =
        value::parse_handle(text).ok_or_else(|| invalid(format!("{name} is a node handle \"index:generation\"")))?;
    Ok(Handle::new(index, generation))
}

fn handle_text(handle: Handle<Node>) -> String {
    format!("{}:{}", handle.index(), handle.generation())
}

fn short_type(node: &Node) -> String {
    let name = node.inner_ref().type_info_ref().type_name;
    name.rsplit("::").next().unwrap_or(name).to_string()
}

fn mode(editor: &Editor) -> &'static str {
    match editor.mode {
        Mode::Edit => "edit",
        Mode::Build { .. } => "build",
        Mode::Play { .. } => "play",
    }
}

/// `Ok(Ok(answer))` now, `Ok(Err(after))` once the editor has run what was sent, or an error.
fn handle(editor: &mut Editor, request: &Request, revision: u64) -> Result<Result<Value, After>, Error> {
    let params = &request.params;
    if let Some(expected) = params.get("if_revision").and_then(Value::as_u64)
        && expected != revision
    {
        return Err(Error::with_data(
            "stale_revision",
            "The scene changed since your last read: read it again.",
            json!({ "revision": revision }),
        ));
    }
    match request.method.as_str() {
        "types" => Ok(Ok(json!({ "nodes": node_types(editor), "scripts": script_types(editor) }))),
        "undo" => {
            editor.message_sender.send(Message::UndoCurrentSceneCommand);
            Ok(Err(After::Revision))
        }
        "redo" => {
            editor.message_sender.send(Message::RedoCurrentSceneCommand);
            Ok(Err(After::Revision))
        }
        "save" => {
            let entry = editor.scenes.current_scene_entry_ref();
            let path = match params.get("path").and_then(Value::as_str) {
                Some(path) => PathBuf::from(path),
                None => entry.path.clone().ok_or_else(|| invalid("this scene has no file yet: give a path"))?,
            };
            editor.message_sender.send(Message::SaveScene { id: entry.id, path });
            Ok(Err(After::Saved))
        }
        "open_scene" => {
            editor.message_sender.send(Message::LoadScene(PathBuf::from(param(params, "path")?)));
            Ok(Err(After::Revision))
        }
        "play" => {
            editor.message_sender.send(Message::SwitchToBuildMode { play_after_build: true });
            Ok(Err(After::Mode))
        }
        "stop" => {
            editor.message_sender.send(Message::SwitchToEditMode);
            Ok(Err(After::Mode))
        }
        method => scene_request(editor, method, params),
    }
}

fn context(editor: &Editor, revision: u64) -> Value {
    let entry = editor.scenes.current_scene_entry_ref();
    let selection: Vec<String> = entry
        .selection
        .as_graph()
        .map(|s| s.nodes().iter().map(|h| handle_text(*h)).collect())
        .unwrap_or_default();
    let scenes: Vec<Value> = editor
        .scenes
        .entries
        .iter()
        .map(|e| json!({ "path": e.path, "current": e.id == entry.id, "unsaved": e.has_unsaved_changes }))
        .collect();
    json!({
        "project": std::env::current_dir().unwrap_or_default(),
        "scene": entry.path,
        "unsaved": entry.has_unsaved_changes,
        "is_game_scene": entry.controller.downcast_ref::<GameScene>().is_some(),
        "mode": mode(editor),
        "revision": revision,
        "selection": selection,
        "undo_depth": entry.command_stack.top.map_or(0, |top| top + 1),
        "scenes": scenes,
    })
}

fn node_types(editor: &Editor) -> Value {
    let map = editor.engine.serialization_context.node_constructors.map();
    let mut types: Vec<Value> = map
        .values()
        .filter(|c| !c.variants.is_empty())
        .map(|c| {
            json!({
                "group": c.group,
                "variants": c.variants.iter().map(|v| v.name.to_string()).collect::<Vec<_>>(),
                "description": c.description.lines().next().unwrap_or(""),
            })
        })
        .collect();
    types.sort_by_key(|t| t["group"].as_str().unwrap_or("").to_string());
    Value::Array(types)
}

fn script_types(editor: &Editor) -> Value {
    let map = editor.engine.serialization_context.script_constructors.map();
    let scripts: Vec<Value> = map
        .values()
        .map(|c| json!({ "name": c.name, "source": c.source_path, "assembly": c.assembly_name }))
        .collect();
    Value::Array(scripts)
}

/// The current game scene's nodes from its content root, or null.
fn scene_tree(editor: &Editor, depth: usize) -> Value {
    let entry = editor.scenes.current_scene_entry_ref();
    let Some(game_scene) = entry.controller.downcast_ref::<GameScene>() else { return Value::Null };
    let mut budget = MAX_TREE_NODES;
    tree(&editor.engine.scenes[game_scene.scene].graph, game_scene.scene_content_root, depth, &mut budget)
}

fn tree(graph: &fyrox::scene::graph::Graph, root: Handle<Node>, depth: usize, budget: &mut usize) -> Value {
    let Ok(node) = graph.try_get_node(root) else { return Value::Null };
    *budget = budget.saturating_sub(1);
    let mut out = json!({ "node": handle_text(root), "name": node.name(), "type": short_type(node) });
    if node.script_count() > 0 {
        out["scripts"] = json!(node.scripts().map(|s| format!("{s:?}")).collect::<Vec<_>>());
    }
    let children = node.children();
    if depth == 0 || *budget == 0 {
        if !children.is_empty() {
            out["children_count"] = json!(children.len());
        }
        return out;
    }
    let mut items = Vec::new();
    for child in children {
        if *budget == 0 {
            break;
        }
        items.push(tree(graph, *child, depth - 1, budget));
    }
    if !items.is_empty() {
        out["children"] = Value::Array(items);
    }
    out
}

fn scene_request(editor: &mut Editor, method: &str, params: &Value) -> Result<Result<Value, After>, Error> {
    let entry = editor.scenes.current_scene_entry_mut();
    let game_scene = entry
        .controller
        .downcast_ref::<GameScene>()
        .ok_or_else(|| Error::new("method_disabled", "The current scene is not a game scene."))?;
    let content_root = game_scene.scene_content_root;
    let scene = &mut editor.engine.scenes[game_scene.scene];
    let graph = &mut scene.graph;
    let sender = &editor.message_sender;

    match method {
        "tree" => {
            let root = if params.get("node").is_some() { node_param(params, "node")? } else { content_root };
            let depth = params.get("depth").and_then(Value::as_u64).unwrap_or(8) as usize;
            let mut budget = MAX_TREE_NODES;
            let out = tree(graph, root, depth, &mut budget);
            Ok(Ok(json!({ "root": out, "truncated": budget == 0 })))
        }
        "inspect" => {
            let handle = node_param(params, "node")?;
            let node = graph.try_get_node(handle).map_err(|_| invalid("no such node"))?;
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let depth = params.get("depth").and_then(Value::as_u64).unwrap_or(2) as usize;
            let mut out = Err(invalid(format!("no property at {path}")));
            let mut read = |value: &dyn Reflect| {
                out = Ok(json!({
                    "node": handle_text(handle),
                    "name": node.name(),
                    "type": short_type(node),
                    "path": path,
                    "value_type": value::type_name(value),
                    "value": value::to_json(value, depth),
                }));
            };
            if path.is_empty() {
                read(node.inner_ref());
            } else {
                node.inner_ref().resolve_path(path, &mut |found| {
                    if let Ok(value) = found {
                        read(value);
                    }
                });
            }
            out.map(Ok)
        }
        "set" => {
            let handle = node_param(params, "node")?;
            let path = param(params, "path")?.to_string();
            let json = params.get("value").ok_or_else(|| invalid("missing value"))?;
            let node = graph.try_get_node(handle).map_err(|_| invalid("no such node"))?;
            let mut candidates = Err(invalid(format!("no property at {path}")));
            node.inner_ref().resolve_path(&path, &mut |found| {
                if let Ok(current) = found {
                    candidates = value::candidates(current, json).map_err(invalid);
                }
            });
            // A property behind a setter takes its bare value, others the whole field: try each on
            // a copy of the node, the way SetPropertyCommand sets it, and send the one accepted.
            let mut probe = node.clone();
            let mut new_value = None;
            for candidate in candidates? {
                let Some(attempt) = candidate.try_clone_box() else { continue };
                let mut accepted = false;
                probe.inner_mut().set_field_by_path(&path, attempt, &mut |result| accepted = result.is_ok());
                if accepted {
                    new_value = Some(candidate);
                    break;
                }
            }
            let new_value = new_value.ok_or_else(|| invalid(format!("the engine refused this value for {path}")))?;
            sender.do_command(SetPropertyCommand::new(path.clone(), new_value, move |ctx| {
                ctx.get_mut::<GameSceneContext>()
                    .scene
                    .graph
                    .try_get_node_mut(handle)
                    .ok()
                    .map(|n| n.inner_mut())
            }));
            Ok(Err(After::Set { node: handle, path }))
        }
        "create" => {
            let wanted = param(params, "kind")?.to_lowercase();
            let parent = if params.get("parent").is_some() { node_param(params, "parent")? } else { content_root };
            let constructor = {
                let map = editor.engine.serialization_context.node_constructors.map();
                map.values()
                    .flat_map(|c| c.variants.iter().map(move |v| (c.group, v)))
                    .find(|(group, v)| {
                        let name = v.name.to_lowercase();
                        name == wanted || format!("{}/{name}", group.to_lowercase()) == wanted
                    })
                    .map(|(_, v)| v.constructor.clone())
            };
            let constructor =
                constructor.ok_or_else(|| invalid(format!("no node kind {wanted}: see fyrox_types")))?;
            match constructor(graph) {
                fyrox::graph::constructor::VariantResult::Owned(mut node) => {
                    if let Some(name) = params.get("name").and_then(Value::as_str) {
                        node.set_name(name);
                    }
                    sender.do_command(AddNodeCommand::new(node, parent, true));
                    Ok(Err(After::Created))
                }
                fyrox::graph::constructor::VariantResult::Handle(handle) => {
                    Ok(Ok(json!({ "node": handle_text(handle), "note": "added without undo" })))
                }
            }
        }
        "delete" => {
            let handle = node_param(params, "node")?;
            graph.try_get_node(handle).map_err(|_| invalid("no such node"))?;
            sender.do_command(DeleteSubGraphCommand::new(handle));
            Ok(Err(After::Revision))
        }
        "reparent" => {
            let (child, parent) = (node_param(params, "node")?, node_param(params, "parent")?);
            sender.do_command(LinkNodesCommand::new(child, parent));
            Ok(Err(After::Revision))
        }
        "add_script" => {
            let handle = node_param(params, "node")?;
            let wanted = param(params, "script")?;
            let script = {
                let mut map = editor.engine.serialization_context.script_constructors.map();
                map.values_mut().find(|c| c.name == wanted).map(|c| (c.constructor)())
            };
            let script = script.ok_or_else(|| invalid(format!("no script {wanted}: see fyrox_types")))?;
            let mut record = ScriptRecord::default();
            let mut set = Err(invalid("could not wrap the script"));
            record.set_field("script", Box::new(Some(script)), &mut |result| {
                set = result.map(|_| ()).map_err(|_| invalid("could not wrap the script"));
            });
            set?;
            sender.do_command(AddCollectionItemCommand::new("base.scripts".into(), Box::new(record), move |ctx| {
                ctx.get_mut::<GameSceneContext>()
                    .scene
                    .graph
                    .try_get_node_mut(handle)
                    .ok()
                    .map(|n| n.inner_mut())
            }));
            Ok(Err(After::Set { node: handle, path: "base.scripts".into() }))
        }
        other => Err(Error::new("method_not_found", format!("Unknown method {other}."))),
    }
}

/// The answer to a change, once the editor has run it.
fn settle(editor: &Editor, after: After, revision: u64) -> Result<Value, Error> {
    let entry = editor.scenes.current_scene_entry_ref();
    let graph = entry
        .controller
        .downcast_ref::<GameScene>()
        .map(|game_scene| &editor.engine.scenes[game_scene.scene].graph);
    match after {
        After::Revision => Ok(json!({ "revision": revision })),
        After::Mode => Ok(json!({ "mode": mode(editor), "revision": revision })),
        After::Saved => Ok(json!({ "saved": !entry.has_unsaved_changes, "scene": entry.path, "revision": revision })),
        After::Created => {
            let node = entry.selection.as_graph().and_then(|s| s.nodes().first().copied());
            Ok(json!({ "node": node.map(handle_text), "revision": revision }))
        }
        After::Set { node, path } => {
            let graph = graph.ok_or_else(|| Error::new("stale_handle", "The scene closed."))?;
            let node_ref = graph.try_get_node(node).map_err(|_| Error::new("stale_handle", "The node is gone."))?;
            let mut value = None;
            node_ref.inner_ref().resolve_path(&path, &mut |found| {
                if let Ok(found) = found {
                    value = Some(value::to_json(found, 2));
                }
            });
            let value = value.ok_or_else(|| {
                Error::new("expectation_failed", format!("The editor did not apply the change: {path} cannot be read back."))
            })?;
            Ok(json!({ "node": handle_text(node), "path": path, "value": value, "revision": revision }))
        }
    }
}
