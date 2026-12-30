use anyhow::{Context, Result, bail};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const OVSTAGE_VERSION: &str = "0.4.0";
const OVRTX_VERSION: &str = "0.7.0";
const COMPLETE_MARKER: &str = ".complete";
const LOCK_FILE: &str = ".install.lock";
const STAGING_PREFIX: &str = ".staging-";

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

struct TempDirGuard {
    path: PathBuf,
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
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

fn marker_matches(path: &Path, expected: &str) -> bool {
    fs::read_to_string(path)
        .map(|content| content.trim() == expected)
        .unwrap_or(false)
}

fn has_ovstage_legacy_files(ovstage_dir: &Path) -> bool {
    let bin = ovstage_dir.join("bin");
    if !bin.is_dir() || !bin.join("plugins").is_dir() {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        bin.join("ovstage.dll").is_file()
            && bin.join("ovstage-dynamic.dll").is_file()
            && bin.join("ovstage_history.dll").is_file()
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::read_dir(&bin)
            .map(|entries| {
                entries.flatten().any(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    entry.path().is_file() && (name.ends_with(".so") || name.contains(".so."))
                })
            })
            .unwrap_or(false)
    }
}

fn has_valid_ovstage_dir(ovstage_dir: &Path) -> bool {
    let marker = ovstage_dir.join(COMPLETE_MARKER);
    if marker.exists() {
        return ovstage_dir.join("bin").is_dir() && marker_matches(&marker, OVSTAGE_VERSION);
    }
    has_ovstage_legacy_files(ovstage_dir)
}

fn has_ovrtx_content(ovrtx_dir: &Path) -> bool {
    let ovrtx = ovrtx_dir.join("bin");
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
    ovrtx.is_dir() && has_shaders && has_mdl
}

fn has_valid_ovrtx_dir(ovrtx_dir: &Path) -> bool {
    if !has_ovrtx_content(ovrtx_dir) {
        return false;
    }
    let marker = ovrtx_dir.join(COMPLETE_MARKER);
    if marker.exists() {
        return marker_matches(&marker, OVRTX_VERSION);
    }
    true
}

