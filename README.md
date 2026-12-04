# electron-rs

Build and control an Electron distribution from Rust, without Tauri.

- Acquire official Electron releases with SHA-256 verification and a shared cache
- Stage a private distribution with bundled `main.cjs` and `preload.cjs`
- Drive it with typed JSON-RPC, events, Node commands, and main-thread scripts

## Install

Git-only; pin a revision or tag for release builds.

```toml
[dependencies]
electron-rs = { git = "https://github.com/hairyf/electron-rs.git" }
tokio = { version = "1", features = ["rt", "time", "macros"] }

[build-dependencies]
electron-rs = { git = "https://github.com/hairyf/electron-rs.git" }
```

## Build

Prepare Electron in the consuming crate's `build.rs`:

```rust
use electron_rs::{ElectronBuilder, Error, DEFAULT_VERSION};

fn main() -> Result<(), Error> {
    let prepared = ElectronBuilder::new(DEFAULT_VERSION)
        .app_name("My App")
        .build()?;
    println!("cargo:rustc-env=APP_ELECTRON_BINARY={}", prepared.binary.display());
    Ok(())
}
```

- `DEFAULT_VERSION` is `44.7.0`
- `build()` returns a `PreparedDistribution` with absolute `directory` and `binary` paths — bundle the whole directory
- Building may download the release or reuse a local cache; runtime discovery never downloads or repairs
- Native branding defaults to **off in development** (`PROFILE=debug`) and **on in production** (`PROFILE=release`), using the consuming Cargo build script's profile (outside build scripts it follows `!cfg!(debug_assertions)`)
- `.pe(true)` / `.pe(false)` explicitly overrides that default regardless of setter order; `false` disables executable/bundle renaming and native metadata/PE edits while keeping the stock Electron executable (icon and host-executable inputs are unused)
- **Runtime behavior is unchanged**: `app_name` and `identifier` stay in `electron-rs.json` and continue to drive runtime identity and profile ownership
- A previous branded output is replaced from a compatible stock source/cache rather than renamed back; calling `binary()` with `.pe(false)` on a stale branded output fails until `build()` prepares it again

```rust
let prepared = ElectronBuilder::new(DEFAULT_VERSION)
    .app_name("My App")
    .pe(false) // Always use stock Electron, including release builds.
    .build()?;
```

## Run

```rust
use std::{error::Error, path::Path};
use electron_rs::{electron_binary, Electron, SetTheme, Theme};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let binary = electron_binary!(None::<&Path>)?;
    let electron = Electron::new(binary, 0).await?;
    electron.call(SetTheme { theme: Theme::System }).await?;

    let output = electron.run("console.log(process.versions.node)").await?;
    assert!(output.status.success());
    println!("{}", String::from_utf8_lossy(&output.stdout));

    electron.shutdown();
    Ok(())
}
```

- `electron_binary!(None)` reads the calling crate's compile-time `APP_ELECTRON_BINARY` (normally set by its build script)
- `Some(path)` and `electron_binary(path)` accept an executable, distribution directory, or resource root without downloading or reading the runtime environment
- `Electron::new` launches the bridge; `events()` yields the initial receiver once, `on()` / `subscribe()` cover later events
- Built-in requests live in `electron_rs::rpc::{app, window, webview, protocol, browser}`; implement `RpcRequest` only for custom extensions

## JavaScript and processes

| API | Execution context | Input | Output |
| --- | --- | --- | --- |
| `client.node()` | Separate process, client's binary, `ELECTRON_RUN_AS_NODE=1` | Chain `.args(...)` on command | `tokio::process::Command` |
| `client.run(script)` | Connected main thread, with its app and windows | Async JS function body | Awaitable `Command` → `std::process::Output` |
| `node(binary)` | New process, Electron binary in Node mode | Chain `.args(...)` on command | `tokio::process::Command` |
| `electron(binary)` | New process, normal Electron mode (`ELECTRON_RUN_AS_NODE` cleared) | Chain `.args(...)` on command | `tokio::process::Command` |

### Node mode

`client.node()` returns a preconfigured `tokio::process::Command` (`ELECTRON_RUN_AS_NODE=1`, null stdin, piped stdout/stderr, `kill_on_drop(true)`):

```rust
let output = client.node()
    .args(["-p", "process.versions.node"])
    .spawn()?
    .wait_with_output()
    .await?;
assert!(output.status.success());
```

Live output and explicit cancellation:

```rust
use tokio::io::AsyncReadExt;

let mut child = client.node()
    .args(["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"])
    .spawn()?;
let mut stdout = child.stdout.take().expect("piped stdout");
let mut ready = [0; 5];
stdout.read_exact(&mut ready).await?; // Arrives while the process is still running.
assert_eq!(&ready, b"ready");
child.kill().await?;
```

- Plain Tokio `Command` with no wrapper, RPC, or Worker; requires a Tokio runtime with I/O enabled
- No timeout or buffering is imposed: pair `tokio::time::timeout` with `child.kill().await`, and drain both pipes (or call `wait_with_output()`)
- `electron(binary)` is the normal-mode counterpart (clears `ELECTRON_RUN_AS_NODE`); `ElectronBuilder::node()` and `ElectronBuilder::electron()` wrap them for a prepared distribution

