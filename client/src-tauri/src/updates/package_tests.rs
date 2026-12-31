use super::*;
use tauri_plugin_updater::UpdaterExt;

#[cfg(all(windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}

// Inert file headers only, signed with a throwaway Tauri CLI test key using
// --app-version 1.10.0. No test installer is ever launched.
const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFCMjVDOEM1QzlBQTM1NkYKUldSdk5hckp4Y2dscTJhUEpNZGtSaDhTWElHWkUxVFQ0TTlPRENtdGRRTDNlZHVJMzdyc1NZa2kK";
#[cfg(windows)]
const FIXTURE: (&str, &str) = ("TVp1cGRhdGUtdGVzdA==", "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdk5hckp4Y2dscTNjR0lYOTVVRWV2S1Y5ZlJPMkg1OGpOSEtBaGFqdGdBbGlwQWVtYzR0VzhMeVlUQzREWllzc1A0YUY1ZjlGUlNCSUs1UUZHdkhSU2VISTRPWXFScGdNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjgxMzQyCWZpbGU6U3VwZXJUcmF2ZWxfMS4xMC4wX3g2NC1zZXR1cC5leGUJdmVyc2lvbjoxLjEwLjAKTkZzUVZOenlkbUhqL0VZNnJneGdFVHpHVUs0MWxRcExnWjcyVW5MdE8vbEw5allxMHJOaHFhc2lFc1h6M0M0bldOK1BZSXFjb0JxT2Z0bFpPbWIzQUE9PQo=");
#[cfg(target_os = "linux")]
const FIXTURE: (&str, &str) = ("f0VMRgIBAAAAAAAAAAAAAAAAPgA=", "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdk5hckp4Y2dscS9CR0U1ZnJ3cDZkcjFrNkt2SmlpbVV6Yk1uT3NRSDVrVk9nNm94WVFiNnVPUlZ5a0VLQXJwcDdoWDUwd3NTRngrQ2JncWhidFdjRmo1VXp6d0tDRXdRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjgxMzQyCWZpbGU6U3VwZXJUcmF2ZWxfMS4xMC4wX2FtZDY0LkFwcEltYWdlCXZlcnNpb246MS4xMC4wCjdZMjZJTmk3K0dtZVpMamRweXR4UmdNRjlWZGo5a2R5QlFOMzc1TmlaSURseUpteWRGb3NLR0tCaTJBYStncWxtSVBjakVTb2ROVlpHbnFObE93S0RRPT0K");
const MAC_INTEL: (&str, &str) = ("H4sIAP2yNWsC/+3TsQ3CMBCF4aNiDRaAOMgiA1AjirCASVwFOVbssCaTsAAFwkmFaIAmTf6veae74qpX9t52p85c7WVjvM/2rYvWxZAdTHUsszCc43he1zY0sfXyN5XstB4z+Uyl8rd52OeFLrSslEygD9F06b3M0+1xfy5FFoJZKn/v/9lUjXX1NP3Pt/Sf/gMAAAAAAAAAAAAAAOCbF8O6cWAAKAAA", "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdk5hckp4Y2dscXdFWnNUdXoycjdOTlI1cnFJTjUxc0tJVE5qbFpxNlcxeVYwdzRkV1lDNFVwZGF5Q1Z5UGdoWFQwRXNTSEN5N2JYRHV1KzZ0eFJTQWg2YTJtQWU2ZWdnPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjgxMzQzCWZpbGU6U3VwZXJUcmF2ZWwuYXBwLnRhci5negl2ZXJzaW9uOjEuMTAuMApiMXJnZkFPc2RycnRhaGVIa2VoejdtNG92dHV4dG9MWnB6V1ZuOGJQcTFMWHNoZ3p2WTEzRFh1SW92MWwwOXd2b1lJdTJiS3V0UlVvR0xzWlAxaVFEZz09Cg==");
const MAC_ARM: (&str, &str) = ("H4sIAP2yNWsC/+3TsQ3CMBCF4aNnCBaAOMgiA1AjirCASVwFOVbssCaTsAAFwkmFaIAmTf6veae74qpX9t52p85c7WVjvM/2rYvWxZAdTHUsszCc43he1zY0sfXyN5XstB4z+Uyl8rd52OeFLrSslEygD9F06b3M0+1xfy5FFoJZKn/v/9lUjXX1NP3Pt/Sf/gMAAAAAAAAAAAAAAOCbF3NFklEAKAAA", "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdk5hckp4Y2dscThTci9wemhML3g2dThFWitCcmpmbmxNTGRabTlhWnhvd3B2cG1hVWIxeEpQczBEODdGRERXWHFjeXdTd3JNZW9VcXRGNW5ybDhMS0krTGZFaXNXRnc0PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjgxMzQzCWZpbGU6U3VwZXJUcmF2ZWwuYXBwLnRhci5negl2ZXJzaW9uOjEuMTAuMApQcXEvRHNscDZqb3VZMUt6MzJ4cVRGZHpvYk01QkI4M0ptcDlTRWtFNVdOTkhCMHkzVUxLVEQ0M0dxVTBxTkcwaFByMnZLK3lvbGhHcXBIdDVickVCdz09Cg==");
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
const FIXTURE: (&str, &str) = MAC_INTEL;
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const FIXTURE: (&str, &str) = MAC_ARM;

fn test_updater(current: &str) -> Updater {
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.package_info_mut().version = current.parse().unwrap();
    context.config_mut().plugins.0.insert(
        "updater".into(),
        serde_json::json!({
            "pubkey": KEY, "endpoints": ["https://example.invalid/latest.json"],
            "requireSignedVersion": true, "allowDowngrades": false
        }),
    );
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap();
    app.updater_builder()
        .target(target().unwrap().0)
        .configure_client(|_| panic!("offline restoration must never contact a server"))
        .build()
        .unwrap()
}

