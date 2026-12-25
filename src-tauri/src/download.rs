// Download Engine - Multi-threaded chunked download
use crate::db::Database;
use futures_util::stream::TryStreamExt;
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock as TokioRwLock;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadTask {
    pub id: String,
    pub url: String,
    pub filename: String,
    pub total_size: u64,
    pub downloaded_size: u64,
    pub speed: f64,
    pub status: DownloadStatus,
    pub progress: f64,
    pub thread_count: usize,
    pub retry_count: u32,
    pub max_retries: u32,
    pub created_at: String,
    pub completed_at: Option<String>,
    pub error: Option<String>,
    pub save_path: String,
    // 分享链接场景的自定义请求头（Cookie / Referer / Authorization 等）。
    // 关键：`#[serde(skip)]` 确保该字段不序列化 —— 不进 SQLite、不进前端事件、
    // 不进日志。凭证仅在本次下载任务的内存中存活，下载结束/任务移除即从内存释放。
    #[serde(skip)]
    pub headers: Option<HashMap<String, String>>,
    // 任务来源标识："direct"（旧直链路径）/ "share-link"（分享链接增强路径）。
    // 可持久化、无敏感信息，仅用于前端打标签。
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DownloadStatus {
    Pending,
    Downloading,
    Paused,
    Completed,
    Failed,
}

impl Default for DownloadStatus {
    fn default() -> Self {
        Self::Pending
    }
}

fn get_available_space(path: &str) -> Result<u64, String> {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        
        let wide_path: Vec<u16> = OsStr::new(path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        
        let mut free_bytes_available: u64 = 0;
        let mut total_bytes: u64 = 0;
        let mut total_free_bytes: u64 = 0;
        
        unsafe {
            let result = windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide_path.as_ptr(),
                &mut free_bytes_available,
                &mut total_bytes,
                &mut total_free_bytes,
            );
            
            if result == 0 {
                return Err("Get disk space failed".to_string());
            }
        }
        
        Ok(free_bytes_available)
    }
    
    #[cfg(not(windows))]
    {
        Ok(1024 * 1024 * 1024 * 100)
    }
}

fn check_disk_space(path: &str, estimated_size: u64) -> Result<(), String> {
    let available = get_available_space(path)?;
    let required = std::cmp::max(estimated_size + 1024 * 1024 * 100, (estimated_size as f64 * 1.1) as u64);
    
    if available < required {
        return Err(format!(
            "Disk space insufficient: available {} / required {}",
            format_bytes_simple(available),
            format_bytes_simple(required)
        ));
    }
    Ok(())
}

fn format_bytes_simple(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = KB * 1024;
    const GB: u64 = MB * 1024;
    
    if bytes >= GB {
        format!("{:.2} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.2} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.2} KB", bytes as f64 / KB as f64)
    } else {
        format!("{} B", bytes)
    }
}

/// 清洗文件名：去除路径分隔符、Windows/macOS 非法字符与控制字符，
/// 并剥离目录部分（防止 content-disposition / URL 中的路径穿越）。
fn sanitize_filename(name: &str) -> String {
    let base = name
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(name);

    let illegal: &[char] = &['/', '\\', ':', '*', '?', '"', '<', '>', '|', '\0'];
    let mut out: String = base
        .chars()
        .filter(|c| !illegal.contains(c) && !c.is_control())
        .collect();

    // 去除首尾空白与句点（Windows 不允许文件名以 . 结尾）
    let trimmed = out.trim().trim_matches('.');
    out = trimmed.to_string();

    // 限制长度，避免超长文件名
    if out.len() > 200 {
        let mut cut = out;
        let _ = cut.split_off(200);
        out = cut;
    }
    out
}

/// 判断字符串是否「形似 URL query 串」——例如 Chrome 在 downloads.onCreated
/// 时刻从 URL 推导出的文件名 `format=epub&lang=zh&page=...`（维基文库
/// ws-export 导出链接整条 URL 都是 query，Anubis 挑战通过前 Chrome 只能推导出
/// 这个串）。这种串不是真实文件名：真实名在响应头 content-disposition 里，
/// 应由 extract_filename 解析。
/// 判定标准（与扩展侧 looksLikeUrlQueryString 一致）：
/// - 同时含 `=` 与 `&`；或
/// - 以 `?` 开头；或
/// - 含 `%` 且 percent-decode 后含 `=`（如 `page=%E4%B8%AD...` 形态）。
/// 纯函数、可单测；正常文件名（`中山狼傳.epub`、`download` 等）不得命中。
fn looks_like_url_query_string(s: &str) -> bool {
    if s.starts_with('?') {
        return true;
    }
    if s.contains('=') && s.contains('&') {
        return true;
    }
    s.contains('%') && percent_decode(s).contains('=')
}

/// 选择最终文件名：
/// - 调用方显式指定的真实文件名优先（如网盘解析拿到的服务器文件名，可能含中文/括号）；
/// - 为空/纯空白、或形似 URL query 串（onCreated 时刻 Chrome 的 URL 推导名）时返回
///   None，由调用方回退到 extract_filename（从 content-disposition 拿真实名）。
/// 抽成纯函数便于单测，避免百度直链末段哈希串被当成文件名。
fn pick_explicit_filename(explicit: Option<&str>) -> Option<String> {
    explicit
        .filter(|s| !s.trim().is_empty())
        .filter(|s| !looks_like_url_query_string(s))
        .map(|s| {
            // 显式名（扩展 item.filename / 网盘透传）可能是 percent 编码，先安全解码一次再清洗
            let cleaned = sanitize_filename(&percent_decode_filename(s));
            if cleaned.is_empty() {
                "download".to_string()
            } else {
                cleaned
            }
        })
}

/// 下载同名文件时避免互相覆盖：若 `dir/filename` 已存在，自动改名保留全部。
/// 例：ACM.jpg 已存在 → ACM_001.jpg；ACM_001.jpg 也已存在 → ACM_002.jpg。
/// 序号至少 3 位零填充，超过 999 顺延更多位；遇已占用序号自动跳过。
pub fn resolve_unique_path(dir: &str, filename: &str) -> PathBuf {
    let dir_pb = PathBuf::from(dir);
    let first = dir_pb.join(filename);
    if !first.exists() {
        return first;
    }
    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path.extension().map(|e| e.to_string_lossy().into_owned());
    let ext_suffix = ext.map(|e| format!(".{}", e)).unwrap_or_default();
    let mut n: u32 = 1;
    loop {
        let cand = dir_pb.join(format!("{}_{:03}{}", stem, n, ext_suffix));
        if !cand.exists() {
            return cand;
        }
        n = n.saturating_add(1);
        if n > 999_999 {
            // 极端兜底：用纳秒时间戳避免死循环
            let t = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            return dir_pb.join(format!("{}_{}{}", stem, t, ext_suffix));
        }
    }
}

/// 与 `resolve_unique_path` 逻辑一致，但唯一性判断同时考虑：
/// 1) 磁盘上已存在的文件；
/// 2) `reserved` 中已被其他 in-flight 任务占用的绝对路径。
///
/// 用于 one_shot 改名块：并发同名任务在 tasks 写锁内各自收集「其他任务已占用的
/// save_path」并串行算路径，后者能看到前者刚写入的路径而顺延 _001/_002，
/// 避免两个 writer 在 File::create 之前都看到目标不存在、选中同一路径互相覆盖。
/// `resolve_unique_path` 本身保持不变（其它调用点不受影响）。
fn resolve_unique_path_reserving(
    dir: &str,
    filename: &str,
    reserved: &HashSet<String>,
) -> PathBuf {
    let path_key = |p: &PathBuf| p.to_string_lossy().to_string();

    let dir_pb = PathBuf::from(dir);
    let first = dir_pb.join(filename);
    if !first.exists() && !reserved.contains(&path_key(&first)) {
        return first;
    }
    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path.extension().map(|e| e.to_string_lossy().into_owned());
    let ext_suffix = ext.map(|e| format!(".{}", e)).unwrap_or_default();
    let mut n: u32 = 1;
    loop {
        let cand = dir_pb.join(format!("{}_{:03}{}", stem, n, ext_suffix));
        if !cand.exists() && !reserved.contains(&path_key(&cand)) {
            return cand;
        }
        n = n.saturating_add(1);
        if n > 999_999 {
            let t = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            return dir_pb.join(format!("{}_{}{}", stem, t, ext_suffix));
        }
    }
}

/// 解析 content-disposition 头：优先 RFC 5987 `filename*=UTF-8''...`（Unicode），
/// 再回退到传统 `filename="..."`。两者都无则返回 None。
///
/// 契约：本函数是 header 来源的**唯一解码点**——两分支都在此解码一次后返回，
/// 输出保证「已解码」。下游（resolve_one_shot_filename / extract_filename）不得再解，
/// 否则双重编码串（如 `%2520`）会被二次解开成空格。
fn parse_content_disposition(disposition: &str) -> Option<String> {
    for seg in disposition.split(';') {
        let seg = seg.trim();
        if seg.to_lowercase().starts_with("filename*=") {
            let val = &seg["filename*=".len()..];
            // 形如 UTF-8''%E4%B8%AD%E6%96%87.txt
            if let Some(encoded) = val.splitn(2, "''").nth(1) {
                let decoded = percent_decode_filename(encoded);
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    if let Some(name) = disposition.split("filename=").nth(1) {
        let name = name.split(';').next().unwrap_or(name);
        let name = name.trim_matches('"').trim_matches('\'').trim();
        if !name.is_empty() {
            // 传统分支同样在此解码一次，保证输出「已解码」的统一契约。
            return Some(percent_decode_filename(name));
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

/// 对「可能是 percent 编码」的文件名安全地解码一次（BugFix 12-18：home_PVE%E6%81%B4%E6%80%BB）。
///
/// 下载链路上多条来源都可能把中文写成 `%E6%81%B4...` 形式而从未解码：
/// - content-disposition 的传统 `filename="..."` 分支（`filename*` RFC5987 分支已解码）；
/// - URL 末段兜底（`url::Url::path_segments()` 返回的是 percent 编码形态）；
/// - 扩展透传的显式名（Chrome 从 URL 推导 `item.filename` 时可能保留编码）。
///
/// 只在「确实含合法 `%XX`、解码后字节是严格合法 UTF-8、且结果与原串不同」时才采用解码值，
/// 否则原样返回。以下情形保持不变：
/// - 已解码的中文真名（网盘解析透传，本就没有 `%`）；
/// - 文件名里字面的 `%` 后跟非 hex（不构成有效编码，不变）；
/// - 解码后非 UTF-8（如 `%E6%81` 被截断）——保留原文而非产生 replacement char。
///
/// ⚠️ 非幂等：本函数只解码一层（f(x)≠x 时替换），**不保证 f(f(x))=f(x)**。
/// 双重编码串会被逐层解开，例如 `%2520abc.txt` → 一次 `%20abc.txt` → 两次 ` abc.txt`。
/// 因此调用方契约是「每个来源恰好解码一次」：`parse_content_disposition`（含 RFC5987 分支）
/// 与 `query_pairs()` 已在各自入口解过一层，下游不得再解；只有 URL 末段兜底（`path_segments`
/// 返回编码形态）与扩展透传的显式名才在汇聚点解一次。禁止对同一串重复调用本函数。
fn percent_decode_filename(name: &str) -> String {
    let bytes = name.as_bytes();
    // 快速路径：没有任何合法 `%XX` 序列时零分配直接返回。
    let has_escape = (0..bytes.len().saturating_sub(2))
        .any(|i| bytes[i] == b'%' && hex_val(bytes[i + 1]).is_some() && hex_val(bytes[i + 2]).is_some());
    if !has_escape {
        return name.to_string();
    }

    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    match String::from_utf8(out) {
        Ok(decoded) if decoded != name => decoded,
        _ => name.to_string(),
    }
}

/// 从「下载那一次 GET」的响应头里解析一次性签名 URL（Google Slides /export/）
/// 的真实文件名。主路径是 content-disposition（filename* RFC5987 优先），
/// 缺失时退到 URL 末段（文档 ID）并按 exportFormat / content-type 补正确后缀。
///
/// 关键：只消费真实下载 GET 已返回的 headers，零额外请求——one_shot token 只能用
/// 一次，任何额外探测都会让真下载 400。纯函数，便于用活体响应头样本单测。
fn resolve_one_shot_filename(
    url: &str,
    disposition: Option<&str>,
    content_type: Option<&str>,
) -> Option<String> {
    // 主路径：content-disposition（parse_content_disposition 内 filename* 优先）
    let from_header = disposition.and_then(parse_content_disposition);
    let had_header = from_header.is_some();

    // 兜底 stem：URL 末段（Google 签名 URL 末段即文档 ID，无后缀）
    let stem_source = match from_header {
        Some(name) => name,
        None => url::Url::parse(url).ok().and_then(|u| {
            u.path_segments()
                .and_then(|segments| segments.last().map(|s| s.to_string()))
        })?,
    };

    // 解码责任按来源分摊，每个来源恰好一次：
    // - header 来源（had_header）已由 parse_content_disposition 解码，禁止二次解码；
    // - URL 末段兜底（path_segments 返回 percent 编码形态）在此解码一次。
    let stem = if had_header {
        stem_source
    } else {
        percent_decode_filename(&stem_source)
    };
    let name = sanitize_filename(&stem);
    if name.is_empty() {
        return None;
    }

    // 已有合法后缀（如「FAR EAST FALL 2027.pptx」）直接返回
    let has_ext = Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| !e.is_empty())
        .unwrap_or(false);
    if has_ext {
        return Some(name);
    }

    // 无后缀：按 exportFormat 查询参数 / content-type 补全正确后缀
    if let Some(ext) = export_extension_for(url, content_type) {
        return Some(format!("{}.{}", name, ext));
    }

    // 极端：有真实名但推不出后缀（如纯文件名无后缀）→ 至少保留真实名
    if had_header {
        return Some(name);
    }
    None
}

/// 按 Google 导出 URL 的 `exportFormat` 查询参数或响应 content-type 推断后缀。
/// 纯函数、可单测；两者都识别不了返回 None。
fn export_extension_for(url: &str, content_type: Option<&str>) -> Option<&'static str> {
    if let Ok(parsed) = url::Url::parse(url) {
        for (k, v) in parsed.query_pairs() {
            if k == "exportFormat" || k == "format" {
                let ext = match v.to_ascii_lowercase().as_str() {
                    "pptx" => "pptx",
                    "odp" => "odp",
                    "pdf" => "pdf",
                    "txt" => "txt",
                    "jpeg" | "jpg" => "jpg",
                    "png" => "png",
                    "svg" => "svg",
                    "docx" => "docx",
                    "xlsx" => "xlsx",
                    "html" | "htm" => "html",
                    "zip" => "zip",
                    _ => "",
                };
                if !ext.is_empty() {
                    return Some(ext);
                }
            }
        }
    }

    let ct = content_type?
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = match ct.as_str() {
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "application/vnd.oasis.opendocument.presentation" => "odp",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/html" => "html",
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/svg+xml" => "svg",
        "application/zip" => "zip",
        _ => "",
    };
    if ext.is_empty() { None } else { Some(ext) }
}

/// `Content-Type` → 文件扩展名（白名单，第二套映射，与 `export_extension_for` 用途不同：
/// 那个服务 Google Slides 导出格式，这个服务「URL 里没有扩展名」的普通下载）。
///
/// **为什么需要它**：图片 CDN / 动态变换站点（Cloudinary、Imgix、Shopify、Next.js
/// image optimizer、AWS image optimization）的 URL 是「变换参数 + 资产 ID」，路径末段
/// 天生没有点号，并且**不返回 content-disposition**；而同一 URL 因 `Accept` 不同会返回
/// avif/webp/jpeg（响应头带 `vary: accept`），所以服务端也无法在路径里写死后缀。
/// 实测样例（2026-12-02）：
/// `https://media.neimanmarcus.com/f_auto,q_auto:low,ar_4:5,c_fill,dpr_2.0,w_1200/01/nm_5721220_100880_c`
/// 带浏览器 Accept → `image/avif`(280KB)，不带 → `image/jpeg`(582KB)，两者都无
/// `Content-Disposition`。此时唯一可靠的扩展名来源就是响应 `Content-Type`。
///
/// **刻意不收** `application/octet-stream`（不可判定，猜错比不猜更糟）与
/// `text/html`（错误页 / 挑战页也长这样，给它命名成 .html 只会让排查更乱）。
fn extension_for_content_type(content_type: Option<&str>) -> Option<&'static str> {
    let ct = content_type?
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = match ct.as_str() {
        // 图片：avif/webp 是 f_auto 协商最常见的结果，旧映射表里缺这两种
        "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/tiff" => "tiff",
        "image/heic" => "heic",
        "image/svg+xml" => "svg",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        // 音视频
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "audio/mpeg" => "mp3",
        "audio/mp4" => "m4a",
        "audio/ogg" => "ogg",
        // 文档 / 归档 / 结构化文本
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "application/json" => "json",
        "text/plain" => "txt",
        "text/csv" => "csv",
        "application/epub+zip" => "epub",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        _ => "",
    };
    if ext.is_empty() { None } else { Some(ext) }
}

/// 文件名没有扩展名时按 `Content-Type` 补一个；其余情况**原样返回**（保证既有行为零变化）。
///
/// 判定「有没有扩展名」用 `Path::extension()`：`nm_5721220_100880_c` → None（要补），
/// `中山狼傳.epub` → Some("epub")（不动），`v1.2` → Some("2")（当已有后缀，不动，属可接受误差）。
fn ensure_extension(name: &str, content_type: Option<&str>) -> String {
    if name.is_empty() || Path::new(name).extension().is_some() {
        return name.to_string();
    }
    match extension_for_content_type(content_type) {
        Some(ext) => format!("{}.{}", name, ext),
        None => name.to_string(),
    }
}

#[derive(Debug, Clone)]
pub struct DownloadConfig {
    pub max_threads: usize,
    pub max_concurrent: usize,
    pub speed_limit_kb: u64,
}

impl Default for DownloadConfig {
    fn default() -> Self {
        Self {
            max_threads: 16,
            max_concurrent: 3,
            speed_limit_kb: 0,
        }
    }
}

/// 共享令牌桶限速器：同一任务的所有分片共享一把限速器，
/// 保证聚合速率不超过 speed_limit（0 表示不限速）。
/// limit_bps 用 Arc<AtomicU64> 共享，acquire 每次动态读取，
/// 因此设置变更（含下载中改限速）能通过 manager 的共享 atomic 实时生效。
#[derive(Clone)]
struct RateLimiter {
    limit_bps: Arc<AtomicU64>, // 每秒字节数，0 = 不限速
    state: Arc<TokioMutex<RateState>>,
}

struct RateState {
    last_update: Instant,
    tokens: f64, // 当前可用字节额度
}

impl RateLimiter {
    fn new(limit_bps: Arc<AtomicU64>) -> Self {
        let initial = limit_bps.load(Ordering::Relaxed);
        RateLimiter {
            limit_bps,
            state: Arc::new(TokioMutex::new(RateState {
                last_update: Instant::now(),
                tokens: initial as f64,
            })),
        }
    }

    /// 申请 n 字节的发送额度；若超过限速则异步等待直到额度足够。
    async fn acquire(&self, n: u64) {
        let limit = self.limit_bps.load(Ordering::Relaxed);
        if limit == 0 {
            return;
        }
        let n = n as f64;
        let limit_f = limit as f64;
        loop {
            let mut st = self.state.lock().await;
            let now = Instant::now();
            let elapsed = now.duration_since(st.last_update).as_secs_f64();
            st.last_update = now;
            // 经过时间补充额度；限制最大囤积（突发上限 = 1 秒额度，或单次请求量，避免大块死锁）
            let cap = limit_f.max(n);
            st.tokens = (st.tokens + elapsed * limit_f).min(cap);
            if st.tokens >= n {
                st.tokens -= n;
                return;
            }
            let deficit = (n - st.tokens) / limit_f;
            drop(st);
            tokio::time::sleep(Duration::from_secs_f64(deficit)).await;
        }
    }
}

/// 按**调用当时**的系统代理设置新建 HTTP 客户端。
///
/// 为什么不能缓存 `reqwest::Client`（2026-12-25 实测事故）：
/// reqwest 0.12 默认开启 `system-proxy` 特性，它在 **Client 构建那一刻**读一次
/// Windows 注册表 `Internet Settings`（`ProxyEnable`/`ProxyServer`）并固化进该 Client。
/// 用户在 App 启动时开着 VPN/代理（系统代理指向 `127.0.0.1:10808`），随后关掉代理软件，
/// 旧 Client 仍会一直往已无人监听的 10808 发请求 → 所有下载都报
/// `error sending request for url (...)`（netstat 实测 SYN_SENT 到 127.0.0.1:10808，
/// 约 4 秒 SYN 重试后失败），而浏览器/curl 都正常。
/// 因此改为每个下载任务 / 探测按当下系统代理状态新建 Client，与浏览器行为一致：
/// 关掉代理后立即直连，开启代理后新任务自动走代理。
fn new_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("LeLe-Download/1.0")
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .no_gzip()
        .no_deflate()
        .no_brotli()
        .build()
        .unwrap_or_default()
}

pub struct DownloadManager {
    tasks: Arc<TokioRwLock<HashMap<String, DownloadTask>>>,
    cancel_flags: Arc<TokioRwLock<HashMap<String, Arc<AtomicBool>>>>,
    app_handle: tauri::AppHandle,
    // 任务持久化：one_shot 下载改真实文件名后需回写 filename/save_path，
    // 否则重启恢复（restore_task）又会显示文档 ID 旧名。
    db: Option<Arc<TokioRwLock<Database>>>,
    config: Arc<TokioRwLock<DownloadConfig>>,
    // 共享限速值（字节/秒，0=不限速）：所有进行中下载的限速器引用同一份，
    // 设置变更时实时更新，使"下载中改限速"也能立即生效。
    speed_limit_bps: Arc<AtomicU64>,
    // 不再缓存 reqwest::Client：见 new_http_client() 注释（系统代理快照会过期）。
    // 并发控制：当前活跃下载数 + 等待通知（可在设置中动态调整上限）
    active_count: Arc<AtomicUsize>,
    concurrency_notify: Arc<tokio::sync::Notify>,
}


async fn stream_next_with_retry<S, T, E>(
    stream: &mut S,
    max_retries: u32,
) -> Result<Option<T>, Box<dyn std::error::Error + Send + Sync>>
where
    S: futures_util::stream::Stream<Item = Result<T, E>> + Unpin,
    E: std::error::Error + Send + Sync + 'static,
{
    let mut last_err: Option<Box<dyn std::error::Error + Send + Sync>> = None;
    for attempt in 0..=max_retries {
        match stream.try_next().await {
            Ok(Some(chunk)) => return Ok(Some(chunk)),
            Ok(None) => return Ok(None),
            Err(e) => {
                tracing::warn!("Stream read failed (attempt {}/{}): {}", attempt + 1, max_retries + 1, e);
                last_err = Some(Box::new(e));
                if attempt < max_retries {
                    tokio::time::sleep(std::time::Duration::from_millis(500 * (attempt + 1) as u64)).await;
                }
            }
        }
    }
    Err(last_err.unwrap())
}

/// 将调用方传入的自定义请求头逐个附加到 reqwest 请求上。
/// 不修改全局 `client`，天然满足「一次性、仅本次」语义。
/// 引擎自行管理的头（Host / Range / Content-Length / Proxy-* 等）已在桥接处
/// `sanitize_headers` 剔除，这里只做纯附加（不打印任何头内容，符合凭证不落日志硬约束）。
fn with_headers(
    builder: reqwest::RequestBuilder,
    headers: &Option<HashMap<String, String>>,
) -> reqwest::RequestBuilder {
    let mut builder = builder;
    if let Some(h) = headers {
        for (k, v) in h.iter() {
            builder = builder.header(k.clone(), v.clone());
        }
    }
    builder
}

/// Anubis（within.website）工作量证明挑战页特征串（比对时统一转小写）。
/// 命中任意一个即认为响应体是挑战页而非文件内容。
/// 实证：ws-export.wmcloud.org 对浏览器 UA 返回 7534 字节挑战页，
/// 头部即含 `anubis_challenge` / `within.website` /
/// `Making sure you're not a bot!` / `xess.min.css`。
const ANUBIS_CHALLENGE_SIGNATURES: [&str; 4] = [
    "anubis_challenge",
    "within.website",
    "making sure you're not a bot",
    "xess.min.css",
];

/// 嗅探响应体前 4096 字节是否命中 Anubis 挑战页特征（大小写不敏感）。
/// 纯函数、可单测。本函数是 F1 原生 UA 重试的唯一触发判据（发版前收紧：
/// content-type text/html 或项已移除，因会误伤合法 .html 文件下载）——
/// 因此「合法 HTML 不得命中」是承重属性：EPUB（`PK\x03\x04`）/ PDF（`%PDF`）
/// 等二进制文件头、普通网页/错误页 HTML 与空切片一律 false。
fn looks_like_anubis_challenge(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(4096)];
    let text = String::from_utf8_lossy(head).to_lowercase();
    ANUBIS_CHALLENGE_SIGNATURES
        .iter()
        .any(|sig| text.contains(sig))
}

/// 用户自定义头里是否实际携带 UA 头（key 大小写无关）。
/// 仅当主请求带了浏览器 UA 时 Anubis 才返回挑战页——此时「用原生 UA 重试 /
/// 再探测」才有意义；主请求本就是原生 UA（headers 无 UA 键）还被挑战，
/// 拿同样的原生 UA 再试一次毫无意义（直接判失败）。
fn headers_have_user_agent(headers: &Option<HashMap<String, String>>) -> bool {
    headers
        .as_ref()
        .map(|h| h.keys().any(|k| k.trim().eq_ignore_ascii_case("user-agent")))
        .unwrap_or(false)
}

/// 完成标记前的字节数校正（纯函数，便于单测）：
/// - content-length 缺失（total_size==0，Anubis 挑战页/分块编码响应均无
///   content-length）时，用实际下载字节回填 total_size，避免 UI 显示「0 B」；
/// - downloaded_size 一律采用实际下载字节数，不再覆盖成 total_size
///   （无 content-length 时 total_size 为 0，旧代码会把实际字节数冲掉）。
fn finalize_downloaded_sizes(total_size: u64, downloaded: u64) -> (u64, u64) {
    let final_total = if total_size == 0 && downloaded > 0 {
        downloaded
    } else {
        total_size
    };
    (final_total, downloaded)
}

/// 识别 Google Slides / Presentation 导出产生的「一次性签名 URL」。
///
/// 背景：用户在 Google Slides 点「文件 > 下载 > Microsoft PowerPoint (.pptx)」时，
/// 浏览器会 307 跳转到形如 `doc-*-slides.googleusercontent.com/export/...?...&token=...&dat=...`
/// 的一次性签名 URL。该签名 token 是一次性的：HEAD 请求会「消费」token（返回 200 +
/// content-length: 0 的空响应），随后的 GET 必然 400。因此必须在 HEAD 探测「之前」
/// 识别并绕过，直接走 GET（download_single）。
///
/// 判据（求稳，宁可少判不可误伤）：
/// - scheme 为 http/https；
/// - host 以 `.googleusercontent.com` 结尾（大小写无关）；
/// - path 含 `/export/`。
///
/// 覆盖范围：Slides/Presentation 等 path 含 `/export/` 的 googleusercontent 签名导出
/// （pptx/odp/jpg/png/svg 等）。注意 Google Docs / Sheets 的签名导出走 `/docs/` 路径
/// （如 `doc-0c-0k-docs.googleusercontent.com/docs/abc`），当前判据不覆盖；若后续遇到
/// 同类一次性签名问题，需另行扩展判据，此处不做无实证的扩大。
///
/// 精确性说明：
/// - 常规下载走 `/download?id=...`、头像走 `/image`，均不含 `/export/`；
/// - `drive.usercontent.google.com` 属于 `.google.com`，不匹配 `.googleusercontent.com`；
/// - 未跳转的 `docs.google.com/presentation/d/<id>/export/pdf` host 不匹配，PDF 行为不变；
/// - 即便偶发误判，跳过 HEAD 也只会退化为单线程下载（total_size 由 GET 响应或 F2
///   `finalize_downloaded_sizes` 回填），功能始终正确，损害仅限失去多线程加速。
/// 纯函数、可单测。
fn is_one_shot_signed_url(url: &str) -> bool {
    let parsed = match url::Url::parse(url) {
        Ok(u) => u,
        Err(_) => return false,
    };
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return false,
    }
    let host = match parsed.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    if !host.ends_with(".googleusercontent.com") {
        return false;
    }
    parsed.path().contains("/export/")
}

