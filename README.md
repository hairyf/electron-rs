# electron-rs

Build and control a private Electron distribution from Rust without Tauri.

- **Verified acquisition**: Download official Electron releases with SHA-256 verification and a shared local cache.
- **Private staging**: Bundle `main.cjs` and `preload.cjs` into a self-contained distribution directory.
- **Runtime control**: Drive Electron via typed JSON-RPC, events, Node mode (`ELECTRON_RUN_AS_NODE=1`), and main-thread scripts.

## Install

Pin a revision or tag in release builds; `tokio` is used for async runtime, timers, and process I/O:

```toml
[dependencies]
electron-rs = { git = "[https://github.com/hairyf/electron-rs.git](https://github.com/hairyf/electron-rs.git)" }
tokio = { version = "1", features = ["rt", "time", "macros"] }

[build-dependencies]
electron-rs = { git = "[https://github.com/hairyf/electron-rs.git](https://github.com/hairyf/electron-rs.git)" }
```

## Build

Prepare the distribution in your crate's `build.rs`:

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

### Build & branding behavior

- **Version & output**: `DEFAULT_VERSION` is `44.7.0`. `build()` returns a `PreparedDistribution` containing `directory` and `binary` paths—package the entire `directory`.
- **Cache vs. runtime**: `build()` may download or reuse a local cache; runtime discovery never downloads or repairs.
- **Mirror**: `.mirror("https://npmmirror.com/mirrors/electron/")` or the `ELECTRON_MIRROR` environment variable replaces the official GitHub release root; the archive and its `SHASUMS256.txt` are fetched from `<mirror>/v<version>/`.
- **Architectures**: the target architecture comes from the Cargo target triple, with `loongarch64` mapped to `loong64`; other CPU names pass through so a custom mirror can serve non-official targets.
- **Native branding default**: Off during `PROFILE=debug` (dev) and on during `PROFILE=release` (prod), matching the build script's `PROFILE` (or `!cfg!(debug_assertions)` outside build scripts).
- **`.pe(bool)` override**: Takes effect regardless of setter order. `.pe(false)` keeps the stock Electron executable (skipping binary/bundle renaming and native metadata/PE edits; icon and host-executable inputs are unused).
- **Identity & stale outputs**: `app_name` and `identifier` remain in `electron-rs.json` for runtime identity and profile ownership regardless of `.pe(...)`. A stale branded output is replaced from a compatible stock source/cache rather than renamed back; calling `binary()` with `.pe(false)` on a stale branded output fails until `build()` re-prepares it.
- **Platform support**: Linux supports `app_name` branding only; Windows/macOS branding requires the matching host and post-build signing.

```rust
let prepared = ElectronBuilder::new(DEFAULT_VERSION)
    .app_name("My App")
    .pe(false) // Always keep stock Electron, including in release builds.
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

- `electron_binary!(None)` reads compile-time `APP_ELECTRON_BINARY` set by `build.rs`.
- `Some(path)` and `electron_binary(path)` accept an executable, distribution directory, or resource root without downloading or reading runtime environment variables.
- `Electron::new` starts the bridge; `events()` returns the initial event receiver once, while `on()` and `subscribe()` subscribe to subsequent events.
- Built-in requests reside in `electron_rs::rpc::{app, window, webview, protocol, browser}`; implement `RpcRequest` only for custom extensions.

## JavaScript and processes

| API | Context | Input | Output |
| --- | --- | --- | --- |
| `client.node()` | Separate process, client's binary, `ELECTRON_RUN_AS_NODE=1` | Chain `.args(...)` on command | `tokio::process::Command` |
| `client.run(script)` | Connected main thread (with app & windows) | Async JS function body | Awaitable `Command` → `std::process::Output` |
| `node(binary)` | New process, Electron binary in Node mode | Chain `.args(...)` on command | `tokio::process::Command` |
| `electron(binary)` | New process, normal Electron mode (`ELECTRON_RUN_AS_NODE` cleared) | Chain `.args(...)` on command | `tokio::process::Command` |

### Node mode (`client.node()`)

Returns a preconfigured `tokio::process::Command` (`ELECTRON_RUN_AS_NODE=1`, null stdin, piped stdout/stderr, `kill_on_drop(true)`). Requires a Tokio runtime with I/O enabled; imposes no timeout or buffering.

```rust
let output = client.node()
    .args(["-p", "process.versions.node"])
    .spawn()?
    .wait_with_output()
    .await?;
assert!(output.status.success());
```

For streaming or cancellable child processes, read pipes directly and pair timeouts with explicit cancellation:

```rust
use tokio::io::AsyncReadExt;

let mut child = client.node()
    .args(["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"])
    .spawn()?;
