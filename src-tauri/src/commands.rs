// Tauri Commands

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tauri::{Manager, State};
use tokio::sync::RwLock;

use crate::download::{DownloadManager, DownloadStatus, DownloadTask};
use crate::db::Database;
use crate::{NetdiskFilenames, NetdiskPending, PendingResolve};

// 用户首选下载目录的持久化文件（位于系统本地数据目录）。
// 设置面板保存时会写入此处；桥接(扩展)路径与 create_download 默认值都从这里读取，
// 确保「浏览器扩展触发的下载」也落到用户在设置里配置的首选目录，而非系统默认 Downloads。
fn settings_path() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("lele_download")
        .join("settings.json")
}

// 读取 settings.json 为 JSON 对象；文件缺失/损坏/非对象时回退空对象。
fn read_settings_at(p: &std::path::Path) -> serde_json::Value {
    let content = match fs::read_to_string(p) {
        Ok(c) => c,
        Err(_) => return serde_json::json!({}),
    };
    match serde_json::from_str::<serde_json::Value>(&content) {
        Ok(v) if v.is_object() => v,
        _ => serde_json::json!({}),
    }
}

fn write_settings_at(p: &std::path::Path, v: &serde_json::Value) -> Result<(), String> {
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let s = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    fs::write(p, s).map_err(|e| e.to_string())
}

fn save_download_dir_at(p: &std::path::Path, dir: &str) -> Result<(), String> {
    if dir.trim().is_empty() {
        return Ok(());
    }
    // 合并写入：保留 settings.json 里已有的其它字段（如 dir_prompted），
    // 旧实现直接覆盖整个文件，会把其它设置冲掉。
    let mut v = read_settings_at(p);
    v["download_dir"] = serde_json::Value::String(dir.to_string());
    write_settings_at(p, &v)
}

/// 是否需要在首次下载前提示用户选择保存位置。
/// 已提示过（dir_prompted=true）或已保存过目录（兼容老版本用户）都不再提示。
fn needs_download_dir_prompt_at(p: &std::path::Path) -> bool {
    let v = read_settings_at(p);
    let prompted = v
        .get("dir_prompted")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let has_dir = v
        .get("download_dir")
        .and_then(|x| x.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    !prompted && !has_dir
}

/// 读取用户配置的首选下载目录；未配置或文件不存在时返回 None，调用方应回退系统默认目录。
pub fn load_download_dir() -> Option<String> {
    let v = read_settings_at(&settings_path());
    v.get("download_dir")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
}

/// 保存目录并标记已完成首次提示（供设置面板保存与首次提示确认共用）。
fn mark_download_dir_configured_at(p: &std::path::Path, dir: &str) -> Result<(), String> {
    save_download_dir_at(p, dir)?;
    let mut v = read_settings_at(p);
    v["dir_prompted"] = serde_json::Value::Bool(true);
    write_settings_at(p, &v)
}

/// 设置面板保存时调用：保存目录并视为已完成首次提示。
pub fn mark_download_dir_configured(dir: &str) -> Result<(), String> {
    mark_download_dir_configured_at(&settings_path(), dir)
}

/// 首次下载前目录状态：当前生效目录 + 是否需要弹首次提示。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadDirState {
    pub download_dir: String,
    pub needs_prompt: bool,
}

#[tauri::command]
pub fn get_download_dir_state() -> DownloadDirState {
    DownloadDirState {
        download_dir: get_default_save_dir(),
        needs_prompt: needs_download_dir_prompt_at(&settings_path()),
    }
}

/// 首次下载提示确认：保存用户选择的目录（None = 使用默认目录）并标记已提示，之后不再弹。
#[tauri::command]
pub fn confirm_download_dir(dir: Option<String>) -> Result<DownloadDirState, String> {
    let chosen = dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(|d| d.to_string())
        .unwrap_or_else(get_default_save_dir);
    mark_download_dir_configured(&chosen)?;
    Ok(DownloadDirState {
        download_dir: chosen,
        needs_prompt: false,
    })
}

fn get_default_save_dir() -> String {
    // 优先用用户配置的首选目录；未配置时回退系统默认 Downloads。
    load_download_dir().unwrap_or_else(|| {
        dirs::download_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .to_string_lossy()
            .to_string()
    })
}

