// Runs all independent Node regression checks in parallel.
import { spawn } from 'node:child_process'

const checks = [
  ['launcher', ['--experimental-vm-modules', 'tests/checks/launcher.mjs']],
  ['transport', ['tests/checks/transport.mjs']],
  ['authenticated-host', ['tests/checks/authenticated-host.mjs']],
  ['startup', ['tests/checks/startup.mjs']],
  ['system-theme', ['tests/checks/system-theme.mjs']],
  ['commands', ['tests/checks/commands.mjs']],
  ['webview-layout:app-menu', ['tests/fixtures/webview-layout.mjs', 'app-menu']],
  ['webview-layout:native-interaction', ['tests/fixtures/webview-layout.mjs', 'native-interaction']],
  ['webview-layout:minimized-constraints', ['tests/fixtures/webview-layout.mjs', 'minimized-constraints']],
  ['webview-layout:main-dpi', ['tests/fixtures/webview-layout.mjs', 'main-dpi']],
  ['webview-layout:display-scale', ['tests/fixtures/webview-layout.mjs', 'display-scale']],
  ['webview-layout:app-command', ['tests/fixtures/webview-layout.mjs', 'app-command']],
  ['webview-policy:managed-guest', ['tests/fixtures/webview-policy.mjs', 'managed-guest']],
  ['webview-policy:lifecycle', ['tests/fixtures/webview-policy.mjs', 'lifecycle']],
  ['webview-policy:clipboard', ['tests/fixtures/webview-policy.mjs', 'clipboard']],
]

function runCheck([name, args]) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ name, ok: false, out: `${out}\n[timeout] exceeded 60s` })
    }, 60_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      resolve({ name, ok: false, out: `${out}\n${error.stack ?? error.message}` })
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ name, ok: code === 0 && signal === null, out, code, signal })
    })
  })
}

const started = performance.now()
const results = await Promise.all(checks.map(runCheck))
const failed = results.filter((r) => !r.ok)
if (failed.length > 0) {
  for (const item of failed) {
    console.error(`\n=== FAILED: ${item.name} (code=${item.code}, signal=${item.signal}) ===\n${item.out.trim()}`)
  }
  process.exit(1)
}
console.log(`checks: ${results.length} passed in ${Math.round(performance.now() - started)}ms`)
