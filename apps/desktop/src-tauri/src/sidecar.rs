//! U-20: the bundled `bokybot-node` as a Tauri sidecar (PLAN §4 "bundled in the desktop app";
//! threat-model §2, "the desktop app is two principals").
//!
//! Rules this module keeps (N-05, INV-24, S-03, SEC-30):
//! - The node's identity lives under `BOKY_NODE_HOME` inside the app's own data dir, so the
//!   app owns what an uninstall removes and never tramples the user's `~/.config`.
//! - No secret ever goes in argv: the setup token travels only in the environment. Command
//!   lines are visible to every user of the machine (S-03, `cli.ts`).
//! - stdout is the only channel `login` offers (N-05), so it is handed to the Hub page as
//!   text (`node_output_script`); the page parses the join prompt
//!   (`apps/desktop/src/join-output.ts`) and approves it from the session it already holds.
//! - A crash restarts with bounded backoff; quitting stops the child.

use std::path::Path;
use std::time::Duration;
use tauri::Url;

/// Keep in step with `apps/desktop/src/node-output.ts`.
pub const NODE_OUTPUT_EVENT: &str = "bokybot:node-output";
pub const NODE_OUTPUT_GLOBAL: &str = "__BOKY_NODE_OUTPUT__";

/// The cap on the login output kept for the page, matching `parseJoinPrompt`'s (INV-23).
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024;

/// The Hub's origin from what the user typed or `settings.json` holds, or `None`. HTTPS, or
/// plain HTTP only to this machine (defaults are localhost-only); no credentials in the URL.
/// Only the origin is kept: it is what the window loads and what page origins are checked
/// against before the node's output is handed over.
pub fn parse_hub(text: &str) -> Option<Url> {
    let url = Url::parse(text.trim()).ok()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let allowed = match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => local,
        _ => false,
    };
    if !allowed || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    Url::parse(&url.origin().ascii_serialization()).ok()
}

/// The app's own origins, in the form this platform serves the bundled page from: the `tauri`
/// protocol, or the `tauri.localhost` host on Windows and Android (Tauri's own
/// `protocol::origin`). Only a page on one of these is the app's own page — the other
/// platform's form is somebody else's page here, and so is a dev server: the app configures
/// no `devUrl`, so Tauri serves the bundled page over the app protocol in a dev build too.
/// The `https` form of the Windows and Android origin is not among them: the app does not ask
/// for it (`useHttpsScheme` is off), and a local server on port 443 could pose as the app.
#[cfg(not(any(windows, target_os = "android")))]
const APP_ORIGINS: [(&str, &str); 1] = [("tauri", "localhost")];
#[cfg(any(windows, target_os = "android"))]
const APP_ORIGINS: [(&str, &str); 1] = [("http", "tauri.localhost")];

/// Whether this URL is the app's own page, and so may call the app's commands.
///
/// The window loads the Hub's page, which is remote content. The capability file is the
/// first control (it names no remote URL, so the Hub's page reaches no IPC at all); this is
/// the second one, so that a capability which ever named a remote URL still could not move
/// the app to another Hub (SEC-30, T3.06).
pub fn is_app_page(url: &Url) -> bool {
    APP_ORIGINS.iter().any(|(scheme, host)| {
        // The host must be the whole host and the port the scheme's own: a look-alike
        // (`tauri.localhost.evil.example`) and another port are another origin.
        url.scheme() == *scheme && url.host_str() == Some(*host) && url.port().is_none()
    })
}

/// The URL of the bundled setup page, in the form this platform serves it.
#[cfg(not(any(windows, target_os = "android")))]
pub fn app_setup_url() -> Url {
    Url::parse("tauri://localhost/index.html").expect("valid app setup URL")
}

/// The URL of the bundled setup page, in the form this platform serves it.
#[cfg(any(windows, target_os = "android"))]
pub fn app_setup_url() -> Url {
    Url::parse("http://tauri.localhost/index.html").expect("valid app setup URL")
}

/// The URL of the local startup splash view while the bundled Local Hub warms up.
#[cfg(not(any(windows, target_os = "android")))]
pub fn app_boot_local_url() -> Url {
    Url::parse("tauri://localhost/index.html?boot=local").expect("valid app boot URL")
}

