// parentDirOf 纯函数单测（vitest，不依赖 DOM / Tauri）。
//
// 背景（2026-12-08 用户实测）：批量下载 7 个文件时弹出了 7 个资源管理器窗口
// （日志连续 7 次 `Explorer launched for folder: D:\downloads\Lele_download`）。
// App 的 download-completed 监听里每个任务完成都会无条件调一次 open_folder，
// 现改为「本次会话内同一父目录只自动打开一次」——去重键就是这里的 parentDirOf。
// 键必须是**父目录**：若用 save_path 全路径，同目录下不同文件仍会各弹一次。
//
// 运行：npx vitest run
import { describe, it, expect } from 'vitest'
import { parentDirOf } from './path'

describe('parentDirOf', () => {
  it('Windows 反斜杠路径应取到父目录', () => {
    expect(parentDirOf('D:\\downloads\\Lele_download\\F26103W142_REJECTED.pdf'))
      .toBe('D:\\downloads\\Lele_download')
    expect(parentDirOf('D:\\downloads\\a.pdf')).toBe('D:\\downloads')
  })

  it('正斜杠路径同样应取到父目录', () => {
    expect(parentDirOf('D:/downloads/a.pdf')).toBe('D:/downloads')
    expect(parentDirOf('D:/downloads/Lele_download/a b.pdf')).toBe('D:/downloads/Lele_download')
  })

  it('纯文件名（无目录）应返回空串', () => {
    expect(parentDirOf('a.pdf')).toBe('')
    expect(parentDirOf('Far East Summer 2027_001.pdf')).toBe('')
  })

  it('同一目录下的不同文件必须得到同一个键（去重的前提）', () => {
    const dir = 'D:\\downloads\\Lele_download'
    const a = parentDirOf('D:\\downloads\\Lele_download\\a.pdf')
    const b = parentDirOf('D:\\downloads\\Lele_download\\b.pdf')
    const c = parentDirOf('D:\\downloads\\Lele_download\\sub\\c.pdf')
    expect(a).toBe(dir)
    expect(b).toBe(dir)
    expect(a).toBe(b)
    expect(c).not.toBe(dir) // 子目录是另一个目录，应各弹一次
  })

  it('尾部带分隔符的目录路径应归一（不产生两个键）', () => {
    expect(parentDirOf('D:/downloads/')).toBe('D:/downloads')
    expect(parentDirOf('D:/downloads/a.pdf')).toBe(parentDirOf('D:/downloads/'))
  })

  it('UNC 共享路径应保留前导双反斜杠', () => {
    expect(parentDirOf('\\\\nas\\share\\a.pdf')).toBe('\\\\nas\\share')
  })

  it('空值/空白应安全返回空串', () => {
    expect(parentDirOf('')).toBe('')
    expect(parentDirOf('   ')).toBe('')
  })
})