impl DownloadManager {
    pub fn new(app_handle: tauri::AppHandle, db: Arc<TokioRwLock<Database>>) -> Result<Self, Box<dyn std::error::Error>> {
        let config = DownloadConfig::default();
        Ok(Self {
            tasks: Arc::new(TokioRwLock::new(HashMap::new())),
            cancel_flags: Arc::new(TokioRwLock::new(HashMap::new())),
            app_handle,
            db: Some(db),
            config: Arc::new(TokioRwLock::new(config.clone())),
            speed_limit_bps: Arc::new(AtomicU64::new(0)),
            active_count: Arc::new(AtomicUsize::new(0)),
            concurrency_notify: Arc::new(tokio::sync::Notify::new()),
        })
    }

    pub async fn update_config(&self, max_threads: usize, max_concurrent: usize, speed_limit_kb: u64) {
        let mut cfg = self.config.write().await;
        cfg.max_threads = max_threads.max(1).min(32);
        cfg.max_concurrent = max_concurrent.max(1).min(10);
        cfg.speed_limit_kb = speed_limit_kb;
        // 实时更新共享限速 atomic，使进行中的下载也能立即应用新限速
        self.speed_limit_bps.store(speed_limit_kb.saturating_mul(1024), Ordering::Relaxed);
    }

    pub async fn create_download(
        &self,
        url: String,
        save_dir: String,
        headers: Option<HashMap<String, String>>,
        filename: Option<String>,
    ) -> Result<DownloadTask, String> {
        // 优先使用调用方显式指定的文件名（如网盘解析阶段拿到的服务器真实文件名），
        // 否则回退到 URL 末段推导。百度网盘直链末段是哈希串（如 b9979d...）、且不返回
        // content-disposition，直接拿末段当文件名会存成乱码；扩展在解析阶段已经拿到
        // 真实文件名并展示在面板，这里把它透传下来最可靠。
        let filename = match pick_explicit_filename(filename.as_deref()) {
            // 无扩展名的显式名（扩展透传的、由 Chrome 从 URL 推导的名字，如
            // `nm_5721220_100880_c`）按 content-type 补后缀——否则落盘就是无后缀
            // 文件，用户只能手动改名。已有后缀（含网盘解析的中文真名）零改动。
            Some(n) => self.append_extension_from_content_type(&url, &headers, n).await,
            None => self.extract_filename(&url, &headers).await?,
        };

        let save_path = PathBuf::from(&save_dir);
        fs::create_dir_all(&save_path).map_err(|e| e.to_string())?;

        if let Err(e) = check_disk_space(&save_dir, 100 * 1024 * 1024) {
            return Err(e);
        }

        // 使用配置中的线程数，使设置面板生效（不再硬编码 16）
        let thread_count = self.config.read().await.max_threads;

        // 来源标识：带自定义头（分享链接场景）记为 "share-link"，否则 "direct"（旧路径）。
        let source = if headers.is_some() {
            Some("share-link".to_string())
        } else {
            Some("direct".to_string())
        };

        let id = Uuid::new_v4().to_string();

        // ===== 跳过判定：「目标位置已有同大小文件」就不再下载 =====
        //
        // 现场（2026-12-08）：用户升级后浏览器恢复上次会话、重新发起一批 11 月已下过的
        // 下载，扩展逐一接管后 App 按同一文件名新建任务——而 `resolve_unique_path` 见
        // 目标已存在就顺延成 `_001`/`_002`，于是磁盘上出现两份同大小副本。
        //
        // 判定顺序（零额外开销是硬要求）：**先**看本地 `save_dir/filename` 是否存在且非空，
        // 不存在就直接走原逻辑、**不发任何探测请求**；只有本地确实有文件才发一次
        // `Range: bytes=0-0` 探远端真长（CloudFront 的 416 也能从 Content-Range 救回）。
        // 例外：一次性签名 URL（`*.googleusercontent.com/export/`）**一律不探测**——
        // 那个 GET 会把一次性 token 消费掉，随后正式下载只会拿到 400（见
        // should_probe_remote_for_skip 与 download_file 里的 one_shot 守卫）。
        //
        // 注意用「未顺延的原始目标路径」判定，而不是 `resolve_unique_path` 的产物：
        // 后者在文件已存在时必然指向一个不存在的 `_001`，判定永远不会命中——正是本 bug。
        //
        // 只在 create 阶段生效：`start_download` / `resume_download`（「重试」）不经过本函数，
        // 用户手动重试永远走真实下载路径，不会被这里拦住。
        let intended_path = PathBuf::from(&save_dir).join(&filename);
        let existing_len = fs::metadata(&intended_path)
            .ok()
            .map(|m| m.len())
            .filter(|n| *n > 0);
        if should_probe_remote_for_skip(existing_len, &url) {
            let remote_total = Self::probe_total_len(&new_http_client(), &url, &headers).await;
            if should_skip_existing(existing_len, remote_total) {
                // 两者都已知且相等（should_skip_existing 的语义），这里取本地长度即可。
                let size = existing_len.unwrap_or(0);
                let task = build_skipped_existing_task(
                    id.clone(),
                    url.clone(),
                    filename.clone(),
                    size,
                    thread_count,
                    intended_path.to_string_lossy().to_string(),
                    headers.clone(),
                    source,
                );
                tracing::info!(
                    "[create_download] 本地已存在同大小文件（{} B），跳过下载: {}",
                    size,
                    task.save_path
                );
                self.tasks.write().await.insert(id.clone(), task.clone());
                self.cancel_flags
                    .write()
                    .await
                    .insert(id.clone(), Arc::new(AtomicBool::new(false)));
                // 落库：跳过也是一种终态（completed），重启后不会变回「待下载」。
                if let Some(db) = self.db.as_ref() {
                    if let Err(e) = db.read().await.insert_task(&task) {
                        tracing::warn!("[create_download] 跳过任务落库失败 id={}: {}", task.id, e);
                    }
                }
                let _ = self.app_handle.emit("download-created", &task);
                return Ok(task);
            }
        }

        let task = DownloadTask {
            id: id.clone(),
            url: url.clone(),
            filename: filename.clone(),
            total_size: 0,
            downloaded_size: 0,
            speed: 0.0,
            status: DownloadStatus::Pending,
            progress: 0.0,
            thread_count,
            retry_count: 0,
            max_retries: 3,
            created_at: chrono::Utc::now().to_rfc3339(),
            completed_at: None,
            error: None,
            save_path: resolve_unique_path(&save_dir, &filename)
                .to_string_lossy()
                .to_string(),
            headers: headers.clone(),
            source,
        };

        self.tasks.write().await.insert(id.clone(), task.clone());
        self.cancel_flags.write().await.insert(id.clone(), Arc::new(AtomicBool::new(false)));

        // ===== 统一落库（manager 层收口）=====
        // 前端 invoke 路径（commands::create_download）与 HTTP 桥接路径（main.rs `/download`
        // 分支）都从这里创建任务；此前只有前者调 insert_task，桥接下发的任务从不落库，
        // App 重启后列表里就消失了（用户实测「扩展下载完重启就没了」）。
        // `INSERT OR REPLACE` 幂等，commands 里原有的 insert_task 保留不删（零风险双保险）。
        // 跳过分支已在上面单独落库，此处只覆盖新建任务。
        if let Some(db) = self.db.as_ref() {
            if let Err(e) = db.read().await.insert_task(&task) {
                tracing::warn!("[create_download] 任务落库失败 id={}: {}", task.id, e);
            }
        }

        // 主动推送"任务已创建"事件：前端（含浏览器扩展下发的任务）据此立即刷新列表，
        // 否则只能等 download-progress/completed 事件——而它们只更新已有任务、无法新增，
        // 会导致通过扩展创建的任务延迟出现（甚至下载完成后才显示）。
        let _ = self.app_handle.emit("download-created", &task);

        Ok(task)
    }

    pub async fn start_download(
        &self,
        task_id: String,
    ) -> Result<(), String> {
        let task = {
            let tasks = self.tasks.read().await;
            tasks.get(&task_id).cloned().ok_or("Task not found")?
        };

        {
            let flags = self.cancel_flags.read().await;
            if let Some(flag) = flags.get(&task_id) {
                flag.store(false, Ordering::Relaxed);
            }
        }

        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.get_mut(&task_id) {
                t.status = DownloadStatus::Downloading;
                // 重试/续传开始时清掉上次失败的错误文案（避免“正在下载还挂着旧错误”）
                t.error = None;
            }
        }

        // clone 所有需要传入后台任务的共享 Arc 字段（&self 无法移入 'static spawn，必须先克隆）
        let (cancel_flags, tasks, app_handle, config, client, active_count, concurrency_notify, speed_limit, db) = (
            self.cancel_flags.clone(),
            self.tasks.clone(),
            self.app_handle.clone(),
            self.config.clone(),
            new_http_client(),
            self.active_count.clone(),
            self.concurrency_notify.clone(),
            self.speed_limit_bps.clone(),
            self.db.clone(),
        );