### `client.run(script)`

Run an async JavaScript function body on the existing Electron main thread:

```rust
let output = client.run(r#"
    const { app, BrowserWindow } = require('electron');
    await app.whenReady();
    console.log(app.getName(), BrowserWindow.getAllWindows().length);
    return 1n; // Ignored: use stdout for results.
"#)
.timeout(std::time::Duration::from_secs(10))
.on_output(|chunk| eprintln!("{:?}: {:?}", chunk.stream, chunk.data))
.await?;
assert!(output.status.success());
```

- Receives `signal`, `require`, `process`, `console`, and top-level `await`/`return`; return values are ignored, and `process.exit` ends only the task
- No default deadline; `.timeout(...)`, `.max_output_bytes(...)` (default 16 MiB), and `.on_output(...)` are per call
- Globals stay shared (a trusted Rust-side API, not a sandbox), and cancellation cannot interrupt synchronous JavaScript

### Runtime lifecycle notes

- **Startup handshake**: Electron finishes initialization before queuing the single authenticated `ready` frame; the socket worker connects only after that frame is queued so the 500 ms host authentication deadline does not depend on an extra event-loop turn.
- **Script evaluation**: `webview.eval` waits for the current main document's `dom-ready`, not unrelated subresources. Cross-document navigation rejects pending evaluations from the previous document; same-document navigation preserves them.

## Browser guests

- Set `browserHost: true` on the trusted webview creation config, then call `rpc::browser::Acquire { webview_id, workspace }` and `Release { webview_id, lease }`.
- Each reservation returns a `lease` and a process-local, nonpersistent `partition`. Attach one `<webview partition="..." src="about:blank#LEASE" allowpopups>` per reservation; approved popup URLs arrive as `browser.openRequested { webviewId, lease, url }`.
- Browser guests have no preload or IPC identity, deny permissions/downloads/native popups, and block application-host and privileged-scheme requests.
- Owners must be top-level `WebContentsView` pages (Electron does not register recursive `<webview>` elements inside adopted guests).

## Authenticated web hosts

- **Session setup**: Create a webview with `authenticatedWebHostSession: "<key>"` (`[A-Za-z0-9._-]`) for persistent origin storage (`persist:electron-authenticated-<key>`), or `authenticatedWebHostSession: true` for a private in-memory session.
- **Authentication & binding**: Call `rpc::protocol::AuthenticateHost { url }` (expects a `303` with `Set-Cookie`), then `BindHost { webview_id, host_id }` before navigating to `document_url`. Registration returns only an opaque ID and token-free URLs.
- **Credential isolation**: Cookies are injected per request and response `Set-Cookie` headers are stripped, so credentials are never persisted. HTTP/WS headers are scoped to the bound `webContents` and `backend_origin`. Unrelated guests never inherit the session, and native popups requiring the opener session are rejected.
- **Host-side reuse**: Trusted Rust code may call `rpc::protocol::HostCookieHeader { host_id }` to reuse the credential for backend HTTP/SSE clients; never log or expose it to renderers, and send it only to `backend_origin`.
- **Origin transitions**:
  - `rpc::browser::SetTrustedOrigin { webview_id, origin }` revokes the authenticated binding, closes browser leases, and switches to a new HTTP(S) origin or the webview's original custom-protocol origin.
  - `rpc::browser::SetTrustedOriginAndNavigate { webview_id, origin, url }` keeps the old document authenticated until the exact target main frame commits (closing leases before navigating and rejecting concurrent trust changes, redirects, and same-document transitions).

## Examples

From the repository root (`acquisition` prepares the distribution used by the others):

```bash
cargo run --manifest-path example/Cargo.toml --bin acquisition
cargo run --manifest-path example/Cargo.toml --bin node-command
cargo run --manifest-path example/Cargo.toml --bin rpc
cargo run --manifest-path example/Cargo.toml --bin streaming
```

The `rpc` and `streaming` examples need a desktop; on Linux, run them under Xvfb.

## Development

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run build
pnpm test
```

Additional test suites (require Electron binaries and a desktop/display on Linux):

- `pnpm run test:checks` — parallel Node.js regression checks
- `pnpm run test:browser` — isolated real-Electron browser-guest and authenticated-host regressions
- `pnpm run test:lifecycle` — real-Electron lifecycle and startup-authentication checks
- `pnpm run test:bridge:prepare` & `pnpm run test:bridge` — ignored [real bridge tests](tests/bridge.rs)

Linux supports `app_name` branding only; Windows/macOS branding requires the matching host and post-build signing.

See the [Rust source](src/lib.rs), [bundled bridge](assets/main.cjs), [examples](example/), and [integration tests](tests/). The Tauri adapter lives in [tauri-runtime-electron](https://github.com/hairyf/tauri-runtime-electron).

[MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE-2.0).
