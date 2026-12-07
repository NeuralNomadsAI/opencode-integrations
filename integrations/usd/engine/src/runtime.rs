use anyhow::{Context, Result, bail};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "windows")]
const OVSTAGE_URL: &str = "https://github.com/NVIDIA-Omniverse/ovstage/releases/download/v0.4.0/ovstage%400.4.0.1794520352.987892c3.windows-x86_64.zip";
#[cfg(target_os = "windows")]
const OVRTX_URL: &str = "https://github.com/NVIDIA-Omniverse/ovrtx/releases/download/v0.7.0/ovrtx%400.7.0.1794596436.0f2886e1.windows-x86_64.zip";

#[cfg(not(target_os = "windows"))]
const OVSTAGE_URL: &str = "https://github.com/NVIDIA-Omniverse/ovstage/releases/download/v0.4.0/ovstage%400.4.0.1794520352.987892c3.manylinux_2_35_x86_64.zip";
#[cfg(not(target_os = "windows"))]
const OVRTX_URL: &str = "https://github.com/NVIDIA-Omniverse/ovrtx/releases/download/v0.7.0/ovrtx%400.7.0.1794596436.0f2886e1.manylinux_2_35_x86_64.zip";

pub struct RuntimePaths {
    pub ovrtx: PathBuf,
    pub ovstage: PathBuf,
}

pub fn default_runtime_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA")
        && !local.is_empty()
    {
        return PathBuf::from(local).join("usd-previs").join("runtime");
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("usd-previs").join("runtime");
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("usd-previs")
            .join("runtime");
    }
    PathBuf::from(".usd-previs-runtime")
}

fn has_valid_runtime(root: &Path) -> Option<RuntimePaths> {
    let ovrtx = root.join("ovrtx").join("bin");
    let ovstage = root.join("ovstage").join("bin");
    let has_shaders = ovrtx
        .join("cache")
        .join("shadercache")
        .join("vulkan")
        .join("gpu_foundation")
        .join("common")
        .join("version")
        .exists();
    let has_mdl = ovrtx
        .join("library")
        .join("mdl")
        .join("Base")
        .join("OmniPBR.mdl")
        .exists();
    if ovrtx.exists() && ovstage.exists() && has_shaders && has_mdl {
        Some(RuntimePaths { ovrtx, ovstage })
    } else {
        None
    }
}

pub fn resolve_runtime(explicit: Option<&Path>) -> Result<RuntimePaths> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = explicit {
        candidates.push(dir.to_path_buf());
    }
    if let Ok(env_dir) = std::env::var("USD_PREVIS_RUNTIME_DIR")
        && !env_dir.is_empty()
    {
        candidates.push(PathBuf::from(env_dir));
    }
    candidates.push(default_runtime_dir());

    for root in candidates {
        if let Some(paths) = has_valid_runtime(&root) {
            return Ok(paths);
        }
    }

    bail!(
        "Runtime NVIDIA ovrtx/ovstage introuvable. Lancez `usd-previs install-runtime` ou passez `--runtime-dir <dossier>`."
    )
}

pub fn install_runtime(dest: &Path) -> Result<RuntimePaths> {
    std::fs::create_dir_all(dest)
        .with_context(|| format!("creation de {}", dest.display()))?;

    let ovstage_dir = dest.join("ovstage");
    let ovrtx_dir = dest.join("ovrtx");

    if !ovstage_dir.join("bin").exists() {
        let zip = dest.join("ovstage-0.4.0.zip");
        println!("Téléchargement d'ovstage 0.4.0 depuis NVIDIA GitHub Releases...");
        install_part(OVSTAGE_URL, &zip, &ovstage_dir)?;
    }
    if has_valid_runtime(dest).is_none() {
        let zip = dest.join("ovrtx-0.7.0.zip");
        println!("Téléchargement d'ovrtx 0.7.0 depuis NVIDIA GitHub Releases...");
        install_part(OVRTX_URL, &zip, &ovrtx_dir)?;
    }

    println!("Runtime NVIDIA installé dans {}", dest.display());
    has_valid_runtime(dest)
        .ok_or_else(|| anyhow::anyhow!("Runtime NVIDIA incomplet après extraction dans {}", dest.display()))
}

/// Extracts into `<dir>.partial` and renames it to `dir` only once complete: an interrupted install (timeout,
/// crash) never leaves a part that the next try would take for installed.
fn install_part(url: &str, zip_path: &Path, dir: &Path) -> Result<()> {
    // Per process: two installs into the same folder never share an archive or a partial part.
    let pid = std::process::id();
    let zip_path = zip_path.with_extension(format!("{pid}.zip"));
    let partial = dir.with_extension(format!("partial-{pid}"));
    let _ = std::fs::remove_dir_all(&partial);
    download_and_extract(url, &zip_path, &partial)?;
    let _ = std::fs::remove_dir_all(dir);
    std::fs::rename(&partial, dir).with_context(|| format!("installation de {}", dir.display()))
}

#[cfg(target_os = "windows")]
fn download_and_extract(url: &str, zip_path: &Path, out_dir: &Path) -> Result<()> {
    let status = Command::new("curl.exe")
        .args(["-fSL", "--progress-bar", "-o"])
        .arg(zip_path)
        .arg(url)
        .status()
        .context("lancement de curl.exe")?;
    if !status.success() {
        bail!("échec du téléchargement de {url}");
    }
    std::fs::create_dir_all(out_dir)?;
    let status = Command::new("tar.exe")
        .args(["-xf"])
        .arg(zip_path)
        .arg("-C")
        .arg(out_dir)
        .status()
        .context("extraction avec tar.exe")?;
    if !status.success() {
        bail!("échec de l'extraction de {}", zip_path.display());
    }
    let _ = std::fs::remove_file(zip_path);
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn download_and_extract(url: &str, zip_path: &Path, out_dir: &Path) -> Result<()> {
    let status = Command::new("curl")
        .args(["-fSL", "-o"])
        .arg(zip_path)
        .arg(url)
        .status()
        .context("lancement de curl")?;
    if !status.success() {
        bail!("échec du téléchargement de {url}");
    }
    std::fs::create_dir_all(out_dir)?;
    let extracted = Command::new("unzip")
        .args(["-q", "-o"])
        .arg(zip_path)
        .arg("-d")
        .arg(out_dir)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !extracted {
        let status = Command::new("python3")
            .args(["-m", "zipfile", "-e"])
            .arg(zip_path)
            .arg(out_dir)
            .status()
            .context("extraction avec unzip ou python3")?;
        if !status.success() {
            bail!("échec de l'extraction de {}", zip_path.display());
        }
    }
    let _ = std::fs::remove_file(zip_path);
    Ok(())
}
