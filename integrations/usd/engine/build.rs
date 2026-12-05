use std::path::PathBuf;

fn main() {
    let sdk_root = std::env::var("USD_PREVIS_SDK_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("usd-previs").join("runtime"))
                .unwrap_or_else(|_| PathBuf::from(".usd-previs-runtime"))
        });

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

    println!("cargo:rustc-link-search=native={}", ovrtx_dir.join("lib").display());
    println!("cargo:rustc-link-search=native={}", ovstage_dir.join("lib").display());
    println!("cargo:rustc-link-lib=static=ovrtx-static");
    println!("cargo:rustc-link-lib=static=ovstage-static");
}
