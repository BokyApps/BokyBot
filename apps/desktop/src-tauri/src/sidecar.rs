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

use std::path::PathBuf;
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
/// `<`, `>` and `&` raw (they only matter in an HTML context), so a node output containing
/// `</script>` would close a tag if this literal were ever inlined into a page instead of
/// `eval`'d. `\u003c` and its siblings decode back to the original characters in both a JS
/// eval and `JSON.parse`, so the delivery is unchanged (rvapi #137).
fn html_safe_literal(text: &str) -> String {
    serde_json::to_string(text)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

/// Bounded exponential backoff for a crashing node: 0.5s, 1s, 2s, … capped at 30s.
pub fn backoff(attempt: u32) -> Duration {
    let ms = 500u64.saturating_mul(1u64 << attempt.min(6));
    Duration::from_millis(ms.min(30_000))
}

/// The argv that joins the Hub by sign-in when there is no identity yet. No secret here: the
/// flow prints a code the signed-in webview approves.
pub fn login_args(hub: &str) -> Vec<String> {
    vec!["login".to_string(), "--hub".to_string(), hub.to_string()]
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

/// The environment for every node child. `BOKY_NODE_HOME` always; a setup token, if one was
/// configured, only here — never in argv (S-03).
pub fn node_env(home: &PathBuf, token: Option<&str>) -> Vec<(String, String)> {
    let mut env = vec![(
        "BOKY_NODE_HOME".to_string(),
        home.display().to_string(),
    )];
    if let Some(value) = token {
        env.push(("BOKY_NODE_TOKEN".to_string(), value.to_string()));
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