/// The URL of the local startup splash view while the bundled Local Hub warms up.
#[cfg(any(windows, target_os = "android"))]
pub fn app_boot_local_url() -> Url {
    Url::parse("http://tauri.localhost/index.html?boot=local").expect("valid app boot URL")
}

/// The URL of the local diagnostics & log viewer when the bundled Local Hub hits an error.
#[cfg(not(any(windows, target_os = "android")))]
pub fn app_diagnostics_url() -> Url {
    Url::parse("tauri://localhost/index.html?view=diagnostics").expect("valid app diagnostics URL")
}

/// The URL of the local diagnostics & log viewer when the bundled Local Hub hits an error.
#[cfg(any(windows, target_os = "android"))]
pub fn app_diagnostics_url() -> Url {
    Url::parse("http://tauri.localhost/index.html?view=diagnostics")
        .expect("valid app diagnostics URL")
}

/// The URL of the bundled action-confirmation page, in the form this platform serves it.
#[cfg(not(any(windows, target_os = "android")))]
pub fn app_confirm_url() -> Url {
    Url::parse("tauri://localhost/confirm.html").expect("valid app confirm URL")
}

/// The URL of the bundled action-confirmation page, in the form this platform serves it.
#[cfg(any(windows, target_os = "android"))]
pub fn app_confirm_url() -> Url {
    Url::parse("http://tauri.localhost/confirm.html").expect("valid app confirm URL")
}

/// Canonical ASCII origin serialization (e.g. `https://hub.example` or `http://127.0.0.1:8080`).
pub fn canonical_origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// Appends a chunk of the node's login output, keeping only the last `MAX_OUTPUT_BYTES`.
pub fn append_output(buffer: &mut String, chunk: &str) {
    buffer.push_str(chunk);
    if buffer.len() > MAX_OUTPUT_BYTES {
        let mut cut = buffer.len() - MAX_OUTPUT_BYTES;
        while !buffer.is_char_boundary(cut) {
            cut += 1;
        }
        buffer.drain(..cut);
    }
}

/// The script that hands the login output to the Hub page: stored for a page that subscribes
/// later, and dispatched for one already listening. The text goes in as a JSON string literal,
/// so nothing in it can break out into code, and the HTML-sensitive characters are escaped
/// (see `html_safe_literal`) so the same literal stays safe if it is ever inlined into a page
/// rather than `eval`'d (rvapi #137).
pub fn node_output_script(text: &str) -> String {
    let literal = html_safe_literal(text);
    format!(
        "window.{NODE_OUTPUT_GLOBAL}={literal};\
         window.dispatchEvent(new CustomEvent({event},{{detail:{literal}}}));",
        event = serde_json::to_string(NODE_OUTPUT_EVENT).unwrap_or_default(),
    )
}

