mod package;

use self::package::Package;
use crate::backend::{Backend, Connection};
use serde::Serialize;
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::sync::oneshot;
use url::Url;

const UPDATE_CANCELLED: &str = "UPDATE_CANCELLED";

#[derive(Default)]
enum Download {
    #[default]
    Idle,
    Active {
        attempt: String,
        _guard: oneshot::Sender<()>,
    },
    Cancelled(HashSet<String>),
    Exiting,
    Committing,
}

enum Pending {
    Remote(Box<Update>),
    Prepared { version: String, signature: String },
}

#[derive(Default)]
pub struct Updates {
    pending: Mutex<Option<Pending>>,
    busy: AtomicBool,
    download: Mutex<Download>,
}

impl Updates {
    fn prepared(&self, package: &Package) -> Result<CheckResult, &'static str> {
        let version = package.update.version.clone();
        *self.pending.lock().map_err(|_| "UPDATE_BUSY")? = Some(Pending::Prepared {
            version: version.clone(),
            signature: package.update.signature.clone(),
        });
        Ok(CheckResult {
            configured: true,
            version: Some(version),
            prepared: true,
            ..Default::default()
        })
    }

    fn matches_prepared(&self, package: &Package, version: &str) -> bool {
        self.pending.lock().is_ok_and(|pending| {
            matches!(pending.as_ref(), Some(Pending::Prepared { version: expected, signature })
                if expected == version && expected == &package.update.version
                    && signature == &package.update.signature)
        })
    }

    fn reserve(&self) -> Result<Busy<'_>, &'static str> {
        if self.busy.swap(true, Ordering::SeqCst) {
            return Err("UPDATE_BUSY");
        }
        Ok(Busy(self))
    }

    // A synchronous cancel can arrive before the asynchronous download starts.
    fn begin_download(&self, attempt: String) -> Result<oneshot::Receiver<()>, &'static str> {
        let mut state = self.download.lock().map_err(|_| "更新状态锁异常")?;
        if matches!(*state, Download::Exiting)
            || matches!(&*state, Download::Cancelled(ids) if ids.contains(&attempt))
        {
            return Err(UPDATE_CANCELLED);
        }
        let (guard, cancelled) = oneshot::channel();
        *state = Download::Active {
            attempt,
            _guard: guard,
        };
        Ok(cancelled)
    }

    pub fn cancel(&self, attempt: Option<String>) -> bool {
        let Ok(mut state) = self.download.lock() else {
            return false;
        };
        match (&mut *state, attempt) {
            (Download::Committing, _) => return false,
            (_, None) => *state = Download::Exiting,
            (Download::Exiting, _) => return false,
            (Download::Active { attempt, .. }, Some(id)) if *attempt != id => return false,
            // Multiple cancels can precede the async start, including a late one from a prior attempt.
            (Download::Cancelled(ids), Some(id)) => {
                ids.insert(id);
            }
            // Dropping the active sender wakes only this download, never the next retry.
            (_, Some(id)) => *state = Download::Cancelled(HashSet::from([id])),
        }
        true
    }

    fn commit_download(&self) -> Result<(), &'static str> {
        let mut state = self.download.lock().map_err(|_| "更新状态锁异常")?;
        if !matches!(*state, Download::Active { .. }) {
            return Err(UPDATE_CANCELLED);
        }
        *state = Download::Committing;
        Ok(())
    }
}

struct Busy<'a>(&'a Updates);
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.download.lock() {
            if !matches!(*state, Download::Exiting) {
                *state = Download::Idle;
            }
        }
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

#[derive(Default, Serialize)]
pub struct CheckResult {
    configured: bool,
    version: Option<String>,
    body: Option<String>,
    prepared: bool,
    mirror: bool,
    #[serde(rename = "backupMirror")]
    backup_mirror: bool,
    invalid: bool,
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    attempt: &'a str,
    percent: Option<f64>,
    phase: &'static str,
    source: &'static str,
}

fn report(
    app: &AppHandle,
    attempt: &str,
    phase: &'static str,
    source: &'static str,
    percent: Option<f64>,
) {
    let _ = app.emit(
        "supertravel-update",
        Progress {
            attempt,
            percent,
            phase,
            source,
        },
    );
}

fn cache_path(app: &AppHandle) -> Result<PathBuf, &'static str> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "UPDATE_CACHE_WRITE")?
        .join("prepared-update.bin"))
}