        tokio::spawn(async move {
            // 并发闸门：活跃数 < config.max_concurrent 才放行，否则等待空闲名额
            loop {
                let max = config.read().await.max_concurrent.max(1);
                let n = active_count.fetch_add(1, Ordering::Relaxed);
                if n < max {
                    break;
                }
                active_count.fetch_sub(1, Ordering::Relaxed);
                concurrency_notify.notified().await;
            }

            let result = Self::download_file(
                task_id.clone(),
                task.url.clone(),
                task.save_path.clone(),
                tasks.clone(),
                cancel_flags.clone(),
                app_handle.clone(),
                config.clone(),
                speed_limit,
                client,
                task.headers.clone(),
                db.clone(),
            ).await;

            // 释放并发名额并唤醒等待者
            active_count.fetch_sub(1, Ordering::Relaxed);
            concurrency_notify.notify_one();

            if let Err(e) = result {
                // 把「发送请求 / 连接」阶段的 reqwest 英文错误翻译成中文并标注为服务端问题，
                // 避免用户误以为是下载器坏了。
                // reqwest 的底层原因只存在于 source() 链中，需先拼接整条链再分类；
                // 未命中分类时回落到只有外壳的 e.to_string()，不向用户暴露内部链串。
                let top = e.to_string();
                // `e` 是 trait object（download_file 返回 Box<dyn Error + Send + Sync>）。
                // 仅当底层是 reqwest::Error 时才拼接 source() 链；其他错误（磁盘空间、
                // 分片失败等）退化为只有外壳的串——它们本就不是连接类错误。
                let full = if let Some(re) = e.downcast_ref::<reqwest::Error>() {
                    error_chain_string(re)
                } else {
                    top.clone()
                };
                // 日志同时写完整链（含 source）：2026-12-25 排查「error sending request」时
                // 只打外壳导致定位耗时，底层 os error / proxy 信息全被吞掉。
                if full != top {
                    tracing::error!("Download failed: {} | detail: {}", top, full);
                } else {
                    tracing::error!("Download failed: {}", top);
                }
                let err_msg = finalize_download_error(&top, &full);
                mark_failed_and_persist(&tasks, &db, &task_id, err_msg.clone()).await;
                let _ = app_handle.emit("download-failed", (&task_id, err_msg));
            }
        });