let mut stdout = child.stdout.take().expect("piped stdout");
let mut ready = [0; 5];
stdout.read_exact(&mut ready).await?;
assert_eq!(&ready, b"ready");
child.kill().await?;
```

- Drain both stdout/stderr (or use `wait_with_output()`) to avoid pipe deadlocks; use `tokio::time::timeout` + `child.kill().await` for deadlines.
- Standalone `node(binary)` and `electron(binary)` (which clears `ELECTRON_RUN_AS_NODE`) are wrapped by `ElectronBuilder::node()` and `ElectronBuilder::electron()`.

### Main-thread execution (`client.run(script)`)

Executes an async JS function body directly on the connected Electron main thread. It is a trusted Rust-side API (shared globals, not a sandbox), with no default deadline.

```rust
let output = client.run(r#"
    const { app, BrowserWindow } = require('electron');
    await app.whenReady();
    console.log(app.getName(), BrowserWindow.getAllWindows().length);
    return 1n; // Ignored: write results to stdout.
"#)
.timeout(std::time::Duration::from_secs(10))
.on_output(|chunk| eprintln!("{:?}: {:?}", chunk.stream, chunk.data))
.await?;
assert!(output.status.success());
```

- **Bindings & scope**: Receives `signal`, `require`, `process`, `console`, and top-level `await`/`return`. Return values are ignored; `process.exit` terminates only the task.
- **Options & limits**: Configure `.timeout(...)`, `.max_output_bytes(...)` (default `16 MiB`), and `.on_output(...)` per call. Cancellation cannot interrupt synchronous JS.

### Lifecycle notes

- **Startup handshake**: Electron completes initialization before queuing the single authenticated `ready` frame, and the socket worker connects only after queueing so the 500 ms host authentication window does not depend on an extra event-loop turn.
- **Script evaluation**: `webview.eval` waits for the active main document's `dom-ready` (ignoring unrelated subresources). Cross-document navigation rejects pending evaluations from the prior document; same-document navigation keeps them.

## Browser guests and authenticated hosts

### Browser guests

1. Enable `browserHost: true` on the trusted webview config, then call `rpc::browser::Acquire { webview_id, workspace }` and `Release { webview_id, lease }`.
2. Each lease provides a process-local, nonpersistent `partition`. Mount one `<webview partition="..." src="about:blank#LEASE" allowpopups>` per lease; approved popups emit `browser.openRequested { webviewId, lease, url }`.
3. Owners must be top-level `WebContentsView` pages (nested `<webview>` elements inside adopted guests are not registered).
4. Guests lack preload and IPC identity, block permissions, downloads, native popups, application-host URLs, and privileged schemes.

### Authenticated web hosts

- **Sessions**: Configure `authenticatedWebHostSession: "<key>"` (`[A-Za-z0-9._-]`) for persistent storage (`persist:electron-authenticated-<key>`), or `true` for a private in-memory session.
- **Binding**: Call `rpc::protocol::AuthenticateHost { url }` (expects a `303` with `Set-Cookie`), then `BindHost { webview_id, host_id }` before navigating to `document_url`. Registration returns only an opaque ID and token-free URLs.
- **Credential isolation**: Cookies are injected per request and response `Set-Cookie` headers are stripped without persisting credentials. HTTP/WS headers are scoped to the bound `webContents` and `backend_origin`; unrelated guests never inherit the session, and native popups requiring the opener session are rejected.
- **Host-side reuse**: Trusted Rust code can call `rpc::protocol::HostCookieHeader { host_id }` for backend HTTP/SSE clients—send it only to `backend_origin`, and never log or expose it to renderers.
- **Origin transitions**:
  - `rpc::browser::SetTrustedOrigin { webview_id, origin }` revokes the authenticated binding, closes browser leases, and switches to a new HTTP(S) origin or the webview's original custom-protocol origin.
  - `rpc::browser::SetTrustedOriginAndNavigate { webview_id, origin, url }` preserves authentication on the previous document until the exact target main frame commits (closing leases beforehand and rejecting concurrent trust changes, redirects, and same-document transitions).

## Examples and development

Run from the repository root (`acquisition` prepares the distribution reused by the remaining examples):

```bash
cargo run --manifest-path example/Cargo.toml --bin acquisition
cargo run --manifest-path example/Cargo.toml --bin node-command
cargo run --manifest-path example/Cargo.toml --bin rpc
cargo run --manifest-path example/Cargo.toml --bin streaming
```

`rpc` and `streaming` require a desktop environment (use `Xvfb` on headless Linux).

### Checks and tests

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run build
pnpm test
```

Additional suites (require Electron binaries; Linux needs a display server):

- `pnpm run test:checks` — parallel Node.js regression checks
- `pnpm run test:browser` — isolated real-Electron browser-guest and authenticated-host tests
- `pnpm run test:lifecycle` — real-Electron lifecycle and startup-authentication tests
- `pnpm run test:bridge:prepare` & `pnpm run test:bridge` — ignored [real bridge tests](tests/bridge.rs)

## References and license

- Code & tests: [Rust source](src/lib.rs), [bundled bridge](assets/main.cjs), [examples](example/), [integration tests](tests/)
- Ecosystem: [tauri-runtime-electron](https://github.com/hairyf/tauri-runtime-electron)
- License: [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE-2.0)
