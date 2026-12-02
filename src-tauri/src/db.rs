// Database - SQLite存储下载记录
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::download::{DownloadStatus, DownloadTask};

pub struct Database {
    conn: Mutex<Connection>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DownloadRecord {
    pub id: String,
    pub url: String,
    pub filename: String,
    pub total_size: i64,
    pub downloaded_size: i64,
    pub speed: f64,
    pub status: String,
    pub progress: f64,
    pub thread_count: i32,
    pub created_at: String,
    pub completed_at: Option<String>,
    pub error: Option<String>,
    pub save_path: String,
}

impl From<DownloadTask> for DownloadRecord {
    fn from(task: DownloadTask) -> Self {
        Self {
            id: task.id,
            url: task.url,
            filename: task.filename,
            total_size: task.total_size as i64,
            downloaded_size: task.downloaded_size as i64,
            speed: task.speed,
            status: match task.status {
                DownloadStatus::Pending => "pending",
                DownloadStatus::Downloading => "downloading",
                DownloadStatus::Paused => "paused",
                DownloadStatus::Completed => "completed",
                DownloadStatus::Failed => "failed",
            }.to_string(),
            progress: task.progress,
            thread_count: task.thread_count as i32,
            created_at: task.created_at,
            completed_at: task.completed_at,
            error: task.error,
            save_path: task.save_path,
        }
    }
}

impl Database {
    /// 建表（new / new_in_memory 共用，避免测试用 schema 与线上漂移）
    fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute(
            "CREATE TABLE IF NOT EXISTS downloads (
                id TEXT PRIMARY KEY,
                url TEXT NOT NULL,
                filename TEXT NOT NULL,
                total_size INTEGER DEFAULT 0,
                downloaded_size INTEGER DEFAULT 0,
                speed REAL DEFAULT 0,
                status TEXT DEFAULT 'pending',
                progress REAL DEFAULT 0,
                thread_count INTEGER DEFAULT 8,
                created_at TEXT NOT NULL,
                completed_at TEXT,
                error TEXT,
                save_path TEXT NOT NULL
            )",
            [],
        )?;
        Ok(())
    }

    pub fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let db_path = Self::get_db_path()?;

        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let conn = Connection::open(&db_path)?;
        Self::init_schema(&conn)?;

        tracing::info!("Database initialized at: {:?}", db_path);

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// 内存库，仅供单测（不写盘、不依赖用户目录）
    #[cfg(test)]
    pub fn new_in_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = Connection::open_in_memory()?;
        Self::init_schema(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn get_db_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
        let data_dir = dirs::data_local_dir()
            .ok_or("Cannot find local data directory")?;

        Ok(data_dir.join("lele_download").join("downloads.db"))
    }

    pub fn insert_task(&self, task: &DownloadTask) -> Result<(), String> {
        let record = DownloadRecord::from(task.clone());
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO downloads
             (id, url, filename, total_size, downloaded_size, speed, status, progress, thread_count, created_at, completed_at, error, save_path)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            rusqlite::params![
                record.id, record.url, record.filename,
                record.total_size, record.downloaded_size, record.speed,
                record.status, record.progress, record.thread_count,
                record.created_at, record.completed_at, record.error, record.save_path,
            ],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_task(&self, task: &DownloadTask) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE downloads SET
                total_size = ?2, downloaded_size = ?3, speed = ?4,
                status = ?5, progress = ?6, completed_at = ?7, error = ?8
             WHERE id = ?1",
            rusqlite::params![
                task.id, task.total_size as i64, task.downloaded_size as i64,
                task.speed,
                match task.status {
                    DownloadStatus::Pending => "pending",
                    DownloadStatus::Downloading => "downloading",
                    DownloadStatus::Paused => "paused",
                    DownloadStatus::Completed => "completed",
                    DownloadStatus::Failed => "failed",
                },
                task.progress, task.completed_at, task.error,
            ],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn load_tasks(&self) -> Result<Vec<DownloadTask>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT id, url, filename, total_size, downloaded_size, speed, status, progress, thread_count, created_at, completed_at, error, save_path FROM downloads"
        ).map_err(|e| e.to_string())?;

        let rows = stmt.query_map([], |row| {
            Ok(DownloadTask {
                id: row.get(0)?,
                url: row.get(1)?,
                filename: row.get(2)?,
                total_size: row.get::<_, i64>(3)? as u64,
                downloaded_size: row.get::<_, i64>(4)? as u64,
                speed: row.get(5)?,
                status: match row.get::<_, String>(6)?.as_str() {
                    "downloading" => DownloadStatus::Downloading,
                    "paused" => DownloadStatus::Paused,
                    "completed" => DownloadStatus::Completed,
                    "failed" => DownloadStatus::Failed,
                    _ => DownloadStatus::Pending,
                },
                progress: row.get(7)?,
                thread_count: row.get::<_, i32>(8)? as usize,
                retry_count: 0,
                max_retries: 3,
                created_at: row.get(9)?,
                completed_at: row.get(10)?,
                error: row.get(11)?,
                save_path: row.get(12)?,
                headers: None,
                source: None,
            })
        }).map_err(|e| e.to_string())?;

        let mut tasks = Vec::new();
        for row in rows {
            match row {
                Ok(task) => tasks.push(task),
                Err(e) => tracing::warn!("Failed to load task from db: {}", e),
            }
        }
        Ok(tasks)
    }

    pub fn delete_task(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM downloads WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn clear_completed(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM downloads WHERE status = 'completed'", [])
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, status: DownloadStatus) -> DownloadTask {
        DownloadTask {
            id: id.to_string(),
            url: "https://example.com/f".to_string(),
            filename: "f.bin".to_string(),
            total_size: 0,
            downloaded_size: 0,
            speed: 0.0,
            status,
            progress: 0.0,
            thread_count: 8,
            retry_count: 0,
            max_retries: 3,
            created_at: "2026-12-02T00:00:00+00:00".to_string(),
            completed_at: None,
            error: None,
            save_path: "D:/downloads/f.bin".to_string(),
            headers: None,
            source: Some("direct".to_string()),
        }
    }

    #[test]
    fn test_completed_status_survives_reload() {
        // 回归守卫：完成态必须能落库并在重启后读回 completed —— 修复前引擎从不
        // 调用 update_task，读回来永远是 insert 时的 pending（=被当成待下载）。
        let db = Database::new_in_memory().unwrap();
        let mut t = sample("a", DownloadStatus::Pending);
        db.insert_task(&t).unwrap();

        t.status = DownloadStatus::Completed;
        t.total_size = 1234;
        t.downloaded_size = 1234;
        t.progress = 100.0;
        t.completed_at = Some("2026-12-02T01:00:00+00:00".to_string());
        db.update_task(&t).unwrap();

        let loaded = db.load_tasks().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].status, DownloadStatus::Completed);
        assert_eq!(loaded[0].total_size, 1234);
        assert_eq!(loaded[0].downloaded_size, 1234);
        assert!(loaded[0].completed_at.is_some());
    }

    #[test]
    fn test_insert_only_leaves_pending_the_historical_bug() {
        // 变异守卫：若引擎漏掉 update_task（历史 bug），读回的就是 pending。
        // 这条用例把「漏写 = 待下载」的因果钉死，防止有人删掉落库调用。
        let db = Database::new_in_memory().unwrap();
        db.insert_task(&sample("b", DownloadStatus::Pending)).unwrap();
        assert_eq!(db.load_tasks().unwrap()[0].status, DownloadStatus::Pending);
    }

    #[test]
    fn test_failed_status_persisted() {
        let db = Database::new_in_memory().unwrap();
        let mut t = sample("c", DownloadStatus::Pending);
        db.insert_task(&t).unwrap();
        t.status = DownloadStatus::Failed;
        t.error = Some("HTTP 404".to_string());
        db.update_task(&t).unwrap();
        let loaded = db.load_tasks().unwrap();
        assert_eq!(loaded[0].status, DownloadStatus::Failed);
        assert_eq!(loaded[0].error.as_deref(), Some("HTTP 404"));
    }

    #[test]
    fn test_clear_completed_only_removes_completed_rows() {
        let db = Database::new_in_memory().unwrap();
        let mut done = sample("d", DownloadStatus::Pending);
        db.insert_task(&done).unwrap();
        done.status = DownloadStatus::Completed;
        db.update_task(&done).unwrap();
        db.insert_task(&sample("e", DownloadStatus::Failed)).unwrap();

        db.clear_completed().unwrap();
        let loaded = db.load_tasks().unwrap();
        assert_eq!(loaded.len(), 1, "只应删掉 completed 行");
        assert_eq!(loaded[0].id, "e");
    }

    #[test]
    fn test_load_tasks_unknown_status_falls_back_to_pending() {
        // 未知/脏状态值回落到 pending 是既有行为；启动归一（normalize_restored_status）
        // 会把它降级为 failed，不会变成待下载。
        let db = Database::new_in_memory().unwrap();
        db.insert_task(&sample("f", DownloadStatus::Pending)).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE downloads SET status = 'weird' WHERE id = 'f'", [])
                .unwrap();
        }
        assert_eq!(db.load_tasks().unwrap()[0].status, DownloadStatus::Pending);
    }
}

