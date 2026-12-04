import { contextBridge, ipcRenderer, webFrame } from 'electron'

interface IpcFetchResponse {
  status: number
  headers: [string, string][]
  body: Uint8Array
}

declare global {
  interface Window { ipc: { postMessage(data: unknown): void; fetch(request: unknown): Promise<IpcFetchResponse> } }
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('ipc', {
    postMessage: (data: unknown) => ipcRenderer.send('tauri-ipc', String(data)),
    fetch: (req: unknown) => ipcRenderer.invoke('tauri-ipc-fetch', req),
  })

  webFrame.executeJavaScript(`(${function installIpcFetch() {
    const oFetch = window.fetch
    window.fetch = async function (input, init) {
      const u = new URL(input instanceof Request ? input.url : input, location.href)
      const isIpc = !u.username && !u.password && !u.port && (
        (u.protocol === 'ipc:' && u.hostname === 'localhost')
        || ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname === 'ipc.localhost')
      )
      if (!isIpc) return oFetch.call(this, input, init)

      const req = new Request(input, init)
      return new Promise((resolve, reject) => {
        const abort = () => reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'))
        if (req.signal.aborted) return abort()
        req.signal.addEventListener('abort', abort, { once: true })

        ;(async () => {
          const res = await window.ipc.fetch({
            url: req.url,
            method: req.method,
            headers: [...req.headers],
            body: new Uint8Array(await req.arrayBuffer()),
          })
          const empty = req.method === 'HEAD' || res.status === 204 || res.status === 205 || res.status === 304
          return new Response(empty ? null : res.body as BodyInit, { status: res.status, headers: res.headers })
        })().then(resolve, reject).finally(() => req.signal.removeEventListener('abort', abort))
      })
    }
  }.toString()})()`)
}