fn has_valid_runtime(root: &Path) -> Option<RuntimePaths> {
    let ovstage_dir = root.join("ovstage");
    let ovrtx_dir = root.join("ovrtx");
    if has_valid_ovstage_dir(&ovstage_dir) && has_valid_ovrtx_dir(&ovrtx_dir) {
        Some(RuntimePaths {
            ovrtx: ovrtx_dir.join("bin"),
            ovstage: ovstage_dir.join("bin"),
        })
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

fn sweep_stale_staging(dest: &Path) {
    let Ok(entries) = fs::read_dir(dest) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(STAGING_PREFIX) {
            let _ = fs::remove_dir_all(entry.path());
        } else if (name.starts_with("ovstage-") || name.starts_with("ovrtx-")) && name.ends_with(".zip") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn unique_staging_dir(dest: &Path, name: &str) -> Result<PathBuf> {
    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce).map_err(|err| anyhow::anyhow!("génération de l'identifiant temporaire: {err}"))?;
    let hex: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(dest.join(format!("{STAGING_PREFIX}{name}-{}-{hex}", std::process::id())))
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..5 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == ErrorKind::PermissionDenied && attempt < 4 => {
                last_err = Some(err);
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.expect("retry loop records last permission error"))
}

fn install_component<F, V>(
    dest: &Path,
    name: &str,
    version: &str,
    url: &str,
    extracted_valid: V,
    fetch_and_extract: &F,
) -> Result<()>
where
    F: Fn(&str, &Path, &Path) -> Result<()>,
    V: Fn(&Path) -> bool,
{
    let staging = unique_staging_dir(dest, name)?;
    fs::create_dir_all(&staging)
        .with_context(|| format!("création du dossier temporaire {}", staging.display()))?;
    let guard = TempDirGuard {
        path: staging.clone(),
    };
    let archive = staging.join("archive.zip");
    let extracted = staging.join("extracted");
    fs::create_dir_all(&extracted)
        .with_context(|| format!("création du dossier d'extraction {}", extracted.display()))?;

    fetch_and_extract(url, &archive, &extracted)?;
    let _ = fs::remove_file(&archive);

    if !extracted_valid(&extracted) {
        bail!("Composant NVIDIA {name} {version} incomplet après extraction");
    }
    fs::write(extracted.join(COMPLETE_MARKER), format!("{version}\n"))
        .with_context(|| format!("écriture du marqueur pour {name}"))?;

    let final_dir = dest.join(name);
    if final_dir.exists() {
        let replaced = staging.join("replaced");
        if rename_with_retry(&final_dir, &replaced).is_err() {
            fs::remove_dir_all(&final_dir)
                .with_context(|| format!("suppression de l'ancien dossier {}", final_dir.display()))?;
        }
    }
    rename_with_retry(&extracted, &final_dir)
        .with_context(|| format!("installation finale de {}", final_dir.display()))?;
    drop(guard);
    Ok(())
}

fn install_runtime_with<F>(dest: &Path, fetch_and_extract: F) -> Result<RuntimePaths>
where
    F: Fn(&str, &Path, &Path) -> Result<()>,
{
    fs::create_dir_all(dest).with_context(|| format!("creation de {}", dest.display()))?;

    // Keep .install.lock in place forever so concurrent processes lock the same inode/file.
    // The OS releases the lock automatically if this process crashes or is killed.
    let lock_path = dest.join(LOCK_FILE);
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .with_context(|| format!("ouverture du verrou {}", lock_path.display()))?;
    lock_file
        .lock()
        .with_context(|| format!("acquisition du verrou {}", lock_path.display()))?;

    sweep_stale_staging(dest);

    let ovstage_dir = dest.join("ovstage");
    let ovrtx_dir = dest.join("ovrtx");

    if !has_valid_ovstage_dir(&ovstage_dir) {
        println!("Téléchargement d'ovstage {OVSTAGE_VERSION} depuis NVIDIA GitHub Releases...");
        install_component(
            dest,
            "ovstage",
            OVSTAGE_VERSION,
            OVSTAGE_URL,
            has_ovstage_legacy_files,
            &fetch_and_extract,
        )?;
    }
    if !has_valid_ovrtx_dir(&ovrtx_dir) {
        println!("Téléchargement d'ovrtx {OVRTX_VERSION} depuis NVIDIA GitHub Releases...");
        install_component(
            dest,
            "ovrtx",
            OVRTX_VERSION,
            OVRTX_URL,
            has_ovrtx_content,
            &fetch_and_extract,
        )?;
    }

    println!("Runtime NVIDIA installé dans {}", dest.display());
    has_valid_runtime(dest)
        .ok_or_else(|| anyhow::anyhow!("Runtime NVIDIA incomplet après extraction dans {}", dest.display()))
}

pub fn install_runtime(dest: &Path) -> Result<RuntimePaths> {
    child_proc::bind_self_to_kill_on_close_job();
    install_runtime_with(dest, download_and_extract)
}

#[cfg(target_os = "windows")]
mod child_proc {
    use anyhow::{Context, Result};
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, ExitStatus};

    type Handle = *mut c_void;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_counters: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    unsafe extern "system" {
        fn GetCurrentProcess() -> Handle;
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            info_class: i32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    static SELF_JOB: std::sync::OnceLock<Option<usize>> = std::sync::OnceLock::new();

    pub(super) struct ChildJob(Handle);

    impl ChildJob {
        pub(super) fn new() -> Result<Self> {
            let handle = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
            if handle.is_null() {
                return Err(std::io::Error::last_os_error()).context("CreateJobObjectW");
            }
            let job = Self(handle);
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    job.0,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                return Err(std::io::Error::last_os_error()).context("SetInformationJobObject");
            }
            Ok(job)
        }

        pub(super) fn assign(&self, process: Handle) -> Result<()> {
            let ok = unsafe { AssignProcessToJobObject(self.0, process) };
            if ok == 0 {
                return Err(std::io::Error::last_os_error()).context("AssignProcessToJobObject");
            }
            Ok(())
        }
    }

    impl Drop for ChildJob {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    // Assigning usd-previs itself to a kill-on-close Job Object before spawning puts
    // every child and grandchild into the job atomically inside CreateProcessW.
    pub(super) fn bind_self_to_kill_on_close_job() -> bool {
        SELF_JOB
            .get_or_init(|| {
                let job = ChildJob::new().ok()?;
                job.assign(unsafe { GetCurrentProcess() }).ok()?;
                let handle = job.0 as usize;
                std::mem::forget(job);
                Some(handle)
            })
            .is_some()
    }

    pub(super) fn run_managed_command(cmd: &mut Command, context: &str) -> Result<ExitStatus> {
        cmd.creation_flags(CREATE_NO_WINDOW);
        let self_bound = SELF_JOB.get().is_some_and(|v| v.is_some());
        let job = ChildJob::new().with_context(|| format!("{context}: création du job"))?;
        let mut child = cmd.spawn().with_context(|| context.to_string())?;
        if let Err(err) = job.assign(child.as_raw_handle())
            && !self_bound
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err).with_context(|| format!("{context}: attachement au job"));
        }
        let status = child.wait().with_context(|| format!("{context}: attente"))?;
        drop(job);
        Ok(status)
    }
}