fn configured(app: &AppHandle) -> bool {
    app.config().plugins.0.get("updater").is_some_and(|value| {
        value
            .get("pubkey")
            .and_then(|v| v.as_str())
            .is_some_and(|v| !v.is_empty())
            && value
                .get("endpoints")
                .and_then(|v| v.as_array())
                .is_some_and(|v| !v.is_empty())
    })
}

fn safe_url(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))))
}

fn mirror_urls(original: &Url, primary: &str, backup: &str) -> [Option<Url>; 2] {
    if !safe_url(original) || original.host_str() != Some("github.com") || original.port().is_some()
    {
        return [None, None];
    }
    let path = original.path().split('/').collect::<Vec<_>>();
    let ["", owner, repo, "releases", "download", tag, file] = path.as_slice() else {
        return [None, None];
    };
    let filename = tag
        .strip_prefix('v')
        .and_then(|version| package::filename(version).ok());
    if filename.as_deref() != Some(*file)
        || [owner, repo].iter().any(|name| {
            name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return [None, None];
    }

    let from_prefix = |prefix: &str| {
        let prefix = prefix.trim();
        if prefix.split_once("://")?.1.starts_with('/')
            || prefix.contains('\\')
            || prefix.contains(char::is_whitespace)
        {
            return None;
        }
        let base = Url::parse(prefix).ok()?;
        if base.scheme() != "https" || !safe_url(&base) || base.origin() == original.origin() {
            return None;
        }
        Url::parse(&format!(
            "{}/{original}",
            base.as_str().trim_end_matches('/')
        ))
        .ok()
    };
    // Disabling the primary disables all proxies, even if a backup is configured.
    let Some(primary) = from_prefix(primary) else {
        return [None, None];
    };
    let backup = from_prefix(backup).filter(|url| *url != primary);
    [Some(primary), backup]
}

fn download_mirrors(update: &Update) -> [Option<Url>; 2] {
    mirror_urls(
        &update.download_url,
        env!("STA_UPDATE_MIRROR"),
        env!("STA_UPDATE_BACKUP_MIRROR"),
    )
}

// Only same-origin redirects and GitHub's release CDN may carry update requests.
// Never expose the CDN's temporary query parameters to the webview.
fn redirect_allowed(first: &Url, next: &Url) -> bool {
    next.username().is_empty()
        && next.password().is_none()
        && (next.origin() == first.origin()
            || (first.host_str() == Some("github.com")
                && next.scheme() == "https"
                && next.port().is_none()
                && matches!(
                    next.host_str(),
                    Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
                )))
}

fn client(builder: reqwest::ClientBuilder, local: bool) -> reqwest::ClientBuilder {
    let builder = if local { builder.no_proxy() } else { builder };
    builder
        .https_only(!local)
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() <= 5
                && attempt
                    .previous()
                    .first()
                    .is_some_and(|first| redirect_allowed(first, attempt.url()))
            {
                attempt.follow()
            } else {
                attempt.error("UPDATE_REDIRECT_REJECTED")
            }
        }))
}

fn validate_source(endpoint: &Url, url: &Url, version: &str) -> Result<(), &'static str> {
    let filename = package::filename(version)?;
    if !safe_url(url)
        || url.origin() != endpoint.origin()
        || url.path_segments().and_then(|mut path| path.next_back()) != Some(filename.as_str())
    {
        return Err("UPDATE_WRONG_PACKAGE");
    }
    if endpoint.host_str() == Some("github.com") {
        let repo = endpoint
            .path()
            .strip_suffix("/releases/latest/download/latest.json")
            .ok_or("UPDATE_CONFIG_INVALID")?;
        if url.path() != format!("{repo}/releases/download/v{version}/{filename}") {
            return Err("UPDATE_WRONG_PACKAGE");
        }
    }
    Ok(())
}