#[tauri::command]
pub async fn create_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    db: State<'_, Arc<RwLock<Database>>>,
    filenames: State<'_, NetdiskFilenames>,
    url: String,
    save_dir: Option<String>,
    headers: Option<HashMap<String, String>>,
    filename: Option<String>,
) -> Result<DownloadTask, String> {
    let save_directory = save_dir.unwrap_or_else(get_default_save_dir);
    // filename 优先链：
    //   1) 前端透传的真实文件名（网盘解析面板「加入下载」传入的 f.name）
    //   2) 兜底：网盘直链 URL 反查暂存表（若 filename 参数因故未到达 Rust 侧）
    //   3) 都拿不到 => 旧路径：extract_filename 按 URL 末段 / content-disposition 推导
    let resolved_name: Option<String> = match filename {
        Some(ref f) if !f.trim().is_empty() => Some(f.clone()),
        _ => filenames.0.lock().unwrap().get(&url).cloned(),
    };
    let name_source = if filename.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
        "arg"
    } else if resolved_name.is_some() {
        "stash"
    } else {
        "url"
    };
    tracing::info!(
        "[create_download] filename_source={} name={:?}",
        name_source,
        resolved_name
    );
    let task = download_manager
        .create_download(url, save_directory, headers, resolved_name)
        .await?;
    let _ = db.write().await.insert_task(&task);
    // 跳过分支（本地已有同大小文件）返回的就是 completed 终态：既不需要再启动下载，
    // 也不该再发一次 HEAD 探测 / 触发一次假的「下载完成」通知。
    if task.status != DownloadStatus::Completed {
        download_manager.start_download(task.id.clone()).await?;
    }
    Ok(task)
}

/// 提交一个「网盘分享链接解析」请求，返回请求 id。
/// 扩展侧会轮询待办队列，在扩展内用已登录的 cookie 解析出直链后回传（cookie 不离开扩展）。
#[tauri::command]
pub fn request_netdisk_resolve(
    pending: State<'_, NetdiskPending>,
    url: String,
    pwd: Option<String>,
    platform: Option<String>,
) -> Result<String, String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = crate::NETDISK_SEQ.fetch_add(1, Ordering::SeqCst);
    let id = format!("nk_{}_{}", ts, seq);
    let created_at = ts as u64;
    pending.lock().unwrap().insert(
        id.clone(),
        PendingResolve {
            url,
            pwd,
            platform,
            created_at,
        },
    );
    Ok(id)
}

#[tauri::command]
pub async fn pause_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    db: State<'_, Arc<RwLock<Database>>>,
    id: String,
) -> Result<(), String> {
    download_manager.pause_download(id.clone()).await?;
    if let Some(task) = download_manager.get_download(&id).await {
        let _ = db.write().await.update_task(&task);
    }
    Ok(())
}

#[tauri::command]
pub async fn resume_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    id: String,
) -> Result<(), String> {
    download_manager.resume_download(id).await
}

#[tauri::command]
pub async fn cancel_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    db: State<'_, Arc<RwLock<Database>>>,
    id: String,
) -> Result<(), String> {
    download_manager.cancel_download(id.clone()).await?;
    if let Some(task) = download_manager.get_download(&id).await {
        let _ = db.write().await.update_task(&task);
    }
    Ok(())
}

#[tauri::command]
pub async fn remove_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    db: State<'_, Arc<RwLock<Database>>>,
    id: String,
) -> Result<(), String> {
    download_manager.remove_download(id.clone()).await?;
    let _ = db.write().await.delete_task(&id);
    Ok(())
}

#[tauri::command]
pub async fn get_downloads(
    download_manager: State<'_, Arc<DownloadManager>>,
) -> Result<Vec<DownloadTask>, String> {
    Ok(download_manager.get_all_downloads().await)
}

#[tauri::command]
pub async fn get_download(
    download_manager: State<'_, Arc<DownloadManager>>,
    id: String,
) -> Result<Option<DownloadTask>, String> {
    Ok(download_manager.get_download(&id).await)
}

