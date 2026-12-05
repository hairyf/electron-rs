/** Native shortcut input capture and device-local preference storage, ported from the official desktop shell. */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import path from 'node:path'
import type { Event, Input, WebContents } from 'electron'
import { bindingKey } from '../vendor/shortcuts/binding'
import { effectiveShortcuts, parseShortcutDefinitions, parseShortcutEdit } from '../vendor/shortcuts/configuration'
import { ShortcutPersistence } from '../vendor/shortcuts/persistence'
import type { NormalizedBinding, ShortcutPlatform } from '../vendor/shortcuts/binding'
import type { ShortcutRevision } from '../vendor/shortcuts/persistence'
import type { Transport } from '../socket/transport'
import type { Webviews } from './webview'
import type { Window } from './window'

type Params = Record<string, any>

const modifierKeys = /^(Control|Alt|Shift|Meta)(Left|Right)$/u

/** One product web contents with physical-key interception scoped to the owning window. */
export class Shortcuts {
  private persistence?: ShortcutPersistence
  private platform?: ShortcutPlatform
  private revision: ShortcutRevision | undefined
  private keys = new Set<string>()
  private closeBinding: NormalizedBinding | null = null
  private recording = false
  private readonly captures = new Map<WebContents, () => void>()

  constructor(private readonly deps: { transport: Transport, webviews: Webviews }) {}