        Ok(())
    }

    async fn download_file(
        task_id: String,
        url: String,
        save_path: String,
        tasks: Arc<TokioRwLock<HashMap<String, DownloadTask>>>,
        cancel_flags: Arc<TokioRwLock<HashMap<String, Arc<AtomicBool>>>>,
        app_handle: tauri::AppHandle,
        config: Arc<TokioRwLock<DownloadConfig>>,
        speed_limit_bps: Arc<AtomicU64>,
        client: reqwest::Client,
        headers: Option<HashMap<String, String>>,
        db: Option<Arc<TokioRwLock<Database>>>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // 一次性签名 URL（Google Slides / /export/ 路径签名导出）：HEAD 会「消费」token 导致后续 GET 400，
        // 必须在 HEAD 探测之前识别并绕过，直接走 GET 单线程下载（total_size 交给 GET 响应或
        // F2 finalize_downloaded_sizes 回填）。注意：这里只改探测策略，SSRF 校验(is_url_safe)
        // 在上游命令层已完成，不受影响。
        let one_shot = is_one_shot_signed_url(&url);
        if one_shot {
            tracing::info!("检测到一次性签名导出 URL，跳过 HEAD 探测直接 GET: task={}", task_id);
        }

        let (accept_ranges, total_size) = if one_shot {
            (false, 0u64)
        } else {
            // HEAD 探测；部分 CDN/对象存储对 HEAD 返回 405/403，fallback 到 GET Range:0-0 拿 headers
            // 分享链接场景：HEAD/GET 均携带调用方自定义头（Cookie/Referer 等），用于会话绑定资源鉴权。
            let head_response = match with_headers(client.head(&url), &headers).send().await {
                Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::PARTIAL_CONTENT => r,
                _ => with_headers(client.get(&url).header("Range", "bytes=0-0"), &headers).send().await?,
            };

            let accept_ranges = head_response
                .headers()
                .get("accept-ranges")
                .and_then(|v| v.to_str().ok())
                .map(|v| v == "bytes")
                .unwrap_or(false);

            let total_size = head_response.content_length().unwrap_or(0);
            (accept_ranges, total_size)
        };

        // 修复(P1)：用真实 content-length 校验磁盘空间（create_download 仅 100MB 兜底）
        if total_size > 0 {
            if let Some(parent) = std::path::Path::new(&save_path).parent().and_then(|p| p.to_str()) {
                if let Err(e) = check_disk_space(parent, total_size) {
                    return Err(e.into());
                }
            }
        }

        tracing::info!("File size: {}, Accept ranges: {}", total_size, accept_ranges);

        // 「其实早就下完了」提前判定（2026-12-02 用户实测触发）：目标文件长度 == 远端总长时
        // 直接标记完成，不发任何 Range / 整段请求。典型场景：旧版本完成状态没落库，
        // 重启后记录变 failed，用户点「重试」——本地文件其实是完整可用的。
        if let Ok(meta) = fs::metadata(&save_path) {
            if is_already_complete(meta.len(), total_size) {
                tracing::info!(
                    "目标文件已完整（{} B），直接标记完成，不再重复下载: {}",
                    total_size,
                    task_id
                );
                mark_completed_and_persist(&tasks, &db, &task_id, total_size, total_size).await;
                let _ = app_handle.emit("download-completed", &task_id);
                return Ok(());
            }
        }
        
        {
            let mut guard = tasks.write().await;
            if let Some(t) = guard.get_mut(&task_id) {
                t.total_size = total_size;
                let initial_progress = serde_json::json!({
                    "id": task_id,
                    "downloaded_size": 0,
                    "speed": 0,
                    "progress": 0,
                    "total_size": total_size,
                    "status": "downloading"
                });
                let _ = app_handle.emit("download-progress", initial_progress);
            }
        }
        
        let max_threads = config.read().await.max_threads;
        // 共享限速器：同一任务的所有分片/单线程下载共享一把，引用 manager 的共享 atomic，
        // 保证聚合速率受控且"下载中改限速"能实时生效
        let rate_limiter = RateLimiter::new(speed_limit_bps.clone());

        if !accept_ranges || total_size < 512 * 1024 {
            Self::download_single(
                task_id,
                url,
                save_path,
                tasks,
                cancel_flags,
                app_handle,
                rate_limiter.clone(),
                client,
                headers,
                one_shot,
                false,
                db,
            ).await
        } else {
            // Multi-threaded chunked download（支持断点续传：已完成的 .part 分片直接跳过，
            // 部分下载的分片从已下载字节处 Range 续传）
            let chunk_size = (total_size / max_threads as u64).max(256 * 1024);
            let mut handles: Vec<tokio::task::JoinHandle<Result<(), Box<dyn std::error::Error + Send + Sync>>>> = Vec::new();
            let mut num_chunks: u32 = 0;

            // 共享进度计数器：已跳过分片字节（在循环中通过 fetch_add 计入）+ 正在下载分片的实时字节
            let downloaded_total = Arc::new(AtomicU64::new(0));

            for i in 0..max_threads {
                let start = i as u64 * chunk_size;
                let end = if i == max_threads - 1 {
                    total_size.saturating_sub(1)
                } else {
                    (i + 1) as u64 * chunk_size - 1
                };

                if start > end || start >= total_size {
                    continue;
                }
                let end = end.min(total_size - 1);
                // 统计所有有效分片（含已完整跳过的），保证合并时能按顺序拼接全部 .part.N
                num_chunks += 1;

                let resume_from = {
                    let part = format!("{}.part.{}", save_path, i);
                    fs::metadata(&part).map(|m| m.len()).unwrap_or(0)
                };
                let expected_len = end - start + 1;

                if resume_from >= expected_len {
                    // 该分片已完整下载，直接跳过（其 .part.N 仍参与合并）
                    // 把已跳过字节计入共享进度计数器，避免续传时进度从 0% 开始
                    // 修复(P0)：若曾调大 max_threads 致 chunk_size 变小，旧 .part.N 会大于当前
                    // expected_len，merge 时拼入多余字节会损坏最终文件 → 此处截断到 expected_len。
                    if resume_from > expected_len {
                        let part = format!("{}.part.{}", save_path, i);
                        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&part) {
                            let _ = f.set_len(expected_len);
                        }
                    }
                    downloaded_total.fetch_add(expected_len, Ordering::Relaxed);
                    continue;
                }

                let url = url.clone();
                let save_path = save_path.clone();
                let task_id_for_spawn = task_id.clone();
                let cancel_flags = cancel_flags.clone();
                // 共享同一把进度计数器：各分片用 fetch_add 累加实时下载字节，
                // 进度上报任务读取的也是它，保证进度条实时推进（而非冻结在跳过字节处）。
                let downloaded_total = downloaded_total.clone();
                let headers_clone = headers.clone();
                let client = client.clone();
                let rate_limiter_clone = rate_limiter.clone();

                handles.push(tokio::spawn(async move {
                    Self::download_chunk_to_temp(
                        task_id_for_spawn,
                        url,
                        save_path,
                        start,
                        end,
                        i,
                        resume_from,
                        cancel_flags,
                        downloaded_total,
                        rate_limiter_clone.clone(),
                        client,
                        headers_clone,
                    ).await
                }));
            }

            // 进度统计：已跳过分片的字节（已在 downloaded_total 中计入 skipped_bytes）
            // + 正在下载分片的实时字节（各分片 fetch_add 累加）。复用循环前声明的同一把共享计数器。
            let start_time = Instant::now();

            // Progress reporting task
            let tasks_clone = tasks.clone();
            let app_handle_clone = app_handle.clone();
            let task_id_progress = task_id.clone();

            let downloaded_total_clone = downloaded_total.clone();
            let total_size_clone = total_size;
            let start_time_clone = start_time;

            let progress_handle = tokio::spawn(async move {
                let mut last_update = Instant::now();

                loop {
                    tokio::time::sleep(Duration::from_millis(100)).await;

                    let downloaded = downloaded_total_clone.load(Ordering::Relaxed);
                    let elapsed = start_time_clone.elapsed().as_secs_f64();
                    let speed = if elapsed > 0.0 { downloaded as f64 / elapsed } else { 0.0 };

                    if let Some(t) = tasks_clone.write().await.get_mut(&task_id_progress) {
                        t.downloaded_size = downloaded;
                        t.speed = speed;
                        t.progress = if total_size_clone > 0 {
                            (downloaded as f64 / total_size_clone as f64) * 100.0
                        } else {
                            0.0
                        };

                        if last_update.elapsed() > Duration::from_millis(300) {
                            let progress = serde_json::json!({
                                "id": task_id_progress,
                                "downloaded_size": downloaded,
                                "speed": speed,
                                "progress": t.progress,
                                "total_size": total_size_clone,
                                "status": "downloading"
                            });
                            let _ = app_handle_clone.emit("download-progress", progress);
                            last_update = Instant::now();
                        }
                    }

                    if downloaded >= total_size_clone && total_size_clone > 0 {
                        break;
                    }
                }
            });

            // Wait for all chunks to complete
            let mut all_success = true;
            for handle in handles {
                match handle.await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        tracing::error!("Chunk download error: {}", e);
                        all_success = false;
                    }
                    Err(e) => {
                        tracing::error!("Join error: {}", e);
                        all_success = false;
                    }
                }
            }

            // Stop progress reporter
            progress_handle.abort();
            let _ = progress_handle.await;

            // 修复(P0)：pause/cancel 共用 cancel_flag，分片检测到 flag 会提前返回 Ok，
            // 此时 all_success 仍为 true，但分片并未下完。若直接 merge 会产出损坏文件，
            // 并把状态覆盖成 Completed。故检测到 flag 时保持 pause_download/cancel_download
            // 已设置的状态、不 merge、保留 .part.N 供续传（cancel 由 cleanup 清理）。
            let was_cancelled = cancel_flags
                .read()
                .await
                .get(&task_id)
                .map(|f| f.load(Ordering::Relaxed))
                .unwrap_or(false);
            if was_cancelled {
                return Ok(());
            }

            if all_success {
                // Merge all part files into the final file
                Self::merge_chunks(&save_path, num_chunks as usize).await?;

                // 修复(F2)：与 download_single 同一校正——以实际落盘字节为准，
                // content-length 缺失时回填 total_size（多线程路径正常 total_size>0，
                // 此处保持语义一致，并防服务端谎报 content-length 时显示假字节）。
                let (final_total, final_downloaded) = finalize_downloaded_sizes(
                    total_size,
                    downloaded_total.load(Ordering::Relaxed),
                );
                mark_completed_and_persist(&tasks, &db, &task_id, final_total, final_downloaded).await;
                let _ = app_handle.emit("download-completed", &task_id);
                tracing::info!("Multi-thread download completed: {}", task_id);
            } else {
                // 修复(P1)：单分片失败不删除其它已下载分片，重试时可续传，避免一次网络抖动全员作废
                mark_failed_and_persist(
                    &tasks,
                    &db,
                    &task_id,
                    "One or more chunks failed".to_string(),
                )
                .await;
                let _ = app_handle.emit("download-failed", (&task_id, "Chunk download failed".to_string()));
            }

            Ok(())
        }
    }

    async fn merge_chunks(save_path: &str, num_chunks: usize) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let save_path = save_path.to_string();
        let merging = format!("{}.merging", save_path);
        tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            // 修复(P1)：先写 .merging 临时文件，全部成功后再 rename 覆盖目标，
            // 避免中途磁盘满/IO 错误留下残缺的最终文件。
            let mut output = File::create(&merging)?;

            for i in 0..num_chunks {
                let part_path = format!("{}.part.{}", save_path, i);
                let mut part_file = File::open(&part_path)?;
                std::io::copy(&mut part_file, &mut output)?;
                drop(part_file);
                let _ = fs::remove_file(&part_path);
            }

            output.sync_all()?;
            drop(output);
            fs::rename(&merging, &save_path)?;
            Ok(())
        }).await.map_err(|e| Box::new(std::io::Error::new(std::io::ErrorKind::Other, e)) as Box<dyn std::error::Error + Send + Sync>)??;
        Ok(())
    }

    async fn download_single(
        task_id: String,
        url: String,
        // one_shot 下载会在拿到 GET 响应头后，于 writer spawn 前据此重算真实文件名路径
        mut save_path: String,
        tasks: Arc<TokioRwLock<HashMap<String, DownloadTask>>>,
        cancel_flags: Arc<TokioRwLock<HashMap<String, Arc<AtomicBool>>>>,
        app_handle: tauri::AppHandle,
        rate_limiter: RateLimiter,
        client: reqwest::Client,
        headers: Option<HashMap<String, String>>,
        // 一次性签名 URL（Google 导出）：token 只能用一次，禁止发 Range 续传请求
        // （否则可能 416/400，或让首次 GET 失效），一律从头完整 GET。
        one_shot_url: bool,
        // 修复(F1)：是否已用「原生 UA、无用户自定义头」重试过。false=首轮（可能带
        // 浏览器 UA 被 Anubis 挑战）；true=原生 UA 重试轮（再被挑战即判失败，
        // 不得标记 Completed）。调用方 download_file 首轮传 false。
        anubis_retry: bool,
        db: Option<Arc<TokioRwLock<Database>>>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // 断点续传：若目标文件已存在，从已下载字节处 Range 续传。
        // 一次性签名 URL：忽略残留文件长度，强制从头 GET（不带 Range），并因 resume_from=0
        // 走 File::create 覆盖写，避免残留/重复字节。
        let mut resume_from = if one_shot_url {
            0
        } else {
            fs::metadata(&save_path).map(|m| m.len()).unwrap_or(0)
        };
        // 分享链接场景：GET 携带调用方自定义头；引擎的 Range 头在用户头之后追加，确保续传控制优先。
        let request = if resume_from > 0 {
            with_headers(client.get(&url), &headers).header("Range", format!("bytes={}-", resume_from))
        } else {
            with_headers(client.get(&url), &headers)
        };
        let mut response = request.send().await?;

        // 416 特判（2026-12-02 用户实测）：目标文件已存在且「已完整」时，resume_from 恰好
        // 等于远端长度，`Range: bytes=<len>-` 的起点落在 EOF 之后 → 服务端返回 416。
        // 实测 `media.neimanmarcus.com`（CloudFront）**不返回** `Content-Range: bytes */LEN`，
        // 只有 49 字节的 text/html 错误页，无法直接比对。旧代码在这里直接判失败，
        // 表现就是「一个早已下载完的任务，点重试永远 416」——用户点几次都失败。
        // 处理：探一次 `Range: bytes=0-0` 拿远端总长；
        //   - 等于本地长度 → 本地即完整文件，直接标记完成（不重复消耗流量）；
        //   - 未知或不一致 → 丢掉本地残留，从头完整下载（正确性优先）。
        if response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && resume_from > 0 {
            let remote_len = Self::probe_total_len(&client, &url, &headers).await;
            if remote_len == Some(resume_from) {
                tracing::info!(
                    "416 但本地文件已完整（{} B），直接标记完成: {}",
                    resume_from,
                    task_id
                );
                mark_completed_and_persist(&tasks, &db, &task_id, resume_from, resume_from).await;
                let _ = app_handle.emit("download-completed", &task_id);
                return Ok(());
            }
            tracing::warn!(
                "416 且无法确认本地完整（remote={:?}, local={}），改为从头下载: {}",
                remote_len,
                resume_from,
                task_id
            );
            resume_from = 0;
            response = with_headers(client.get(&url), &headers).send().await?;
        }

        // 修复(F1)：非 2xx 直接失败。旧代码不检查状态码，会把 4xx/5xx 错误页
        // （如 403 挑战页、404 页面）当文件流式写入并标记 Completed。
        // 错误信息带状态码，风格与 classify_download_error 一致。
        if !response.status().is_success() {
            let status = response.status();
            return Err(format!(
                "HTTP {} {}",
                status.as_u16(),
                status.canonical_reason().unwrap_or("Error")
            )
            .into());
        }

        // ===== one_shot 真实文件名修复（BugFix 26.11.19）=====
        // Google Slides 一次性签名 URL 原本落盘为 URL 末段文档 ID、无 .pptx 后缀。
        // 真实名就在「这次下载 GET」自身的 content-disposition 里——绝不额外发
        // HEAD/GET（会消费一次性 token 导致真下载 400）。在 writer spawn 之前决定
        // 最终 save_path：此刻文件尚未被创建，改路径不会留下错误名的磁盘残留。
        // 非 one_shot 站点/场景完全不走此分支，行为零变化。
        if one_shot_url && !anubis_retry {
            let disposition = response
                .headers()
                .get(reqwest::header::CONTENT_DISPOSITION)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());

            if let Some(real_name) = resolve_one_shot_filename(
                &url,
                disposition.as_deref(),
                content_type.as_deref(),
            ) {
                let parent = Path::new(&save_path)
                    .parent()
                    .and_then(|p| p.to_str())
                    .unwrap_or("");

                // 并发同名防竞态：必须在同一把 tasks 写锁内完成
                // 「收集其他任务已占用的 save_path → 算唯一路径 → 写回本任务」。
                // 两个 writer 都在 File::create 之前，仅靠磁盘 exists() 都会看到目标
                // 不存在而选中同一路径；写锁串行化后，后者能看到前者刚占用的路径，
                // 顺延 _001/_002。reserved 排除本任务 id（本任务旧路径不算占位）。
                let (updated, changed) = {
                    let mut guard = tasks.write().await;
                    let reserved: HashSet<String> = guard
                        .iter()
                        .filter(|(id, _)| id.as_str() != task_id.as_str())
                        .map(|(_, t)| t.save_path.clone())
                        .collect();
                    let new_path = resolve_unique_path_reserving(parent, &real_name, &reserved)
                        .to_string_lossy()
                        .to_string();
                    if new_path != save_path {
                        tracing::info!(
                            "one_shot 真实文件名: {:?} -> {:?}: task={}",
                            save_path, new_path, task_id
                        );
                        save_path = new_path.clone();
                        // 同步内存任务：前端任务列表显示名 /「打开文件夹」均取此处。
                        let updated = guard.get_mut(&task_id).map(|t| {
                            t.filename = real_name.clone();
                            t.save_path = new_path;
                            t.clone()
                        });
                        let changed = updated.is_some();
                        (updated, changed)
                    } else {
                        (None, false)
                    }
                };
                // 回写 SQLite：否则重启恢复（restore_task）又显示旧文档 ID。
                if let (Some(db), Some(task)) = (&db, updated) {
                    let _ = db.write().await.insert_task(&task);
                }
                // 复用既有 download-created 事件触发前端 reload（前端只监听
                // 该事件后 loadDownloads，不消费 payload），使任务名即时刷新。
                if changed {
                    let _ = app_handle.emit("download-created", ());
                }
            }
        }

        // 关键安全校验：很多服务器会忽略 Range 头并返回 200（完整文件）。
        // 若服务端未返回 206 Partial Content，则说明续传未生效，必须当作全新下载处理：
        // 重置 resume_from = 0，否则以 append 模式写入会导致文件损坏/内容重复。
        if resume_from > 0 && response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            resume_from = 0;
        }

        let cancel_flag = cancel_flags.read().await.get(&task_id).cloned();
        let total_size = response.content_length().map(|c| c + resume_from).unwrap_or(0);

        {
            let mut guard = tasks.write().await;
            if let Some(t) = guard.get_mut(&task_id) {
                t.total_size = total_size;
                t.downloaded_size = resume_from;
                let initial_progress = serde_json::json!({
                    "id": task_id,
                    "downloaded_size": resume_from,
                    "speed": 0,
                    "progress": if total_size > 0 { (resume_from as f64 / total_size as f64) * 100.0 } else { 0.0 },
                    "total_size": total_size,
                    "status": "downloading"
                });
                let _ = app_handle.emit("download-progress", initial_progress);
            }
        }

        let save_path_clone = save_path.clone();
        let append_mode = resume_from > 0;

        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(16);

        // Spawn blocking file writer task
        let writer_handle = tokio::task::spawn_blocking(move || -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
            let mut file = if append_mode {
                let mut f = File::options().append(true).create(true).open(&save_path_clone)?;
                f.seek(std::io::SeekFrom::End(0))?;
                f
            } else {
                File::create(&save_path_clone)?
            };
            let mut downloaded: u64 = 0;
            while let Some(data) = rx.blocking_recv() {
                file.write_all(&data)?;
                downloaded += data.len() as u64;
            }
            file.sync_all()?;
            Ok(downloaded)
        });

        let mut downloaded: u64 = resume_from;
        let mut stream = response.bytes_stream().into_stream();
        let start_time = Instant::now();
        let mut last_update = Instant::now();

        let mut first_chunk = true;
        while let Some(chunk_result) = stream_next_with_retry(&mut stream, 3).await? {
            // 修复(F1)：首个 chunk 嗅探 Anubis 挑战页。Anubis 只挑战浏览器 UA——
            // 扩展下发的任务带 Chrome UA（+ 可能已过期的挑战 cookie）时拿到的是
            // 挑战页而非文件。此时放弃当前流，用 client 原生 UA（不带任何用户
            // 自定义头）重试一次：原生 UA 被 Anubis 直接放行，能拿到真文件
            // （实测 HEAD 200 + content-disposition + accept-ranges）。
            //
            // 收紧（发版前 QA 回归）：触发条件仅认 looks_like_anubis_challenge
            // 特征串，不再带 content-type text/html 或项。活体证据：特征串在
            // 挑战页 HTML 前 300 字节内必现（xess.min.css 位于 head 早期），
            // reqwest 首 chunk 通常一次拿到整个 7.5KB 页面，即使 chunk 仅 1KB
            // 也能命中——text/html 或项没有实际判别价值，且会误伤合法 .html
            // 文件下载（用户带浏览器 UA 下 .html 真文件时触发原生 UA 重试，
            // 站点对 LeLe-Download/1.0 返回 4xx/5xx 会被 F1 非 2xx 检查判
            // Failed，而旧行为是下载成功）。
            // 行为变化：合法 text/html 文件不再触发重试，保持旧行为续传下载。
            if first_chunk {
                first_chunk = false;
                let is_anubis = looks_like_anubis_challenge(chunk_result.as_ref());
                if is_anubis {
                    if !anubis_retry {
                        if headers_have_user_agent(&headers) {
                            // writer 尚未收到任何数据：drop(tx) 令其退出后递归重试。
                            // 文件已被 writer create/truncate，重试会重新创建，无副作用。
                            // 异步 fn 递归需 Box::pin（E0733）。
                            drop(tx);
                            let _ = writer_handle.await;
                            tracing::info!("检测到 Anubis 挑战页，改用原生 UA 重试: {}", task_id);
                            return Box::pin(Self::download_single(
                                task_id,
                                url,
                                save_path,
                                tasks,
                                cancel_flags,
                                app_handle,
                                rate_limiter,
                                client,
                                None,
                                one_shot_url,
                                true,
                                db,
                            ))
                            .await;
                        }
                        // 主请求本就是原生 UA（用户头无 UA 键）仍命中挑战特征：
                        // 拿同样的原生 UA 重试无意义，直接判失败
                        drop(tx);
                        let _ = writer_handle.await;
                        return Err(
                            "服务器返回 Anubis 验证页而非文件内容（原生 UA 仍被拦截）".into()
                        );
                    }
                    // 原生 UA 重试后仍命中挑战特征：绝不标记 Completed
                    drop(tx);
                    let _ = writer_handle.await;
                    return Err(
                        "服务器返回 Anubis 验证页而非文件内容（已用原生 UA 重试仍被拦截）".into()
                    );
                }
            }

            if let Some(ref flag) = cancel_flag {
                if flag.load(Ordering::Relaxed) {
                    drop(tx);
                    let _ = writer_handle.await;
                    return Ok(());
                }
            }

            let len = chunk_result.len() as u64;
            // 限速：申请本块字节额度（0 表示不限速，立即返回）
            rate_limiter.acquire(len).await;
            downloaded += len;
            if tx.send(chunk_result.to_vec()).await.is_err() {
                break;
            }

            let elapsed = start_time.elapsed().as_secs_f64();
            let speed = if elapsed > 0.0 { downloaded as f64 / elapsed } else { 0.0 };

            let progress = if total_size > 0 {
                (downloaded as f64 / total_size as f64) * 100.0
            } else {
                0.0
            };

            if let Some(t) = tasks.write().await.get_mut(&task_id) {
                t.downloaded_size = downloaded;
                t.speed = speed;
                t.progress = progress;
            }

            if last_update.elapsed() > Duration::from_millis(300) {
                let progress_event = serde_json::json!({
                    "id": task_id,
                    "downloaded_size": downloaded,
                    "speed": speed,
                    "progress": progress,
                    "total_size": total_size,
                    "status": "downloading"
                });
                let _ = app_handle.emit("download-progress", progress_event);
                last_update = Instant::now();
            }
        }

        drop(tx);
        let _ = writer_handle.await;

        // 修复(F2)：无 content-length（total_size==0）时用实际下载字节回填 total_size；
        // downloaded_size 采用实际字节数，不再覆盖成 total_size（旧代码在无
        // content-length 时把实际字节冲成 0，UI 显示「0 B 已完成」）。
        let (final_total, final_downloaded) = finalize_downloaded_sizes(total_size, downloaded);
        mark_completed_and_persist(&tasks, &db, &task_id, final_total, final_downloaded).await;

        let _ = app_handle.emit("download-completed", &task_id);

        tracing::info!("Single download completed: {}", task_id);

        Ok(())
    }

    /// 下载某个分片到独立临时文件（无共享写 = 无竞争）。
    /// resume_from > 0 时从已下载字节处 Range 续传，并追加写入临时文件（断点续传）。
    async fn download_chunk_to_temp(
        task_id: String,
        url: String,
        save_path: String,
        start: u64,
        end: u64,
        chunk_idx: usize,
        resume_from: u64,
        cancel_flags: Arc<TokioRwLock<HashMap<String, Arc<AtomicBool>>>>,
        downloaded_total: Arc<AtomicU64>,
        rate_limiter: RateLimiter,
        client: reqwest::Client,
        headers: Option<HashMap<String, String>>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let range_start = (start + resume_from).min(end);
        // 分享链接场景：GET 携带调用方自定义头；引擎的 Range 头在用户头之后追加（续传控制优先）。
        let request = with_headers(client.get(&url), &headers)
            .header("Range", format!("bytes={}-{}", range_start, end));

        let response = request.send().await?;

        // 分片下载必须拿到 206 部分响应；若服务端忽略 Range 返回 200（完整文件），
        // 每个分片都会写入整份文件，合并后将产生损坏文件。此处显式报错，避免静默损坏。
        if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!(
                "分片下载未获得 206 响应 (status={})，无法多线程拼接",
                response.status()
            ).into());
        }

        let cancel_flag = cancel_flags.read().await.get(&task_id).cloned();

        // Each chunk writes to its own isolated temp file via spawn_blocking
        let temp_file = format!("{}.part.{}", save_path, chunk_idx);
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(16);

        let writer_handle = tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            // 续传时追加写入，否则截断重建
            let mut file = if resume_from > 0 {
                let mut f = File::options().append(true).create(true).open(&temp_file)?;
                f.seek(std::io::SeekFrom::End(0))?;
                f
            } else {
                File::create(&temp_file)?
            };
            while let Some(data) = rx.blocking_recv() {
                file.write_all(&data)?;
            }
            file.sync_all()?;
            Ok(())
        });

        let mut stream = response.bytes_stream().into_stream();

        while let Some(chunk_result) = stream_next_with_retry(&mut stream, 3).await? {
            if let Some(ref flag) = cancel_flag {
                if flag.load(Ordering::Relaxed) {
                    // 修复(P0)：pause 与 cancel 共用此 flag。pause 必须保留 .part.N 以便续传；
                    // cancel 由 cancel_download 的 cleanup_task_files 统一清理分片。
                    // 故此处仅停止下载、不删除分片。
                    drop(tx);
                    let _ = writer_handle.await;
                    return Ok(());
                }
            }

            let len = chunk_result.len() as u64;
            // 限速：申请本块字节额度（0 表示不限速，立即返回）
            rate_limiter.acquire(len).await;
            downloaded_total.fetch_add(len, Ordering::Relaxed);
            if tx.send(chunk_result.to_vec()).await.is_err() {
                break;
            }
        }

        drop(tx);
        let _ = writer_handle.await;

        Ok(())
    }

    pub async fn pause_download(&self, id: String) -> Result<(), String> {
        {
            let flags = self.cancel_flags.read().await;
            if let Some(flag) = flags.get(&id) {
                flag.store(true, Ordering::Relaxed);
            }
        }
        {
            let mut tasks = self.tasks.write().await;
            if let Some(task) = tasks.get_mut(&id) {
                task.status = DownloadStatus::Paused;
            }
        }
        Ok(())
    }

    pub async fn resume_download(&self, id: String) -> Result<(), String> {
        self.start_download(id).await
    }

    pub async fn cancel_download(&self, id: String) -> Result<(), String> {
        {
            let flags = self.cancel_flags.read().await;
            if let Some(flag) = flags.get(&id) {
                flag.store(true, Ordering::Relaxed);
            }
        }
        {
            let mut tasks = self.tasks.write().await;
            if let Some(task) = tasks.get_mut(&id) {
                task.status = DownloadStatus::Failed;
                task.error = Some("Cancelled by user".to_string());
                let path = task.save_path.clone();
                Self::cleanup_task_files(&path);
            }
        }
        Ok(())
    }

    pub async fn remove_download(&self, id: String) -> Result<(), String> {
        {
            let path = self.tasks.read().await.get(&id).map(|t| t.save_path.clone()).unwrap_or_default();
            Self::cleanup_task_files(&path);
        }
        {
            self.cancel_flags.write().await.remove(&id);
            self.tasks.write().await.remove(&id);
        }
        Ok(())
    }

    /// 把已持久化的历史任务重新写回内存管理器（重启恢复用）。
    ///
    /// **双保险**：即便调用方忘了归一状态，这里也强制把非终态任务降级为 failed，
    /// 保证内存中永远不存在「看起来像待下载」的任务（pending 是自动恢复逻辑最爱的
    /// 状态值，历史上正是它让「下载记忆」变成批量重下的隐患）。
    pub async fn restore_task(&self, mut task: DownloadTask) {
        if normalize_restored_status(&mut task) {
            tracing::warn!(
                "restore_task 收到需归一的任务 {}（调用方应先在启动处归一），已按规则修正状态/清理旧错误",
                task.id
            );
        }
        self.tasks.write().await.insert(task.id.clone(), task.clone());
        self.cancel_flags.write().await.insert(task.id.clone(), Arc::new(AtomicBool::new(false)));
    }

    /// 删除任务对应的目标文件及其所有分片临时文件（.part.N）
    pub fn cleanup_task_files(save_path: &str) {
        let _ = fs::remove_file(save_path);
        let save_pb = PathBuf::from(save_path);
        if let Some(parent) = save_pb.parent() {
            let base_name = save_pb
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            if let Ok(entries) = fs::read_dir(parent) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                        // 修复(P1)：精确匹配 {base}.part.{数字}，避免误删 x.part.bak 等同名前缀文件
                        let is_part_file = name.starts_with(base_name) && {
                            let rest = &name[base_name.len()..];
                            rest.starts_with(".part.")
                                && rest[".part.".len()..].chars().all(|c| c.is_ascii_digit())
                        };
                        if is_part_file {
                            let _ = fs::remove_file(p);
                        }
                    }
                }
            }
        }
    }

    pub async fn get_all_downloads(&self) -> Vec<DownloadTask> {
        let tasks = self.tasks.read().await;
        tasks.values().cloned().collect()
    }

    pub async fn get_download(&self, id: &str) -> Option<DownloadTask> {
        let tasks = self.tasks.read().await;
        tasks.get(id).cloned()
    }

    pub async fn clear_completed(&self) {
        self.tasks.write().await.retain(|_, t| t.status != DownloadStatus::Completed);
    }

    async fn extract_filename(&self, url: &str, headers: &Option<HashMap<String, String>>) -> Result<String, String> {
        // 一次性签名 URL（Google Slides / /export/ 路径签名导出）：任何 HTTP 探测（HEAD 或 GET
        // Range:0-0）都会「消费」token，导致真正下载时 GET 400。跳过全部网络探测，
        // 直接走下面的 `filename=` 查询参数 / URL 末段兜底链。
        // 正常场景（扩展在 onCreated 已透传 item.filename）根本不会进到本函数，
        // 因此该守卫对其它站点零影响。
        let one_shot = is_one_shot_signed_url(url);

        // 第一段：带调用方自定义头探测（分享链接场景的会话绑定资源必须带头才能拿到真实文件名）。
        // 部分服务器对 HEAD 返回 405/403，fallback 到 GET Range:0-0。
        // 同一次响应里顺带取 `content-type`：URL 没有扩展名的站点（图片 CDN 等）没有
        // content-disposition，后缀只能从类型推。
        let (mut filename, mut content_type) = if one_shot {
            (None, None)
        } else {
            self.probe_filename_and_type(url, headers).await
        };

        // 第二段（修复 F3）：带头探测没拿到 content-disposition 时，用 client 原生 UA
        // （LeLe-Download/1.0，非浏览器 UA）再探测一次。Anubis 只挑战浏览器 UA、
        // 直接放行原生 UA 并返回 `content-disposition: attachment; filename=xxx.epub`；
        // 非 Anubis 站点第一段已拿到 disposition，不会进入本段，行为与原来完全一致。
        // 与 F1 重试同款前置条件：仅当用户头实际携带 UA 头时才值得再探
        // （主请求本就是原生 UA 时再探一次是重复请求，毫无意义）。
        if filename.is_none() && !one_shot && headers_have_user_agent(headers) {
            let (name2, ct2) = self.probe_filename_and_type(url, &None).await;
            filename = name2;
            if content_type.is_none() {
                content_type = ct2;
            }
        }

        if filename.is_none() {
            // 兜底增强：部分分享直链（如 123 云盘）的真实文件名编码在 URL 的 `filename=`
            // 查询参数里（URL 百分号编码），优先于此还原，避免落回无意义的路径段
            // （如 c-m9013）。query_pairs 已自动做百分号解码。
            if let Ok(parsed) = url::Url::parse(url) {
                if let Some((_, v)) = parsed.query_pairs().find(|(k, _)| k == "filename") {
                    let decoded = v.to_string();
                    if !decoded.trim().is_empty() {
                        filename = Some(decoded);
                    }
                }
            }
        }

        if filename.is_none() {
            let parsed = url::Url::parse(url).map_err(|e| e.to_string())?;
            let last = parsed.path_segments()
                .and_then(|segments| segments.last())
                .unwrap_or("download");
            // 唯一未解码来源：path_segments 返回 percent 编码形态，在此就地解码一次。
            filename = Some(percent_decode_filename(last));
        }

        // 解码责任已在各来源就地完成、且每处恰好一次：
        // - header 来源：parse_content_disposition 两分支已解码；
        // - query 来源：query_pairs 已自动解码；
        // - URL 末段：上一分支就地解码。
        // 汇聚点禁止再解——否则双重编码串（%2520）会被二次破坏成空格（QA 中级别发现）。
        // 清洗：去除路径穿越与 Windows/macOS 非法字符，避免写出越界文件或非法名
        let cleaned = sanitize_filename(&filename.unwrap());
        let cleaned = if cleaned.is_empty() { "download".to_string() } else { cleaned };
        // 末段无扩展名（图片 CDN / 动态变换 URL）时按 content-type 补齐后缀
        Ok(ensure_extension(&cleaned, content_type.as_deref()))
    }

    /// 显式文件名（浏览器扩展的 `item.filename`、网盘解析透传名）没有扩展名时，
    /// 用一次轻量探测拿 `content-type` 补后缀。
    ///
    /// **为什么必须在显式名这条路也补**：浏览器点击下载时扩展传下来的名字是 Chrome
    /// 从 URL 推导的（如 `nm_5721220_100880_c`），本身就没有点号；这条路径原先直接
    /// 返回、完全跳过探测，于是落盘就是无后缀文件（用户得手动改名）。
    /// 已有扩展名的名字一律不动，避免破坏网盘解析拿到的中文真实名（`xx.pdf`）。
    /// 一次性签名 URL 不探测（token 会被消费），保持原样。
    async fn append_extension_from_content_type(
        &self,
        url: &str,
        headers: &Option<HashMap<String, String>>,
        name: String,
    ) -> String {
        if Path::new(&name).extension().is_some() || is_one_shot_signed_url(url) {
            return name;
        }
        let (_, ct) = self.probe_filename_and_type(url, headers).await;
        ensure_extension(&name, ct.as_deref())
    }

    /// 探测一次响应头，同时返回 `(content-disposition 文件名, content-type)`。
    /// 先 HEAD；HEAD 非 2xx 时 fallback GET Range:0-0（部分 CDN/对象存储对 HEAD
    /// 返回 405/403）。GET fallback 的响应不论状态码都参与 disposition 解析
    /// （与旧逻辑一致：403 等无 disposition 时由调用方走 URL 兜底链）。
    /// 探测请求本身失败（网络错误等）返回 `(None, None)`，由调用方决定换 UA 再探或走兜底。
    async fn probe_filename_and_type(
        &self,
        url: &str,
        headers: &Option<HashMap<String, String>>,
    ) -> (Option<String>, Option<String>) {
        let client = new_http_client();
        let response = match with_headers(client.head(url), headers).send().await {
            Ok(r) if r.status().is_success() => r,
            _ => {
                match with_headers(client.get(url).header("Range", "bytes=0-0"), headers)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(_) => return (None, None),
                }
            }
        };
        let name = response
            .headers()
            .get("content-disposition")
            .and_then(|v| v.to_str().ok())
            // 修复(P1)：优先 RFC 5987 filename*=UTF-8''... 以支持 Unicode 文件名，
            // 再回退到传统 filename="..."
            .and_then(parse_content_disposition);
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        (name, content_type)
    }

    /// 探测远端资源总长度：优先 `Content-Range` 的 `/total`（206 有 `bytes 0-0/N`，
    /// 部分服务的 416 会给 `bytes */N`），回退 `Content-Length`（服务器忽略 Range
    /// 直接返回 200 时它就是全长）。网络失败/无任何线索 → None。
    async fn probe_total_len(
        client: &reqwest::Client,
        url: &str,
        headers: &Option<HashMap<String, String>>,
    ) -> Option<u64> {
        let resp = with_headers(client.get(url).header("Range", "bytes=0-0"), headers)
            .send()
            .await
            .ok()?;
        if let Some(cr) = resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
        {
            if let Some(n) = total_from_content_range(cr) {
                return Some(n);
            }
        }
        resp.content_length().filter(|n| *n > 0)
    }

}