#[tauri::command]
pub async fn clear_completed(
    download_manager: State<'_, Arc<DownloadManager>>,
    db: State<'_, Arc<RwLock<Database>>>,
) -> Result<(), String> {
    download_manager.clear_completed().await;
    let _ = db.write().await.clear_completed();
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSettings {
    pub max_threads: u32,
    pub max_concurrent: u32,
    pub download_dir: String,
    pub auto_open_folder: bool,
    pub notifications: bool,
    pub speed_limit_kb: u64,
}

impl Default for DownloadSettings {
    fn default() -> Self {
        Self {
            max_threads: 16,
            max_concurrent: 3,
            download_dir: get_default_save_dir(),
            auto_open_folder: true,
            notifications: true,
            speed_limit_kb: 0,
        }
    }
}

#[tauri::command]
pub fn get_download_settings() -> DownloadSettings {
    DownloadSettings::default()
}

#[tauri::command]
pub async fn update_download_settings(
    download_manager: State<'_, Arc<DownloadManager>>,
    settings: DownloadSettings,
) -> Result<(), String> {
    download_manager.update_config(
        settings.max_threads as usize,
        settings.max_concurrent as usize,
        settings.speed_limit_kb,
    ).await;
    // 修复：持久化首选下载目录，使浏览器扩展/桥接路径也使用用户配置目录
    // （此前该字段被忽略，导致扩展触发的下载落到系统默认 Downloads）。
    // 用户在设置里保存过目录，视为已完成首次提示，之后不再弹首次选择目录对话框。
    if let Err(e) = mark_download_dir_configured(&settings.download_dir) {
        tracing::warn!("保存下载目录失败: {}", e);
    }
    tracing::info!("Updated download settings: {:?}", settings);
    Ok(())
}

#[tauri::command]
pub fn get_default_download_dir() -> String {
    get_default_save_dir()
}

#[tauri::command]
pub async fn select_download_dir() -> Result<String, String> {
    use std::process::Command;

    let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = "Select download folder"
$dialog.ShowNewFolderButton = $true
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $dialog.SelectedPath
} else {
    Write-Output ""
}
"#
    .to_string();

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        // 修复(P1)：FolderBrowserDialog 是阻塞式 WinForms 对话框，包进 spawn_blocking
        // 避免阻塞 tokio worker 线程（原实现在 async fn 内同步 .output()）。
        let path = tokio::task::spawn_blocking(move || -> Result<String, String> {
            let output = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("Execute failed: {}", e))?;
            let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if path.is_empty() {
                Err("No folder selected".to_string())
            } else {
                Ok(path)
            }
        })
        .await
        .map_err(|e| format!("spawn_blocking failed: {}", e))??;
        Ok(path)
    }

    #[cfg(not(windows))]
    {
        tracing::warn!("Folder picker not implemented for non-Windows platforms");
        Err("Folder picker is only supported on Windows in this version".to_string())
    }
}

#[tauri::command]
pub fn open_devtools(window: tauri::WebviewWindow) {
    window.open_devtools();
}

// Windows：用 ShellExecuteW 打开目录（等价资源管理器双击），失败再回退 explorer.exe。
// 注意：不要给 explorer.exe 的 spawn 加 CREATE_NO_WINDOW —— 实测在部分环境下
// CreateProcess 会返回 os error 50（「不支持该请求」），导致点「开目录」和下载完成后
// 自动打开目录都静默失败（v26.12.2304 用户日志实录）。explorer 是 GUI 程序，本身不会闪黑框。
#[cfg(windows)]
fn open_directory_native(folder: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> *mut core::ffi::c_void;
    }

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide("open");
    let target = wide(folder);
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    if (ret as isize) > 32 {
        tracing::info!("Explorer launched for folder (ShellExecuteW): {}", folder);
        return Ok(());
    }
    tracing::warn!("ShellExecuteW 打开目录返回 {}，回退 explorer.exe：{}", ret as isize, folder);

    match std::process::Command::new("explorer.exe").arg(folder).spawn() {
        Ok(_child) => {
            tracing::info!("Explorer launched for folder: {}", folder);
            Ok(())
        }
        Err(e) => {
            let msg = format!("无法启动资源管理器: {}", e);
            tracing::error!("{}", msg);
            Err(msg)
        }
    }
}

