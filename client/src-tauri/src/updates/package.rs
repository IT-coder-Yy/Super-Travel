//! A staged package contains the public filename, detached signature and bytes.
//! No paths, trust keys, updater options or download URLs come from the cache.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::Signature;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
};
use tauri_plugin_updater::{Update, Updater};
use uuid::Uuid;

#[cfg(test)]
#[path = "package_tests.rs"]
mod tests;

pub(super) const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SIGNATURE: u64 = 8192;
const INVALID: &str = "UPDATE_INVALID_PACKAGE";
const WRONG: &str = "UPDATE_WRONG_PACKAGE";
const VERSION: &str = "UPDATE_VERSION";
const WRITE: &str = "UPDATE_CACHE_WRITE";
type Result<T> = std::result::Result<T, &'static str>;

// Keep these names in sync with scripts/prepare-release.py. A Tauri manifest
// selects the installer for this bundle, not just any executable for its OS.
fn target() -> Result<(&'static str, &'static str)> {
    match env!("STA_TARGET_TRIPLE") {
        "x86_64-pc-windows-msvc" => Ok(("windows-x86_64-nsis", "x64-setup.exe")),
        "x86_64-unknown-linux-gnu" => Ok(("linux-x86_64-appimage", "amd64.AppImage")),
        "aarch64-apple-darwin" => Ok(("darwin-aarch64-app", "aarch64-apple-darwin.app.tar.gz")),
        "x86_64-apple-darwin" => Ok(("darwin-x86_64-app", "x86_64-apple-darwin.app.tar.gz")),
        _ => Err(WRONG),
    }
}

pub(super) fn filename(version: &str) -> Result<String> {
    let mut parts = version.split('.');
    if !(0..3).all(|_| {
        parts
            .next()
            .is_some_and(|v| v.parse::<u64>().is_ok_and(|n| n.to_string() == v))
    }) || parts.next().is_some()
    {
        return Err(VERSION);
    }
    Ok(format!("SuperTravel_{version}_{}", target()?.1))
}

fn parse_name(name: &str) -> Result<&str> {
    let version = name.split('_').nth(1).ok_or(WRONG)?;
    if name != filename(version)? {
        return Err(WRONG);
    }
    Ok(version)
}

// Called only after the updater has verified both the package and the global
// signature over its trusted comment. Public release filenames are renameable.
fn check_identity(update: &Update, bytes: &[u8]) -> Result<()> {
    let raw = STANDARD.decode(&update.signature).map_err(|_| INVALID)?;
    let signature =
        Signature::decode(std::str::from_utf8(&raw).map_err(|_| INVALID)?).map_err(|_| INVALID)?;
    let mut fields = signature
        .trusted_comment()
        .split('\t')
        .filter_map(|s| s.strip_prefix("file:"));
    let expected = if cfg!(target_os = "macos") {
        "SuperTravel.app.tar.gz".to_owned()
    } else {
        filename(&update.version)?
    };
    if fields.next() != Some(expected.as_str()) || fields.next().is_some() {
        return Err(WRONG);
    }
    #[cfg(target_os = "macos")]
    check_mac_architecture(bytes).map_err(|_| WRONG)?;
    #[cfg(windows)]
    if !bytes.starts_with(b"MZ") {
        return Err(WRONG);
    }
    #[cfg(target_os = "linux")]
    if !bytes.starts_with(b"\x7fELF\x02\x01") || bytes.get(18..20) != Some(&[0x3e, 0]) {
        return Err(WRONG);
    }
    Ok(())
}

