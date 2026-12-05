use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CameraControlMode {
    /// Default agentic mode: the agent frames, orbits, and drives the viewport.
    #[default]
    Agent,
    /// User grabbed the viewport camera; agent respects the user's view until handed back.
    User,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CameraPreset {
    Front,
    Back,
    Left,
    Right,
    Top,
    Iso,
    Hero,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CameraBookmark {
    pub name: String,
    pub camera: OrbitCamera,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ScreenProjection {
    /// Normalized screen X in [0, 1] left-to-right.
    pub x: f64,
    /// Normalized screen Y in [0, 1] top-to-bottom.
    pub y: f64,
    /// Distance in front of camera (> 0 means in front of camera plane).
    pub depth: f64,
    /// True when projected point falls inside the [0, 1] x [0, 1] viewport and in front of camera.
    pub visible: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct OrbitCamera {
    pub target: [f64; 3],
    pub yaw_rad: f64,
    pub pitch_rad: f64,
    pub distance: f64,
    pub focal_length_mm: f64,
    #[serde(default)]
    pub z_up: bool,
}

impl Default for OrbitCamera {
    fn default() -> Self {
        Self {
            target: [0.0, 0.8, 0.0],
            yaw_rad: 0.78,
            pitch_rad: 0.42,
            distance: 6.5,
            focal_length_mm: 35.0,
            z_up: false,
        }
    }
}

impl OrbitCamera {
    pub fn eye(&self) -> [f64; 3] {
        let cp = self.pitch_rad.cos();
        let sp = self.pitch_rad.sin();
        let cy = self.yaw_rad.cos();
        let sy = self.yaw_rad.sin();
        if self.z_up {
            [
                self.target[0] + self.distance * cp * sy,
                self.target[1] - self.distance * cp * cy,
                self.target[2] + self.distance * sp,
            ]
        } else {
            [
                self.target[0] + self.distance * cp * sy,
                self.target[1] + self.distance * sp,
                self.target[2] + self.distance * cp * cy,
            ]
        }
    }

    pub fn from_eye_target(
        eye: [f64; 3],
        target: [f64; 3],
        focal_length_mm: Option<f64>,
        z_up: bool,
    ) -> Self {
        let dx = eye[0] - target[0];
        let dy = eye[1] - target[1];
        let dz = eye[2] - target[2];
        let dist = (dx * dx + dy * dy + dz * dz).sqrt().max(0.05);
        let (yaw, pitch) = if z_up {
            let p = (dz / dist).clamp(-0.999, 0.999).asin();
            let y = dx.atan2(-dy);
            (y, p)
        } else {
            let p = (dy / dist).clamp(-0.999, 0.999).asin();
            let y = dx.atan2(dz);
            (y, p)
        };
        Self {
            target,
            yaw_rad: yaw,
            pitch_rad: pitch,
            distance: dist,
            focal_length_mm: focal_length_mm.unwrap_or(35.0),
            z_up,
        }
    }

    pub fn apply_preset(&mut self, preset: CameraPreset) {
        let (yaw, pitch) = match preset {
            CameraPreset::Front => (0.0, 0.08),
            CameraPreset::Back => (std::f64::consts::PI, 0.08),
            CameraPreset::Right => (std::f64::consts::FRAC_PI_2, 0.08),
            CameraPreset::Left => (-std::f64::consts::FRAC_PI_2, 0.08),
            CameraPreset::Top => (0.0, 1.48),
            CameraPreset::Iso => (0.785, 0.615),
            CameraPreset::Hero => (0.58, 0.24),
        };
        self.yaw_rad = yaw;
        self.pitch_rad = pitch;
    }

    pub fn frame_point(&mut self, center: [f64; 3], radius: f64) {
        self.target = center;
        // Horizontal aperture 36mm standard USD camera
        let half_fov_x = (18.0 / self.focal_length_mm.max(8.0)).atan();
        let half_fov = half_fov_x.min(0.65);
        self.distance = (radius.max(0.25) * 2.2 / half_fov.tan()).clamp(0.4, 50_000.0);
    }

    pub fn orbit(&mut self, dx: f64, dy: f64) {
        self.yaw_rad -= dx * 0.007;
        self.pitch_rad = (self.pitch_rad + dy * 0.007).clamp(-1.52, 1.52);
    }

    pub fn pan(&mut self, dx: f64, dy: f64) {
        let (right, up, _) = self.basis();
        let scale = self.distance * 0.0016;
        for i in 0..3 {
            self.target[i] += (-dx * right[i] + dy * up[i]) * scale;
        }
    }

    pub fn zoom(&mut self, factor: f64) {
        self.distance = (self.distance * factor).clamp(0.08, 50_000.0);
    }

    /// Returns right (+X), up (+Y), back (+Z) unit vectors in world space.
    /// OpenUSD cameras always look down local -Z with local +Y up.
    pub fn basis(&self) -> ([f64; 3], [f64; 3], [f64; 3]) {
        let eye = self.eye();
        let back = normalize([
            eye[0] - self.target[0],
            eye[1] - self.target[1],
            eye[2] - self.target[2],
        ]);
        let world_up = if self.z_up {
            [0.0, 0.0, 1.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        let right = normalize(cross(world_up, back));
        let up = normalize(cross(back, right));
        (right, up, back)
    }

    /// Row-major 4x4 USD camera world matrix (translation in indices 12..14).
    pub fn to_usd_row_major_matrix(&self) -> [f64; 16] {
        let eye = self.eye();
        let (r, u, b) = self.basis();
        [
            r[0], r[1], r[2], 0.0,
            u[0], u[1], u[2], 0.0,
            b[0], b[1], b[2], 0.0,
            eye[0], eye[1], eye[2], 1.0,
        ]
    }

    /// Projects a world-space point into normalized viewport coordinates [0, 1] x [0, 1]
    /// (origin top-left, matching `previs_pick` NDC input).
    pub fn project_world_to_screen(
        &self,
        world_pos: [f64; 3],
        width: u32,
        height: u32,
    ) -> ScreenProjection {
        let eye = self.eye();
        let (right, up, back) = self.basis();
        let rel = [
            world_pos[0] - eye[0],
            world_pos[1] - eye[1],
            world_pos[2] - eye[2],
        ];
        let cx = dot(rel, right);
        let cy = dot(rel, up);
        let depth = -dot(rel, back);
        if depth <= 1e-4 {
            return ScreenProjection {
                x: -1.0,
                y: -1.0,
                depth,
                visible: false,
            };
        }
        let aspect = (width.max(1) as f64) / (height.max(1) as f64);
        let horiz_ap = 36.0;
        let vert_ap = horiz_ap / aspect;
        let f = self.focal_length_mm.max(1.0);
        let ndc_x = (cx / depth) * (f / (horiz_ap * 0.5));
        let ndc_y = (cy / depth) * (f / (vert_ap * 0.5));
        let sx = 0.5 * (ndc_x + 1.0);
        let sy = 0.5 * (1.0 - ndc_y);
        let visible = (0.0..=1.0).contains(&sx) && (0.0..=1.0).contains(&sy);
        ScreenProjection {
            x: sx,
            y: sy,
            depth,
            visible,
        }
    }
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn normalize(v: [f64; 3]) -> [f64; 3] {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len < 1e-12 {
        [0.0, 0.0, 1.0]
    } else {
        [v[0] / len, v[1] / len, v[2] / len]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_projects_to_viewport_center() {
        let cam = OrbitCamera::default();
        let proj = cam.project_world_to_screen(cam.target, 1280, 720);
        assert!(proj.visible);
        assert!((proj.x - 0.5).abs() < 1e-6);
        assert!((proj.y - 0.5).abs() < 1e-6);
        assert!((proj.depth - cam.distance).abs() < 1e-6);
    }

    #[test]
    fn z_up_target_projects_to_center() {
        let cam = OrbitCamera::from_eye_target([10.0, -10.0, 5.0], [0.0, 0.0, 1.0], Some(35.0), true);
        let proj = cam.project_world_to_screen(cam.target, 1280, 720);
        assert!(proj.visible);
        assert!((proj.x - 0.5).abs() < 1e-6);
        assert!((proj.y - 0.5).abs() < 1e-6);
    }

    #[test]
    fn point_behind_camera_is_not_visible() {
        let cam = OrbitCamera::default();
        let eye = cam.eye();
        let (_, _, back) = cam.basis();
        let behind = [eye[0] + back[0] * 3.0, eye[1] + back[1] * 3.0, eye[2] + back[2] * 3.0];
        let proj = cam.project_world_to_screen(behind, 1280, 720);
        assert!(!proj.visible);
        assert!(proj.depth < 0.0);
    }
}