#[tauri::command]
pub async fn open_folder(file_path: String) -> Result<(), String> {
    use std::path::Path;

    tracing::info!("open_folder called with: {}", file_path);

    // 基础校验：仅拒绝明显的路径穿越，避免打开非预期目录。
    // 注意：实际打开走 ShellExecuteW / explorer.exe 直接传参（非 shell），
    // 不存在命令注入风险，因此无需拒绝 ( ) $ ` 等合法出现在路径中的字符
    // （例如 "Program Files (x86)"）。
    if file_path.contains("..") {
        return Err("Path contains invalid characters".to_string());
    }

    // Get parent directory from file path
    let path = Path::new(&file_path);
    let folder = path.parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| file_path.clone());

    let folder = if folder.is_empty() { file_path.clone() } else { folder };
    tracing::info!("Opening folder: {}", folder);

    #[cfg(windows)]
    {
        // 先校验目标文件夹是否真实存在，给出比 explorer 弹窗更友好的错误。
        if !Path::new(&folder).is_dir() {
            let msg = format!("文件夹不存在或不是目录: {}", folder);
            tracing::error!("{}", msg);
            return Err(msg);
        }
        open_directory_native(&folder)?;
    }

    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        std::process::Command::new("open").arg(&folder).spawn().ok();
        #[cfg(target_os = "linux")]
        std::process::Command::new("xdg-open").arg(&folder).spawn().ok();
    }

    Ok(())
}

#[tauri::command]
pub fn open_extension_folder(app: tauri::AppHandle) -> Result<(), String> {
    // 安装目录下的 extension/ 文件夹（nsis resources 映射），explorer 打开供用户"加载已解压扩展"
    let res = app.path().resource_dir().map_err(|e| e.to_string())?;
    let ext_dir = res.join("extension");
    #[cfg(windows)]
    {
        let folder = ext_dir.to_string_lossy().to_string();
        let msg = format!("打开文件夹失败: 目录不存在: {}", folder);
        if !ext_dir.is_dir() {
            return Err(msg);
        }
        open_directory_native(&folder)?;
    }
    #[cfg(not(windows))]
    {
        let _ = ext_dir;
    }
    Ok(())
}


// ===========================================================================
// BitTorrent / 磁力下载命令（librqbit 嵌入式会话，见 torrent.rs）
// ===========================================================================

/// 添加磁力链接或 .torrent 文件下载任务。
/// source: "magnet:?xt=..." / "http(s)://.../x.torrent" / 本地 ".torrent 文件路径"
/// save_dir 可选（缺省用用户首选下载目录）
/// only_files 可选：只下载这些文件索引（来自 bt_get_file_list 的 files[].index）；
///   None = 全量下载（旧行为，HTTP 路由 / 用户确认降级走这条）
/// metadata_cache_key 可选：bt_get_file_list 返回的 info_hash，命中进程内缓存可跳过二次 metadata 互换
#[tauri::command]
pub async fn bt_add_torrent(
    source: String,
    save_dir: Option<String>,
    only_files: Option<Vec<usize>>,
    metadata_cache_key: Option<String>,
) -> Result<serde_json::Value, String> {
    let default_dir = std::path::PathBuf::from(get_default_save_dir());
    crate::torrent::add_torrent(source, save_dir, default_dir, only_files, metadata_cache_key).await
}

/// 取磁力 / .torrent 内的完整文件清单（走 list_only 真实换 metadata，不下载）。
/// 返回 { info_hash, name, can_download, reason?, message, total_bytes, file_count, seen_peers, files[] }，
/// files[i] = { index, name, components[], length }。index 即 bt_add_torrent.only_files 的索引契约。
/// can_download=false（reason="no_metadata"）表示当前拿不到清单，前端应弹确认让用户决定是否降级全量。
#[tauri::command]
pub async fn bt_get_file_list(source: String) -> Result<serde_json::Value, String> {
    let default_dir = std::path::PathBuf::from(get_default_save_dir());
    crate::torrent::get_file_list(source, default_dir).await
}

// Phase 2（下载中改选，接口已预留）：librqbit 支持运行时改选
// Session::update_only_files(&handle, &HashSet<usize>)，实现即下述命令，本期不做。
// #[tauri::command]
// pub async fn bt_set_only_files(id: String, only_files: Vec<usize>) -> Result<(), String> {
//     crate::torrent::set_only_files(&id, only_files).await
// }

/// 列出所有 BT 任务（含进度/速度/状态）
#[tauri::command]
pub fn bt_list_tasks() -> Vec<serde_json::Value> {
    crate::torrent::list_tasks()
}

