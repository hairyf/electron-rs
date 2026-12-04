import { randomUUID } from 'node:crypto'
import { documentOrigin } from './origin'
import { session } from 'electron'
import type { WebContents } from 'electron'
import type { Webview } from './webview'
import type { Transport } from '../socket/transport'

type Lease = { owner: Webview; partition: string; frame: WebContents['mainFrame']; attached: boolean; guest?: WebContents }
type HostEndpoint = { origin: string; hostname: string; port: string }

const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:'])
const INTERNAL_PROTOCOLS = new Set(['about:', 'data:', 'blob:'])
const APP_HOSTNAMES = new Set(['ipc.localhost', 'tauri.localhost'])
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

export class BrowserGuests {
  private readonly partitions = new Map<string, string>()
  private readonly hosts = new Map<Webview, HostEndpoint>()
  private readonly leases = new Map<string, Lease>()

  constructor(private readonly transport: Transport) {}

  private owner(owner: Webview): void {
    const origin = this.hosts.has(owner) ? owner.trustedOrigin : undefined
    if (!origin || owner.contents.isDestroyed() || documentOrigin(owner.contents.getURL()) !== origin) throw new Error('browser guest: untrusted owner')
  }

  acquire(owner: Webview, workspace: unknown): { lease: string; partition: string } {
    this.owner(owner)
    if (owner.trustedNavigationPending) throw new Error('browser guest: trusted navigation pending')
    if (typeof workspace !== 'string' || !workspace.length || workspace.length > 4096) throw new Error('browser guest: invalid workspace')
    let partition = this.partitions.get(workspace)
    if (!partition) {
      partition = 'electron-browser-' + randomUUID()
      const target = session.fromPartition(partition)
      target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      target.setPermissionCheckHandler(() => false)
      target.setDevicePermissionHandler(() => false)
      target.setDisplayMediaRequestHandler((_request, callback) => callback({}))
      target.on('will-download', event => event.preventDefault())
      target.webRequest.onBeforeRequest((details, callback) => {
        let allowed = false
        try {
          const url = new URL(details.url)
          allowed = NETWORK_PROTOCOLS.has(url.protocol)
            ? !url.username && !url.password && !this.applicationHost(url)
            : INTERNAL_PROTOCOLS.has(url.protocol)
        } catch {}
        callback({ cancel: !allowed })
      })
      this.partitions.set(workspace, partition)
    }
    const lease = randomUUID()
    this.leases.set(lease, { owner, partition, frame: owner.contents.mainFrame, attached: false })
    return { lease, partition }
  }

  async releaseAll(owner: Webview): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const [id, lease] of this.leases) {
      if (lease.owner === owner) tasks.push(this.close(id))
    }
    await Promise.all(tasks)
  }

  async release(owner: Webview, id: unknown): Promise<void> {
    this.owner(owner)
    if (typeof id !== 'string') throw new Error('browser guest: invalid lease')
    const lease = this.leases.get(id)
    if (!lease) return
    if (lease.owner !== owner) throw new Error('browser guest: lease belongs to another owner')
    await this.close(id)
  }

  private async close(id: string): Promise<void> {
    const lease = this.leases.get(id)
    this.leases.delete(id)
    const guest = lease?.guest
    if (!guest || guest.isDestroyed()) return
    await new Promise<void>(resolve => {
      guest.once('destroyed', resolve)
      guest.close({ waitForBeforeUnload: false })
    })
  }

  private applicationHost(url: URL): boolean {
    if (APP_HOSTNAMES.has(url.hostname)) return true
    const isLoopback = LOOPBACK_HOSTNAMES.has(url.hostname)
    for (const [owner, cached] of this.hosts) {
      let endpoint = cached
      if (owner.trustedOrigin !== cached.origin) {
        const parsed = new URL(owner.trustedOrigin)
        endpoint = { origin: owner.trustedOrigin, hostname: parsed.hostname, port: parsed.port }
        this.hosts.set(owner, endpoint)
      }
      if (url.port === endpoint.port && (url.hostname === endpoint.hostname || isLoopback)) return true
    }
    return false
  }

  private allowedNavigationHref(value: string): string | undefined {
    try {
      const url = new URL(value)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !this.applicationHost(url)) {
        return url.href
      }
    } catch {}
    return undefined
  }

  bind(owner: Webview): void {
    const origin = owner.trustedOrigin
    if (origin === 'null') throw new Error('browser guest: host requires a document origin')
    const parsed = new URL(origin)
    this.hosts.set(owner, { origin, hostname: parsed.hostname, port: parsed.port })
    const contents = owner.contents
    const attachments = new Map<number, string>()
    const releaseAll = () => {
      attachments.clear()
      for (const [id, lease] of this.leases) if (lease.owner === owner) void this.close(id).catch(error => console.error('browser guest cleanup failed', error))
    }
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) releaseAll() })
    contents.on('render-process-gone', releaseAll)
    owner.once('closed', () => { releaseAll(); this.hosts.delete(owner) })
    contents.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#') ? params.src.slice(12) : ''
      const lease = this.leases.get(id)
      if (owner.trustedNavigationPending || !lease || lease.owner !== owner || lease.frame !== contents.mainFrame || lease.attached || params.partition !== lease.partition || documentOrigin(contents.getURL()) !== owner.trustedOrigin) { event.preventDefault(); return }
      const instanceId: unknown = params.instanceId
      if (typeof instanceId !== 'number' || !Number.isSafeInteger(instanceId) || attachments.has(instanceId)) { event.preventDefault(); return }
      attachments.set(instanceId, id)
      lease.attached = true
      for (const key of Object.keys(preferences)) if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      Object.assign(preferences, {
        partition: lease.partition, contextIsolation: true, sandbox: true,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
        plugins: false, navigateOnDragDrop: false, disableDialogs: true, devTools: false,
      })
      params.httpreferrer = ''
    })
    contents.on('did-attach-webview', (_event, guest) => {
      const instanceId = (guest as WebContents & { viewInstanceId?: number }).viewInstanceId
      const attachedId = instanceId === undefined ? undefined : attachments.get(instanceId)
      if (instanceId !== undefined) attachments.delete(instanceId)
      const attached = attachedId === undefined ? undefined : this.leases.get(attachedId)
      if (owner.trustedNavigationPending || !attachedId || !attached || attached.owner !== owner || attached.guest || attached.frame !== contents.mainFrame || guest.session !== session.fromPartition(attached.partition)) { guest.close({ waitForBeforeUnload: false }); return }
      attached.guest = guest
      guest.once('destroyed', () => { this.leases.delete(attachedId) })
      guest.once('render-process-gone', () => { void this.close(attachedId).catch(error => console.error('browser guest cleanup failed', error)) })
      guest.once('dom-ready', () => {
        if (this.leases.get(attachedId) !== attached || guest.getURL() !== 'about:blank#' + attachedId) { void this.close(attachedId).catch(error => console.error('browser guest cleanup failed', error)) }
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = this.leases.get(attachedId)
        const href = postBody === undefined ? this.allowedNavigationHref(url) : undefined
        if (href && lease?.guest === guest && !contents.isDestroyed() && lease.frame === contents.mainFrame && documentOrigin(contents.getURL()) === owner.trustedOrigin) {
          this.transport.send('browser.openRequested', { webviewId: owner.id, lease: attachedId, url: href })
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', event => { if (!this.allowedNavigationHref(event.url)) event.preventDefault() })
      guest.on('will-redirect', (event, url) => { if (!this.allowedNavigationHref(url)) event.preventDefault() })
      guest.on('will-attach-webview', event => event.preventDefault())
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
  }
}