fn updater(app: &AppHandle) -> Result<Updater, &'static str> {
    if !configured(app) {
        return Err("UPDATE_CONFIG_INVALID");
    }
    let config = &app.config().plugins.0["updater"];
    if config["requireSignedVersion"] != true {
        return Err("UPDATE_CONFIG_INVALID");
    }
    let local = config["dangerousInsecureTransportProtocol"] == true;
    let exit_app = app.clone();
    app.updater_builder()
        .clear_headers()
        .version_comparator(|current, release| release.version > current)
        .configure_client(move |builder| client(builder, local))
        .timeout(Duration::from_secs(30))
        .on_before_exit(move || {
            exit_app.state::<Backend>().stop();
        })
        .build()
        .map_err(|_| "UPDATE_CONFIG_INVALID")
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, Updates>,
) -> Result<CheckResult, String> {
    let _busy = state.reserve()?;
    *state.pending.lock().map_err(|_| "UPDATE_BUSY")? = None;
    if !configured(&app) {
        return Ok(CheckResult::default());
    }
    let updater = updater(&app)?;
    let path = cache_path(&app)?;
    match Package::load(&updater, &path) {
        Ok(Some(package)) => return Ok(state.prepared(&package)?),
        Ok(None) => {}
        Err("UPDATE_VERSION") => package::discard(&path)?,
        Err("UPDATE_READ") => return Err("UPDATE_READ".into()),
        Err(_) => {
            package::discard(&path)?;
            return Ok(CheckResult {
                configured: true,
                invalid: true,
                ..Default::default()
            });
        }
    }
    let update = updater.check().await.map_err(|error| match error {
        tauri_plugin_updater::Error::TargetsNotFound(_)
        | tauri_plugin_updater::Error::TargetNotFound(_) => "UPDATE_WRONG_PACKAGE",
        _ => "UPDATE_CHECK_FAILED",
    })?;
    if let Some(update) = &update {
        let endpoint = app.config().plugins.0["updater"]["endpoints"][0]
            .as_str()
            .and_then(|s| Url::parse(s).ok())
            .ok_or("UPDATE_CONFIG_INVALID")?;
        validate_source(&endpoint, &update.download_url, &update.version)?;
    }
    let [mirror, backup] = update.as_ref().map(download_mirrors).unwrap_or_default();
    let result = CheckResult {
        configured: true,
        version: update.as_ref().map(|u| u.version.clone()),
        body: update.as_ref().and_then(|u| u.body.clone()),
        mirror: mirror.is_some(),
        backup_mirror: backup.is_some(),
        ..Default::default()
    };
    *state.pending.lock().map_err(|_| "UPDATE_BUSY")? = update.map(Box::new).map(Pending::Remote);
    Ok(result)
}

#[tauri::command]
pub fn cancel_update(state: State<'_, Updates>, attempt: String) -> Result<(), String> {
    if !state.cancel(Some(attempt)) {
        return Err("UPDATE_NOT_CANCELLABLE".into());
    }
    Ok(())
}

// Limit memory even for chunked responses. Tauri verifies the exact bytes both
// here and again in Update::install, including on the manual and cached paths.
async fn fetch_package(
    update: &Update,
    url: Url,
    mut notify: impl FnMut(Option<f64>),
) -> Result<Package, &'static str> {
    const DOWNLOAD: &str = "UPDATE_DOWNLOAD_FAILED";
    let mut response = client(reqwest::Client::builder(), url.scheme() == "http")
        .timeout(Duration::from_secs(120))
        .user_agent(concat!("SuperTravel/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| DOWNLOAD)?
        .get(url)
        .send()
        .await
        .map_err(|_| DOWNLOAD)?;
    let total = response.content_length();
    if response.status() != reqwest::StatusCode::OK
        || total.is_some_and(|n| n == 0 || n > package::MAX_BYTES)
    {
        return Err(DOWNLOAD);
    }
    let mut bytes = Vec::new();
    let mut last = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| DOWNLOAD)? {
        let size = bytes.len() as u64 + chunk.len() as u64;
        if size > package::MAX_BYTES {
            return Err(DOWNLOAD);
        }
        bytes.extend_from_slice(&chunk);
        if let Some(len) = total {
            let percent = (size * 100 / len).min(100);
            if percent != last {
                notify(Some(percent as f64));
                last = percent;
            }
        }
    }
    Package::verify(update.clone(), bytes)
}

async fn download(
    app: &AppHandle,
    state: &Updates,
    attempt: &str,
    version: &str,
    cancelled: oneshot::Receiver<()>,
) -> Result<Package, &'static str> {
    let update = match state.pending.lock().map_err(|_| "UPDATE_BUSY")?.as_ref() {
        Some(Pending::Remote(update)) if update.version == version => update.as_ref().clone(),
        _ => return Err("UPDATE_VERSION"),
    };
    download_routes(
        &update,
        download_mirrors(&update),
        cancelled,
        |source, percent| report(app, attempt, "downloading", source, percent),
    )
    .await
}