/// 添加前快速预检磁力资源是否有活跃做种者（走 librqbit list_only 真实取 metadata，不下载）。
/// 返回 { can_download: bool, reason?, name?, file_count?, total_bytes?, seen_peers?, message }。
/// can_download=false 表示资源当前无活跃做种者，前端应弹确认让用户决定是否仍添加。
#[tauri::command]
pub async fn bt_precheck(source: String) -> Result<serde_json::Value, String> {
    let default_dir = std::path::PathBuf::from(get_default_save_dir());
    crate::torrent::precheck_torrent(source, default_dir).await
}

/// 查询单个 BT 任务状态
#[tauri::command]
pub fn bt_task_stats(id: String) -> Option<serde_json::Value> {
    crate::torrent::task_stats(&id)
}

/// 暂停 BT 任务
#[tauri::command]
pub async fn bt_pause(id: String) -> Result<(), String> {
    crate::torrent::pause_task(&id).await
}

/// 恢复 BT 任务
#[tauri::command]
pub async fn bt_resume(id: String) -> Result<(), String> {
    crate::torrent::resume_task(&id).await
}

/// 删除 BT 任务（停止下载，不删已下载文件）
#[tauri::command]
pub async fn bt_remove(id: String) -> Result<(), String> {
    crate::torrent::remove_task(&id).await
}

// ===========================================================================
// 单元测试：settings.json 持久化与首次提示判定
// ===========================================================================
#[cfg(test)]
mod settings_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_settings_path() -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "lele_settings_test_{}_{}.json",
            std::process::id(),
            n
        ))
    }

    struct TempFile(PathBuf);
    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    #[test]
    fn no_settings_file_needs_prompt() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        assert!(needs_download_dir_prompt_at(&p));
    }

    #[test]
    fn existing_download_dir_skips_prompt() {
        // 老版本用户：settings.json 里已有 download_dir（没有 dir_prompted）也不该再提示
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        save_download_dir_at(&p, "D:/Downloads").unwrap();
        assert!(!needs_download_dir_prompt_at(&p));
        assert_eq!(
            read_settings_at(&p).get("download_dir").and_then(|v| v.as_str()),
            Some("D:/Downloads")
        );
    }

    #[test]
    fn dir_prompted_flag_skips_prompt_without_dir() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        write_settings_at(&p, &serde_json::json!({ "dir_prompted": true })).unwrap();
        assert!(!needs_download_dir_prompt_at(&p));
    }

    #[test]
    fn save_download_dir_preserves_other_fields() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        write_settings_at(
            &p,
            &serde_json::json!({ "dir_prompted": true, "keep_me": 42 }),
        )
        .unwrap();
        save_download_dir_at(&p, "E:/Files").unwrap();
        let v = read_settings_at(&p);
        assert_eq!(v.get("download_dir").and_then(|x| x.as_str()), Some("E:/Files"));
        assert_eq!(v.get("dir_prompted").and_then(|x| x.as_bool()), Some(true));
        assert_eq!(v.get("keep_me").and_then(|x| x.as_i64()), Some(42));
    }

    #[test]
    fn mark_download_dir_configured_sets_flag_and_dir() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        mark_download_dir_configured_at(&p, "F:/MyDownloads").unwrap();
        let v = read_settings_at(&p);
        assert_eq!(v.get("download_dir").and_then(|x| x.as_str()), Some("F:/MyDownloads"));
        assert_eq!(v.get("dir_prompted").and_then(|x| x.as_bool()), Some(true));
        assert!(!needs_download_dir_prompt_at(&p));
    }

    #[test]
    fn corrupt_settings_falls_back_to_empty() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        fs::write(&p, "{not valid json").unwrap();
        assert!(needs_download_dir_prompt_at(&p));
        assert_eq!(read_settings_at(&p), serde_json::json!({}));
        // 损坏文件仍可被覆盖修复
        save_download_dir_at(&p, "G:/Downloads").unwrap();
        assert_eq!(
            read_settings_at(&p).get("download_dir").and_then(|x| x.as_str()),
            Some("G:/Downloads")
        );
    }

    #[test]
    fn blank_dir_is_not_persisted() {
        let p = temp_settings_path();
        let _g = TempFile(p.clone());
        save_download_dir_at(&p, "   ").unwrap();
        assert!(!p.exists());
        assert!(needs_download_dir_prompt_at(&p));
    }
}
