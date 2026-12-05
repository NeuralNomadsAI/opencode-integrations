mod camera;
mod engine;
mod link;
mod runtime;
mod scene;
mod viewport_stream;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use image::ImageEncoder;
use notify::{EventKind, RecursiveMode, Watcher};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch};

#[derive(Parser)]
#[command(
    name = "usd-previs",
    about = "Zero-Python OpenUSD RTX engine (ovstage + ovrtx + direct SHM viewport + OpenCode Link)"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Option<Cmd>,

    /// Path to a .usda / .usd / .usdc scene file
    #[arg(short, long, default_value = "scenes/previs_demo.usda")]
    scene: PathBuf,

    /// OpenCode Link TCP loopback port (0 = ephemeral)
    #[arg(long, default_value_t = 0)]
    link_port: u16,

    /// Disable automatic OpenCode daemon advertising
    #[arg(long)]
    no_advertise: bool,

    /// Directory containing ovrtx/ and ovstage/ runtimes
    #[arg(long)]
    runtime_dir: Option<PathBuf>,

    /// Initial render width
    #[arg(long, default_value_t = 1280)]
    width: u32,

    /// Initial render height
    #[arg(long, default_value_t = 720)]
    height: u32,

    /// Run one-shot render diagnostic on main thread and exit
    #[arg(long)]
    self_test: bool,
}

#[derive(Subcommand)]
enum Cmd {
    /// Download official NVIDIA ovrtx 0.7.0 + ovstage 0.4.0 runtimes into local cache
    InstallRuntime {
        /// Target installation directory
        #[arg(long)]
        dir: Option<PathBuf>,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    if let Some(Cmd::InstallRuntime { dir }) = cli.cmd {
        let dest = dir.unwrap_or_else(runtime::default_runtime_dir);
        runtime::install_runtime(&dest)?;
        return Ok(());
    }

    let rt_paths = runtime::resolve_runtime(cli.runtime_dir.as_deref())?;
    let scene_path = std::fs::canonicalize(&cli.scene)
        .with_context(|| format!("scène introuvable: {}", cli.scene.display()))?;

    let t0 = Instant::now();
    println!("Initialisation d'ovstage + ovrtx sur {}...", scene_path.display());
    println!("  ovrtx:   {}", rt_paths.ovrtx.display());
    println!("  ovstage: {}", rt_paths.ovstage.display());

    let (engine, mut worker) = engine::EngineHandle::init_on_current_thread(
        rt_paths.ovrtx,
        rt_paths.ovstage,
        scene_path.clone(),
        cli.width,
        cli.height,
    )?;
    println!("Moteur RTX initialisé en {:.2}s", t0.elapsed().as_secs_f64());

    if cli.self_test {
        let frame = worker.render_once(4)?;
        println!(
            "Self-test render OK: {}x{} en {:.1} ms (acc={})",
            frame.width, frame.height, frame.render_ms, frame.accumulated_frames
        );
        let pick = worker.pick_once(0.5, 0.5)?;
        println!("Self-test pick (0.5, 0.5): hit={} prim={:?}", pick.hit, pick.prim_path);
        let out_path = std::env::temp_dir().join("usd-previs-selftest.png");
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png).write_image(
            &frame.rgba,
            frame.width,
            frame.height,
            image::ColorType::Rgba8.into(),
        )?;
        std::fs::write(&out_path, png)?;
        println!("Self-test PNG écrit dans {}", out_path.display());
        return Ok(());
    }

    let link_port = cli.link_port;
    let no_advertise = cli.no_advertise;

    let server_thread = std::thread::Builder::new()
        .name("usd-previs-net".into())
        .spawn(move || -> Result<()> {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            rt.block_on(async move {
                let (events_tx, _) = broadcast::channel::<link::HostEvent>(32);
                let (shutdown_tx, shutdown_rx) = watch::channel(false);

                let direct_info = viewport_stream::start_viewport_stream(
                    engine.clone(),
                    events_tx.clone(),
                    shutdown_rx.clone(),
                )
                .await?;

                // Start OpenCode Link host (Wire Protocol 1) for agent tools
                let link_info = link::start_link_server(
                    engine.clone(),
                    events_tx.clone(),
                    link_port,
                    Some(direct_info.clone()),
                    shutdown_rx.clone(),
                )
                .await?;
                println!(
                    "OpenCode Link prêt sur 127.0.0.1:{} (handle={})",
                    link_info.port, link_info.script_handle
                );
                println!(
                    "Viewport binaire natif prêt sur 127.0.0.1:{}",
                    direct_info.port
                );
                if !no_advertise {
                    link::spawn_advertiser(engine.clone(), link_info, shutdown_rx.clone());
                }

                // File watcher for hot-reload of external .usda/.usd edits
                let watch_dir = scene_path
                    .parent()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."));
                let (fs_tx, mut fs_rx) = tokio::sync::mpsc::channel::<()>(8);
                let mut watcher =
                    notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                        if let Ok(evt) = res {
                            let relevant = matches!(
                                evt.kind,
                                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
                            ) && evt.paths.iter().any(|p| {
                                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                                if name.contains(".usd-previs-live.") || name.ends_with(".tmp") {
                                    return false;
                                }
                                p.extension()
                                    .and_then(|e| e.to_str())
                                    .map(|e| {
                                        matches!(
                                            e.to_ascii_lowercase().as_str(),
                                            "usd" | "usda" | "usdc" | "usdz"
                                        )
                                    })
                                    .unwrap_or(false)
                            });
                            if relevant {
                                let _ = fs_tx.try_send(());
                            }
                        }
                    })?;
                watcher.watch(&watch_dir, RecursiveMode::Recursive)?;

                let reload_engine = engine.clone();
                let reload_events = events_tx.clone();
                tokio::spawn(async move {
                    while fs_rx.recv().await.is_some() {
                        tokio::time::sleep(Duration::from_millis(180)).await;
                        while fs_rx.try_recv().is_ok() {}
                        match reload_engine.reload().await {
                            Ok(s) => {
                                let _ = reload_engine.render(None, 2).await;
                                println!("Scène rechargée (rev #{})", s.revision);
                                let _ = reload_events
                                    .send(link::HostEvent::SceneChanged { revision: s.revision });
                            }
                            Err(e) => {
                                eprintln!("Erreur au rechargement USD: {e}");
                            }
                        }
                    }
                });

                let _ = tokio::signal::ctrl_c().await;
                println!("\nArrêt propre du moteur RTX...");
                let _ = shutdown_tx.send(true);
                tokio::time::sleep(Duration::from_millis(150)).await;
                drop(watcher);
                Ok(())
            })
        })?;

    worker.run_loop();
    let _ = server_thread.join();
    Ok(())
}
