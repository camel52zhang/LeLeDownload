// 路径工具（纯函数，便于单测；不依赖 Tauri / DOM）。
// 抽成独立模块而不是塞进 App.tsx：App.tsx 顶层 import 了 @tauri-apps/* 系列，
// 测试直接 import 它会把整条 Tauri 运行时拖进来；纯函数放这里可以零依赖测试。

/**
 * 取路径的**父目录**（用于「同一目录只自动打开一次资源管理器」的去重键）。
 *
 * - `D:\downloads\Lele_download\a.pdf` → `D:\downloads\Lele_download`
 * - `D:/downloads/a.pdf`               → `D:/downloads`
 * - `D:/downloads/`（目录本身）         → `D:/downloads`（去掉尾部分隔符）
 * - `a.pdf`（纯文件名，无目录）         → `''`
 *
 * 刻意同时认 `\` 与 `/`：后端 `save_path` 来自 `PathBuf::to_string_lossy()`，
 * Windows 上是反斜杠，但用户自定义目录/测试里可能是正斜杠，两种都要能对上。
 * 大小写不做归一（Windows 虽大小写不敏感，但同一配置目录在一批任务里字符串必然一致）。
 */
export function parentDirOf(p: string): string {
  const s = (p || '').trim()
  if (!s) return ''
  // 传入的本身就是目录（尾部带分隔符）：去掉尾分隔符即为「该目录」，不再往上剥一层，
  // 否则 `D:/downloads/` 会被算成 `D:`，与 `D:/downloads/a.pdf` 得到不同的键。
  if (/[\\/]$/.test(s)) return s.replace(/[\\/]+$/, '')
  // 纯文件名（不含任何分隔符）没有父目录
  if (!/[\\/]/.test(s)) return ''
  return s.replace(/[\\/][^\\/]*$/, '')
}
