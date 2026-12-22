// 前端 UI 设置（localStorage 'settings'）的解析与默认值判定。
// 这些开关由前端读取，后端不参与；抽成纯函数便于单测。
export interface UiSettings {
  autoOpenFolder?: boolean
  notifications?: boolean
  [key: string]: unknown
}

// localStorage 缺失/损坏时回退空对象，由下面的默认值函数兜底
export function parseStoredSettings(raw: string | null): UiSettings {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as UiSettings) : {}
  } catch {
    return {}
  }
}

// 下载完成后自动打开所在文件夹：默认开启（首次安装尚无 settings 记录时也生效），
// 只有用户在设置里显式关闭（false）才不打开。
export function shouldAutoOpenFolder(s: UiSettings): boolean {
  return s.autoOpenFolder !== false
}

// 下载完成通知：同样默认开启，显式关闭才不发。
export function shouldNotify(s: UiSettings): boolean {
  return s.notifications !== false
}