fn fixture() -> Vec<u8> {
    STANDARD.decode(FIXTURE.0).unwrap()
}

fn directory() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("supertravel-test-{}", Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    dir
}

#[test]
fn signed_local_file_can_be_staged_and_rechecked_after_a_restart() {
    let dir = directory();
    let input = dir.join(filename("1.10.0").unwrap());
    let staged = dir.join("staged.bin");
    let updater = test_updater("1.9.0");
    fs::write(&input, fixture()).unwrap();
    assert!(matches!(
        Package::import(&updater, &input),
        Err("UPDATE_SIGNATURE_MISSING")
    ));
    fs::write(
        dir.join(format!("{}.sig", filename("1.10.0").unwrap())),
        format!("{}\r\n", FIXTURE.1),
    )
    .unwrap();
    let package = Package::import(&updater, &input).unwrap();
    let state = super::super::Updates::default();
    assert!(!state.matches_prepared(&package, "1.10.0"));
    assert!(state.prepared(&package).unwrap().prepared);
    package.save(&staged).unwrap();
    drop(package);
    let restored = Package::load(&test_updater("1.9.0"), &staged)
        .unwrap()
        .unwrap();
    assert!(state.matches_prepared(&restored, "1.10.0"));
    assert!(!state.matches_prepared(&restored, "1.10.1"));
    assert_eq!(restored.update.version, "1.10.0");
    assert_eq!(restored.bytes, fixture());
    assert!(matches!(
        Package::load(&test_updater("1.10.0"), &staged),
        Err(VERSION)
    ));

    // A previously verified path must not make replacement bytes trusted.
    let mut broken = fs::read(&staged).unwrap();
    *broken.last_mut().unwrap() ^= 1;
    fs::write(&staged, broken).unwrap();
    assert!(matches!(Package::load(&updater, &staged), Err(INVALID)));
    discard(&staged).unwrap();
    assert!(Package::load(&updater, &staged).unwrap().is_none());
    assert_eq!(fs::read(&input).unwrap(), fixture());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_renamed_or_outdated_file_cannot_be_installed() {
    let updater = test_updater("1.9.0");
    let name = filename("1.10.0").unwrap();
    assert!(matches!(
        Package::restore(&updater, &filename("2.0.0").unwrap(), FIXTURE.1, fixture()),
        Err(INVALID)
    ));
    assert!(matches!(
        Package::restore(
            &updater,
            &name.replace("SuperTravel", "Other"),
            FIXTURE.1,
            fixture()
        ),
        Err(WRONG)
    ));
    assert!(matches!(
        Package::restore(&updater, &name, "invalid", fixture()),
        Err(INVALID)
    ));
    assert!(matches!(
        Package::restore(&test_updater("2.0.0"), &name, FIXTURE.1, fixture()),
        Err(VERSION)
    ));
    for version in [
        "1.2",
        "2.0.0-rc1",
        "1.01.0",
        "2.0.0+test",
        "v1.2.3",
        "1.2.3.4",
    ] {
        assert_eq!(filename(version), Err(VERSION));
    }
    assert!(parse_name("SuperTravel_1.10.0_any.bin").is_err());
    // Valid signature under the very same public key but for another app.
    let other = ("TVp1cGRhdGUtdGVzdA==", "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSdk5hckp4Y2dscXlPS3l2aTJhS2tHejBJOWNRWGRhMlNvOCtyd3BkTS9BZHd2RWlib3JIaU5zNFl5UzZpaXlCTEVWVFBtRFFrTEpUbFZVTTRpTjJkcU1tQlV5VEZXNHc4PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NjgxMzQzCWZpbGU6T3RoZXJBcHBfMS4xMC4wX3g2NC1zZXR1cC5leGUJdmVyc2lvbjoxLjEwLjAKazlobDhBcnU0TVNOUm16UGNKdldvdC9ERkpsdnB1TWNPWTdwak9IaWJNcGR1alRwSnpZSC9ERnVqZFBoN2RxMlBIdFcwZ2FUK1dManVpL1BWMHozQVE9PQo=");
    assert!(matches!(
        Package::restore(&updater, &name, other.1, STANDARD.decode(other.0).unwrap()),
        Err(WRONG)
    ));
}

#[test]
fn mac_bundles_share_a_signed_name_but_not_a_cpu() {
    let (current, other) = if cfg!(target_arch = "aarch64") {
        (MAC_ARM, MAC_INTEL)
    } else {
        (MAC_INTEL, MAC_ARM)
    };
    let mut bytes = STANDARD.decode(current.0).unwrap();
    assert!(check_mac_architecture(&bytes).is_ok());
    assert!(check_mac_architecture(&STANDARD.decode(other.0).unwrap()).is_err());
    bytes.truncate(30);
    assert!(check_mac_architecture(&bytes).is_err());
}

#[test]
fn failed_write_keeps_previous_package_and_cleans_partial_bytes() {
    let dir = directory();
    let path = dir.join("cache");
    fs::write(&path, b"original").unwrap();
    let result = atomic_write(&path, |file| {
        file.write_all(b"incomplete")?;
        Err(io::ErrorKind::StorageFull.into())
    });
    assert!(result.is_err());
    assert_eq!(fs::read(&path).unwrap(), b"original");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert!(read_limited(&path, 7).is_err());
    assert_eq!(read_limited(&path, 8).unwrap(), b"original");
    atomic_write(&path, |file| file.write_all(b"complete")).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"complete");
    fs::remove_dir_all(dir).unwrap();
}
