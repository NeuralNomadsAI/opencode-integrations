use std::path::{Path, PathBuf};

fn default_sdk_root() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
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

fn pick_static_lib(lib_dir: &Path, candidates: &[&str]) -> String {
    for name in candidates {
        let win = lib_dir.join(format!("{name}.lib"));
        let unix = lib_dir.join(format!("lib{name}.a"));
        if win.exists() || unix.exists() {
            return (*name).to_string();
        }
    }
    candidates[0].to_string()
}

fn main() {
    let sdk_root = std::env::var("USD_PREVIS_SDK_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| default_sdk_root());

    let ovrtx_dir = sdk_root.join("ovrtx");
    let ovstage_dir = sdk_root.join("ovstage");

    println!("cargo:rerun-if-env-changed=USD_PREVIS_SDK_DIR");
    println!("cargo:rerun-if-changed=cpp/engine.h");
    println!("cargo:rerun-if-changed=cpp/engine.cpp");

    cc::Build::new()
        .cpp(true)
        .file("cpp/engine.cpp")
        .include("cpp")
        .include(ovrtx_dir.join("include"))
        .include(ovstage_dir.join("include"))
        .flag_if_supported("/std:c++17")
        .flag_if_supported("/EHsc")
        .flag_if_supported("-std=c++17")
        .compile("previs_engine");

    let ovrtx_lib = ovrtx_dir.join("lib");
    let ovstage_lib = ovstage_dir.join("lib");
    println!("cargo:rustc-link-search=native={}", ovrtx_lib.display());
    println!("cargo:rustc-link-search=native={}", ovstage_lib.display());
    println!(
        "cargo:rustc-link-lib=static={}",
        pick_static_lib(&ovrtx_lib, &["ovrtx-static", "ovrtx"])
    );
    println!(
        "cargo:rustc-link-lib=static={}",
        pick_static_lib(&ovstage_lib, &["ovstage-static", "ovstage"])
    );

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=pthread");
    }
}