#[cfg(target_os = "linux")]
mod child_proc {
    use anyhow::{Context, Result};
    use std::ffi::{c_int, c_ulong};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, ExitStatus};

    const PR_SET_PDEATHSIG: c_int = 1;
    const SIGKILL: c_ulong = 9;

    unsafe extern "C" {
        fn prctl(option: c_int, ...) -> c_int;
        fn getppid() -> c_int;
        fn _exit(status: c_int) -> !;
    }

    pub(super) fn bind_self_to_kill_on_close_job() -> bool {
        false
    }

    pub(super) fn run_managed_command(cmd: &mut Command, context: &str) -> Result<ExitStatus> {
        let parent_pid = std::process::id() as c_int;
        unsafe {
            cmd.pre_exec(move || {
                if prctl(PR_SET_PDEATHSIG, SIGKILL, 0 as c_ulong, 0 as c_ulong, 0 as c_ulong) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if getppid() != parent_pid {
                    _exit(1);
                }
                Ok(())
            });
        }
        cmd.spawn()
            .with_context(|| context.to_string())?
            .wait()
            .with_context(|| format!("{context}: attente"))
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod child_proc {
    use anyhow::{Context, Result};
    use std::process::{Command, ExitStatus};

    pub(super) fn bind_self_to_kill_on_close_job() -> bool {
        false
    }

    pub(super) fn run_managed_command(cmd: &mut Command, context: &str) -> Result<ExitStatus> {
        cmd.status().with_context(|| context.to_string())
    }
}

#[cfg(target_os = "windows")]
fn download_and_extract(url: &str, zip_path: &Path, out_dir: &Path) -> Result<()> {
    let status = child_proc::run_managed_command(
        Command::new("curl.exe")
            .args(["-fSL", "--progress-bar", "-o"])
            .arg(zip_path)
            .arg(url),
        "lancement de curl.exe",
    )?;
    if !status.success() {
        bail!("échec du téléchargement de {url}");
    }
    fs::create_dir_all(out_dir)?;
    let status = child_proc::run_managed_command(
        Command::new("tar.exe")
            .args(["-xf"])
            .arg(zip_path)
            .arg("-C")
            .arg(out_dir),
        "extraction avec tar.exe",
    )?;
    if !status.success() {
        bail!("échec de l'extraction de {}", zip_path.display());
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn download_and_extract(url: &str, zip_path: &Path, out_dir: &Path) -> Result<()> {
    let status = child_proc::run_managed_command(
        Command::new("curl").args(["-fSL", "-o"]).arg(zip_path).arg(url),
        "lancement de curl",
    )?;
    if !status.success() {
        bail!("échec du téléchargement de {url}");
    }
    fs::create_dir_all(out_dir)?;
    let extracted = child_proc::run_managed_command(
        Command::new("unzip")
            .args(["-q", "-o"])
            .arg(zip_path)
            .arg("-d")
            .arg(out_dir),
        "extraction avec unzip",
    )
    .map(|s| s.success())
    .unwrap_or(false);
    if !extracted {
        let status = child_proc::run_managed_command(
            Command::new("python3")
                .args(["-m", "zipfile", "-e"])
                .arg(zip_path)
                .arg(out_dir),
            "extraction avec python3",
        )?;
        if !status.success() {
            bail!("échec de l'extraction de {}", zip_path.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn make_temp_dir(label: &str) -> TempDirGuard {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).expect("nonce");
        let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("usd-runtime-test-{label}-{}-{hex}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        TempDirGuard { path }
    }

    fn populate_component(url: &str, archive: &Path, out_dir: &Path) -> Result<()> {
        fs::write(archive, b"fake-zip")?;
        if url == OVSTAGE_URL {
            fs::create_dir_all(out_dir.join("bin").join("plugins"))?;
            #[cfg(target_os = "windows")]
            {
                fs::write(out_dir.join("bin").join("ovstage.dll"), b"dll")?;
                fs::write(out_dir.join("bin").join("ovstage-dynamic.dll"), b"dll")?;
                fs::write(out_dir.join("bin").join("ovstage_history.dll"), b"dll")?;
            }
            #[cfg(not(target_os = "windows"))]
            {
                fs::write(out_dir.join("bin").join("libovstage.so"), b"so")?;
            }
        } else {
            let shaders = out_dir
                .join("bin")
                .join("cache")
                .join("shadercache")
                .join("vulkan")
                .join("gpu_foundation")
                .join("common");
            let mdl = out_dir.join("bin").join("library").join("mdl").join("Base");
            fs::create_dir_all(&shaders)?;
            fs::create_dir_all(&mdl)?;
            fs::write(shaders.join("version"), b"1")?;
            fs::write(mdl.join("OmniPBR.mdl"), b"mdl")?;
        }
        Ok(())
    }

    fn staging_entries(root: &Path) -> Vec<String> {
        fs::read_dir(root)
            .expect("read_dir")
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with(STAGING_PREFIX) || name.ends_with(".zip") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect()
    }

    #[test]
    fn clean_atomic_install_writes_markers_and_leaves_no_staging_or_zip() {
        let dir = make_temp_dir("clean");
        let paths = install_runtime_with(&dir.path, populate_component).expect("install");
        assert_eq!(paths.ovstage, dir.path.join("ovstage").join("bin"));
        assert_eq!(paths.ovrtx, dir.path.join("ovrtx").join("bin"));
        assert!(marker_matches(&dir.path.join("ovstage").join(COMPLETE_MARKER), OVSTAGE_VERSION));
        assert!(marker_matches(&dir.path.join("ovrtx").join(COMPLETE_MARKER), OVRTX_VERSION));
        assert!(has_valid_runtime(&dir.path).is_some());
        assert!(staging_entries(&dir.path).is_empty());
    }

    #[test]
    fn failed_install_cleans_up_archive_and_staging_without_promoting() {
        let dir = make_temp_dir("fail");
        let err = install_runtime_with(&dir.path, |_url, archive, _out_dir| {
            fs::write(archive, b"partial-zip")?;
            bail!("network reset")
        });
        assert!(err.is_err());
        assert!(!dir.path.join("ovstage").exists());
        assert!(!dir.path.join("ovrtx").exists());
        assert!(staging_entries(&dir.path).is_empty());
    }

    #[test]
    fn empty_ovstage_bin_is_rejected_and_atomically_replaced() {
        let dir = make_temp_dir("partial");
        fs::create_dir_all(dir.path.join("ovstage").join("bin")).expect("empty ovstage/bin");
        assert!(has_valid_runtime(&dir.path).is_none());
        let orphan = dir.path.join(format!("{STAGING_PREFIX}orphan"));
        fs::create_dir_all(&orphan).expect("orphan staging");
        fs::write(orphan.join("archive.zip"), b"stale").expect("orphan zip");
        fs::write(dir.path.join("ovstage-0.4.0.zip"), b"legacy-ovstage").expect("legacy zip");
        fs::write(dir.path.join("ovrtx-0.7.0.zip"), b"legacy-ovrtx").expect("legacy zip");

        install_runtime_with(&dir.path, populate_component).expect("repair install");
        assert!(has_valid_runtime(&dir.path).is_some());
        assert!(staging_entries(&dir.path).is_empty());
    }

    #[test]
    fn partial_legacy_ovstage_and_mismatched_complete_markers_are_rejected_and_replaced() {
        let dir = make_temp_dir("markers");
        fs::create_dir_all(dir.path.join("ovstage").join("bin").join("plugins")).expect("plugins only");
        assert!(!has_valid_ovstage_dir(&dir.path.join("ovstage")));
        #[cfg(target_os = "windows")]
        {
            fs::write(dir.path.join("ovstage").join("bin").join("ovstage.dll"), b"dll").expect("partial dll");
            assert!(!has_valid_ovstage_dir(&dir.path.join("ovstage")));
        }

        // Valid content with an outdated .complete marker must still be rejected and replaced.
        let staging = make_temp_dir("seed");
        install_runtime_with(&staging.path, populate_component).expect("seed");
        fs::write(staging.path.join("ovstage").join(COMPLETE_MARKER), "0.3.0\n").expect("old ovstage marker");
        fs::write(staging.path.join("ovrtx").join(COMPLETE_MARKER), "0.6.0\n").expect("old ovrtx marker");
        assert!(has_valid_runtime(&staging.path).is_none());
        install_runtime_with(&staging.path, populate_component).expect("upgrade install");
        assert!(marker_matches(
            &staging.path.join("ovstage").join(COMPLETE_MARKER),
            OVSTAGE_VERSION
        ));
        assert!(marker_matches(
            &staging.path.join("ovrtx").join(COMPLETE_MARKER),
            OVRTX_VERSION
        ));
        assert!(has_valid_runtime(&staging.path).is_some());
    }

    #[test]
    fn concurrent_installs_serialize_via_lock_and_fetch_once_per_component() {
        let dir = make_temp_dir("concurrent");
        let calls = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let dest = dir.path.clone();
            let calls = Arc::clone(&calls);
            handles.push(std::thread::spawn(move || {
                install_runtime_with(&dest, |url, archive, out_dir| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(80));
                    populate_component(url, archive, out_dir)
                })
            }));
        }
        for handle in handles {
            handle.join().expect("thread join").expect("install ok");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(has_valid_runtime(&dir.path).is_some());
        assert!(staging_entries(&dir.path).is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn child_job_kills_assigned_process_on_drop() {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        use std::time::Instant;

        let job = child_proc::ChildJob::new().expect("job");
        let mut child = Command::new("cmd.exe")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(0x0800_0000)
            .spawn()
            .expect("spawn child");
        job.assign(child.as_raw_handle()).expect("assign");
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut exited = false;
        while Instant::now() < deadline {
            if child.try_wait().expect("try_wait").is_some() {
                exited = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(exited, "child process was not terminated when Job Object closed");
    }
}