// Both Mac targets sign the name SuperTravel.app.tar.gz. Check the actual
// signed Mach-O binaries in the tar stream without extracting or running them.
#[cfg(any(test, target_os = "macos"))]
fn check_mac_architecture(bytes: &[u8]) -> io::Result<()> {
    let expected = if cfg!(target_arch = "aarch64") { 12 } else { 7 };
    let stream = flate2::read::GzDecoder::new(bytes).take(2 * 1024 * 1024 * 1024);
    let mut archive = tar::Archive::new(stream);
    let mut desktop = false;
    let mut backend = false;
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?;
        let seen = match path.to_str() {
            Some("SuperTravel.app/Contents/MacOS/supertravel-desktop") => &mut desktop,
            Some("SuperTravel.app/Contents/MacOS/supertravel-backend") => &mut backend,
            _ => continue,
        };
        if *seen || !entry.header().entry_type().is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        *seen = true;
        let mut header = [0; 8];
        entry.read_exact(&mut header)?;
        if header != [0xcf, 0xfa, 0xed, 0xfe, expected, 0, 0, 1] {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    if !desktop || !backend {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

pub(super) struct Package {
    pub update: Update,
    pub bytes: Vec<u8>,
}

impl Package {
    pub fn verify(update: Update, bytes: Vec<u8>) -> Result<Self> {
        if bytes.is_empty()
            || bytes.len() as u64 > MAX_BYTES
            || update.signature.len() as u64 > MAX_SIGNATURE
        {
            return Err(INVALID);
        }
        update.verify(&bytes).map_err(|_| INVALID)?;
        check_identity(&update, &bytes)?;
        Ok(Self { update, bytes })
    }

    fn restore(updater: &Updater, name: &str, signature: &str, bytes: Vec<u8>) -> Result<Self> {
        let version = parse_name(name)?;
        let (platform, _) = target()?;
        // restore_update always requires a signed version and compares with
        // the running app. This placeholder file URL is never downloaded.
        let update = updater
            .restore_update(serde_json::json!({
                "version": version,
                "platforms": { (platform): { "url": "file:///staged", "signature": signature } }
            }))
            .map_err(|_| WRONG)?
            .ok_or(VERSION)?;
        Self::verify(update, bytes)
    }

    pub fn import(updater: &Updater, path: &Path) -> Result<Self> {
        let name = path.file_name().and_then(|n| n.to_str()).ok_or(WRONG)?;
        parse_name(name)?;
        let sig_path = path.with_file_name(format!("{name}.sig"));
        let sig = read_limited(&sig_path, MAX_SIGNATURE).map_err(|_| "UPDATE_SIGNATURE_MISSING")?;
        let signature = std::str::from_utf8(&sig).map_err(|_| INVALID)?.trim();
        let bytes = read_limited(path, MAX_BYTES).map_err(|_| "UPDATE_READ")?;
        Self::restore(updater, name, signature, bytes)
    }

    pub fn load(updater: &Updater, path: &Path) -> Result<Option<Self>> {
        let mut contents = match read_limited(path, MAX_BYTES + MAX_SIGNATURE + 256) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("UPDATE_READ"),
        };
        let header = &contents[..contents.len().min(MAX_SIGNATURE as usize + 256)];
        let mut fields = header.splitn(3, |byte| *byte == b'\n');
        let name = std::str::from_utf8(fields.next().ok_or(INVALID)?)
            .map_err(|_| INVALID)?
            .to_owned();
        let sig = std::str::from_utf8(fields.next().ok_or(INVALID)?)
            .map_err(|_| INVALID)?
            .to_owned();
        fields.next().ok_or(INVALID)?;
        contents.drain(..name.len() + sig.len() + 2);
        Self::restore(updater, &name, &sig, contents).map(Some)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        let name = filename(&self.update.version)?;
        atomic_write(path, |file| {
            writeln!(file, "{name}\n{}", self.update.signature)?;
            file.write_all(&self.bytes)
        })
        .map_err(|_| WRITE)
    }
}

fn read_limited(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let info = path.symlink_metadata()?;
    if !info.is_file() || info.len() > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn atomic_write(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".update-{}.tmp", Uuid::new_v4()));
    let mut file = File::create_new(&temp)?;
    let result = write(&mut file).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub(super) fn discard(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(WRITE),
    }
}
