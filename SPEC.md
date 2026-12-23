# LeLeDownload（乐乐下载器）- 类似 IDM 的下载管理器

## 技术栈
- Frontend: React 18 + TypeScript + TailwindCSS + Vite 6
- Backend: Tauri 2.x (Rust，GNU 工具链) + reqwest 多线程分片下载
- BT/磁力: librqbit 9（嵌入式，仅下勾选文件）
- Database: SQLite（下载历史/任务恢复）
- 浏览器扩展: Manifest V3（Chrome / Edge / Firefox 109+），Service Worker 后台
- 自动更新: tauri-plugin-updater（GitHub Releases 的 latest.json）

## 项目结构
```
lele_download/
├── src/                      # React 前端
│   ├── components/           # UI 组件（SettingsPanel / NetdiskPanel / SaveDirPrompt / BtFileSelectPanel …）
│   ├── lib/                  # 纯逻辑工具（settings / path / format / updater）
│   ├── types/                # TypeScript 类型
│   └── App.tsx               # 主应用（任务列表、下载完成回调、首次提示保存位置）
├── src-tauri/                # Rust 后端
│   ├── src/
│   │   ├── main.rs           # 入口、HTTP 桥接 127.0.0.1:45678、插件与命令注册
│   │   ├── download.rs       # 下载引擎（分块/续传/限速/文件名解析与解码）
│   │   ├── torrent.rs        # BT / 磁力（librqbit）
│   │   ├── db.rs             # SQLite 操作
│   │   └── commands.rs       # Tauri 命令、settings.json 持久化
│   └── tauri.conf.json
├── extension/                # 浏览器扩展（自动接管 + 各网盘解析器）
├── scripts/                  # build-installer / set-version / post-build / gen-latest-json / publish-atomgit …
├── docs/                     # atomgit-release 等说明
└── package.json
```

## 核心特性
- ✅ 多线程分片下载（可配线程数/并发/限速）、断点续传、下载队列与历史
- ✅ 浏览器扩展自动接管（Chrome/Edge/Firefox）：`chrome.downloads.onCreated` → 本机桥接 → App 下载
- ✅ 网盘解析：百度 / 阿里云盘 / 夸克 / 123 / 天翼 / 迅雷 / WeTransfer / Hightail / Dropbox（含 Dropbox 网页点下载接管：分享页取 `dl=1` 永久直链 + 真名，规避 CDN 临时链 403）
- ✅ BT / 磁力：添加前取文件清单勾选，只下载选中文件
- ✅ 文件名 percent 解码与后缀补全（RFC5987 / 动态图片 CDN 等）
- ✅ 设置：首次下载提示选择保存位置（仅提示一次）、下载完成后打开下载目录、完成通知、开机自启
- ✅ 版本化发版：`YY.MM.DD` 显示版本 + `YY.M.(DD*100+N)` 语义版本；推 tag 后
  GitHub Actions 构建签名并发布 Release，同时同步到 AtomGit Release