async fn download_routes(
    update: &Update,
    [mirror, backup]: [Option<Url>; 2],
    mut cancelled: oneshot::Receiver<()>,
    mut notify: impl FnMut(&'static str, Option<f64>),
) -> Result<Package, &'static str> {
    let origin = if mirror.is_some() {
        "fallback"
    } else {
        "origin"
    };
    let routes = [
        ("mirror", mirror),
        ("backup", backup),
        (origin, Some(update.download_url.clone())),
    ];
    let mut error = "UPDATE_DOWNLOAD_FAILED";
    for (source, url) in routes {
        let Some(url) = url else { continue };
        let mut progress = |percent| notify(source, percent);
        let result = tokio::select! {
            biased;
            _ = &mut cancelled => return Err(UPDATE_CANCELLED),
            result = async {
                progress(None);
                fetch_package(update, url, progress).await
            } => result,
        };
        match result {
            Ok(package) => return Ok(package),
            Err(reason) => error = reason,
        }
    }
    Err(error)
}

#[tauri::command]
pub async fn prepare_update(
    app: AppHandle,
    state: State<'_, Updates>,
    attempt: String,
    version: String,
) -> Result<CheckResult, String> {
    let _busy = state.reserve()?;
    let cancelled = state.begin_download(attempt.clone())?;
    let package = download(&app, &state, &attempt, &version, cancelled).await?;
    state.commit_download()?;
    report(&app, &attempt, "storing", "cache", Some(100.0));
    package.save(&cache_path(&app)?)?;
    Ok(state.prepared(&package)?)
}

#[tauri::command]
pub async fn import_update(
    app: AppHandle,
    state: State<'_, Updates>,
) -> Result<Option<CheckResult>, String> {
    let _busy = state.reserve()?;
    let updater = updater(&app)?;
    let path = cache_path(&app)?;
    // The webview cannot supply an arbitrary file path, public key or URL.
    let selected =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<Package>, &'static str> {
            let mut dialog = app
                .dialog()
                .file()
                .set_title("选择 SuperTravel 更新包，同目录需有对应的 .sig 签名");
            if let Some(window) = app.get_webview_window("main") {
                dialog = dialog.set_parent(&window);
            }
            let Some(selected) = dialog.blocking_pick_file() else {
                return Ok(None);
            };
            let local = selected.into_path().map_err(|_| "UPDATE_READ")?;
            let package = Package::import(&updater, &local)?;
            package.save(&path)?;
            Ok(Some(package))
        })
        .await
        .map_err(|_| "UPDATE_READ")??;
    Ok(selected
        .as_ref()
        .map(|package| state.prepared(package))
        .transpose()?)
}

#[tauri::command]
pub fn discard_update(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    let _busy = state.reserve()?;
    package::discard(&cache_path(&app)?)?;
    *state.pending.lock().map_err(|_| "UPDATE_BUSY")? = None;
    Ok(())
}

const UNAVAILABLE: &str = "UPDATE_SERVICE_UNAVAILABLE";

