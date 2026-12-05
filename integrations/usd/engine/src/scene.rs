use crate::camera::OrbitCamera;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

const MAX_UNDO_HISTORY: usize = 64;
const MAX_COMMAND_CACHE: usize = 128;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StageMetadata {
    pub up_axis: String,
    pub meters_per_unit: f64,
    pub start_time_code: f64,
    pub end_time_code: f64,
    pub frames_per_second: f64,
    pub default_prim: Option<String>,
    pub persp_pos: Option<[f64; 3]>,
    pub persp_target: Option<[f64; 3]>,
}

impl Default for StageMetadata {
    fn default() -> Self {
        Self {
            up_axis: "Y".to_string(),
            meters_per_unit: 1.0,
            start_time_code: 0.0,
            end_time_code: 60.0,
            frames_per_second: 24.0,
            default_prim: None,
            persp_pos: None,
            persp_target: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PrimXform {
    pub translate: Option<[f64; 3]>,
    pub rotate_xyz: Option<[f64; 3]>,
    pub scale: Option<[f64; 3]>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PrimAttribute {
    pub attr_type: String,
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PrimTreeNode {
    pub path: String,
    pub name: String,
    pub specifier: String,
    pub type_name: Option<String>,
    pub visible: bool,
    pub material_binding: Option<String>,
    pub has_reference: bool,
    pub world_pos: [f64; 3],
    pub children: Vec<PrimTreeNode>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PrimDetail {
    pub path: String,
    pub name: String,
    pub specifier: String,
    pub type_name: Option<String>,
    pub visible: bool,
    pub xform: PrimXform,
    pub world_pos: [f64; 3],
    pub material_binding: Option<String>,
    pub references: Vec<String>,
    pub attributes: Vec<PrimAttribute>,
    pub children: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisiblePrim {
    pub path: String,
    pub name: String,
    pub type_name: Option<String>,
    pub world_pos: [f64; 3],
    pub screen_x: f64,
    pub screen_y: f64,
    pub depth: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum UsdOp {
    #[serde(rename = "prim.create")]
    PrimCreate {
        path: String,
        #[serde(default)]
        type_name: Option<String>,
        #[serde(default)]
        specifier: Option<String>,
        #[serde(default)]
        translate: Option<[f64; 3]>,
        #[serde(default)]
        rotate_xyz: Option<[f64; 3]>,
        #[serde(default)]
        scale: Option<[f64; 3]>,
        #[serde(default)]
        material: Option<String>,
        #[serde(default)]
        reference: Option<String>,
        #[serde(default)]
        attributes: Vec<PrimAttribute>,
    },
    #[serde(rename = "prim.delete")]
    PrimDelete { path: String },
    #[serde(rename = "prim.set_transform")]
    PrimSetTransform {
        path: String,
        #[serde(default)]
        translate: Option<[f64; 3]>,
        #[serde(default)]
        translate_delta: Option<[f64; 3]>,
        #[serde(default)]
        rotate_xyz: Option<[f64; 3]>,
        #[serde(default)]
        scale: Option<[f64; 3]>,
    },
    #[serde(rename = "prim.set_attribute")]
    PrimSetAttribute {
        path: String,
        name: String,
        #[serde(default)]
        attr_type: Option<String>,
        value: String,
    },
    #[serde(rename = "prim.bind_material")]
    PrimBindMaterial { path: String, material: String },
    #[serde(rename = "prim.set_visibility")]
    PrimSetVisibility { path: String, visible: bool },
    #[serde(rename = "prim.add_reference")]
    PrimAddReference { path: String, asset_path: String },
    #[serde(rename = "material.create")]
    MaterialCreate {
        path: String,
        #[serde(default)]
        diffuse_color: Option<[f64; 3]>,
        #[serde(default)]
        roughness: Option<f64>,
        #[serde(default)]
        metallic: Option<f64>,
        #[serde(default)]
        emissive_color: Option<[f64; 3]>,
        #[serde(default)]
        opacity: Option<f64>,
        #[serde(default)]
        bind_to: Option<String>,
    },
    #[serde(rename = "stage.set_metadata")]
    StageSetMetadata {
        #[serde(default)]
        up_axis: Option<String>,
        #[serde(default)]
        meters_per_unit: Option<f64>,
        #[serde(default)]
        start_time_code: Option<f64>,
        #[serde(default)]
        end_time_code: Option<f64>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ApplySummary {
    pub revision: u64,
    pub command_id: String,
    pub replayed: bool,
    pub applied_count: usize,
    pub touched_prims: Vec<String>,
    pub unsaved: bool,
    pub undo_depth: usize,
    pub redo_depth: usize,
}

#[derive(Clone, Debug)]
struct HistoryEntry {
    text: String,
    summary: String,
}

#[derive(Clone, Debug)]
struct ParsedPrim {
    path: String,
    name: String,
    specifier: String,
    type_name: Option<String>,
    header_start: usize,
    body_open: usize,
    body_close: usize,
    indent: String,
    xform: PrimXform,
    world_pos: [f64; 3],
    visible: bool,
    material_binding: Option<String>,
    references: Vec<String>,
    attributes: Vec<PrimAttribute>,
    children: Vec<ParsedPrim>,
}

pub struct SceneDocument {
    pub path: PathBuf,
    pub is_usda: bool,
    pub text: String,
    pub unsaved: bool,
    pub metadata: StageMetadata,
    prims: Vec<ParsedPrim>,
    undo_stack: VecDeque<HistoryEntry>,
    redo_stack: Vec<HistoryEntry>,
    command_cache: HashMap<String, ApplySummary>,
    command_order: VecDeque<String>,
}

impl SceneDocument {
    pub fn load(path: PathBuf) -> Result<Self> {
        let is_usda = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("usda"))
            .unwrap_or(false);

        let text = if is_usda && path.exists() {
            std::fs::read_to_string(&path)
                .with_context(|| format!("lecture de {}", path.display()))?
        } else {
            String::new()
        };

        let metadata = parse_metadata(&text);
        let prims = parse_prims(&text);
        Ok(Self {
            path,
            is_usda,
            text,
            unsaved: false,
            metadata,
            prims,
            undo_stack: VecDeque::new(),
            redo_stack: Vec::new(),
            command_cache: HashMap::new(),
            command_order: VecDeque::new(),
        })
    }

    pub fn reload_from_disk(&mut self) -> Result<()> {
        if self.is_usda && self.path.exists() {
            self.text = std::fs::read_to_string(&self.path)
                .with_context(|| format!("lecture de {}", self.path.display()))?;
            self.unsaved = false;
            self.reparse();
        }
        Ok(())
    }

    pub fn save_to_disk(&mut self) -> Result<()> {
        if !self.is_usda {
            bail!("sauvegarde directe uniquement supportée pour les fichiers .usda");
        }
        let tmp = self.path.with_extension("usda.tmp");
        std::fs::write(&tmp, &self.text)
            .with_context(|| format!("écriture temporaire {}", tmp.display()))?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("remplacement atomique de {}", self.path.display()))?;
        self.unsaved = false;
        Ok(())
    }

    /// Returns a path on disk that `ovstage` can sublayer directly so relative paths work.
    pub fn live_layer_path(&self) -> Result<PathBuf> {
        if !self.is_usda || !self.unsaved {
            return Ok(self.path.clone());
        }
        let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
        let stem = self
            .path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("scene");
        let live = parent.join(format!(".{stem}.usd-previs-live.usda"));
        std::fs::write(&live, &self.text)
            .with_context(|| format!("écriture couche live {}", live.display()))?;
        Ok(live)
    }

    pub fn cleanup_live_layer(&self) {
        if !self.is_usda {
            return;
        }
        let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
        let stem = self
            .path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("scene");
        let live = parent.join(format!(".{stem}.usd-previs-live.usda"));
        let _ = std::fs::remove_file(live);
    }

    pub fn undo_depth(&self) -> usize {
        self.undo_stack.len()
    }

    pub fn redo_depth(&self) -> usize {
        self.redo_stack.len()
    }

    pub fn tree(&self, root: Option<&str>, max_depth: usize) -> Vec<PrimTreeNode> {
        if let Some(root_path) = root.filter(|p| !p.is_empty() && *p != "/") {
            let norm = normalize_prim_path(root_path);
            if let Some(found) = find_prim(&self.prims, &norm) {
                return vec![to_tree_node(found, max_depth)];
            }
            return Vec::new();
        }
        self.prims
            .iter()
            .map(|p| to_tree_node(p, max_depth))
            .collect()
    }

    pub fn inspect_prim(&self, path: &str) -> Option<PrimDetail> {
        let norm = normalize_prim_path(path);
        find_prim(&self.prims, &norm).map(|p| PrimDetail {
            path: p.path.clone(),
            name: p.name.clone(),
            specifier: p.specifier.clone(),
            type_name: p.type_name.clone(),
            visible: p.visible,
            xform: p.xform.clone(),
            world_pos: p.world_pos,
            material_binding: p.material_binding.clone(),
            references: p.references.clone(),
            attributes: p.attributes.clone(),
            children: p.children.iter().map(|c| c.path.clone()).collect(),
        })
    }

    pub fn prim_world_pos(&self, path: &str) -> Option<[f64; 3]> {
        let norm = normalize_prim_path(path);
        find_prim(&self.prims, &norm).map(|p| p.world_pos)
    }

    pub fn visible_prims(&self, camera: &OrbitCamera, width: u32, height: u32) -> Vec<VisiblePrim> {
        let mut out = Vec::new();
        collect_visible_prims(&self.prims, camera, width, height, &mut out);
        out.sort_by(|a, b| a.depth.total_cmp(&b.depth));
        out.truncate(64);
        out
    }

    pub fn apply(
        &mut self,
        command_id: &str,
        summary: Option<&str>,
        operations: &[UsdOp],
        save: bool,
        next_revision: u64,
    ) -> Result<ApplySummary> {
        if !self.is_usda {
            bail!("l'édition structurée nécessite une couche racine .usda");
        }
        if let Some(cached) = self.command_cache.get(command_id) {
            let mut replay = cached.clone();
            replay.replayed = true;
            return Ok(replay);
        }
        if operations.is_empty() {
            bail!("au moins une opération est requise");
        }
        if operations.len() > 50 {
            bail!("maximum 50 opérations par appel apply");
        }

        let backup_text = self.text.clone();
        let mut touched = Vec::new();

        for op in operations {
            match self.apply_one(op) {
                Ok(paths) => {
                    for p in paths {
                        if !touched.contains(&p) {
                            touched.push(p);
                        }
                    }
                    self.reparse();
                }
                Err(e) => {
                    self.text = backup_text;
                    self.reparse();
                    return Err(e);
                }
            }
        }

        self.undo_stack.push_back(HistoryEntry {
            text: backup_text,
            summary: summary.unwrap_or("usd_apply").to_string(),
        });
        if self.undo_stack.len() > MAX_UNDO_HISTORY {
            self.undo_stack.pop_front();
        }
        self.redo_stack.clear();
        self.unsaved = true;

        if save {
            self.save_to_disk()?;
        }

        let result = ApplySummary {
            revision: next_revision,
            command_id: command_id.to_string(),
            replayed: false,
            applied_count: operations.len(),
            touched_prims: touched,
            unsaved: self.unsaved,
            undo_depth: self.undo_stack.len(),
            redo_depth: self.redo_stack.len(),
        };

        self.command_cache
            .insert(command_id.to_string(), result.clone());
        self.command_order.push_back(command_id.to_string());
        if self.command_order.len() > MAX_COMMAND_CACHE {
            if let Some(old) = self.command_order.pop_front() {
                self.command_cache.remove(&old);
            }
        }
        Ok(result)
    }

    pub fn undo(&mut self) -> Result<String> {
        let Some(prev) = self.undo_stack.pop_back() else {
            bail!("rien à annuler (pile undo vide)");
        };
        let current = std::mem::replace(&mut self.text, prev.text);
        self.redo_stack.push(HistoryEntry {
            text: current,
            summary: prev.summary.clone(),
        });
        self.unsaved = true;
        self.reparse();
        Ok(prev.summary)
    }

    pub fn redo(&mut self) -> Result<String> {
        let Some(next) = self.redo_stack.pop() else {
            bail!("rien à rétablir (pile redo vide)");
        };
        let current = std::mem::replace(&mut self.text, next.text);
        self.undo_stack.push_back(HistoryEntry {
            text: current,
            summary: next.summary.clone(),
        });
        self.unsaved = true;
        self.reparse();
        Ok(next.summary)
    }

    fn reparse(&mut self) {
        self.metadata = parse_metadata(&self.text);
        self.prims = parse_prims(&self.text);
    }

    fn apply_one(&mut self, op: &UsdOp) -> Result<Vec<String>> {
        match op {
            UsdOp::PrimCreate {
                path,
                type_name,
                specifier,
                translate,
                rotate_xyz,
                scale,
                material,
                reference,
                attributes,
            } => {
                let norm = validate_prim_path(path)?;
                if find_prim(&self.prims, &norm).is_some() {
                    bail!("le prim {norm} existe déjà");
                }
                let spec = specifier.as_deref().unwrap_or("def");
                if !matches!(spec, "def" | "over" | "class") {
                    bail!("specifier invalide: {spec}");
                }
                let (parent_path, name) = split_parent_name(&norm)?;
                if let Some(parent) = parent_path {
                    self.ensure_prim_chain(parent, "over")?;
                }
                let mut body_lines = Vec::new();
                let mut xform_ops = Vec::new();
                if let Some(t) = translate {
                    body_lines.push(format!("double3 xformOp:translate = {}", fmt_vec3(*t)));
                    xform_ops.push("\"xformOp:translate\"");
                }
                if let Some(r) = rotate_xyz {
                    body_lines.push(format!("float3 xformOp:rotateXYZ = {}", fmt_vec3(*r)));
                    xform_ops.push("\"xformOp:rotateXYZ\"");
                }
                if let Some(s) = scale {
                    body_lines.push(format!("double3 xformOp:scale = {}", fmt_vec3(*s)));
                    xform_ops.push("\"xformOp:scale\"");
                }
                if !xform_ops.is_empty() {
                    body_lines.push(format!(
                        "uniform token[] xformOpOrder = [{}]",
                        xform_ops.join(", ")
                    ));
                }
                if let Some(mat) = material {
                    let mat_norm = validate_prim_path(mat)?;
                    body_lines.push(format!("rel material:binding = <{mat_norm}>"));
                }
                for attr in attributes {
                    let attr_name = attr.name.trim();
                    let raw_type = attr.attr_type.trim();
                    let attr_type = if matches!(
                        type_name.as_deref(),
                        Some("Sphere" | "Cylinder" | "Capsule" | "Cone" | "Cube")
                    ) && matches!(attr_name, "radius" | "height" | "size")
                        && (raw_type.is_empty() || raw_type == "float")
                    {
                        "double"
                    } else {
                        raw_type
                    };
                    body_lines.push(format!(
                        "{} {} = {}",
                        attr_type,
                        attr_name,
                        attr.value.trim()
                    ));
                }
                let meta_block = reference.as_ref().map(|r| {
                    format!(" (\n    prepend references = @{}@\n)", r.trim())
                });
                self.insert_prim_block(
                    parent_path,
                    spec,
                    type_name.as_deref(),
                    name,
                    meta_block.as_deref(),
                    &body_lines,
                )?;
                Ok(vec![norm])
            }
            UsdOp::PrimDelete { path } => {
                let norm = validate_prim_path(path)?;
                let target = find_prim(&self.prims, &norm)
                    .ok_or_else(|| anyhow!("prim introuvable: {norm}"))?
                    .clone();
                let start = line_start(&self.text, target.header_start);
                let mut end = target.body_close + 1;
                if self.text.as_bytes().get(end) == Some(&b'\r') {
                    end += 1;
                }
                if self.text.as_bytes().get(end) == Some(&b'\n') {
                    end += 1;
                }
                self.text.replace_range(start..end, "");
                Ok(vec![norm])
            }
            UsdOp::PrimSetTransform {
                path,
                translate,
                translate_delta,
                rotate_xyz,
                scale,
            } => {
                let norm = validate_prim_path(path)?;
                self.ensure_prim_chain(&norm, "over")?;
                let current_t = find_prim(&self.prims, &norm)
                    .and_then(|p| p.xform.translate)
                    .unwrap_or([0.0, 0.0, 0.0]);
                let final_t = match (translate, translate_delta) {
                    (Some(t), _) => Some(*t),
                    (None, Some(d)) => Some([
                        current_t[0] + d[0],
                        current_t[1] + d[1],
                        current_t[2] + d[2],
                    ]),
                    (None, None) => None,
                };
                if let Some(t) = final_t {
                    self.upsert_prim_property(
                        &norm,
                        "xformOp:translate",
                        &format!("double3 xformOp:translate = {}", fmt_vec3(t)),
                    )?;
                }
                if let Some(r) = rotate_xyz {
                    self.upsert_prim_property(
                        &norm,
                        "xformOp:rotateXYZ",
                        &format!("float3 xformOp:rotateXYZ = {}", fmt_vec3(*r)),
                    )?;
                }
                if let Some(s) = scale {
                    self.upsert_prim_property(
                        &norm,
                        "xformOp:scale",
                        &format!("double3 xformOp:scale = {}", fmt_vec3(*s)),
                    )?;
                }
                self.reparse();
                if let Some(prim) = find_prim(&self.prims, &norm) {
                    let mut order = Vec::new();
                    if prim.xform.translate.is_some() {
                        order.push("\"xformOp:translate\"");
                    }
                    if prim.xform.rotate_xyz.is_some() {
                        order.push("\"xformOp:rotateXYZ\"");
                    }
                    if prim.xform.scale.is_some() {
                        order.push("\"xformOp:scale\"");
                    }
                    if !order.is_empty() {
                        self.upsert_prim_property(
                            &norm,
                            "xformOpOrder",
                            &format!("uniform token[] xformOpOrder = [{}]", order.join(", ")),
                        )?;
                    }
                }
                Ok(vec![norm])
            }
            UsdOp::PrimSetAttribute {
                path,
                name,
                attr_type,
                value,
            } => {
                let norm = validate_prim_path(path)?;
                self.ensure_prim_chain(&norm, "over")?;
                let existing_type = find_prim(&self.prims, &norm).and_then(|p| {
                    p.attributes
                        .iter()
                        .find(|a| a.name == *name)
                        .map(|a| a.attr_type.clone())
                });
                let ty = attr_type
                    .clone()
                    .or(existing_type)
                    .unwrap_or_else(|| infer_usd_type(value).to_string());
                self.upsert_prim_property(&norm, name, &format!("{ty} {name} = {}", value.trim()))?;
                Ok(vec![norm])
            }
            UsdOp::PrimBindMaterial { path, material } => {
                let norm = validate_prim_path(path)?;
                let mat_norm = validate_prim_path(material)?;
                self.ensure_prim_chain(&norm, "over")?;
                self.upsert_prim_property(
                    &norm,
                    "material:binding",
                    &format!("rel material:binding = <{mat_norm}>"),
                )?;
                Ok(vec![norm])
            }
            UsdOp::PrimSetVisibility { path, visible } => {
                let norm = validate_prim_path(path)?;
                self.ensure_prim_chain(&norm, "over")?;
                let tok = if *visible { "inherited" } else { "invisible" };
                self.upsert_prim_property(&norm, "visibility", &format!("token visibility = \"{tok}\""))?;
                Ok(vec![norm])
            }
            UsdOp::PrimAddReference { path, asset_path } => {
                let norm = validate_prim_path(path)?;
                if find_prim(&self.prims, &norm).is_some() {
                    bail!("prim.add_reference requiert un nouveau prim (utilisez prim.create avec reference ou un chemin dédié)");
                }
                let (parent_path, name) = split_parent_name(&norm)?;
                if let Some(parent) = parent_path {
                    self.ensure_prim_chain(parent, "over")?;
                }
                let meta = format!(" (\n    prepend references = @{}@\n)", asset_path.trim());
                self.insert_prim_block(parent_path, "def", Some("Xform"), name, Some(&meta), &[])?;
                Ok(vec![norm])
            }
            UsdOp::MaterialCreate {
                path,
                diffuse_color,
                roughness,
                metallic,
                emissive_color,
                opacity,
                bind_to,
            } => {
                let mat_norm = validate_prim_path(path)?;
                let shader_path = format!("{mat_norm}/Shader");
                if find_prim(&self.prims, &mat_norm).is_none() {
                    let (parent_path, name) = split_parent_name(&mat_norm)?;
                    if let Some(parent) = parent_path {
                        self.ensure_prim_chain(parent, "def")?;
                    }
                    let connect = format!("token outputs:surface.connect = <{shader_path}.outputs:surface>");
                    self.insert_prim_block(
                        parent_path,
                        "def",
                        Some("Material"),
                        name,
                        None,
                        &[connect],
                    )?;
                    self.reparse();
                }
                let mut shader_lines = vec![
                    "uniform token info:id = \"UsdPreviewSurface\"".to_string(),
                    format!(
                        "color3f inputs:diffuseColor = {}",
                        fmt_vec3(diffuse_color.unwrap_or([0.65, 0.65, 0.68]))
                    ),
                    format!("float inputs:roughness = {:.4}", roughness.unwrap_or(0.4)),
                    format!("float inputs:metallic = {:.4}", metallic.unwrap_or(0.0)),
                ];
                if let Some(em) = emissive_color {
                    shader_lines.push(format!("color3f inputs:emissiveColor = {}", fmt_vec3(*em)));
                }
                if let Some(op) = opacity {
                    shader_lines.push(format!("float inputs:opacity = {:.4}", op));
                }
                shader_lines.push("token outputs:surface".to_string());

                if find_prim(&self.prims, &shader_path).is_some() {
                    self.upsert_prim_property(
                        &shader_path,
                        "inputs:diffuseColor",
                        &format!(
                            "color3f inputs:diffuseColor = {}",
                            fmt_vec3(diffuse_color.unwrap_or([0.65, 0.65, 0.68]))
                        ),
                    )?;
                    if let Some(r) = roughness {
                        self.upsert_prim_property(
                            &shader_path,
                            "inputs:roughness",
                            &format!("float inputs:roughness = {:.4}", r),
                        )?;
                    }
                    if let Some(m) = metallic {
                        self.upsert_prim_property(
                            &shader_path,
                            "inputs:metallic",
                            &format!("float inputs:metallic = {:.4}", m),
                        )?;
                    }
                } else {
                    self.insert_prim_block(
                        Some(&mat_norm),
                        "def",
                        Some("Shader"),
                        "Shader",
                        None,
                        &shader_lines,
                    )?;
                }
                self.reparse();
                let mut touched = vec![mat_norm.clone(), shader_path];
                if let Some(target) = bind_to {
                    let target_norm = validate_prim_path(target)?;
                    self.ensure_prim_chain(&target_norm, "over")?;
                    self.upsert_prim_property(
                        &target_norm,
                        "material:binding",
                        &format!("rel material:binding = <{mat_norm}>"),
                    )?;
                    touched.push(target_norm);
                }
                Ok(touched)
            }
            UsdOp::StageSetMetadata {
                up_axis,
                meters_per_unit,
                start_time_code,
                end_time_code,
            } => {
                if let Some(axis) = up_axis {
                    let a = if axis.eq_ignore_ascii_case("Z") { "Z" } else { "Y" };
                    self.upsert_stage_metadata("upAxis", &format!("upAxis = \"{a}\""))?;
                }
                if let Some(mpu) = meters_per_unit {
                    self.upsert_stage_metadata("metersPerUnit", &format!("metersPerUnit = {mpu}"))?;
                }
                if let Some(s) = start_time_code {
                    self.upsert_stage_metadata("startTimeCode", &format!("startTimeCode = {s}"))?;
                }
                if let Some(e) = end_time_code {
                    self.upsert_stage_metadata("endTimeCode", &format!("endTimeCode = {e}"))?;
                }
                Ok(vec!["/".to_string()])
            }
        }
    }

    fn ensure_prim_chain(&mut self, norm_path: &str, default_spec: &str) -> Result<()> {
        let parts: Vec<&str> = norm_path.trim_start_matches('/').split('/').collect();
        let mut current = String::new();
        for part in parts {
            let parent = if current.is_empty() {
                None
            } else {
                Some(current.clone())
            };
            current.push('/');
            current.push_str(part);
            if find_prim(&self.prims, &current).is_none() {
                let type_name = if default_spec == "def" {
                    Some("Scope")
                } else {
                    None
                };
                self.insert_prim_block(
                    parent.as_deref(),
                    default_spec,
                    type_name,
                    part,
                    None,
                    &[],
                )?;
                self.reparse();
            }
        }
        Ok(())
    }

    fn insert_prim_block(
        &mut self,
        parent_path: Option<&str>,
        specifier: &str,
        type_name: Option<&str>,
        name: &str,
        metadata: Option<&str>,
        body_lines: &[String],
    ) -> Result<()> {
        let (insert_pos, indent) = if let Some(parent) = parent_path {
            let p = find_prim(&self.prims, parent)
                .ok_or_else(|| anyhow!("prim parent introuvable: {parent}"))?;
            (p.body_close, format!("{}    ", p.indent))
        } else {
            (self.text.len(), String::new())
        };

        let header = match type_name.filter(|t| !t.is_empty()) {
            Some(ty) => format!("{specifier} {ty} \"{name}\""),
            None => format!("{specifier} \"{name}\""),
        };
        let mut block = String::new();
        if insert_pos > 0 && !self.text[..insert_pos].ends_with('\n') {
            block.push('\n');
        }
        block.push_str(&format!("\n{indent}{header}"));
        if let Some(meta) = metadata {
            for line in meta.lines() {
                block.push_str(line);
                block.push('\n');
                if !line.ends_with(')') {
                    block.push_str(&indent);
                }
            }
            if block.ends_with('\n') {
                block.pop();
            }
        }
        block.push_str(&format!("\n{indent}{{\n"));
        for line in body_lines {
            block.push_str(&format!("{indent}    {line}\n"));
        }
        block.push_str(&format!("{indent}}}\n"));

        if let Some(parent) = parent_path {
            let p = find_prim(&self.prims, parent).unwrap();
            let close_line_start = line_start(&self.text, p.body_close);
            self.text.insert_str(close_line_start, &block);
        } else {
            self.text.push_str(&block);
        }
        Ok(())
    }

    fn upsert_prim_property(
        &mut self,
        prim_path: &str,
        prop_name: &str,
        new_line: &str,
    ) -> Result<()> {
        let prim = find_prim(&self.prims, prim_path)
            .ok_or_else(|| anyhow!("prim introuvable: {prim_path}"))?
            .clone();
        let body = &self.text[prim.body_open + 1..prim.body_close];
        let prop_indent = format!("{}    ", prim.indent);

        // Scan direct lines inside this prim body (skipping nested blocks)
        let mut depth = 0i32;
        let mut offset = 0usize;
        for line in body.split_inclusive('\n') {
            let trimmed = line.trim();
            if depth == 0 && !trimmed.starts_with('#') && line_declares_property(trimmed, prop_name) {
                let abs_start = prim.body_open + 1 + offset;
                let abs_end = abs_start + line.len();
                self.text
                    .replace_range(abs_start..abs_end, &format!("{prop_indent}{new_line}\n"));
                return Ok(());
            }
            depth += brace_delta(trimmed);
            offset += line.len();
        }

        // Insert right after the opening '{' line
        let mut insert_at = prim.body_open + 1;
        if self.text.as_bytes().get(insert_at) == Some(&b'\r') {
            insert_at += 1;
        }
        if self.text.as_bytes().get(insert_at) == Some(&b'\n') {
            insert_at += 1;
        }
        self.text
            .insert_str(insert_at, &format!("{prop_indent}{new_line}\n"));
        Ok(())
    }

    fn upsert_stage_metadata(&mut self, key: &str, new_line: &str) -> Result<()> {
        if let Some((open, close)) = find_header_parens(&self.text) {
            let body = &self.text[open + 1..close];
            let mut offset = 0usize;
            for line in body.split_inclusive('\n') {
                let trimmed = line.trim();
                if trimmed.starts_with(key)
                    && trimmed[key.len()..].trim_start().starts_with('=')
                {
                    let abs_start = open + 1 + offset;
                    let abs_end = abs_start + line.len();
                    self.text
                        .replace_range(abs_start..abs_end, &format!("    {new_line}\n"));
                    return Ok(());
                }
                offset += line.len();
            }
            self.text.insert_str(close, &format!("    {new_line}\n"));
            return Ok(());
        }
        let header = format!("#usda 1.0\n(\n    {new_line}\n)\n\n");
        if self.text.starts_with("#usda") {
            if let Some(nl) = self.text.find('\n') {
                self.text
                    .insert_str(nl + 1, &format!("(\n    {new_line}\n)\n"));
                return Ok(());
            }
        }
        self.text.insert_str(0, &header);
        Ok(())
    }
}

fn validate_prim_path(path: &str) -> Result<String> {
    let norm = normalize_prim_path(path);
    if norm == "/" || !norm.starts_with('/') {
        bail!("chemin de prim USD invalide: {path}");
    }
    for seg in norm.trim_start_matches('/').split('/') {
        if seg.is_empty()
            || !seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
            || seg.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            bail!("segment de prim USD invalide dans {path}: {seg}");
        }
    }
    Ok(norm)
}

pub fn normalize_prim_path(path: &str) -> String {
    let trimmed = path.trim().trim_matches('<').trim_matches('>');
    let trimmed = trimmed.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

fn split_parent_name(norm_path: &str) -> Result<(Option<&str>, &str)> {
    let stripped = norm_path.trim_start_matches('/');
    match stripped.rsplit_once('/') {
        Some((parent, name)) => Ok((Some(&norm_path[..parent.len() + 1]), name)),
        None => Ok((None, stripped)),
    }
}

fn fmt_vec3(v: [f64; 3]) -> String {
    format!("({:.4}, {:.4}, {:.4})", v[0], v[1], v[2])
}

fn infer_usd_type(value: &str) -> &'static str {
    let v = value.trim();
    if v.starts_with('"') {
        "token"
    } else if v.starts_with('(') {
        "double3"
    } else if v == "true" || v == "false" {
        "bool"
    } else {
        "float"
    }
}

fn line_start(text: &str, pos: usize) -> usize {
    text[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0)
}

fn line_declares_property(trimmed: &str, prop_name: &str) -> bool {
    let lhs = trimmed.split('=').next().unwrap_or(trimmed).trim();
    let last_token = lhs.split_whitespace().last().unwrap_or("");
    last_token == prop_name || last_token.starts_with(&format!("{prop_name}."))
}

fn brace_delta(line: &str) -> i32 {
    let mut in_str = false;
    let mut delta = 0i32;
    let mut prev = '\0';
    for c in line.chars() {
        if c == '#' && !in_str {
            break;
        }
        if c == '"' && prev != '\\' {
            in_str = !in_str;
        } else if !in_str {
            if c == '{' {
                delta += 1;
            } else if c == '}' {
                delta -= 1;
            }
        }
        prev = c;
    }
    delta
}

fn find_prim<'a>(prims: &'a [ParsedPrim], path: &str) -> Option<&'a ParsedPrim> {
    for p in prims {
        if p.path == path {
            return Some(p);
        }
        if path.starts_with(&format!("{}/", p.path)) {
            if let Some(found) = find_prim(&p.children, path) {
                return Some(found);
            }
        }
    }
    None
}

fn to_tree_node(p: &ParsedPrim, max_depth: usize) -> PrimTreeNode {
    PrimTreeNode {
        path: p.path.clone(),
        name: p.name.clone(),
        specifier: p.specifier.clone(),
        type_name: p.type_name.clone(),
        visible: p.visible,
        material_binding: p.material_binding.clone(),
        has_reference: !p.references.is_empty(),
        world_pos: p.world_pos,
        children: if max_depth == 0 {
            Vec::new()
        } else {
            p.children
                .iter()
                .map(|c| to_tree_node(c, max_depth - 1))
                .collect()
        },
    }
}

fn collect_visible_prims(
    prims: &[ParsedPrim],
    camera: &OrbitCamera,
    width: u32,
    height: u32,
    out: &mut Vec<VisiblePrim>,
) {
    for p in prims {
        if !p.visible {
            continue;
        }
        let is_spatial = p.xform.translate.is_some()
            || matches!(
                p.type_name.as_deref(),
                Some(
                    "Mesh"
                        | "Cube"
                        | "Sphere"
                        | "Cylinder"
                        | "Cone"
                        | "Capsule"
                        | "Xform"
                        | "RectLight"
                        | "SphereLight"
                        | "DistantLight"
                        | "Camera"
                )
            );
        if is_spatial && p.path != "/World" {
            let proj = camera.project_world_to_screen(p.world_pos, width, height);
            if proj.visible {
                out.push(VisiblePrim {
                    path: p.path.clone(),
                    name: p.name.clone(),
                    type_name: p.type_name.clone(),
                    world_pos: p.world_pos,
                    screen_x: (proj.x * 1000.0).round() / 1000.0,
                    screen_y: (proj.y * 1000.0).round() / 1000.0,
                    depth: (proj.depth * 100.0).round() / 100.0,
                });
            }
        }
        collect_visible_prims(&p.children, camera, width, height, out);
    }
}

fn find_header_parens(text: &str) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    // Skip #usda line and comments/whitespace
    while i < bytes.len() {
        if bytes[i] == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else {
            break;
        }
    }
    if bytes.get(i) != Some(&b'(') {
        return None;
    }
    let open = i;
    let mut depth = 0i32;
    let mut in_str = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' && (i == 0 || bytes[i - 1] != b'\\') {
            in_str = !in_str;
        } else if !in_str {
            if b == b'(' {
                depth += 1;
            } else if b == b')' {
                depth -= 1;
                if depth == 0 {
                    return Some((open, i));
                }
            }
        }
        i += 1;
    }
    None
}

pub fn parse_metadata(text: &str) -> StageMetadata {
    let mut meta = StageMetadata::default();
    let header = find_header_parens(text)
        .map(|(a, b)| &text[a + 1..b])
        .unwrap_or_else(|| text.get(..text.len().min(4096)).unwrap_or(""));
    let mut in_persp = false;
    for line in header.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("dictionary Perspective") {
            in_persp = true;
            continue;
        }
        if in_persp {
            if trimmed == "}" {
                in_persp = false;
                continue;
            }
            if trimmed.contains("position") && trimmed.contains('=') {
                meta.persp_pos = parse_vec3(trimmed);
            } else if trimmed.contains("target") && trimmed.contains('=') {
                meta.persp_target = parse_vec3(trimmed);
            }
        }
        if trimmed.starts_with("upAxis") {
            if trimmed.contains("\"Z\"") {
                meta.up_axis = "Z".into();
            } else if trimmed.contains("\"Y\"") {
                meta.up_axis = "Y".into();
            }
        } else if trimmed.starts_with("metersPerUnit") {
            if let Some(n) = parse_f64_after_eq(trimmed) {
                if n > 0.0 {
                    meta.meters_per_unit = n;
                }
            }
        } else if trimmed.starts_with("startTimeCode") {
            if let Some(n) = parse_f64_after_eq(trimmed) {
                meta.start_time_code = n;
            }
        } else if trimmed.starts_with("endTimeCode") {
            if let Some(n) = parse_f64_after_eq(trimmed) {
                meta.end_time_code = n;
            }
        } else if trimmed.starts_with("framesPerSecond") {
            if let Some(n) = parse_f64_after_eq(trimmed) {
                if n > 0.0 {
                    meta.frames_per_second = n;
                }
            }
        } else if trimmed.starts_with("defaultPrim") {
            if let Some(start) = trimmed.find('"') {
                if let Some(end) = trimmed[start + 1..].find('"') {
                    meta.default_prim = Some(trimmed[start + 1..start + 1 + end].to_string());
                }
            }
        }
    }
    meta
}

fn parse_f64_after_eq(line: &str) -> Option<f64> {
    let (_, rhs) = line.split_once('=')?;
    rhs.trim().parse::<f64>().ok()
}

pub fn parse_vec3(s: &str) -> Option<[f64; 3]> {
    let start = s.find('(')?;
    let end = s[start + 1..].find(')')? + start + 1;
    let parts: Vec<f64> = s[start + 1..end]
        .split(',')
        .filter_map(|p| p.trim().parse::<f64>().ok())
        .collect();
    if parts.len() == 3 {
        Some([parts[0], parts[1], parts[2]])
    } else {
        None
    }
}

fn parse_prims(text: &str) -> Vec<ParsedPrim> {
    let start = find_header_parens(text).map(|(_, end)| end + 1).unwrap_or(0);
    parse_prim_range(text, start, text.len(), "", [0.0, 0.0, 0.0])
}

fn parse_prim_range(
    text: &str,
    start: usize,
    end: usize,
    parent_path: &str,
    parent_world: [f64; 3],
) -> Vec<ParsedPrim> {
    let bytes = text.as_bytes();
    let mut i = start;
    let mut prims = Vec::new();

    while i < end {
        // Move to start of next non-empty line
        while i < end && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= end {
            break;
        }
        if bytes[i] == b'#' {
            while i < end && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        let line_begin = line_start(text, i);
        let indent = text[line_begin..i].to_string();

        // Check if this statement starts with `def `, `over `, or `class `
        let rest = &text[i..end];
        let spec = if rest.starts_with("def ") || rest.starts_with("def\t") {
            Some("def")
        } else if rest.starts_with("over ") || rest.starts_with("over\t") {
            Some("over")
        } else if rest.starts_with("class ") || rest.starts_with("class\t") {
            Some("class")
        } else {
            None
        };

        if let Some(specifier) = spec {
            if let Some((type_name, name, after_name)) = parse_prim_header(&text[i..end], specifier) {
                let abs_after_name = i + after_name;
                // Optional metadata `(...)` before `{`
                let mut cursor = skip_ws_and_comments(text, abs_after_name, end);
                let mut references = Vec::new();
                if cursor < end && bytes[cursor] == b'(' {
                    if let Some(meta_end) = find_matching(text, cursor, end, b'(', b')') {
                        let meta_slice = &text[cursor + 1..meta_end];
                        extract_references(meta_slice, &mut references);
                        cursor = skip_ws_and_comments(text, meta_end + 1, end);
                    }
                }
                if cursor < end && bytes[cursor] == b'{' {
                    if let Some(body_close) = find_matching(text, cursor, end, b'{', b'}') {
                        let path = if parent_path.is_empty() {
                            format!("/{name}")
                        } else {
                            format!("{parent_path}/{name}")
                        };
                        let (xform, visible, material_binding, attributes) =
                            parse_direct_properties(&text[cursor + 1..body_close]);
                        let local_t = xform.translate.unwrap_or([0.0, 0.0, 0.0]);
                        let world_pos = [
                            parent_world[0] + local_t[0],
                            parent_world[1] + local_t[1],
                            parent_world[2] + local_t[2],
                        ];
                        let children = parse_prim_range(
                            text,
                            cursor + 1,
                            body_close,
                            &path,
                            world_pos,
                        );
                        prims.push(ParsedPrim {
                            path,
                            name,
                            specifier: specifier.to_string(),
                            type_name,
                            header_start: i,
                            body_open: cursor,
                            body_close,
                            indent,
                            xform,
                            world_pos,
                            visible,
                            material_binding,
                            references,
                            attributes,
                            children,
                        });
                        i = body_close + 1;
                        continue;
                    }
                }
            }
        }

        // Skip non-prim statement (including any balanced `{...}` such as timeSamples)
        let mut line_end = i;
        let mut in_str = false;
        let mut brace_depth = 0i32;
        while line_end < end {
            let b = bytes[line_end];
            if b == b'"' && (line_end == 0 || bytes[line_end - 1] != b'\\') {
                in_str = !in_str;
            } else if !in_str {
                if b == b'{' {
                    brace_depth += 1;
                } else if b == b'}' && brace_depth > 0 {
                    brace_depth -= 1;
                } else if b == b'\n' && brace_depth == 0 {
                    line_end += 1;
                    break;
                }
            }
            line_end += 1;
        }
        i = line_end;
    }
    prims
}

fn parse_prim_header(slice: &str, specifier: &str) -> Option<(Option<String>, String, usize)> {
    let mut idx = specifier.len();
    let bytes = slice.as_bytes();
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    let type_name = if bytes.get(idx) != Some(&b'"') {
        let start = idx;
        while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() && bytes[idx] != b'"' {
            idx += 1;
        }
        let ty = slice[start..idx].trim();
        if ty.is_empty() { None } else { Some(ty.to_string()) }
    } else {
        None
    };
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    if bytes.get(idx) != Some(&b'"') {
        return None;
    }
    idx += 1;
    let name_start = idx;
    while idx < bytes.len() && bytes[idx] != b'"' {
        idx += 1;
    }
    if bytes.get(idx) != Some(&b'"') {
        return None;
    }
    let name = slice[name_start..idx].to_string();
    Some((type_name, name, idx + 1))
}

fn skip_ws_and_comments(text: &str, mut i: usize, end: usize) -> usize {
    let bytes = text.as_bytes();
    while i < end {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if bytes[i] == b'#' {
            while i < end && bytes[i] != b'\n' {
                i += 1;
            }
        } else {
            break;
        }
    }
    i
}

fn find_matching(text: &str, open_pos: usize, end: usize, open_ch: u8, close_ch: u8) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut i = open_pos;
    while i < end {
        let b = bytes[i];
        if b == b'#' && !in_str {
            while i < end && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'"' && (i == 0 || bytes[i - 1] != b'\\') {
            in_str = !in_str;
        } else if !in_str {
            if b == open_ch {
                depth += 1;
            } else if b == close_ch {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
        }
        i += 1;
    }
    None
}

fn extract_references(meta: &str, out: &mut Vec<String>) {
    let mut rest = meta;
    while let Some(a) = rest.find('@') {
        let after = &rest[a + 1..];
        if let Some(b) = after.find('@') {
            let asset = after[..b].trim();
            if !asset.is_empty() {
                out.push(asset.to_string());
            }
            rest = &after[b + 1..];
        } else {
            break;
        }
    }
}

fn parse_direct_properties(
    body: &str,
) -> (PrimXform, bool, Option<String>, Vec<PrimAttribute>) {
    let mut xform = PrimXform::default();
    let mut visible = true;
    let mut material_binding = None;
    let mut attributes = Vec::new();

    let mut depth = 0i32;
    for raw_line in body.lines() {
        let trimmed = raw_line.trim();
        let delta = brace_delta(trimmed);
        if depth == 0
            && !trimmed.is_empty()
            && !trimmed.starts_with('#')
            && !trimmed.starts_with("def ")
            && !trimmed.starts_with("over ")
            && !trimmed.starts_with("class ")
        {
            if let Some((lhs, rhs)) = trimmed.split_once('=') {
                let lhs = lhs.trim();
                let rhs = rhs.trim();
                let mut parts = lhs.rsplitn(2, char::is_whitespace);
                let prop_name = parts.next().unwrap_or("").trim();
                let prop_type = parts.next().unwrap_or("").trim();
                if !prop_name.is_empty() && !prop_type.is_empty() {
                    if prop_name == "xformOp:translate" {
                        xform.translate = parse_vec3(rhs);
                    } else if prop_name == "xformOp:rotateXYZ" {
                        xform.rotate_xyz = parse_vec3(rhs);
                    } else if prop_name == "xformOp:scale" {
                        xform.scale = parse_vec3(rhs);
                    } else if prop_name == "visibility" {
                        visible = !rhs.contains("invisible");
                    } else if prop_name == "material:binding" {
                        if let (Some(a), Some(b)) = (rhs.find('<'), rhs.find('>')) {
                            if b > a + 1 {
                                material_binding = Some(rhs[a + 1..b].to_string());
                            }
                        }
                    }
                    attributes.push(PrimAttribute {
                        attr_type: prop_type.to_string(),
                        name: prop_name.to_string(),
                        value: rhs.to_string(),
                    });
                }
            }
        }
        depth += delta;
    }

    (xform, visible, material_binding, attributes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_usda(content: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("usd_previs_scene_test_{nanos}.usda"));
        std::fs::write(&path, content).unwrap();
        path
    }

    const SAMPLE: &str = r#"#usda 1.0
(
    defaultPrim = "World"
    endTimeCode = 60
    metersPerUnit = 1
    startTimeCode = 0
    upAxis = "Y"
)

def Xform "World"
{
    def Scope "Set"
    {
        def Cube "HeroMonolith"
        {
            double size = 1.0
            double3 xformOp:translate = (0, 1.2, 0)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            rel material:binding = </World/Looks/SlateMat>
        }
    }
}
"#;

    #[test]
    fn parses_tree_and_inspects_prim() {
        let path = temp_usda(SAMPLE);
        let doc = SceneDocument::load(path.clone()).unwrap();
        assert_eq!(doc.metadata.up_axis, "Y");
        assert_eq!(doc.metadata.end_time_code, 60.0);

        let tree = doc.tree(None, 4);
        assert_eq!(tree.len(), 1);
        assert_eq!(tree[0].path, "/World");
        assert_eq!(tree[0].children[0].children[0].path, "/World/Set/HeroMonolith");

        let detail = doc.inspect_prim("/World/Set/HeroMonolith").unwrap();
        assert_eq!(detail.type_name.as_deref(), Some("Cube"));
        assert_eq!(detail.xform.translate, Some([0.0, 1.2, 0.0]));
        assert_eq!(detail.material_binding.as_deref(), Some("/World/Looks/SlateMat"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn apply_create_transform_material_undo_redo_and_idempotency() {
        let path = temp_usda(SAMPLE);
        let mut doc = SceneDocument::load(path.clone()).unwrap();

        let ops = vec![
            UsdOp::MaterialCreate {
                path: "/World/Looks/ChromeMat".into(),
                diffuse_color: Some([0.9, 0.92, 0.95]),
                roughness: Some(0.08),
                metallic: Some(1.0),
                emissive_color: None,
                opacity: None,
                bind_to: Some("/World/Set/HeroMonolith".into()),
            },
            UsdOp::PrimSetTransform {
                path: "/World/Set/HeroMonolith".into(),
                translate: None,
                translate_delta: Some([2.0, 0.0, -1.0]),
                rotate_xyz: Some([0.0, 45.0, 0.0]),
                scale: None,
            },
            UsdOp::PrimCreate {
                path: "/World/Set/NewSphere".into(),
                type_name: Some("Sphere".into()),
                specifier: None,
                translate: Some([1.0, 2.0, 3.0]),
                rotate_xyz: None,
                scale: None,
                material: Some("/World/Looks/ChromeMat".into()),
                reference: None,
                attributes: vec![PrimAttribute {
                    attr_type: "double".into(),
                    name: "radius".into(),
                    value: "0.75".into(),
                }],
            },
        ];

        let res = doc.apply("cmd-1", Some("chrome + sphere"), &ops, false, 2).unwrap();
        assert!(!res.replayed);
        assert_eq!(res.applied_count, 3);
        assert_eq!(res.undo_depth, 1);

        // Idempotent replay does nothing twice
        let replay = doc.apply("cmd-1", Some("chrome + sphere"), &ops, false, 3).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.revision, 2);

        let hero = doc.inspect_prim("/World/Set/HeroMonolith").unwrap();
        assert_eq!(hero.material_binding.as_deref(), Some("/World/Looks/ChromeMat"));
        assert_eq!(hero.xform.translate, Some([2.0, 1.2, -1.0]));
        assert_eq!(hero.xform.rotate_xyz, Some([0.0, 45.0, 0.0]));

        let sphere = doc.inspect_prim("/World/Set/NewSphere").unwrap();
        assert_eq!(sphere.type_name.as_deref(), Some("Sphere"));
        assert_eq!(sphere.world_pos, [1.0, 2.0, 3.0]);

        // Undo restores original cleanly
        doc.undo().unwrap();
        assert!(doc.inspect_prim("/World/Set/NewSphere").is_none());
        let hero_back = doc.inspect_prim("/World/Set/HeroMonolith").unwrap();
        assert_eq!(hero_back.material_binding.as_deref(), Some("/World/Looks/SlateMat"));
        assert_eq!(hero_back.xform.translate, Some([0.0, 1.2, 0.0]));

        // Redo restores edits cleanly
        doc.redo().unwrap();
        assert!(doc.inspect_prim("/World/Set/NewSphere").is_some());

        // Non-destructive `over` on referenced prim that doesn't exist locally yet
        let over_ops = vec![UsdOp::PrimSetVisibility {
            path: "/World/Warehouse/Pallet_04".into(),
            visible: false,
        }];
        doc.apply("cmd-2", Some("hide pallet"), &over_ops, false, 4).unwrap();
        let pallet = doc.inspect_prim("/World/Warehouse/Pallet_04").unwrap();
        assert_eq!(pallet.specifier, "over");
        assert!(!pallet.visible);

        let _ = std::fs::remove_file(path);
    }
}