  /** Open the device configuration file and start publishing accepted snapshots. */
  setup(params: Params): null {
    if (typeof params.path !== 'string' || params.path === '') throw new Error('invalid shortcuts storage path')
    if (!['macos', 'windows', 'linux'].includes(params.platform)) throw new Error('invalid shortcuts platform')
    if (this.persistence) throw new Error('shortcuts already configured')
    this.platform = params.platform
    const file = params.path
    this.persistence = new ShortcutPersistence({
      read: async () => {
        try { return await readFile(file, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        }
      },
      write: async (raw) => {
        await mkdir(path.dirname(file), { recursive: true })
        const temporary = `${file}.tmp`
        await writeFile(temporary, raw, { mode: 0o600 })
        await rename(temporary, file)
      },
    }, 'desktop', params.platform, false, snapshot => this.publish(snapshot))
    return null
  }

  private requirePersistence(): { persistence: ShortcutPersistence, platform: ShortcutPlatform } {
    if (!this.persistence || !this.platform) throw new Error('shortcuts are not configured')
    return { persistence: this.persistence, platform: this.platform }
  }

  private publish(snapshot: import('../vendor/shortcuts/persistence.ts').ShortcutConfigSnapshot): void {
    const platform = this.platform
    if (!platform) return
    this.revision = snapshot.status === 'loading' ? undefined : snapshot.revision
    const rows = snapshot.status === 'loading' ? [] : effectiveShortcuts(this.definitions, snapshot.document, 'desktop', platform)
    this.keys = new Set(rows.flatMap(row => row.binding !== null && row.issue === null && row.conflicts.length === 0
      ? [bindingKey(row.binding)] : []))
    const close = rows.find(row => row.id === 'page.close')
    this.closeBinding = close?.issue === null && close.conflicts.length === 0 ? close.binding : null
    if (!this.deps.transport.closed) this.deps.transport.send('shortcuts.changed', { snapshot })
  }

  private definitions: readonly import('../vendor/shortcuts/configuration.ts').ShortcutDefinition[] = []

  get(params: Params): unknown {
    const { persistence } = this.requirePersistence()
    this.definitions = parseShortcutDefinitions(params.definitions)
    persistence.setDefinitions(this.definitions)
    return persistence.readCurrent()
  }

  edit(params: Params): unknown {
    const { persistence } = this.requirePersistence()
    if (typeof params.revision !== 'string') throw new Error('invalid shortcuts revision')
    return persistence.edit(parseShortcutEdit(params.edit), params.revision as ShortcutRevision)
  }

  setRecording(params: Params): null {
    this.requirePersistence()
    this.recording = params.active === true
    for (const contents of this.captures.keys()) {
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(this.recording)
    }
    return null
  }

  closeWindow(params: Params): null {
    if (params.revision !== this.revision || this.revision === undefined || this.recording) return null
    for (const [contents] of this.captures) {
      if (contents.isDestroyed()) continue
      const webview = this.deps.webviews.forContents(contents.id)
      const window = webview?.window
      if (window && !window.destroyed && window.native.isFocused() && window.native.isEnabled()) {
        window.close()
        break
      }
    }
    return null
  }

  /** Attach every registered product webview; guests and popups outside the registry are not captured. */
  attachAll(): void {
    for (const webview of this.deps.webviews.all()) this.attach(webview)
  }

  attach(webview: import('./webview').Webview): void {
    const contents = webview.contents
    // 夹具里的替身 contents 不是完整 WebContents；真实运行时不会出现这个分支。
    if (typeof contents.isDestroyed !== 'function' || this.captures.has(contents) || contents.isDestroyed()) return
    const window = webview.window
    let deadKey = false
    const held = new Set<string>()
    const consumed = new Map<string, 'press' | 'repeat'>()
    let inputFrame: typeof contents.focusedFrame = null
    let inputRevision: ShortcutRevision | undefined
    const resetInput = (): void => {
      deadKey = false; held.clear(); consumed.clear(); inputFrame = null; inputRevision = undefined
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false)
    }
    const navigation = (event: Event): void => {
      if ((event as unknown as { isMainFrame?: boolean, isSameDocument?: boolean }).isMainFrame
        && !(event as unknown as { isSameDocument?: boolean }).isSameDocument) resetInput()
    }
    const beforeInput = (event: Event, input: Input): void => {
      if (event.defaultPrevented) { resetInput(); return }
      if (this.revision === undefined) return
      if (window.destroyed || !window.native.isFocused() || !window.native.isEnabled()) {
        contents.setIgnoreMenuShortcuts(false)
        held.clear()
        consumed.clear()
        return
      }
      const revision = this.revision
      const modifiers = (['control', 'alt', 'shift', 'meta'] as const).filter(modifier => input[modifier])
      const key = bindingKey({ code: input.code, modifiers })
      const match = this.keys.has(key)
      const closeBinding = this.closeBinding
      const menuMatch = closeBinding !== null && closeBinding.secondCode === undefined && modifiers.join('+') === closeBinding.modifiers.join('+')
        && input.key.toUpperCase() === (closeBinding.code.startsWith('Key') ? closeBinding.code.slice(3) : input.code === closeBinding.code ? input.key.toUpperCase() : '')
      contents.setIgnoreMenuShortcuts(this.recording || match || menuMatch)
      const frame = contents.focusedFrame
      const composing = input.isComposing || input.key === 'Dead' || deadKey || input.modifiers.includes('altgr')
      if (input.type === 'keyDown') deadKey = input.key === 'Dead'
      if (this.recording || composing || frame === null) { held.clear(); consumed.clear(); return }
      let binding: NormalizedBinding = { code: input.code, modifiers }
      let priority = false
      if (frame !== inputFrame || inputRevision !== revision) { held.clear(); inputFrame = frame; inputRevision = revision }
      const modifierKey = modifierKeys.test(input.code)
      if (input.type === 'keyUp') {
        if (consumed.get(input.code) === 'press') event.preventDefault()
        consumed.delete(input.code)
        held.delete(input.code)
        if (modifierKey) held.clear()
        return
      }
      if (!input.isAutoRepeat) consumed.delete(input.code)
      if (modifierKey) { held.clear(); return }
      if (input.isAutoRepeat && consumed.has(input.code) && !match) { event.preventDefault(); return }
      if (input.isAutoRepeat && !held.has(input.code) && !match) return
      held.add(input.code)
      const codes: [string, ...string[]] = [input.code, ...[...held].filter(value => value !== input.code)]
      codes.sort()
      const pair = { code: codes[0], ...(codes[1] === undefined ? {} : { secondCode: codes[1] }), modifiers }
      priority = this.keys.has(key)
      if (codes.length === 2 && this.keys.has(bindingKey(pair))) { binding = pair; priority = true }
      const main = frame === contents.mainFrame
      if (!priority && (main || !match)) return
      event.preventDefault()
      if (input.type !== 'keyDown') return
      if (!input.isAutoRepeat) {
        if (binding.secondCode !== undefined) {
          consumed.set(binding.code, 'repeat')
          consumed.set(binding.secondCode, 'repeat')
        }
        consumed.set(input.code, 'press')
      }
      held.clear()
      let embedding = frame
      while (!main && embedding.parent !== null && embedding.parent !== contents.mainFrame) {
        embedding = embedding.parent
      }
      if (!this.deps.transport.closed) {
        this.deps.transport.send('shortcuts.input', {
          windowId: window.id,
          input: {
            kind: main ? 'keyboard' : 'iframe',
            revision,
            frameName: main ? '' : embedding.name,
            code: binding.code,
            ...(binding.secondCode === undefined ? {} : { secondCode: binding.secondCode }),
            repeat: input.isAutoRepeat,
            control: input.control, alt: input.alt, shift: input.shift, meta: input.meta,
          },
        })
      }
    }
    const dispose = (): void => {
      contents.off('did-start-navigation', navigation)
      contents.off('before-input-event', beforeInput)
      contents.off('blur', resetInput)
      contents.off('destroyed', dispose)
      this.captures.delete(contents)
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false)
    }
    contents.on('did-start-navigation', navigation)
    contents.on('before-input-event', beforeInput)
    contents.on('blur', resetInput)
    contents.once('destroyed', dispose)
    this.captures.set(contents, dispose)
  }

  dispose(): void {
    for (const dispose of [...this.captures.values()]) dispose()
    this.persistence?.dispose()
  }
}