// Download and verification can take minutes. Recheck every session just
// before shutdown, using only the endpoint supplied by our own sidecar.
async fn ensure_idle(connection: &Connection) -> Result<(), &'static str> {
    let port = connection
        .base_url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .ok_or(UNAVAILABLE)?;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| UNAVAILABLE)?
        .get(format!("http://127.0.0.1:{port}/api/updates/readiness"))
        .bearer_auth(&connection.token)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(UNAVAILABLE);
    }
    #[derive(serde::Deserialize)]
    struct Status {
        ready: bool,
    }
    match response.json::<Status>().await {
        Ok(Status { ready: true }) => Ok(()),
        Ok(_) => Err("UPDATE_AGENT_ACTIVE"),
        Err(_) => Err(UNAVAILABLE),
    }
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Updates>,
    attempt: String,
    version: String,
    prepared: bool,
) -> Result<(), String> {
    let _busy = state.reserve()?;
    let cancelled = state.begin_download(attempt.clone())?;
    let package = if prepared {
        report(&app, &attempt, "verifying", "cache", None);
        let path = cache_path(&app)?;
        let package = Package::load(&updater(&app)?, &path)
            .map_err(|_| "UPDATE_CACHE_INVALID")?
            .ok_or("UPDATE_CACHE_INVALID")?;
        if !state.matches_prepared(&package, &version) {
            return Err("UPDATE_CACHE_INVALID".into());
        }
        package
    } else {
        download(&app, &state, &attempt, &version, cancelled).await?
    };
    let backend = app.state::<Backend>();
    ensure_idle(&backend.connection().map_err(|_| UNAVAILABLE)?).await?;
    state.commit_download()?;
    report(&app, &attempt, "installing", "verified", Some(100.0));
    // The caller saved the active conversation before invoking this command.
    // Install the verified in-memory bytes, never reopen the cache by path.
    let error = if !backend.stop() {
        "UPDATE_SERVICE_STOP_FAILED"
    } else if package.update.install(package.bytes).is_err() {
        "UPDATE_INSTALL_FAILED"
    } else {
        app.restart();
    };
    if let Err(start_error) = backend.start(&app) {
        backend.set_error(start_error);
    }
    Err(error.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_requires_an_authenticated_local_idle_response() {
        use std::io::{Read, Write};
        let mut connection = Connection {
            base_url: "https://external.invalid".into(),
            data_dir: String::new(),
            token: "readiness-test".into(),
        };
        let check =
            |connection: &Connection| tauri::async_runtime::block_on(ensure_idle(connection));
        assert_eq!(check(&connection), Err(UNAVAILABLE));
        for (code, body, expected) in [
            (200, r#"{"ready":true}"#, Ok(())),
            (200, r#"{"ready":false}"#, Err("UPDATE_AGENT_ACTIVE")),
            (200, r#"{"ready":"true"}"#, Err(UNAVAILABLE)),
            (404, r#"{"ready":true}"#, Err(UNAVAILABLE)),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            connection.base_url = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 2048];
                let len = stream.read(&mut request).unwrap();
                let headers = String::from_utf8_lossy(&request[..len]).to_lowercase();
                assert!(headers.starts_with("get /api/updates/readiness http/"));
                assert!(headers.contains("authorization: bearer readiness-test"));
                write!(stream, "HTTP/1.1 {code} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            });
            assert_eq!(check(&connection), expected);
            server.join().unwrap();
        }
    }

    #[test]
    fn cancellation_cannot_start_or_finish_installation_or_affect_a_retry() {
        let state = Updates::default();
        assert!(state.cancel(Some("early".into())));
        assert!(matches!(
            state.begin_download("early".into()),
            Err(UPDATE_CANCELLED)
        ));

        let mut active = state.begin_download("active".into()).unwrap();
        assert!(state.cancel(Some("active".into())));
        assert!(active
            .try_recv()
            .is_err_and(|e| e == oneshot::error::TryRecvError::Closed));
        assert_eq!(state.commit_download(), Err(UPDATE_CANCELLED));

        let _retry = state.begin_download("retry".into()).unwrap();
        assert!(!state.cancel(Some("active".into())));
        assert!(state.commit_download().is_ok());
        assert!(!state.cancel(Some("retry".into())));
    }

    #[test]
    fn late_cancel_does_not_replace_an_early_cancel_for_the_retry() {
        let state = Updates::default();
        {
            let _busy = Busy(&state);
            let _first = state.begin_download("first".into()).unwrap();
            assert!(state.cancel(Some("first".into())));
        }
        assert!(state.cancel(Some("retry".into())));
        state.cancel(Some("first".into()));
        let retry = state.begin_download("retry".into());
        assert_eq!(state.commit_download(), Err(UPDATE_CANCELLED));
        assert!(matches!(retry, Err(UPDATE_CANCELLED)));
    }

    #[test]
    fn unsigned_build_has_valid_but_disabled_updater_config() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater: tauri_plugin_updater::Config =
            serde_json::from_value(config["plugins"]["updater"].clone()).unwrap();
        assert!(updater.pubkey.is_empty());
        assert!(updater.endpoints.is_empty());
    }

    #[test]
    fn only_the_configured_release_can_be_sent_to_a_mirror() {
        let version = "1.10.0";
        let host = "https://github.com/example/project/releases";
        let endpoint = Url::parse(&format!("{host}/latest/download/latest.json")).unwrap();
        let file = package::filename(version).unwrap();
        let path = format!("{host}/download/v{version}/{file}");
        let url = Url::parse(&path).unwrap();
        assert!(validate_source(&endpoint, &url, version).is_ok());
        for bad in [
            path.replace("example/project", "other/project"),
            path.replace("github.com", "other.invalid"),
            path.replace("SuperTravel", "OtherApp"),
            path.replace("/v1.10.0/", "/v2.0.0/"),
            format!("{path}?token=private"),
            format!("{path}#fragment"),
        ] {
            let bad_url = Url::parse(&bad).unwrap();
            assert!(validate_source(&endpoint, &bad_url, version).is_err());
        }
        for bad in [
            format!("{path}?secret=opaque"),
            path.replace("https://", "https://user@"),
            path.replace("github.com", "github.com:8443"),
        ] {
            assert_eq!(
                mirror_urls(
                    &Url::parse(&bad).unwrap(),
                    "https://primary.invalid",
                    "https://backup.invalid"
                ),
                [None, None]
            );
        }
    }

    #[test]
    fn redirects_cannot_leave_the_origin_or_github_asset_cdn() {
        let origin =
            Url::parse("https://github.com/owner/repo/releases/download/v1/package").unwrap();
        let cdn =
            Url::parse("https://release-assets.githubusercontent.com/asset?temporary").unwrap();
        let mirror = Url::parse("https://mirror.invalid/package").unwrap();
        assert!(redirect_allowed(&origin, &cdn));
        assert!(redirect_allowed(&mirror, &mirror.join("/asset").unwrap()));
        assert!(!redirect_allowed(&mirror, &cdn));
        assert!(!redirect_allowed(&origin, &mirror));
        assert!(!redirect_allowed(
            &origin,
            &Url::parse("http://github.com/asset").unwrap()
        ));
        assert!(!redirect_allowed(
            &origin,
            &Url::parse("https://user@github.com/asset").unwrap()
        ));
    }

    #[test]
    fn exclusive_checks_and_application_exit_block_an_install() {
        let state = Updates::default();
        {
            let _guard = state.reserve().unwrap();
            assert!(state.reserve().is_err());
            let _cancelled = state.begin_download("active".into()).unwrap();
            assert!(state.cancel(None));
            assert_eq!(state.commit_download(), Err(UPDATE_CANCELLED));
        }
        assert!(matches!(
            state.begin_download("late".into()),
            Err(UPDATE_CANCELLED)
        ));
    }

    #[test]
    fn mirror_only_accepts_public_github_release_assets() {
        let primary = "https://primary.invalid/prefix/";
        let backup = "https://backup.invalid/";
        let file = package::filename("1.10.0").unwrap();
        let path = format!("https://github.com/owner/repo/releases/download/v1.10.0/{file}");
        let original = Url::parse(&path).unwrap();
        let first = Some(Url::parse(&format!("{primary}{path}")).unwrap());
        assert_eq!(
            mirror_urls(&original, primary, backup),
            [
                first.clone(),
                Some(Url::parse(&format!("{backup}{path}")).unwrap())
            ]
        );
        for bad in [
            path.replace("github.com", "github.com.example"),
            path.replace("https://", "http://"),
            path.replace("v1.10.0", "v1.10.0-rc1"),
            path.replace("owner/repo", "owner/repo/extra"),
            path.replace("SuperTravel", "OtherApp"),
            format!("{path}#private"),
            "https://github.com/login".into(),
        ] {
            assert_eq!(
                mirror_urls(&Url::parse(&bad).unwrap(), primary, backup),
                [None, None]
            );
        }
        for bad in [
            "",
            "http://insecure.invalid/",
            "https:/backup.invalid",
            "https:///backup.invalid",
            "not-a-url",
            "https://user:secret@private.invalid/",
            "https://private.invalid/?token=secret",
            "https://private.invalid/#secret",
            "https://github.com/",
            "https://mirror.invalid/invalid path",
        ] {
            assert_eq!(mirror_urls(&original, bad, backup), [None, None]);
            assert_eq!(mirror_urls(&original, primary, bad), [first.clone(), None]);
        }
        assert_eq!(
            mirror_urls(&original, primary, "https://PRIMARY.invalid:443/prefix//"),
            [first, None]
        );
    }
}