/// A JSON string literal with the HTML-sensitive characters escaped. `serde_json` leaves
/// `<`, `>`, `&`, U+2028 and U+2029 raw (they only matter in HTML or inline JS), so a node
/// output containing `</script>` or line/paragraph separators would break out if this literal
/// were ever inlined into a page instead of `eval`'d. `\u003c` and its siblings decode back to
/// the original characters in both a JS eval and `JSON.parse`, so the delivery is unchanged
/// (rvapi #137).
pub(crate) fn html_safe_literal(text: &str) -> String {
    serde_json::to_string(text)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Bounded exponential backoff for a crashing node: 0.5s, 1s, 2s, … capped at 30s.
#[allow(dead_code)]
pub fn backoff(attempt: u32) -> Duration {
    let ms = 500u64.saturating_mul(1u64 << attempt.min(6));
    Duration::from_millis(ms.min(30_000))
}

/// The argv that joins the Hub by sign-in when there is no identity yet. No secret here: the
/// flow prints a code the signed-in webview approves.
#[allow(dead_code)]
pub fn login_args(hub: &str) -> Vec<String> {
    vec!["login".to_string(), "--hub".to_string(), hub.to_string()]
}

/// The argv that joins the Hub in `--json` mode for desktop node installation. No secret here:
/// stdout emits a structured `{"event":"prompt",...}` line for the signed-in webview to approve.
pub fn login_json_args(hub: &str, name: &str) -> Vec<String> {
    vec![
        "login".to_string(),
        "--hub".to_string(),
        hub.to_string(),
        "--name".to_string(),
        name.to_string(),
        "--json".to_string(),
    ]
}

/// Argv for launching the bundled `bokybot-runtime` in `node` daemon mode against a Local Hub.
pub fn runtime_node_args(hub: &str) -> Vec<String> {
    vec![
        "--boky-mode=node".to_string(),
        "--hub".to_string(),
        hub.to_string(),
    ]
}

/// Argv for silent loopback-only Local Hub bootstrap enrollment (`--local-bootstrap --json`).
/// The one-time bootstrap secret NEVER goes in argv — only in process env (`BOKY_LOCAL_NODE_BOOTSTRAP_SECRET`).
pub fn runtime_local_bootstrap_args(hub: &str, name: &str) -> Vec<String> {
    vec![
        "--boky-mode=node".to_string(),
        "login".to_string(),
        "--hub".to_string(),
        hub.to_string(),
        "--name".to_string(),
        name.to_string(),
        "--local-bootstrap".to_string(),
        "--json".to_string(),
    ]
}

/// The Hub a device identity belongs to, as the identity file says it, or `None` when the
/// file doesn't say. Pure: the caller reads the file (the app's own node home).
///
/// The node's own rule is that a joined device stays with its Hub: it refuses to follow a
/// different `--hub` (`packages/node/src/cli.ts`). The app reads the identity to see when
/// the Hub it is configured for is not the one the device joined, and joins again then.
pub fn hub_from_identity(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    value.get("hub")?.as_str().map(str::to_string)
}

/// The device ID a device identity records (`certificate.deviceId`, or fallback `deviceId`),
/// validated to be non-empty, <= 128 characters, and free of control characters.
pub fn device_id_from_identity(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let raw = value
        .get("certificate")
        .and_then(|cert| cert.get("deviceId"))
        .or_else(|| value.get("deviceId"))?
        .as_str()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(trimmed.to_string())
}

/// The environment for every node child. `BOKY_NODE_HOME` always; a setup token, if one was
/// configured, only here — never in argv (S-03).
pub fn node_env(home: &Path, token: Option<&str>) -> Vec<(String, String)> {
    let mut env = vec![(
        "BOKY_NODE_HOME".to_string(),
        home.display().to_string(),
    )];
    if let Some(value) = token {
        env.push(("BOKY_NODE_TOKEN".to_string(), value.to_string()));
    }
    env
}

/// Environment for the desktop-supervised Local Node sidecar.
/// Passing `BOKY_HUB_DATA_DIR=<app_data_dir>` ensures `packages/node`'s `protectedPathsFor`
/// blocks all node file/shell/MCP tools from reading `local-hub.key`, `hub-data/bokybot.db`,
/// and every `nodes/*/device.json` simultaneously (INV-08, INV-24, T4.13).
pub fn local_node_env(
    home: &Path,
    local_data_dir: &Path,
    roaming_app_data_dir: Option<&Path>,
    parent_watchdog: bool,
) -> Vec<(String, String)> {
    let mut env = node_env(home, None);
    env.push((
        "BOKY_HUB_DATA_DIR".to_string(),
        local_data_dir.display().to_string(),
    ));
    if let Some(roaming) = roaming_app_data_dir {
        if roaming != local_data_dir {
            env.push(("BOKY_DATA_DIR".to_string(), roaming.display().to_string()));
        }
    }
    if parent_watchdog {
        env.push(("BOKY_PARENT_WATCHDOG".to_string(), "stdin".to_string()));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn backoff_grows_then_saturates_at_thirty_seconds() {
        assert_eq!(backoff(0), Duration::from_millis(500));
        assert_eq!(backoff(1), Duration::from_millis(1000));
        assert_eq!(backoff(3), Duration::from_millis(4000));
        assert_eq!(backoff(6), Duration::from_millis(30_000));
        assert_eq!(backoff(99), Duration::from_millis(30_000));
    }

    #[test]
    fn the_setup_token_never_appears_in_argv() {
        let args = login_args("https://hub.example");
        assert_eq!(args, vec!["login", "--hub", "https://hub.example"]);
        assert!(!args.iter().any(|a| a.contains("TOKEN")));
    }

    #[test]
    fn a_hub_is_https_or_local_http_and_is_reduced_to_its_origin() {
        let hub = parse_hub(" https://boky.example.com/some/path?x=1#y ").unwrap();
        assert_eq!(hub.as_str(), "https://boky.example.com/");
        assert!(parse_hub("http://127.0.0.1:8080").is_some());
        assert!(parse_hub("http://localhost:8080/").is_some());
        assert!(parse_hub("http://boky.example.com").is_none());
        assert!(parse_hub("https://user:pw@boky.example.com").is_none());
        assert!(parse_hub("file:///etc/passwd").is_none());
        assert!(parse_hub("javascript:alert(1)").is_none());
        assert!(parse_hub("not a url").is_none());
    }

    #[test]
    fn only_the_apps_own_page_may_call_the_app() {
        // The app's own page, in the form this platform serves it.
        if cfg!(any(windows, target_os = "android")) {
            assert!(is_app_page(&Url::parse("http://tauri.localhost/index.html").unwrap()));
        } else {
            assert!(is_app_page(&Url::parse("tauri://localhost/index.html").unwrap()));
        }
    }

    #[test]
    fn app_setup_url_is_the_apps_own_page() {
        assert!(is_app_page(&app_setup_url()));
    }

    #[test]
    fn the_hubs_page_is_not_the_apps_own_page() {
        // The window loads the Hub's page: remote content, and no IPC.
        assert!(!is_app_page(&Url::parse("https://hub.example.com/").unwrap()));
        assert!(!is_app_page(&Url::parse("https://hub.example.com/app").unwrap()));
        assert!(!is_app_page(&Url::parse("http://127.0.0.1:8080/").unwrap()));
    }

    #[test]
    fn a_look_alike_host_is_not_the_apps_own_page() {
        // The app's host must be the whole host: a name that starts with it is another host.
        assert!(!is_app_page(&Url::parse("https://tauri.localhost.evil.example/").unwrap()));
        assert!(!is_app_page(&Url::parse("https://localhost/").unwrap()));
        // Another port on the app's host is another origin.
        assert!(!is_app_page(&Url::parse("http://tauri.localhost:8080/").unwrap()));
        assert!(!is_app_page(&Url::parse("tauri://localhost:8080/").unwrap()));
        // And a page that is not a web page at all.
        assert!(!is_app_page(&Url::parse("file:///etc/passwd").unwrap()));
        assert!(!is_app_page(&Url::parse("javascript:alert(1)").unwrap()));
    }

    #[test]
    fn the_other_platforms_own_page_is_not_our_own_page() {
        // The app's page is the one this platform serves it from; the other platform's form
        // is somebody else's page here — and so is the `https` form of the Windows and
        // Android origin, which the app does not use.
        if cfg!(any(windows, target_os = "android")) {
            assert!(!is_app_page(&Url::parse("tauri://localhost/").unwrap()));
            assert!(!is_app_page(&Url::parse("https://tauri.localhost/").unwrap()));
        } else {
            assert!(!is_app_page(&Url::parse("http://tauri.localhost/").unwrap()));
            assert!(!is_app_page(&Url::parse("https://tauri.localhost/").unwrap()));
        }
    }

    #[test]
    fn the_output_buffer_keeps_only_the_tail() {
        let mut buffer = String::new();
        append_output(&mut buffer, &"x".repeat(MAX_OUTPUT_BYTES));
        append_output(&mut buffer, "é-tail");
        assert!(buffer.len() <= MAX_OUTPUT_BYTES);
        assert!(buffer.ends_with("é-tail"));
    }

    #[test]
    fn output_is_a_string_literal_in_the_script_never_code() {
        let script = node_output_script("\"};alert(1);//\n</script>");
        assert!(script
            .starts_with("window.__BOKY_NODE_OUTPUT__=\"\\\"};alert(1);//\\n\\u003c/script\\u003e\";"));
        assert!(script.contains("new CustomEvent(\"bokybot:node-output\""));
        // The HTML-sensitive characters never survive raw, so this literal stays safe even if
        // it is ever inlined into a `<script>` rather than `eval`'d (rvapi #137).
        assert!(!script.contains("</script>"));
    }

    #[test]
    fn the_escaped_literal_decodes_back_to_the_original_text() {
        // The escaping must not change what the page receives: `\u003c` is `<` in both a JS
        // string literal and JSON.
        let text = "a<b>&c</script>";
        assert_eq!(html_safe_literal(text), "\"a\\u003cb\\u003e\\u0026c\\u003c/script\\u003e\"");
    }

    #[test]
    fn a_token_is_only_ever_an_environment_value() {
        let home = PathBuf::from("/tmp/bokybot-node");
        let env = node_env(&home, Some("tok-secret"));
        assert!(env.contains(&("BOKY_NODE_HOME".into(), home.display().to_string())));
        assert!(env.contains(&("BOKY_NODE_TOKEN".into(), "tok-secret".into())));
        let without = node_env(&home, None);
        assert!(!without.iter().any(|(k, _)| k == "BOKY_NODE_TOKEN"));
    }

    #[test]
    fn the_identity_says_which_hub_the_device_joined() {
        assert_eq!(
            hub_from_identity(r#"{"v":0,"hub":"https://boky.example/"}"#).as_deref(),
            Some("https://boky.example/")
        );
        // A file we cannot read says nothing: the app then keeps the device where it is.
        assert_eq!(hub_from_identity("not json"), None);
        assert_eq!(hub_from_identity(r#"{"v":0}"#), None);
        assert_eq!(hub_from_identity(r#"{"hub":7}"#), None);
    }

    #[test]
    fn html_safe_literal_escapes_line_and_paragraph_separators() {
        let text = "a\u{2028}b\u{2029}c</script>";
        let escaped = html_safe_literal(text);
        assert_eq!(
            escaped,
            "\"a\\u2028b\\u2029c\\u003c/script\\u003e\""
        );
        let decoded: String = serde_json::from_str(&escaped).unwrap();
        assert_eq!(decoded, text);
    }

    #[test]
    fn canonical_origin_strips_paths_queries_and_trailing_slash() {
        let url = Url::parse("https://Hub.Example.com:8443/some/path?a=1#frag").unwrap();
        assert_eq!(canonical_origin(&url), "https://hub.example.com:8443");
        let root = Url::parse("https://hub.example.com/").unwrap();
        assert_eq!(canonical_origin(&root), "https://hub.example.com");
    }

    #[test]
    fn login_json_args_passes_hub_name_and_json_flag_without_secrets() {
        let args = login_json_args("https://hub.example", "Work Laptop");
        assert_eq!(
            args,
            vec![
                "login",
                "--hub",
                "https://hub.example",
                "--name",
                "Work Laptop",
                "--json"
            ]
        );
        assert!(!args.iter().any(|a| a.contains("TOKEN")));
    }

    #[test]
    fn runtime_local_bootstrap_args_enables_silent_loopback_enrollment_without_secrets() {
        let args = runtime_local_bootstrap_args("http://127.0.0.1:18080", "My Desktop");
        assert_eq!(
            args,
            vec![
                "--boky-mode=node",
                "login",
                "--hub",
                "http://127.0.0.1:18080",
                "--name",
                "My Desktop",
                "--local-bootstrap",
                "--json"
            ]
        );
        assert!(!args.iter().any(|a| a.contains("SECRET") || a.contains("TOKEN")));
    }

    #[test]
    fn device_id_from_identity_reads_certificate_or_fallback_and_validates() {
        assert_eq!(
            device_id_from_identity(
                r#"{"v":0,"certificate":{"deviceId":"dev_abc123"}}"#
            )
            .as_deref(),
            Some("dev_abc123")
        );
        assert_eq!(
            device_id_from_identity(r#"{"deviceId":"dev_fallback"}"#).as_deref(),
            Some("dev_fallback")
        );
        assert_eq!(
            device_id_from_identity(r#"{"certificate":{"deviceId":""}}"#),
            None
        );
        assert_eq!(
            device_id_from_identity(&format!(
                r#"{{"certificate":{{"deviceId":"{}"}}}}"#,
                "a".repeat(129)
            )),
            None
        );
        assert_eq!(
            device_id_from_identity(r#"{"certificate":{"deviceId":"dev_\nid"}}"#),
            None
        );
        assert_eq!(device_id_from_identity("not json"), None);
    }

    #[test]
    fn app_confirm_url_is_the_apps_own_page() {
        assert!(is_app_page(&app_confirm_url()));
        assert!(app_confirm_url().as_str().ends_with("/confirm.html"));
    }
}
