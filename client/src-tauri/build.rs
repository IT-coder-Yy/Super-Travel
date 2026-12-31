fn main() {
    println!("cargo:rerun-if-env-changed=STA_SHARED_TOOLS_URL");
    println!(
        "cargo:rustc-env=STA_SHARED_TOOLS_URL={}",
        std::env::var("STA_SHARED_TOOLS_URL").unwrap_or_default()
    );
    println!(
        "cargo:rustc-env=STA_TARGET_TRIPLE={}",
        std::env::var("TARGET").unwrap()
    );
    for (name, default) in [
        ("STA_UPDATE_MIRROR", "https://gh-proxy.com/"),
        ("STA_UPDATE_BACKUP_MIRROR", ""),
    ] {
        println!("cargo:rerun-if-env-changed={name}");
        let value = std::env::var(name).unwrap_or_else(|_| default.into());
        assert!(!value.contains(['\r', '\n']), "Invalid {name}");
        println!("cargo:rustc-env={name}={value}");
    }
    tauri_build::build();
    if std::env::var("TARGET").unwrap().ends_with("windows-msvc") {
        // tauri-build links its Common Controls v6 manifest to binaries, not examples.
        let resource =
            std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("resource.lib");
        // Library tests using the mock Tauri runtime also need Common Controls v6.
        println!(
            "cargo:rustc-link-search=native={}",
            resource.parent().unwrap().display()
        );
        println!("cargo:rustc-link-arg-examples={}", resource.display());
    }
}
