// The Fyrox version this editor is built with, from the project's Cargo.lock, for `hello`.
fn main() {
    let lock = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../Cargo.lock");
    println!("cargo:rerun-if-changed={}", lock.display());
    let text = std::fs::read_to_string(&lock).unwrap_or_default();
    let version = text
        .split("[[package]]")
        .find(|block| block.contains("name = \"fyroxed_base\""))
        .and_then(|block| block.lines().find_map(|line| line.strip_prefix("version = ")))
        .map(|v| v.trim_matches('"').to_string())
        .unwrap_or_else(|| "0.0.0".into());
    println!("cargo:rustc-env=FYROX_VERSION={version}");
}