/// 把下载引擎里 reqwest 在「发送请求 / 连接」阶段抛出的英文错误，翻译成
/// 用户可读的中文，并明确标注为「服务端问题」，避免用户误以为下载器本身坏了。
///
/// **只匹配连接 / 握手 / 域名解析阶段的错误**；不处理任何 HTTP 4xx/5xx
/// 响应类错误（那些由各自的响应分支负责）。无命中则原样返回。
///
/// 命中时**保留原始错误原文**（括在括号里），便于用户 / 开发者对照诊断。
fn classify_download_error(msg: &str) -> String {
    let m = msg.to_lowercase();
    if m.contains("dns error")
        || m.contains("nodename nor servname")
        || m.contains("name or service not known")
        || m.contains("没有与主机名称关联")
        || m.contains("nxdomain")
        || m.contains("无法解析")
        || m.contains("不知道这样的主机")
        || m.contains("os error 11001")
        || m.contains("os error 11004")
    {
        format!(
            "域名解析失败：域名不存在或已下线——服务端问题，与下载器无关；请确认链接或向资源方索取新地址（原始错误: {msg}）"
        )
    } else if m.contains("certificate")
        || m.contains("schannel")
        || m.contains("sec_e_")
        || m.contains("tls")
        || m.contains("ssl")
        || m.contains("handshake")
    {
        format!("TLS/证书校验失败——服务端证书与域名不匹配或已过期，服务端问题（原始错误: {msg}）")
    } else if m.contains("timed out")
        || m.contains("timeout")
        || m.contains("os error 10060")
        || m.contains("连接尝试失败")
        || m.contains("没有正确答复")
    {
        // 中文 Windows 的 socket 错误文案是本地化的（没有 "timed out" 字样），
        // 必须靠 WSA 错误码（10060=WSAETIMEDOUT）识别，否则会回落成英文外壳。
        format!("连接超时——服务器无响应（原始错误: {msg}）")
    } else if m.contains("refused")
        || m.contains("os error 10061")
        || m.contains("积极拒绝")
    {
        format!("连接被拒绝——服务器端口未开放；若开启了 VPN/代理软件，请确认代理正在运行，或关闭系统代理后重试（原始错误: {msg}）")
    } else if m.contains("connection reset")
        || m.contains("broken pipe")
        || m.contains("connection closed")
        || m.contains("os error 10054")
        || m.contains("os error 10053")
        || m.contains("强迫关闭")
        || m.contains("强制关闭")
        || m.contains("中止了一个已建立")
    {
        format!("连接被重置——服务器中断了连接（原始错误: {msg}）")
    } else if m.contains("os error 10051")
        || m.contains("os error 10065")
        || m.contains("os error 10064")
        || m.contains("network is unreachable")
        || m.contains("network unreachable")
        || m.contains("网络不可达")
        || m.contains("network is down")
    {
        format!("网络不可达——当前网络未连通或系统代理（VPN/代理软件）不可用，请检查网络后重试（原始错误: {msg}）")
    } else {
        msg.to_string()
    }
}

/// 拼接 reqwest::Error 的完整错误链。
///
/// reqwest 的 `Display`（`e.to_string()`）通常只输出最外层
/// `error sending request for url (https://...)`，**底层原因**（dns error /
/// schannel 证书错误 / Connection refused 等）藏在 `std::error::Error::source()`
/// 链里。只对 `e.to_string()` 分类，DNS/TLS/refused 分支几乎必然不命中、全部走透传——
/// 等于没改。所以必须先拼接整条链，再交给 `classify_download_error`。
fn error_chain_string(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    // `source()` 来自 std::error::Error trait；reqwest::Error 必须先转型才能调用
    let mut src: Option<&(dyn std::error::Error + 'static)> = (e as &(dyn std::error::Error + 'static)).source();
    while let Some(er) = src {
        s.push_str(": ");
        s.push_str(&er.to_string());
        src = er.source();
    }
    s
}

/// 把 reqwest 错误落地为给用户看的文案：
/// - 先用 `classify_download_error` 对完整错误链（`full_chain`）分类；
/// - 若命中，返回中文分类文案（其中保留 `full_chain` 原文）；
/// - 若未命中（透传分支，如 HTTP 4xx/5xx、磁盘空间、分片失败），回落到只有外壳的
///   `top`（即 `e.to_string()`），**避免把内部 source 链串暴露给用户**。
fn finalize_download_error(top: &str, full_chain: &str) -> String {
    let classified = classify_download_error(full_chain);
    if classified == full_chain {
        top.to_string()
    } else {
        classified
    }
}

/// 把任务终态写回 SQLite（失败只记日志，不影响下载结果本身）。
///
/// **为什么必须有（2026-12-02 修）**：此前 `update_task` 只在「暂停」命令里被调用，
/// 下载**完成/失败从不落库**，于是每一条历史记录永远停在 `insert_task` 那一刻的
/// `pending` + `total_size=0`。现场实证：用户报「重装后以前的下载记忆被重新拉取并
/// 依次下载」，只读打开 `%LOCALAPPDATA%\lele_download\downloads.db` 看到唯一一行
/// 已成功下载完的任务仍是 `pending`。
/// `pending` 语义就是「待下载」，是最危险的状态值——任何恢复/续传逻辑都会把整份
/// 历史当成待办。所以终态必须落库：completed 之后不可能再被恢复，failed 也不会。
async fn persist_task(db: &Option<Arc<TokioRwLock<Database>>>, task: &DownloadTask) {
    if let Some(db) = db.as_ref() {
        if let Err(e) = db.write().await.update_task(task) {
            tracing::warn!("persist task {} failed: {}", task.id, e);
        }
    }
}

/// 统一的「完成」收尾：内存置 `Completed`（含字节数校正）+ 落库。
/// 单线程 / 多线程两条路径共用，避免只改一处、另一处继续漏写（历史 bug 成因）。
async fn mark_completed_and_persist(
    tasks: &Arc<TokioRwLock<HashMap<String, DownloadTask>>>,
    db: &Option<Arc<TokioRwLock<Database>>>,
    task_id: &str,
    final_total: u64,
    final_downloaded: u64,
) {
    let completed = {
        let mut guard = tasks.write().await;
        guard.get_mut(task_id).map(|t| {
            t.status = DownloadStatus::Completed;
            t.completed_at = Some(chrono::Utc::now().to_rfc3339());
            t.total_size = final_total;
            t.downloaded_size = final_downloaded;
            t.progress = 100.0;
            // 成功时必须清空上一次失败留下的 error：
            // 2026-12-25 用户实测「图片已下载成功却仍提示 HTTP 403 Forbidden」——
            // 首轮 403 失败落库后点重试成功，completed 行仍带着旧的 error，
            // 前端 DownloadItem 对 completed + error 会以琥珀色展示，看起来像下载失败。
            t.error = None;
            t.clone()
        })
    };
    if let Some(t) = completed {
        persist_task(db, &t).await;
    }
}

/// 统一的「失败」收尾：内存置 `Failed` + 记录错误文案 + 落库。
async fn mark_failed_and_persist(
    tasks: &Arc<TokioRwLock<HashMap<String, DownloadTask>>>,
    db: &Option<Arc<TokioRwLock<Database>>>,
    task_id: &str,
    err: String,
) {
    let failed = {
        let mut guard = tasks.write().await;
        guard.get_mut(task_id).map(|t| {
            t.status = DownloadStatus::Failed;
            t.error = Some(err);
            t.clone()
        })
    };
    if let Some(t) = failed {
        persist_task(db, &t).await;
    }
}

/// 「本地已有同大小文件 → 跳过下载」时写给用户的说明。
///
/// 措辞以**真实可用的操作**为准，不要指路到不存在的按钮：跳过任务是 `completed` 终态，
/// 而 UI 里「重试」按钮只在 `failed` 状态出现（DownloadItem），completed 只有
/// 「打开目录 / 复制链接 / 删除」。所以只能引导用户「删除此任务后再添加」。
/// 可行是因为 `commands::remove_download` → `DownloadManager::remove_download` →
/// `cleanup_task_files`，删任务会连带删掉磁盘上的目标文件（已核实）。
pub const SKIP_EXISTING_MESSAGE: &str =
    "本地已存在同大小文件，已跳过下载（如需重新下载，请删除此任务后再添加）";

/// 「是否值得为『本地已有文件』发一次跳过探测」。
///
/// 两个条件同时成立才探测：① 本地已有非空文件；② 该 URL **不是**一次性签名 URL。
/// ② 是承重条件：`probe_total_len` 发的是 `GET Range: bytes=0-0`，对
/// `is_one_shot_signed_url`（`*.googleusercontent.com/export/...` 这类）会**消费掉**
/// 一次性 token，随后 `download_file` 的正式 GET 只会拿到 400——跳过探测等于把
/// 用户本来能下成功的文件弄坏（实测日志 `Download failed: HTTP 400 Bad Request`）。
/// `download_file` 自己也有 one_shot 守卫（跳过 HEAD 直接 GET），这里是同一约束的第二处。
fn should_probe_remote_for_skip(local_len: Option<u64>, url: &str) -> bool {
    local_len.is_some() && !is_one_shot_signed_url(url)
}

/// 「是否跳过下载」的纯判定（便于单测）：
/// 仅当**本地长度与远端总长都存在、都 > 0 且完全相等**时返回 true。
/// 任一为 None（远端探测失败/本地文件不存在）或大小不等 → false，
/// 交由正常下载路径处理（宁可多下一次，也不误判成「已下完」把用户文件吞掉）。
fn should_skip_existing(local_len: Option<u64>, remote_total: Option<u64>) -> bool {
    match (local_len, remote_total) {
        (Some(local), Some(remote)) => local > 0 && remote > 0 && local == remote,
        _ => false,
    }
}

/// 构造「本地已有同大小文件 → 跳过」的完成态任务。
/// 抽成纯函数（不发请求、不碰 manager 状态），便于单测钉死四要素：
/// status=Completed、total_size=downloaded_size=本地长度、progress=100、
/// save_path=原始目标路径（**不是** resolve_unique_path 顺延出的 `_001`）。
#[allow(clippy::too_many_arguments)]
fn build_skipped_existing_task(
    id: String,
    url: String,
    filename: String,
    size: u64,
    thread_count: usize,
    save_path: String,
    headers: Option<HashMap<String, String>>,
    source: Option<String>,
) -> DownloadTask {
    DownloadTask {
        id,
        url,
        filename,
        total_size: size,
        downloaded_size: size,
        speed: 0.0,
        status: DownloadStatus::Completed,
        progress: 100.0,
        thread_count,
        retry_count: 0,
        max_retries: 3,
        created_at: chrono::Utc::now().to_rfc3339(),
        completed_at: Some(chrono::Utc::now().to_rfc3339()),
        error: Some(SKIP_EXISTING_MESSAGE.to_string()),
        save_path,
        headers,
        source,
    }
}

/// 目标文件是否**已经完整**：长度精确等于远端总长。
/// `total_size == 0`（长度未知）时永远返回 false——不猜，交给真实下载路径判断。
/// 用途：旧版本没把 completed 写库，重启后记录变 failed，用户点「重试」时，
/// 本地其实已是完整文件；不做这个判定就会白发一堆 Range 请求（甚至撞 416）。
fn is_already_complete(local_len: u64, total_size: u64) -> bool {
    total_size > 0 && local_len == total_size
}

/// 从 `Content-Range` 解析资源总长度：`bytes 0-0/987211`、`bytes */987211` → `987211`。
/// `bytes 0-0/*`（长度未知）、`/0` 或格式非法 → None。
fn total_from_content_range(v: &str) -> Option<u64> {
    let total = v.rsplit('/').next()?.trim();
    if total == "*" {
        return None;
    }
    total.parse::<u64>().ok().filter(|n| *n > 0)
}

