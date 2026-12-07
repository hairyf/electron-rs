import path from 'node:path'

/**
 * appkit.node 的原生适配（骨架）。
 *
 * 之所以单独一个文件：这几件事 Electron 的公开 API 要么没有、要么语义不同——
 * - 装饰/标题栏样式：Electron 在构造时就缓存 has_frame，改不回来
 * - 可最大化：Electron 的 zoom 同时覆盖全屏，而 Tauri 把两者分开
 * - 红绿灯位置：只有 macOS 的 NSWindow 有
 * 所以渲染侧的 Window 只声明需要什么（WindowEnvironment.appKit），实现留在这里。
 */

/** appkit.node 暴露的能力。仅 macOS 存在；其它平台不应调用。 */
export interface AppKit {
  configureStyle(handle: Buffer, decorated: boolean, style: string, hiddenTitle: boolean): void
  isDecorated(handle: Buffer): boolean
  setMaximizable(handle: Buffer, enabled: boolean): void
  isMaximizable(handle: Buffer): boolean
  setTrafficLightPosition(handle: Buffer, x: number, y: number): void
  setVisualEffectState(handle: Buffer, state: 'followWindow' | 'active' | 'inactive'): void
  /** 原生插入/替换侧栏材质；Electron 在非透明窗上会把自己的 vibrant view 盖掉，所以自己建。 */
  applyVibrancy?(handle: Buffer, material: string, state: 'followWindow' | 'active' | 'inactive'): void
  /** 摘掉 applyVibrancy 插的材质，并把窗口底色与不透明标记还原成插入前的样子。 */
  clearVibrancy?(handle: Buffer): void
  startDrag(handle: Buffer): void
}

let loaded: AppKit | undefined

/**
 * 惰性加载并缓存。位置固定在打包产物同目录（assets/appkit.node），
 * 不能用 __dirname 之外的路径，否则 asar 里会取不到。
 */
export function appkit(): AppKit {
  return loaded ??= require(path.join(__dirname, '../../appkit.node')) as AppKit
}
