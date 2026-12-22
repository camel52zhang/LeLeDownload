import { useState } from 'react'
import { X, FolderOpen } from 'lucide-react'
import { invoke } from '@tauri-apps/api/core'

interface SaveDirPromptProps {
  defaultDir: string
  onConfirm: (dir: string) => void
  onCancel: () => void
}

// 安装后首次下载前的保存位置确认弹窗。
// 只出现一次：确认后由后端写入 settings.json（download_dir + dir_prompted），之后不再提示。
export function SaveDirPrompt({ defaultDir, onConfirm, onCancel }: SaveDirPromptProps) {
  const [dir, setDir] = useState(defaultDir)
  const [isSelecting, setIsSelecting] = useState(false)

  async function handleChoose() {
    setIsSelecting(true)
    try {
      const selected = await invoke<string>('select_download_dir')
      if (selected && selected.trim()) {
        setDir(selected.trim())
      }
    } catch (e) {
      // 用户取消系统对话框时后端返回 Err("No folder selected")，属正常路径，不打扰
      console.log('选择目录取消或失败:', e)
    } finally {
      setIsSelecting(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-6">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div>
            <h2 className="text-lg font-bold text-gray-900">选择下载保存位置</h2>
            <p className="text-sm text-gray-500 mt-1">
              首次下载前请确认文件保存位置。确认后不再提示，之后可在「设置」中随时修改。
            </p>
          </div>
          <button onClick={onCancel} className="p-1.5 hover:bg-gray-100 rounded-lg flex-shrink-0" title="取消">
            <X className="w-5 h-5 text-gray-400" />
          </button>
        </div>

        <div className="flex items-center gap-2 mb-5">
          <input
            type="text"
            value={dir}
            onChange={(e) => setDir(e.target.value)}
            placeholder="选择保存目录..."
            className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <button
            onClick={handleChoose}
            disabled={isSelecting}
            className="px-3 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white rounded-lg flex items-center gap-1.5 text-sm whitespace-nowrap"
          >
            <FolderOpen className="w-4 h-4" />
            {isSelecting ? '选择中...' : '浏览'}
          </button>
        </div>

        <div className="flex items-center justify-end gap-3">
          <button
            onClick={onCancel}
            className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-xl text-sm"
          >
            取消
          </button>
          <button
            onClick={() => onConfirm(dir.trim() || defaultDir)}
            className="px-5 py-2 bg-gradient-to-r from-indigo-600 to-blue-500 text-white rounded-xl text-sm font-medium"
          >
            开始下载
          </button>
        </div>
      </div>
    </div>
  )
}