/// 启动恢复时的状态归一：把上次退出时未完成的 `downloading`/`pending` 降级为 `failed`。
///
/// 目的有二：① UI 不显示假的「进行中」进度；② **保证内存里不存在任何可被自动恢复的
/// 非终态任务**——`pending` 一旦留在内存里，任何「扫描 pending 并开始」的逻辑都会
/// 把历史全集重下一遍（用户明确要求「不要让它发生」）。
/// 返回 `true` 表示状态被改写（调用方据此回写 DB）。
/// `paused` 刻意不动：它是用户主动暂停的语义，且同样不会被自动开始。
pub fn normalize_restored_status(task: &mut DownloadTask) -> bool {
    if matches!(task.status, DownloadStatus::Downloading | DownloadStatus::Pending) {
        task.status = DownloadStatus::Failed;
        task.error = Some("应用重启，下载已中断（不会自动续传，可手动点「重试」）".to_string());
        true
    } else if matches!(task.status, DownloadStatus::Completed)
        && task.error.is_some()
        && task.error.as_deref() != Some(SKIP_EXISTING_MESSAGE)
    {
        // 清理历史脏数据（2026-12-25）：旧版完成收尾不清 error，「失败→重试成功」的
        // completed 行仍残留 `HTTP 403 Forbidden` 等旧错误，UI 会误以为下载失败。
        // completed 状态唯一合法的 error 是「跳过已存在文件」的说明文案，其余一律清空。
        task.error = None;
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration as StdDuration;

    // ===== percent 编码文件名解码（BugFix 12-18）=====

    #[test]
    fn test_percent_decode_legacy_filename_encoded_chinese() {
        // content-disposition 传统 filename="..." 里塞了 percent 编码的中文。
        // 「怜总」的正确 UTF-8 percent 编码 = %E6%80%9C%E6%80%BB（E6 80 9C=怜，E6 80 BB=总）。
        let disposition = "attachment; filename=\"home_PVE%E6%80%9C%E6%80%BB.xx.xlsx\"";
        // header 来源：parse_content_disposition 是唯一解码点，输出即「已解码」
        let from_header = parse_content_disposition(disposition).unwrap();
        assert_eq!(from_header, "home_PVE怜总.xx.xlsx");
        // 端到端：one_shot 入口直接采用已解码的 header 名，不再二次解码
        let url = "https://example.com/fdownload/home_PVE%E6%80%9C%E6%80%BB.xx.xlsx?mode=download";
        assert_eq!(
            resolve_one_shot_filename(url, Some(disposition), None).as_deref(),
            Some("home_PVE怜总.xx.xlsx")
        );
        // 忠实解码：用户截图里的原始字节 %E6%81%B4%E6%80%BB 实际是「恴总」而非「怜总」
        // （截图中文标注与编码不符）。本函数按字节忠实解码、不改字，编码本身如此则解出恴总即正确。
        assert_eq!(
            percent_decode_filename("home_PVE%E6%81%B4%E6%80%BB.xx.xlsx"),
            "home_PVE恴总.xx.xlsx"
        );
    }

    #[test]
    fn test_percent_decode_url_last_segment_encoded_chinese() {
        // 兜底来源：URL 末段是 percent 编码中文（path_segments 返回编码形态）
        // 「霜叶8」正确 UTF-8 percent 编码 = %E9%9C%9C%E5%8F%B6%38
        let url = "http://homemate.site:45601/fdownload/%E9%9C%9C%E5%8F%B6%38.txt?data=xx&mode=download";
        assert_eq!(percent_decode_filename("%E9%9C%9C%E5%8F%B6%38.txt"), "霜叶8.txt");
        assert_eq!(
            resolve_one_shot_filename(url, None, None).as_deref(),
            Some("霜叶8.txt")
        );
        // 用户截图原始字节 %E9%9C%8A%E6%9F%9C8 忠实解码为「霊柜8」
        assert_eq!(percent_decode_filename("%E9%9C%8A%E6%9F%9C8.txt"), "霊柜8.txt");
    }

    #[test]
    fn test_percent_decode_does_not_break_decoded_names() {
        // 幂等：已解码中文名、英文名、RFC5987 已解结果均不受影响
        assert_eq!(percent_decode_filename("怜总.txt"), "怜总.txt");
        assert_eq!(percent_decode_filename("report-2026.pdf"), "report-2026.pdf");
        assert_eq!(percent_decode_filename("FAR EAST FALL 2027.pptx"), "FAR EAST FALL 2027.pptx");
        // 字面 % 后跟非 hex，不构成有效编码 → 保留
        assert_eq!(percent_decode_filename("100%done.txt"), "100%done.txt");
        // 截断的多字节序列（%E6%81 非合法 UTF-8）→ 保留原文，不产生 replacement char
        assert_eq!(percent_decode_filename("half%E6%81.txt"), "half%E6%81.txt");
        // 网盘透传的真名（未编码中文）在显式名入口不被破坏
        assert_eq!(
            pick_explicit_filename(Some("【中国地域文化丛书】中州文化.pdf")),
            Some("【中国地域文化丛书】中州文化.pdf".to_string())
        );
    }

    #[test]
    fn test_percent_decode_mixed_scenario() {
        // 编码中文 + 未编码英文 + 数字 + 编码后缀混合，一次解码到位
        assert_eq!(
            percent_decode_filename("home_PVE%E6%80%9C%E6%80%BB_001.x%6Csx"),
            "home_PVE怜总_001.xlsx"
        );
        // 显式名入口：扩展透传的 percent 编码名也应解码；未编码真名保持不变
        assert_eq!(
            pick_explicit_filename(Some("home_PVE%E6%80%9C%E6%80%BB.xx.xlsx")),
            Some("home_PVE怜总.xx.xlsx".to_string())
        );
        assert_eq!(
            pick_explicit_filename(Some("霜叶8.txt")),
            Some("霜叶8.txt".to_string())
        );
    }

    #[test]
    fn test_no_double_decode_double_encoded_name() {
        // QA 中级别发现：percent_decode_filename 非幂等（f(f(x)) 可能 != f(x)）。
        // `%2520` 解一次是字面 `%20`，解两次会变成空格。防护靠「每来源恰好解码一次」的调用契约，
        // 而非函数自身幂等。此处记录分解行为，并验证 header 端到端只解一层不被破坏。
        assert_eq!(percent_decode_filename("%2520abc.txt"), "%20abc.txt");
        assert_eq!(percent_decode_filename("%20abc.txt"), " abc.txt"); // 确认非幂等（分解记录）

        // header 双重编码文件名：parse 解一层 → 字面 %20 保留，下游不再解 → 不被破坏成空格。
        let disposition = "attachment; filename=\"%2520report.txt\"";
        let from_header = parse_content_disposition(disposition).unwrap();
        assert_eq!(from_header, "%20report.txt", "header 只解一层，字面 %20 保留");
        assert_eq!(
            resolve_one_shot_filename(
                "https://doc-0c-3k-slides.googleusercontent.com/export/x/DOCID?exportFormat=txt",
                Some(disposition),
                None,
            ).as_deref(),
            Some("%20report.txt"), // 端到端不再二次解成 " report.txt"
        );
    }

    // ===== one_shot 真实文件名（BugFix 26.11.19）=====

    #[test]
    fn test_resolve_one_shot_filename_real_google_response() {
        // 活体证据：下载那次 GET 自带的响应头（零额外请求、不消耗 token）
        let disposition = "attachment; filename=\"FAREASTFALL2027.pptx\"; filename*=UTF-8''FAR%20EAST%20FALL%202027.pptx";
        let url = "https://doc-0c-3k-slides.googleusercontent.com/export/abc/1MLh_0byMi1slXUE5kc0Nt6oFVgX3Oy3ybZhxqvhV_ME?exportFormat=pptx&token=t&dat=d";
        let name = resolve_one_shot_filename(url, Some(disposition), Some(
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ));
        // filename* RFC5987 优先于传统 filename=，解码后含空格、.pptx 后缀保留
        assert_eq!(name.as_deref(), Some("FAR EAST FALL 2027.pptx"));
    }

    #[test]
    fn test_resolve_one_shot_filename_legacy_filename() {
        // 只有传统 filename=（无 filename*）时照常解析
        let disposition = "attachment; filename=\"report-2026.pdf\"";
        let url = "https://doc-0c-3k-slides.googleusercontent.com/export/x/DOCID?exportFormat=pptx";
        assert_eq!(
            resolve_one_shot_filename(url, Some(disposition), None).as_deref(),
            Some("report-2026.pdf")
        );
    }

    #[test]
    fn test_resolve_one_shot_filename_export_format_fallback() {
        // 极端兜底：响应头无 content-disposition，按 URL 的 exportFormat=pptx 补后缀
        let url = "https://doc-0c-3k-slides.googleusercontent.com/export/abc/1MLh_0byMi1slXUE5kc0Nt6oFVgX3Oy3ybZhxqvhV_ME?exportFormat=pptx&token=t";
        assert_eq!(
            resolve_one_shot_filename(url, None, None).as_deref(),
            Some("1MLh_0byMi1slXUE5kc0Nt6oFVgX3Oy3ybZhxqvhV_ME.pptx")
        );

        // 其它导出格式：odp / jpg / png / svg / txt 各自补对应后缀
        for (fmt, ext) in [
            ("odp", "odp"), ("jpeg", "jpg"), ("png", "png"),
            ("svg", "svg"), ("txt", "txt"), ("pdf", "pdf"),
        ] {
            let u = format!(
                "https://doc-0c-3k-slides.googleusercontent.com/export/x/DOCID?exportFormat={}&token=t",
                fmt
            );
            let expected = format!("DOCID.{}", ext);
            assert_eq!(
                resolve_one_shot_filename(&u, None, None).as_deref(),
                Some(expected.as_str()),
                "exportFormat={} 应补 .{}", fmt, ext
            );
        }
    }

    #[test]
    fn test_resolve_one_shot_filename_content_type_fallback() {
        // 响应头无 disposition、URL 也无 exportFormat：按 content-type 映射补后缀
        let url = "https://doc-0c-3k-slides.googleusercontent.com/export/x/1MLh_0byMi1slXUE5kc0Nt6oFVgX3Oy3ybZhxqvhV_ME?token=t";
        assert_eq!(
            resolve_one_shot_filename(
                url,
                None,
                Some("application/vnd.openxmlformats-officedocument.presentationml.presentation; charset=binary"),
            ).as_deref(),
            Some("1MLh_0byMi1slXUE5kc0Nt6oFVgX3Oy3ybZhxqvhV_ME.pptx")
        );
        // 完全无任何线索：返回 None，调用方保持原路径（行为不变）
        assert_eq!(resolve_one_shot_filename(url, None, None), None);
    }

    #[test]
    fn test_export_extension_for() {
        // URL exportFormat 优先于 content-type
        assert_eq!(
            export_extension_for(
                "https://x.googleusercontent.com/export/a?id=x&exportFormat=odp",
                Some("application/pdf"),
            ),
            Some("odp")
        );
        // content-type 映射（含分号参数）
        assert_eq!(
            export_extension_for("https://x.googleusercontent.com/export/a", Some("image/png; foo=bar")),
            Some("png")
        );
        assert_eq!(
            export_extension_for("https://x.googleusercontent.com/export/a", Some("image/svg+xml")),
            Some("svg")
        );
        assert_eq!(
            export_extension_for("https://x.googleusercontent.com/export/a", Some("text/plain")),
            Some("txt")
        );
        // 无法识别
        assert_eq!(export_extension_for("https://example.com/a", Some("application/octet-stream")), None);
    }

    // ===== 无扩展名 URL 按 content-type 补后缀（BugFix 26.12.0202）=====
    // 真实案例：media.neimanmarcus.com/f_auto,q_auto:low,.../nm_5721220_100880_c
    // 路径末段无点号、响应无 content-disposition、同一 URL 因 Accept 返回 avif 或 jpeg。

    #[test]
    fn test_extension_for_content_type_new_image_formats() {
        // 旧映射表缺的两种，正好是 f_auto 协商的结果
        assert_eq!(extension_for_content_type(Some("image/avif")), Some("avif"));
        assert_eq!(extension_for_content_type(Some("image/webp")), Some("webp"));
        assert_eq!(extension_for_content_type(Some("image/gif")), Some("gif"));
        // 大小写 / 分号参数 / 前后空白都要能识别
        assert_eq!(extension_for_content_type(Some("IMAGE/AVIF; charset=binary")), Some("avif"));
        assert_eq!(extension_for_content_type(Some("  image/jpeg  ")), Some("jpg"));
        assert_eq!(extension_for_content_type(Some("image/jpg")), Some("jpg"));
    }

    #[test]
    fn test_extension_for_content_type_rejects_ambiguous() {
        // octet-stream 不可判定 → 不猜；text/html 是错误页/挑战页的常见类型 → 也不猜，
        // 免得把垃圾存成 xxx.html 后更难排查
        assert_eq!(extension_for_content_type(Some("application/octet-stream")), None);
        assert_eq!(extension_for_content_type(Some("text/html; charset=utf-8")), None);
        assert_eq!(extension_for_content_type(Some("")), None);
        assert_eq!(extension_for_content_type(None), None);
    }

    #[test]
    fn test_ensure_extension_appends_only_when_missing() {
        // 核心回归：Neiman Marcus 图片 CDN，两种协商结果各自正确
        assert_eq!(
            ensure_extension("nm_5721220_100880_c", Some("image/avif")),
            "nm_5721220_100880_c.avif"
        );
        assert_eq!(
            ensure_extension("nm_5721220_100880_c", Some("image/jpeg")),
            "nm_5721220_100880_c.jpg"
        );
        // 已有后缀：一字不改（中文网盘真名不能被动）
        assert_eq!(ensure_extension("中山狼傳.epub", Some("image/jpeg")), "中山狼傳.epub");
        assert_eq!(ensure_extension("FAR EAST FALL 2027.pptx", Some("application/pdf")), "FAR EAST FALL 2027.pptx");
        // 类型不可判定 / 为空：保持原样（行为与修复前一致）
        assert_eq!(ensure_extension("download", Some("application/octet-stream")), "download");
        assert_eq!(ensure_extension("download", None), "download");
        // 空名不做拼接
        assert_eq!(ensure_extension("", Some("image/png")), "");
    }

    #[test]
    fn test_resolve_one_shot_filename_unique_path_no_overwrite() {
        // 改名落盘必须防覆盖：真实名已存在时顺延 _001
        let dir = std::env::temp_dir().join("lele_one_shot_rename");
        let _ = fs::create_dir_all(&dir);
        let disposition = "attachment; filename=\"FAREASTFALL2027.pptx\"; filename*=UTF-8''FAR%20EAST%20FALL%202027.pptx";
        let url = "https://doc-0c-3k-slides.googleusercontent.com/export/x/DOCID?exportFormat=pptx";
        let name = resolve_one_shot_filename(url, Some(disposition), None).unwrap();

        let p1 = resolve_unique_path(dir.to_str().unwrap(), &name);
        assert_eq!(p1.file_name().unwrap().to_string_lossy(), "FAR EAST FALL 2027.pptx");
        fs::write(&p1, b"x").unwrap();
        let p2 = resolve_unique_path(dir.to_str().unwrap(), &name);
        assert_eq!(p2.file_name().unwrap().to_string_lossy(), "FAR EAST FALL 2027_001.pptx");

        let _ = fs::remove_file(dir.join("FAR EAST FALL 2027.pptx"));
        let _ = fs::remove_file(dir.join("FAR EAST FALL 2027_001.pptx"));
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn test_resolve_unique_path_reserving() {
        // 并发同名 one_shot 任务：唯一性同时看磁盘与 reserved（其他 in-flight
        // 任务已占用的绝对路径）。reserved 排除本任务 id 的语义由改名块负责，
        // 这里只测纯函数对 reserved 集合的占位行为。
        let dir = std::env::temp_dir().join("lele_unique_reserving");
        let _ = fs::create_dir_all(&dir);
        let dir_s = dir.to_str().unwrap();
        let target = dir.join("ACM.pptx").to_string_lossy().to_string();
        let target_001 = dir.join("ACM_001.pptx").to_string_lossy().to_string();
        let own_old = dir.join("DOCID_OLD").to_string_lossy().to_string();
        let unrelated = dir.join("OTHER.pptx").to_string_lossy().to_string();
        for f in ["ACM.pptx", "ACM_001.pptx", "ACM_002.pptx", "OTHER.pptx", "DOCID_OLD"] {
            let _ = fs::remove_file(dir.join(f));
        }

        // 表驱动：reserved 占位行为（磁盘基准干净）
        let cases: Vec<(&str, Vec<String>, &str)> = vec![
            ("reserved 与磁盘均空 → 原名", vec![], "ACM.pptx"),
            ("reserved 含目标 → 顺延 _001", vec![target.clone()], "ACM_001.pptx"),
            (
                "reserved 含目标与 _001 → 顺延 _002",
                vec![target.clone(), target_001.clone()],
                "ACM_002.pptx",
            ),
            (
                "reserved 含本任务旧路径 / 无关绝对路径 → 不占位",
                vec![own_old, unrelated],
                "ACM.pptx",
            ),
        ];
        for (name, reserved, expected) in cases {
            let set: HashSet<String> = reserved.into_iter().collect();
            let got = resolve_unique_path_reserving(dir_s, "ACM.pptx", &set);
            assert_eq!(
                got.file_name().unwrap().to_string_lossy(),
                expected,
                "case: {}",
                name
            );
        }

        // 磁盘与 reserved 混合：reserved 占目标、磁盘占 _001 → 顺延到 _002
        fs::write(dir.join("ACM_001.pptx"), b"x").unwrap();
        let set: HashSet<String> = [target].into_iter().collect();
        let got = resolve_unique_path_reserving(dir_s, "ACM.pptx", &set);
        assert_eq!(got.file_name().unwrap().to_string_lossy(), "ACM_002.pptx");
        let _ = fs::remove_file(dir.join("ACM_001.pptx"));

        // 磁盘已占目标本身（与 resolve_unique_path 同语义）
        fs::write(dir.join("ACM.pptx"), b"x").unwrap();
        let got = resolve_unique_path_reserving(dir_s, "ACM.pptx", &HashSet::new());
        assert_eq!(got.file_name().unwrap().to_string_lossy(), "ACM_001.pptx");
        let _ = fs::remove_file(dir.join("ACM.pptx"));

        let _ = fs::remove_file(dir.join("ACM_002.pptx"));
        let _ = fs::remove_dir(&dir);
    }

        #[test]
        fn test_sanitize_filename_path_traversal() {
            // 路径穿越：只保留 basename，杜绝写出越界文件
            assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
            assert_eq!(sanitize_filename("a/b\\c"), "c");
        }

        #[test]
        fn test_sanitize_filename_illegal_chars() {
            // Windows 非法字符应被剥离
            let out = sanitize_filename("my:file*name?.txt");
            assert!(!out.contains(':'));
            assert!(!out.contains('*'));
            assert!(!out.contains('?'));
            assert_eq!(out, "myfilename.txt");
        }

        #[test]
        fn test_sanitize_filename_control_and_dots() {
            assert_eq!(sanitize_filename("  .hidden.  "), "hidden");
            // 控制字符（含 NUL）剥离
            assert_eq!(sanitize_filename("abc\x00def"), "abcdef");
        }

        #[test]
        fn test_sanitize_filename_long_truncate() {
            let long = "x".repeat(300);
            let out = sanitize_filename(&long);
            assert!(out.len() <= 200, "len={}", out.len());
        }

        #[test]
        fn test_pick_explicit_filename_prefers_real_name() {
            // 网盘直链末段是哈希串，必须用解析出的真实文件名（含中文与书名号）
            assert_eq!(
                pick_explicit_filename(Some("【中国地域文化丛书】中州文化.pdf")),
                Some("【中国地域文化丛书】中州文化.pdf".to_string())
            );
            // 空 / 纯空白 -> None，调用方回退到 URL 推导
            assert_eq!(pick_explicit_filename(None), None);
            assert_eq!(pick_explicit_filename(Some("   ")), None);
            // 含非法字符会被清洗，但中文与括号保留（路径分隔符会被当作目录切分，取末段）
            assert_eq!(
                pick_explicit_filename(Some("a*b:.txt")),
                Some("ab.txt".to_string())
            );
        }

        #[test]
        fn test_looks_like_anubis_challenge() {
            // 真实 Anubis 挑战页头部字节（ws-export.wmcloud.org 实测 7534 字节页的首部，
            // 含 title/stylesheet/JS 跳转三类特征）
            let real_page_head: &[u8] = b"<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Making sure you're not a bot!</title>\n<link rel=\"stylesheet\" href=\"/.within.website/xess/min/xess.min.css\">\n</head>\n<body>\n<h1>Making sure you're not a bot!</h1>\n<p>Anubis is a way to prove you are not a bot.</p>\n<script>window.location = \"/.within.website/x/cmd/anubis/api/pass-challenge?response=anubis_challenge&challenge=abc\"</script>\n</body>\n</html>\n";
            assert!(looks_like_anubis_challenge(real_page_head));

            // 逐特征独立命中：保证任一特征串被删/改坏都能被本测试发现（变异校验用）
            assert!(looks_like_anubis_challenge(b"<script>challenge=anubis_challenge</script>"));
            assert!(looks_like_anubis_challenge(
                b"<a href=\"/.within.website/x/cmd/anubis/api/pass-challenge\">"
            ));
            assert!(looks_like_anubis_challenge(b"<title>Making sure you're not a bot!</title>"));
            assert!(looks_like_anubis_challenge(b"<link rel=\"stylesheet\" href=\"xess.min.css\">"));

            // 大小写不敏感
            assert!(looks_like_anubis_challenge(b"ANUBIS_CHALLENGE"));
            assert!(looks_like_anubis_challenge(b"MAKING SURE YOU'RE NOT A BOT!"));

            // 反例：真文件与普通网页不得误报
            let mut epub = vec![0x50u8, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x08, 0x08];
            epub.extend((0..512u32).map(|i| (i * 7 % 256) as u8));
            assert!(!looks_like_anubis_challenge(&epub), "EPUB (ZIP magic) 不得命中");
            assert!(
                !looks_like_anubis_challenge(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>"),
                "PDF 不得命中"
            );
            assert!(
                !looks_like_anubis_challenge(b"<!doctype html><html><body>404 Not Found</body></html>"),
                "普通 HTML 错误页不得命中"
            );
            assert!(
                !looks_like_anubis_challenge(
                    b"<!doctype html><html><head><title>My Page</title></head><body>hello</body></html>"
                ),
                "合法 .html 文件不得命中（收紧后它是唯一触发判据，误判会打断正常下载）"
            );
            assert!(!looks_like_anubis_challenge(b""), "空切片不得命中");

            // 边界：只嗅探前 4096 字节——特征串落在 4096 之后不得命中
            let mut far = vec![b'x'; 4200];
            far.extend_from_slice(b"anubis_challenge");
            assert!(!looks_like_anubis_challenge(&far));
        }

        #[test]
        fn test_looks_like_url_query_string() {
            // query 串形态（Chrome onCreated 时刻从 ws-export URL 推导出的文件名）
            assert!(looks_like_url_query_string("format=epub&lang=zh&page=x"));
            assert!(looks_like_url_query_string("?a=b"));
            assert!(looks_like_url_query_string("page=%E4%B8%AD%E5%B1%B1%E7%8B%BC%E5%82%B3"));
            // 反例：正常文件名不得命中
            assert!(!looks_like_url_query_string("中山狼傳.epub"));
            assert!(!looks_like_url_query_string("Far East Spring 2027_001.pdf"));
            assert!(!looks_like_url_query_string("醒名花.mobi"));
            assert!(!looks_like_url_query_string("bc8df8d8c2-147_165756-0.html"));
            assert!(!looks_like_url_query_string("download"));
            // 单侧形态（只含 = 或只含 &）不判定为 query 串，可能是合法文件名
            assert!(!looks_like_url_query_string("key=value.txt"));
            assert!(!looks_like_url_query_string("Tom & Jerry.pdf"));
            // 含 % 但 decode 后无 =（百分号非编码用途）不命中
            assert!(!looks_like_url_query_string("100%_done.txt"));
        }

        #[test]
        fn test_pick_explicit_filename_rejects_query_string_shape() {
            // onCreated 时刻 Chrome 从 URL 推导出的 query 串 → None
            // （迫使调用方 create_download 回退 extract_filename 从 content-disposition 拿真实名）
            assert_eq!(pick_explicit_filename(Some("format=epub&lang=zh&page=x")), None);
            assert_eq!(pick_explicit_filename(Some("?format=epub&lang=zh")), None);
            assert_eq!(pick_explicit_filename(Some("page=%E4%B8%AD%E5%B1%B1%E7%8B%BC%E5%82%B3")), None);
            // 反例保护：真实文件名必须照常透传
            assert_eq!(
                pick_explicit_filename(Some("中山狼傳.epub")),
                Some("中山狼傳.epub".to_string())
            );
            assert_eq!(
                pick_explicit_filename(Some("Far East Spring 2027_001.pdf")),
                Some("Far East Spring 2027_001.pdf".to_string())
            );
            assert_eq!(
                pick_explicit_filename(Some("醒名花.mobi")),
                Some("醒名花.mobi".to_string())
            );
            assert_eq!(
                pick_explicit_filename(Some("bc8df8d8c2-147_165756-0.html")),
                Some("bc8df8d8c2-147_165756-0.html".to_string())
            );
            assert_eq!(
                pick_explicit_filename(Some("download")),
                Some("download".to_string())
            );
        }

        #[test]
        fn test_finalize_downloaded_sizes() {
            // 有 content-length 且收满：total 不变，downloaded 用实际字节
            assert_eq!(finalize_downloaded_sizes(22358, 22358), (22358, 22358));
            // 服务端少发（content-length 1000 实收 800）：显示真实字节，不谎报
            assert_eq!(finalize_downloaded_sizes(1000, 800), (1000, 800));
            // 无 content-length（Anubis 挑战页/分块编码响应曾 total=0）：用实际字节回填。
            // 修复前 downloaded_size 被覆盖成 total_size=0，UI 显示「0 B 已完成」
            assert_eq!(finalize_downloaded_sizes(0, 7534), (7534, 7534));
            // 空下载：保持 0
            assert_eq!(finalize_downloaded_sizes(0, 0), (0, 0));
        }

        #[test]
        fn test_is_one_shot_signed_url() {
            // 表驱动：正例 = Google Slides/Presentation 的 /export/ 一次性签名 URL（pptx/odp/jpg 等）；
            // 反例 = 未跳转 export/pdf、drive 常规直链、其它 googleusercontent 路径、
            // ws-export、百度直链、非 google 域、非法 URL / 非 http(s)。
            let cases: &[(&str, bool, &str)] = &[
                // ---- 正例：googleusercontent /export/ 一次性签名 URL ----
                (
                    "https://doc-0c-3k-slides.googleusercontent.com/export/abc/def?id=XYZ&exportFormat=pptx&token=AMtJabc%3A1795054372357&dat=verylongsignature",
                    true,
                    "pptx 签名导出（含 token 与 dat）",
                ),
                (
                    "https://doc-0c-3k-slides.googleusercontent.com/export/abc?exportFormat=odp&token=t1&dat=d1",
                    true,
                    "odp 签名导出",
                ),
                (
                    "https://doc-00-8c-slides.googleusercontent.com/export/abc?exportFormat=jpeg&token=t2&dat=d2",
                    true,
                    "jpg 签名导出",
                ),
                (
                    "https://doc-0c-3k-slides.googleusercontent.com/export/x?exportFormat=png&token=t3",
                    true,
                    "png 仅 token",
                ),
                (
                    "https://doc-0c-3k-slides.googleusercontent.com/export/x?exportFormat=svg&dat=d4",
                    true,
                    "svg 仅 dat",
                ),
                (
                    "https://doc-0c-3k-abc.googleusercontent.com/export/x?exportFormat=txt&token=t5",
                    true,
                    "非 slides 子域但同为 googleusercontent /export/ 签名",
                ),
                (
                    "https://DOC-0C-3K-SLIDES.GOOGLEUSERCONTENT.COM/export/x?token=t6",
                    true,
                    "host 大写归一化",
                ),
                // ---- 反例：必须保持原有 HEAD 行为 ----
                (
                    "https://docs.google.com/presentation/d/1MLh_0byMi1sl/edit?usp=sharing",
                    false,
                    "docs 编辑页",
                ),
                (
                    "https://docs.google.com/presentation/d/1MLh_0byMi1sl/export/pdf?id=1MLh_0by&pageid=p1",
                    false,
                    "未跳转 export/pdf（PDF 下载行为不变）",
                ),
                (
                    "https://drive.usercontent.google.com/download?id=abc&export=download&authuser=0",
                    false,
                    "drive 常规直链（.google.com，非 googleusercontent）",
                ),
                (
                    "https://lh3.googleusercontent.com/d/abc123=s0",
                    false,
                    "googleusercontent 头像/图片直链（无 /export/）",
                ),
                (
                    "https://doc-0c-3k-slides.googleusercontent.com/asset/logo.png",
                    false,
                    "googleusercontent 非 export 路径",
                ),
                (
                    "https://ws-export.wmcloud.org/api/v1/export?format=pdf",
                    false,
                    "ws-export Anubis 站点",
                ),
                (
                    "https://d.pcs.baidu.com/file/abc?fid=123",
                    false,
                    "百度直链",
                ),
                (
                    "https://example.com/export/file?token=abc",
                    false,
                    "非 google 域但含 /export/ 与 token",
                ),
                ("not a url", false, "非法 URL"),
                (
                    "ftp://doc-0c-3k-slides.googleusercontent.com/export/x?token=t",
                    false,
                    "非 http(s) scheme",
                ),
            ];
            for (url, expected, name) in cases {
                assert_eq!(
                    is_one_shot_signed_url(url),
                    *expected,
                    "case: {} (url={})",
                    name,
                    url
                );
            }
        }

        #[test]
        fn test_resolve_unique_path_no_conflict() {
            // 目录不存在时直接返回 dir/filename（不报错，也不凭空改名）
            let p = resolve_unique_path("C:/nonexistent_dir_xyz", "ACM.jpg");
            assert_eq!(p.file_name().unwrap().to_string_lossy(), "ACM.jpg");
            assert!(p.to_string_lossy().contains("nonexistent_dir_xyz"));
        }

        #[test]
        fn test_resolve_unique_path_renames_on_conflict() {
            let dir = std::env::temp_dir().join("lele_test_dedup");
            let _ = fs::create_dir_all(&dir);
            let _ = fs::remove_file(dir.join("ACM.jpg"));
            let _ = fs::remove_file(dir.join("ACM_001.jpg"));
            let _ = fs::remove_file(dir.join("ACM_002.jpg"));
            fs::write(dir.join("ACM.jpg"), b"x").unwrap();
            let p = resolve_unique_path(dir.to_str().unwrap(), "ACM.jpg");
            assert_eq!(p.file_name().unwrap().to_string_lossy(), "ACM_001.jpg");
            // 已存在 _001 时，应顺延到下一个空闲序号 _002
            fs::write(dir.join("ACM_001.jpg"), b"x").unwrap();
            let p2 = resolve_unique_path(dir.to_str().unwrap(), "ACM.jpg");
            assert_eq!(p2.file_name().unwrap().to_string_lossy(), "ACM_002.jpg");
            let _ = fs::remove_file(dir.join("ACM.jpg"));
            let _ = fs::remove_file(dir.join("ACM_001.jpg"));
            let _ = fs::remove_file(dir.join("ACM_002.jpg"));
        }

        #[test]
        fn test_resolve_unique_path_no_ext() {
            let dir = std::env::temp_dir().join("lele_test_dedup2");
            let _ = fs::create_dir_all(&dir);
            let _ = fs::remove_file(dir.join("README"));
            let _ = fs::remove_file(dir.join("README_001"));
            fs::write(dir.join("README"), b"x").unwrap();
            let p = resolve_unique_path(dir.to_str().unwrap(), "README");
            assert_eq!(p.file_name().unwrap().to_string_lossy(), "README_001");
            let _ = fs::remove_file(dir.join("README"));
            let _ = fs::remove_file(dir.join("README_001"));
        }

        #[test]
        fn test_resolve_unique_path_multi_dot_ext() {
            let dir = std::env::temp_dir().join("lele_test_dedup3");
            let _ = fs::create_dir_all(&dir);
            let _ = fs::remove_file(dir.join("archive.tar.gz"));
            let _ = fs::remove_file(dir.join("archive.tar_001.gz"));
            fs::write(dir.join("archive.tar.gz"), b"x").unwrap();
            let p = resolve_unique_path(dir.to_str().unwrap(), "archive.tar.gz");
            // 与 Chrome 约定一致：序号插入在最后一个扩展名之前，保留 .tar.gz 完整
            assert_eq!(p.file_name().unwrap().to_string_lossy(), "archive.tar_001.gz");
            let _ = fs::remove_file(dir.join("archive.tar.gz"));
            let _ = fs::remove_file(dir.join("archive.tar_001.gz"));
        }

        #[test]
        fn test_format_bytes_simple() {
            assert_eq!(format_bytes_simple(0), "0 B");
            assert_eq!(format_bytes_simple(1024), "1.00 KB");
            assert_eq!(format_bytes_simple(1024 * 1024), "1.00 MB");
            assert_eq!(format_bytes_simple(1536), "1.50 KB");
        }

        #[tokio::test]
        async fn test_rate_limiter_unlimited_is_immediate() {
            // 不限速（speed_limit_kb=0）：acquire 必须立即返回，不得节流
            let limit = Arc::new(AtomicU64::new(0));
            let rl = RateLimiter::new(limit);
            let start = std::time::Instant::now();
            rl.acquire(1_000_000).await;
            assert!(
                start.elapsed() < StdDuration::from_millis(200),
                "unlimited limiter must not throttle"
            );
        }

        #[tokio::test]
        async fn test_rate_limiter_throttles() {
            // 1 KB/s 限速：第一次 acquire(1000) 立即消耗 1 秒额度，
            // 第二次 acquire(1000) 须等待约 1 秒，证明聚合限速生效
            let limit = Arc::new(AtomicU64::new(1 * 1024));
            let rl = RateLimiter::new(limit);
            let start = std::time::Instant::now();
            rl.acquire(1000).await;
            let first = start.elapsed();
            rl.acquire(1000).await;
            let total = start.elapsed();
            assert!(first < StdDuration::from_millis(200), "first acquire should be immediate: {:?}", first);
            assert!(total > StdDuration::from_millis(600), "second acquire should be throttled: {:?}", total);
        }

        #[tokio::test]
        async fn test_rate_limiter_dynamic_update() {
            // 验证本次修复：下载中改限速必须实时生效。
            // 初始不限速（acquire 立即返回），运行中改为 1 KB/s 后，
            // 后续 acquire 应被节流（聚合速率受控）。
            let limit = Arc::new(AtomicU64::new(0));
            let rl = RateLimiter::new(limit.clone());
            let start = std::time::Instant::now();
            rl.acquire(1_000_000).await;
            assert!(start.elapsed() < StdDuration::from_millis(200), "unlimited must not throttle");

            // 运行时切换为 1 KB/s
            limit.store(1 * 1024, Ordering::Relaxed);
            let start2 = std::time::Instant::now();
            rl.acquire(1000).await;
            rl.acquire(1000).await;
            let total = start2.elapsed();
            // 关键断言：切换成限速后，acquire 必须被节流（total 明显 > 0）。
            // 修复前（限速器冻结在下载启动值）total≈0，此处会失败；修复后 total>600ms。
            assert!(total > StdDuration::from_millis(600), "after switching to 1KB/s, acquires must be throttled: total={:?}", total);
        }

        #[test]
        fn test_headers_skipped_in_serialization_source_present() {
            // P1-2 硬约束：#[serde(skip)] 的 headers 不得进入任何序列化输出
            // （不落盘 SQLite / 不进前端事件 / 不进 get_downloads 响应）；
            // source 为可持久化字段，必须出现在 JSON 中（无敏感信息）。
            let mut cookie = HashMap::new();
            cookie.insert("Cookie".to_string(), "sessionid=SUPER_SECRET; token=abc".to_string());
            let task = DownloadTask {
                id: "t-skip-1".to_string(),
                url: "https://cdn.wetransfer.com/secret/file.zip".to_string(),
                filename: "file.zip".to_string(),
                total_size: 0,
                downloaded_size: 0,
                speed: 0.0,
                status: DownloadStatus::Pending,
                progress: 0.0,
                thread_count: 1,
                retry_count: 0,
                max_retries: 3,
                created_at: "2025-01-01T00:00:00Z".to_string(),
                completed_at: None,
                error: None,
                save_path: "C:/tmp/file.zip".to_string(),
                headers: Some(cookie),
                source: Some("share-link".to_string()),
            };
            let json = serde_json::to_string(&task).expect("serialize");
            assert!(!json.contains("\"headers\""), "headers 键不得出现在序列化结果中: {}", json);
            assert!(!json.contains("SUPER_SECRET"), "敏感 Cookie 值不得泄露: {}", json);
            assert!(json.contains("\"source\""), "source 字段应可持久化: {}", json);
            assert!(json.contains("share-link"), "source 取值应保留: {}", json);
        }

        // ===== 重启恢复归一（BugFix 26.12.0203：杜绝「下载记忆被依次重下」）=====

        fn mk_task(status: DownloadStatus) -> DownloadTask {
            DownloadTask {
                id: "t-norm".to_string(),
                url: "https://example.com/a.bin".to_string(),
                filename: "a.bin".to_string(),
                total_size: 0,
                downloaded_size: 0,
                speed: 0.0,
                status,
                progress: 0.0,
                thread_count: 1,
                retry_count: 0,
                max_retries: 3,
                created_at: "2026-12-02T00:00:00Z".to_string(),
                completed_at: None,
                error: None,
                save_path: "C:/tmp/a.bin".to_string(),
                headers: None,
                source: Some("direct".to_string()),
            }
        }

        #[test]
        fn test_normalize_restored_status_downgrades_non_terminal() {
            // pending / downloading 是「可被自动恢复」的非终态，启动时必须降级为 failed
            let mut pending = mk_task(DownloadStatus::Pending);
            assert!(normalize_restored_status(&mut pending));
            assert_eq!(pending.status, DownloadStatus::Failed);
            assert!(
                pending.error.as_deref().unwrap_or("").contains("应用重启"),
                "错误文案应说明重启中断: {:?}", pending.error
            );

            let mut downloading = mk_task(DownloadStatus::Downloading);
            assert!(normalize_restored_status(&mut downloading));
            assert_eq!(downloading.status, DownloadStatus::Failed);
        }

        #[test]
        fn test_normalize_restored_status_keeps_terminal_and_paused() {
            // 终态与「用户主动暂停」不得被改写（幂等：第二次调用必须返回 false）
            for st in [DownloadStatus::Completed, DownloadStatus::Failed, DownloadStatus::Paused] {
                let mut t = mk_task(st.clone());
                assert!(!normalize_restored_status(&mut t), "{:?} 不应被改写", st);
                assert_eq!(t.status, st);
                assert!(t.error.is_none(), "{:?} 不应被写入错误文案", st);
            }
        }

        #[test]
        fn test_normalize_clears_stale_error_on_completed_but_keeps_skip_notice() {
            // 2026-12-25 用户实测：图片下载成功却显示 HTTP 403 Forbidden（失败→重试成功的旧 error 残留）
            let mut done = mk_task(DownloadStatus::Completed);
            done.error = Some("HTTP 403 Forbidden".to_string());
            assert!(normalize_restored_status(&mut done), "残留旧错误的 completed 行应被清理");
            assert!(done.error.is_none());
            assert_eq!(done.status, DownloadStatus::Completed, "清理 error 不得改状态");
            // 幂等
            assert!(!normalize_restored_status(&mut done));

            // 「跳过已存在文件」的提示是 completed 唯一合法的 error，必须保留
            let mut skipped = mk_task(DownloadStatus::Completed);
            skipped.error = Some(SKIP_EXISTING_MESSAGE.to_string());
            assert!(!normalize_restored_status(&mut skipped), "跳过说明不得被清掉");
            assert_eq!(skipped.error.as_deref(), Some(SKIP_EXISTING_MESSAGE));
        }

        #[tokio::test]
        async fn test_mark_completed_persists_to_db() {
            // 核心回归：完成收尾必须落库。修复前引擎只改内存 + emit 事件，
            // DB 行永远停在 insert 时的 pending（= 重启后被当成「待下载」）。
            let db = Arc::new(TokioRwLock::new(Database::new_in_memory().unwrap()));
            let mut task = mk_task(DownloadStatus::Pending);
            task.id = "t-persist-done".to_string();
            db.write().await.insert_task(&task).unwrap();
            let tasks = Arc::new(TokioRwLock::new(HashMap::from([(
                task.id.clone(),
                task.clone(),
            )])));

            mark_completed_and_persist(&tasks, &Some(db.clone()), &task.id, 4096, 4096).await;

            let mem = tasks.read().await;
            assert_eq!(mem.get(&task.id).unwrap().status, DownloadStatus::Completed);
            drop(mem);

            let loaded = db.read().await.load_tasks().unwrap();
            assert_eq!(loaded.len(), 1);
            assert_eq!(loaded[0].status, DownloadStatus::Completed, "DB 必须落 completed");
            assert_eq!(loaded[0].total_size, 4096);
            assert_eq!(loaded[0].downloaded_size, 4096);
            assert_eq!(loaded[0].progress, 100.0);
            assert!(loaded[0].completed_at.is_some());
        }

        #[tokio::test]
        async fn test_mark_completed_clears_stale_error() {
            // 回归（2026-12-25 用户实测）：失败重试成功后 completed 行仍残留旧 error，
            // UI 误显示“HTTP 403 Forbidden”。完成收尾必须清掉 error（内存 + DB 都要清）。
            let db = Arc::new(TokioRwLock::new(Database::new_in_memory().unwrap()));
            let mut task = mk_task(DownloadStatus::Failed);
            task.id = "t-clear-stale-error".to_string();
            task.error = Some("HTTP 403 Forbidden".to_string());
            db.write().await.insert_task(&task).unwrap();
            let tasks = Arc::new(TokioRwLock::new(HashMap::from([(
                task.id.clone(),
                task.clone(),
            )])));

            mark_completed_and_persist(&tasks, &Some(db.clone()), &task.id, 100, 100).await;

            let mem = tasks.read().await;
            assert!(mem.get(&task.id).unwrap().error.is_none(), "内存中的旧 error 必须清空");
            drop(mem);
            let loaded = db.read().await.load_tasks().unwrap();
            assert_eq!(loaded[0].status, DownloadStatus::Completed);
            assert!(loaded[0].error.is_none(), "DB 中的旧 error 必须清空（NULL）: {:?}", loaded[0].error);
        }

        #[tokio::test]
        async fn test_mark_failed_persists_to_db() {
            let db = Arc::new(TokioRwLock::new(Database::new_in_memory().unwrap()));
            let mut task = mk_task(DownloadStatus::Pending);
            task.id = "t-persist-fail".to_string();
            db.write().await.insert_task(&task).unwrap();
            let tasks = Arc::new(TokioRwLock::new(HashMap::from([(
                task.id.clone(),
                task.clone(),
            )])));

            mark_failed_and_persist(&tasks, &Some(db.clone()), &task.id, "HTTP 404".to_string()).await;

            let loaded = db.read().await.load_tasks().unwrap();
            assert_eq!(loaded[0].status, DownloadStatus::Failed, "DB 必须落 failed");
            assert_eq!(loaded[0].error.as_deref(), Some("HTTP 404"));
        }

        #[tokio::test]
        async fn test_persist_noop_without_db() {
            // db 为 None（早期调用/测试路径）时不得 panic，内存状态照常更新
            let task = mk_task(DownloadStatus::Pending);
            let tasks = Arc::new(TokioRwLock::new(HashMap::from([(
                task.id.clone(),
                task.clone(),
            )])));
            mark_completed_and_persist(&tasks, &None, &task.id, 10, 10).await;
            assert_eq!(tasks.read().await.get(&task.id).unwrap().status, DownloadStatus::Completed);
        }

        // ===== 416 Range Not Satisfiable（BugFix 26.12.0204，用户实测「重试永远 416」）=====
        // 现场：本地 nm_5721220_100880_z.jpg 已是完整的 987,211 B（=远端全长），
        // 重试时 resume_from=987211 → `Range: bytes=987211-` 落在 EOF 之后 → 416，
        // 且 CloudFront 的 416 **不带** `Content-Range: bytes */987211`（只有 49B 错误页），
        // 旧代码无法判断「本地已完整」，只能报错。

        #[test]
        fn test_is_already_complete() {
            // 精确相等才算完整；长度未知(0)、偏小、偏大都不算——偏大说明本地可能是别的内容，
            // 宁可重下一遍也不能当成完成（否则留下错文件还以为成功）。
            assert!(is_already_complete(987_211, 987_211));
            assert!(!is_already_complete(987_211, 0), "远端长度未知时必须不猜");
            assert!(!is_already_complete(582_327, 987_211), "偏小=未下完，应续传");
            assert!(!is_already_complete(987_212, 987_211), "偏大=可疑，应重下");
        }

        #[test]
        fn test_total_from_content_range() {
            // 206 常规形态（实测：Range: bytes=0-0 → bytes 0-0/987211）
            assert_eq!(total_from_content_range("bytes 0-0/987211"), Some(987211));
            // 416 的 RFC 形态（部分服务会给）
            assert_eq!(total_from_content_range("bytes */987211"), Some(987211));
            // 长度未知 / 0 / 垃圾串 → None（不猜）
            assert_eq!(total_from_content_range("bytes 0-0/*"), None);
            assert_eq!(total_from_content_range("bytes 0-0/0"), None);
            assert_eq!(total_from_content_range("garbage"), None);
            assert_eq!(total_from_content_range(""), None);
        }

        #[test]
        fn test_content_range_matches_local_size_means_complete() {
            // 决策逻辑：remote == local → 判完成（不再下载）；不相等 → 从头重下。
            // 用真实数字钉死：本地 987211 B，远端 987211 B → 完整。
            let local = 987_211u64;
            let remote = total_from_content_range("bytes 0-0/987211").unwrap();
            assert_eq!(remote, local, "实测该图片远端全长就是 987211");
            // 反向：远端变短（资源被替换）→ 不相等 → 走「从头下载」分支
            let shorter = total_from_content_range("bytes 0-0/582327").unwrap();
            assert_ne!(shorter, local);
        }

        // ===== 本地已有同大小文件 → 跳过下载（BugFix 26.12.08）=====
        // 现场：浏览器恢复上次会话后重新发起一批 11 月已下过的下载，App 按同名新建任务，
        // resolve_unique_path 顺延成 _001/_002 → 磁盘出现两份同大小副本。

        #[test]
        fn test_should_skip_existing_matrix() {
            // ① 本地与远端同大小 → 跳过
            assert!(should_skip_existing(Some(9_032_629), Some(9_032_629)));
            // ② 大小不同 → 不跳过（远端更新了资源 / 本地是半截文件，都得重下）
            assert!(!should_skip_existing(Some(582_327), Some(987_211)));
            assert!(!should_skip_existing(Some(987_212), Some(987_211)));
            // ③ 本地不存在 → 不跳过（这条是「零额外开销」的判据：None 时根本不该发探测）
            assert!(!should_skip_existing(None, Some(987_211)));
            // 远端探测失败（None）→ 不跳过，交给真实下载路径
            assert!(!should_skip_existing(Some(987_211), None));
            // 双方都拿不到 → 不跳过
            assert!(!should_skip_existing(None, None));
            // 0 字节不算「已有文件」（空文件/占位文件不能被当成下载完成）
            assert!(!should_skip_existing(Some(0), Some(0)));
            assert!(!should_skip_existing(Some(0), Some(987_211)));
            assert!(!should_skip_existing(Some(987_211), Some(0)));
        }

        #[test]
        fn test_skipped_existing_task_is_completed_and_points_to_original_path() {
            // ① 的强断言：跳过时任务必须是 completed 终态（不是 pending，否则重启会被当待下载），
            // 且 save_path 必须是**原始目标路径**——若指向 resolve_unique_path 顺延出的 _001，
            // 就等于把「跳过的文件在哪」记错，用户点开目录找不到。
            let task = build_skipped_existing_task(
                "t-skip".to_string(),
                "https://example.com/F26103W142_REJECTED.pdf".to_string(),
                "F26103W142_REJECTED.pdf".to_string(),
                9_032_629,
                8,
                "D:/downloads/F26103W142_REJECTED.pdf".to_string(),
                None,
                Some("direct".to_string()),
            );
            assert_eq!(task.status, DownloadStatus::Completed);
            assert_eq!(task.total_size, 9_032_629);
            assert_eq!(task.downloaded_size, 9_032_629);
            assert_eq!(task.progress, 100.0);
            assert!(task.completed_at.is_some(), "完成态必须带 completed_at");
            assert_eq!(task.save_path, "D:/downloads/F26103W142_REJECTED.pdf");
            let msg = task.error.as_deref().unwrap_or("");
            assert!(msg.contains("已跳过"), "必须告知用户为什么没下载: {msg}");
            // 文案必须指向真实存在的操作：跳过任务是 completed，UI 里没有「重试」按钮，
            // 只有「删除」。指路到不存在的按钮等于让用户卡死。
            assert!(msg.contains("删除此任务"), "应引导删除此任务后再添加: {msg}");
            assert!(!msg.contains("重试"), "completed 任务没有「重试」按钮，不得这样指路: {msg}");
            assert_eq!(msg, SKIP_EXISTING_MESSAGE, "文案应来自同一常量，避免两处漂移");
        }

        #[test]
        fn test_one_shot_signed_url_never_probes_for_skip() {
            // 修 2 的承重属性：一次性签名 URL 绝不发跳过探测（GET Range:0-0 会消费 token，
            // 随后正式下载直接 400）。本地有文件也不探测 → 不跳过 → 走正常下载。
            let one_shot = "https://doc-0c-0k-docs.googleusercontent.com/export/abc123?token=t&dat=1";
            assert!(
                !should_probe_remote_for_skip(Some(1024), one_shot),
                "一次性签名 URL 不得探测（会把 token 烧掉）"
            );
            // 本地无文件时本来就不探测（零额外开销），one_shot 与否都一样
            assert!(!should_probe_remote_for_skip(None, one_shot));
            // 普通 URL + 本地有文件 → 探测（跳过判定的正常路径不能被这次修复关掉）
            assert!(should_probe_remote_for_skip(Some(1024), "https://example.com/a.pdf"));
            assert!(should_probe_remote_for_skip(
                Some(9_032_629),
                "https://example.com/F26103W142_REJECTED.pdf"
            ));
            // 普通 URL + 本地无文件 → 不探测
            assert!(!should_probe_remote_for_skip(None, "https://example.com/a.pdf"));
        }

        #[test]
        fn test_normal_url_same_size_still_skips_after_one_shot_guard() {
            // 反例保护：one_shot 守卫只应拦「一次性签名 URL」，普通 URL 的同大小跳过
            // 必须照旧生效，否则重复下载问题会重新出现。
            let url = "https://example.com/Far East Summer 2027_001.pdf";
            let local = Some(16_081_476u64);
            assert!(should_probe_remote_for_skip(local, url), "普通 URL 应探测");
            // 探测成功且大小相等 → 跳过
            assert!(should_skip_existing(local, Some(16_081_476)));
            // 探测失败/大小不等 → 不跳过，走正常下载
            assert!(!should_skip_existing(local, None));
            assert!(!should_skip_existing(local, Some(16_081_477)));
        }

        #[test]
        fn test_skip_decision_only_on_create_path_not_retry() {
            // ④ 手动「重试」必须能强制重下：跳过判定只允许出现在 create_download 里，
            // start_download / resume_download（重试走这条）绝不能经过它，
            // 否则用户点重试也下不了——那比重复下载更严重。
            let src = include_str!("download.rs");
            let prod = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
            let call = "should_skip_existing(existing_len";
            assert_eq!(
                prod.matches(call).count(),
                1,
                "跳过判定只允许有一处调用（create_download 内）"
            );
            let create_pos = prod.find("pub async fn create_download").expect("应有 create_download");
            let call_pos = prod.find(call).expect("应有跳过判定调用");
            let resume_pos = prod.find("pub async fn resume_download").expect("应有 resume_download");
            assert!(call_pos > create_pos, "跳过判定必须在 create_download 体内");
            assert!(call_pos < resume_pos, "跳过判定不得出现在 resume_download 之后/之内");

            // 两个创建入口都必须在「跳过（已是 completed）」时不再调 start_download，
            // 否则白跑一次 HEAD 探测、还会弹一条假的「下载完成」通知。
            let cmds = include_str!("commands.rs");
            let prod_cmds = &cmds[..cmds.find("#[cfg(test)]").unwrap_or(cmds.len())];
            assert!(
                prod_cmds.contains("if task.status != DownloadStatus::Completed {"),
                "commands::create_download 应对 completed 任务跳过 start_download"
            );
            let main_src = include_str!("main.rs");
            assert!(
                main_src.contains("if t.status != DownloadStatus::Completed {"),
                "桥接 /download 分支应对 completed 任务跳过 start_download"
            );
        }

        // 以下 6 条分类用例统一走 `finalize_download_error`：
        // top = 只有外壳的串（模拟 reqwest 的 e.to_string()），
        // full_chain = top + source 链（含底层原因），断言输出中文分类且保留完整链。
        #[test]
        fn test_classify_download_error_dns() {
            // 域名解析失败（NXDOMAIN / name or service not known / Windows 无法解析 等）
            let top = "error sending request for url (https://update.hichord.com/fw.bin)";
            let full = format!("{top}: dns error: failed to lookup address information: Name or service not known");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("域名解析失败"), "实际输出: {out}");
            assert!(out.contains("服务端问题"), "应标注服务端问题: {out}");
            assert!(out.contains(&full), "完整错误链必须保留在括号内: {out}");
        }

        #[test]
        fn test_classify_download_error_tls() {
            // TLS / 证书校验失败
            let top = "error sending request for url (https://x.test/a)";
            let full = format!("{top}: error trying to connect: tls handshake failed: certificate verify failed");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("TLS/证书校验失败"), "实际输出: {out}");
            assert!(out.contains("服务端问题"), "应标注服务端问题: {out}");
            assert!(out.contains(&full), "完整错误链必须保留在括号内: {out}");
        }

        #[test]
        fn test_classify_download_error_timeout() {
            // 连接超时（reqwest 对 body 超时的 Display 是 "operation timed out"，已覆盖）
            let top = "error sending request for url (https://x.test/a)";
            let full = format!("{top}: operation timed out after 30s");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("连接超时"), "实际输出: {out}");
            assert!(out.contains("服务器无响应"), "实际输出: {out}");
            assert!(out.contains(&full), "完整错误链必须保留在括号内: {out}");
        }

        #[test]
        fn test_classify_download_error_refused() {
            // 连接被拒绝
            let top = "error sending request for url (https://x.test:81/a)";
            let full = format!("{top}: error trying to connect: Connection refused (os error 10061)");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("连接被拒绝"), "实际输出: {out}");
            assert!(out.contains("服务器端口未开放"), "实际输出: {out}");
            assert!(out.contains(&full), "完整错误链必须保留在括号内: {out}");
        }

        #[test]
        fn test_classify_download_error_reset() {
            // 连接被重置 / 中断
            let top = "error sending request for url (https://x.test/a)";
            let full = format!("{top}: connection closed before message completed");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("连接被重置"), "实际输出: {out}");
            assert!(out.contains("服务器中断了连接"), "实际输出: {out}");
            assert!(out.contains(&full), "完整错误链必须保留在括号内: {out}");
        }

        #[test]
        fn test_classify_download_error_chinese_windows_socket_text() {
            // 中文 Windows 的 socket 错误是本地化的，没有英文关键词；必须靠 WSA 错误码识别。
            // 2026-12-25 实测：系统代理 127.0.0.1:10808 已关闭，reqwest 连接失败后
            // classify 未命中，UI 只显示英文外壳 error sending request for url (...)。
            let top = "error sending request for url (https://download.wetransfer.com/x)";
            let refused = format!(
                "{top}: client error (Connect): tcp connect error: 由于目标计算机积极拒绝，无法连接。 (os error 10061)"
            );
            let out = finalize_download_error(top, &refused);
            assert!(out.starts_with("连接被拒绝"), "实际输出: {out}");
            assert!(out.contains("代理"), "应提示检查 VPN/代理: {out}");

            let timeout = format!(
                "{top}: client error (Connect): tcp connect error: 由于连接方在一段时间后没有正确答复或连接的主机没有反应，连接尝试失败。 (os error 10060)"
            );
            let out2 = finalize_download_error(top, &timeout);
            assert!(out2.starts_with("连接超时"), "实际输出: {out2}");

            let reset = format!(
                "{top}: 远程主机强迫关闭了一个现有的连接。 (os error 10054)"
            );
            let out3 = finalize_download_error(top, &reset);
            assert!(out3.starts_with("连接被重置"), "实际输出: {out3}");

            let unreachable = format!(
                "{top}: client error (Connect): tcp connect error: 由于网络不可达，无法连接。 (os error 10051)"
            );
            let out4 = finalize_download_error(top, &unreachable);
            assert!(out4.starts_with("网络不可达"), "实际输出: {out4}");
        }

        #[test]
        fn test_classify_download_error_passthrough() {
            // 非连接类错误（如 HTTP 4xx/5xx）未命中分类，回落到只有外壳的 top，
            // 不把内部 source 链暴露给用户
            let top = "error sending request for url (https://x.test/a)";
            let full = format!("{top}: http2 error: stream closed");
            assert_eq!(finalize_download_error(top, &full), top, "未命中必须回落 top");
            let http = "HTTP status client error (404 Not Found) for url (https://x.test/a)";
            assert_eq!(finalize_download_error(http, http), http);
        }

        #[test]
        fn test_reqwest_chain_form_required_for_dns_match() {
            // 回归保护（P0）：reqwest 外壳串本身不含 dns 关键词，只对它分类会漏；
            // 必须拼接 source 链（full_chain）后才能命中。
            let top = "error sending request for url (https://update.hichord.com/fw.bin)";
            // 仅外壳：不应命中，回落到 top
            assert_eq!(
                finalize_download_error(top, top),
                top,
                "仅外壳串不得命中分类（这正是 P0 修复前的 bug）"
            );
            // 拼接完整链：命中 dns 分支
            let full = format!("{top}: dns error: failed to lookup address information: Name or service not known");
            let out = finalize_download_error(top, &full);
            assert!(out.starts_with("域名解析失败"), "拼接链后必须命中 dns 分支: {out}");
            assert!(out.contains(&full), "完整链须保留在括号内: {out}");
        }

        #[test]
        fn test_finalize_download_error_unmatched_falls_back_to_top() {
            // 明确校验「未命中时回落原始 e.to_string()」：不暴露内部 source 链串。
            let top = "error sending request for url (https://x.test/a)";
            let full = format!("{top}: hyper error: body write aborted");
            let out = finalize_download_error(top, &full);
            assert_eq!(out, top, "未命中必须回落到 top: {out}");
            assert!(!out.contains("hyper error"), "内部链不得泄露给用户: {out}");
        }
    }
