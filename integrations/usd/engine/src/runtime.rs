use anyhow::{Context, Result, bail};
use std::path::{Path, PathBuf};
use std::process::Command;

const OVSTAGE_WIN_URL: &str = "https://github.com/NVIDIA-Omniverse/ovstage/releases/download/v0.4.0/ovstage%400.4.0.1794520352.987892c3.windows-x86_64.zip";
const OVRTX_WIN_URL: &str = "https://github.com/NVIDIA-Omniverse/ovrtx/releases/download/v0.7.0/ovrtx%400.7.0.1794596436.0f2886e1.windows-x86_64.zip";

pub struct RuntimePaths {
    pub ovrtx: PathBuf,
    pub ovstage: PathBuf,
}

pub fn default_runtime_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        PathBuf::from(local).join("usd-previs").join("runtime")
    } else {
        PathBuf::from(".usd-previs-runtime")
    }
}

pub fn resolve_runtime(explicit: Option<&Path>) -> Result<RuntimePaths> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = explicit {
        candidates.push(dir.to_path_buf());
    }
    if let Ok(env_dir) = std::env::var("USD_PREVIS_RUNTIME_DIR") {
        candidates.push(PathBuf::from(env_dir));
    }
    candidates.push(default_runtime_dir());

    for root in candidates {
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
            return Ok(RuntimePaths { ovrtx, ovstage });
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
        println!("Téléchargement d'ovstage 0.4.0 (36 Mo) depuis NVIDIA GitHub Releases...");
        download_and_extract(OVSTAGE_WIN_URL, &zip, &ovstage_dir)?;
    }
    if !ovrtx_dir.join("bin").exists() {
        let zip = dest.join("ovrtx-0.7.0.zip");
        println!("Téléchargement d'ovrtx 0.7.0 (1,4 Go) depuis NVIDIA GitHub Releases...");
        download_and_extract(OVRTX_WIN_URL, &zip, &ovrtx_dir)?;
    }

    println!("Runtime NVIDIA installé dans {}", dest.display());
    Ok(RuntimePaths {
        ovrtx: ovrtx_dir.join("bin"),
        ovstage: ovstage_dir.join("bin"),
    })
}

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
