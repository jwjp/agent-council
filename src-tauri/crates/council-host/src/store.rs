use crate::model::*;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Mutex};

pub struct Store(pub Mutex<Connection>);
const SCHEMA: i64 = 1;
const BACKUP: &str = "council-backup.sqlite3";
const IDLE_EVENTS: i64 = 5000;
impl Store {
    pub fn open(root: &Path) -> Result<Self> {
        std::fs::create_dir_all(root)?;
        let db = Connection::open(root.join("council.sqlite3"))?;
        let schema: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        anyhow::ensure!(
            schema <= SCHEMA,
            "This data was saved by a newer Agent Council. Open the newer app."
        );
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,folder TEXT NOT NULL,value TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS message_folder ON messages(folder,id);
            CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,folder TEXT NOT NULL,request_id TEXT UNIQUE NOT NULL,status TEXT NOT NULL,value TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS job_folder ON jobs(folder);
            CREATE INDEX IF NOT EXISTS job_status ON jobs(status);
            CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS event_job ON events(json_extract(value,'$.job'),id);
            CREATE INDEX IF NOT EXISTS event_companion ON events(json_extract(value,'$.job'),json_extract(value,'$.kind'),json_extract(value,'$.agent'),id);")?;
        db.pragma_update(None, "user_version", SCHEMA)?;
        let store = Self(Mutex::new(db));
        if store.get("settings")?.is_none() {
            let old: Value = std::fs::read(root.join("settings.json"))
                .ok()
                .and_then(|s| serde_json::from_slice(&s).ok())
                .unwrap_or(json!({}));
            let mut settings: Settings = serde_json::from_value(old.clone()).unwrap_or_default();
            if old.get("permissions").is_none() && old["full_access"] == true {
                settings.permissions = "coder".into();
            }
            if !std::path::Path::new(&settings.folder).is_dir() {
                settings.folder = home();
                settings.permissions = "restricted".into();
            }
            settings
                .references
                .retain(|r| std::path::Path::new(r).is_dir());
            settings.reviewers.retain(|a| AGENTS.contains(&a.as_str()));
            if settings
                .coder
                .as_deref()
                .is_some_and(|a| !AGENTS.contains(&a))
            {
                settings.coder = None;
            }
            if !["English", "한국어"].contains(&settings.language.as_str()) {
                settings.language = "English".into();
            }
            if !["light", "dark", "system"].contains(&settings.appearance.as_str()) {
                settings.appearance = "light".into();
            }
            if !["restricted", "coder", "all"].contains(&settings.permissions.as_str()) {
                settings.permissions = "restricted".into();
            }
            settings.validate()?;
            store.put(
                &format!("draft:{}", folder_key(&settings.folder)),
                &json!(settings.draft),
            )?;
            settings.draft.clear();
            store.put("settings", &serde_json::to_value(&settings)?)?;
        }
        // A lost process is interrupted, never silently relaunched after a crash.
        let mut jobs = store.running_jobs()?;
        for job in &mut jobs {
            job.status = "interrupted".into();
            store.update_job(job)?;
        }
        store.prune_events(root)?;
        Ok(store)
    }
    pub fn get(&self, key: &str) -> Result<Option<Value>> {
        let value: Option<String> = self
            .0
            .lock()
            .unwrap()
            .query_row("SELECT value FROM kv WHERE key=?", [key], |r| r.get(0))
            .optional()?;
        Ok(value.map(|v| serde_json::from_str(&v)).transpose()?)
    }
    pub fn put(&self, key: &str, value: &Value) -> Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT OR REPLACE INTO kv VALUES(?,?)",
            params![key, value.to_string()],
        )?;
        Ok(())
    }
    pub fn import_chat(&self, root: &Path, folder: &str) -> Result<()> {
        let marker = format!("import:{}", folder_key(folder));
        if self.get(&marker)?.is_some() {
            return Ok(());
        }
        // v2 used SHA-256 of the casefolded Windows path.
        let hash = format!("{:x}", Sha256::digest(folder.to_lowercase().as_bytes()));
        let old: Value = std::fs::read(root.join("chats").join(format!("{hash}.json")))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(json!({}));
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        if let Some(messages) = old["messages"].as_array() {
            for message in messages {
                if let Ok(message) = serde_json::from_value::<Message>(message.clone()) {
                    tx.execute(
                        "INSERT INTO messages(folder,value) VALUES(?,?)",
                        params![folder_key(folder), serde_json::to_string(&message)?],
                    )?;
                }
            }
        }
        for (key, value) in [
            (marker, json!(true)),
            (
                format!("usage:{}", folder_key(folder)),
                old["usage"].clone(),
            ),
        ] {
            tx.execute(
                "INSERT OR IGNORE INTO kv VALUES(?,?)",
                params![key, value.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    /// The newest messages of a folder, oldest first, bounded by both count and
    /// serialized size so long-lived projects keep `/state` and phone snapshots
    /// small. Returns the messages and how many older ones were left out.
    pub fn recent_messages(
        &self,
        folder: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<(Vec<Message>, usize)> {
        self.thread_messages(folder, "main", limit, max_bytes)
    }
    pub fn thread_messages(
        &self,
        folder: &str,
        thread: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<(Vec<Message>, usize)> {
        let db = self.0.lock().unwrap();
        let total: i64 = db.query_row(
            "SELECT COUNT(*) FROM messages WHERE folder=? AND COALESCE(json_extract(value,'$.thread'),'main')=?",
            params![folder_key(folder), thread],
            |r| r.get(0),
        )?;
        let mut s = db.prepare("SELECT value FROM messages WHERE folder=? AND COALESCE(json_extract(value,'$.thread'),'main')=? ORDER BY id DESC LIMIT ?")?;
        let newest = s
            .query_map(params![folder_key(folder), thread, limit as i64], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(s);
        drop(db);
        let mut bytes = 0;
        let mut kept = Vec::new();
        for value in newest {
            bytes += value.len();
            // Always keep the newest message, even when it alone exceeds the budget.
            if bytes > max_bytes && !kept.is_empty() {
                break;
            }
            kept.push(value);
        }
        let omitted = (total as usize).saturating_sub(kept.len());
        kept.reverse();
        let messages = kept
            .into_iter()
            .map(|s| Ok(serde_json::from_str(&s)?))
            .collect::<Result<Vec<_>>>()?;
        Ok((messages, omitted))
    }
    pub fn message(&self, folder: &str, message: &Message) -> Result<()> {
        self.0.lock().unwrap().execute(
            "INSERT INTO messages(folder,value) VALUES(?,?)",
            params![folder_key(folder), serde_json::to_string(message)?],
        )?;
        Ok(())
    }
    pub fn accept(&self, job: &Job) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO jobs VALUES(?,?,?,?,?)",
            params![
                job.id,
                folder_key(&job.folder),
                job.request_id,
                job.status,
                serde_json::to_string(job)?
            ],
        )?;
        let message = Message {
            thread: job.thread.clone(),
            role: "You".into(),
            text: job.request.clone(),
            report_summary: None,
            stage: String::new(),
            time: job.time.clone(),
        };
        tx.execute(
            "INSERT INTO messages(folder,value) VALUES(?,?)",
            params![folder_key(&job.folder), serde_json::to_string(&message)?],
        )?;
        for thread in &job.broadcast_threads {
            let mut shared = message.clone();
            shared.thread = thread.clone();
            shared.stage = "shared-request".into();
            tx.execute(
                "INSERT INTO messages(folder,value) VALUES(?,?)",
                params![folder_key(&job.folder), serde_json::to_string(&shared)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn update_job(&self, job: &Job) -> Result<()> {
        self.0.lock().unwrap().execute(
            "UPDATE jobs SET status=?,value=? WHERE id=?",
            params![job.status, serde_json::to_string(job)?, job.id],
        )?;
        Ok(())
    }
    fn job_rows(&self, sql: &str, params: impl rusqlite::Params) -> Result<Vec<Job>> {
        let db = self.0.lock().unwrap();
        let mut s = db.prepare(sql)?;
        let rows = s
            .query_map(params, |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|s| Ok(serde_json::from_str(&s)?))
            .collect()
    }
    pub fn running_jobs(&self) -> Result<Vec<Job>> {
        self.job_rows("SELECT value FROM jobs WHERE status='running'", [])
    }
    pub fn latest_job(&self, folder: &str) -> Result<Option<Job>> {
        self.latest_thread_job(folder, "main")
    }
    pub fn latest_thread_job(&self, folder: &str, thread: &str) -> Result<Option<Job>> {
        Ok(self
            .job_rows(
                "SELECT value FROM jobs WHERE folder=? AND COALESCE(json_extract(value,'$.thread'),'main')=? ORDER BY rowid DESC LIMIT 1",
                params![folder_key(folder), thread],
            )?
            .pop())
    }
    pub fn job_by_request_id(&self, request_id: &str) -> Result<Option<Job>> {
        Ok(self
            .job_rows("SELECT value FROM jobs WHERE request_id=?", [request_id])?
            .pop())
    }
    pub fn running_in(&self, folder: &str) -> Result<bool> {
        self.running_in_thread(folder, "main")
    }
    pub fn running_in_thread(&self, folder: &str, thread: &str) -> Result<bool> {
        Ok(self.0.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE folder=? AND status='running' AND COALESCE(json_extract(value,'$.thread'),'main')=?)",
            params![folder_key(folder), thread],
            |r| r.get(0),
        )?)
    }
    /// Event retention. The newest jobs of each folder keep every event. Older,
    /// finished jobs keep only the records that per-job usage, review outcome and
    /// stage summaries are computed from; streamed notes, tool lines and other
    /// bulky progress are deleted. Works in batches so the store lock is never
    /// held for a full-table delete.
    pub fn prune_events(&self, root: &Path) -> Result<usize> {
        const KEEP_JOBS_PER_FOLDER: i64 = 20;
        const BATCH: i64 = 2000;
        let mut removed = 0;
        loop {
            let candidates: i64 = self.0.lock().unwrap().query_row(
                "SELECT COUNT(*) FROM (SELECT e.id FROM events e JOIN (
                    SELECT id FROM (SELECT id,status,ROW_NUMBER() OVER (PARTITION BY folder ORDER BY rowid DESC) AS n FROM jobs)
                    WHERE n>? AND status!='running'
                ) old ON json_extract(e.value,'$.job')=old.id
                WHERE json_extract(e.value,'$.kind') NOT IN
                    ('usage','review_verdict','workflow','phase','done','error','delegation_plan','task_merge','evidence_request') LIMIT 1)",
                [KEEP_JOBS_PER_FOLDER], |row| row.get(0))?;
            if candidates == 0 {
                break;
            }
            self.back_up_once(root)?;
            let n = self.0.lock().unwrap().execute(
                "DELETE FROM events WHERE id IN (
                    SELECT e.id FROM events e JOIN (
                        SELECT id FROM (SELECT id,status,ROW_NUMBER() OVER (PARTITION BY folder ORDER BY rowid DESC) AS n FROM jobs)
                        WHERE n>? AND status!='running'
                    ) old ON json_extract(e.value,'$.job')=old.id
                    WHERE json_extract(e.value,'$.kind') NOT IN
                        ('usage','review_verdict','workflow','phase','done','error','delegation_plan','task_merge','evidence_request')
                    LIMIT ?)",
                params![KEEP_JOBS_PER_FOLDER, BATCH],
            )?;
            removed += n;
            if (n as i64) < BATCH {
                break;
            }
        }
        loop {
            let old: i64 = self.0.lock().unwrap().query_row(
                "SELECT COUNT(*) FROM (SELECT id FROM events WHERE json_extract(value,'$.job')='' AND id<(SELECT MAX(id) FROM events)-? LIMIT 1)",
                [IDLE_EVENTS], |row| row.get(0))?;
            if old == 0 {
                break;
            }
            self.back_up_once(root)?;
            let n = self.0.lock().unwrap().execute(
                "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE json_extract(value,'$.job')='' AND id<(SELECT MAX(id) FROM events)-? LIMIT ?)",
                params![IDLE_EVENTS, BATCH],
            )?;
            removed += n;
            if (n as i64) < BATCH {
                break;
            }
        }
        Ok(removed)
    }
    fn back_up_once(&self, root: &Path) -> Result<()> {
        if self.get("progress-backup")?.is_some() {
            return Ok(());
        }
        let partial = root.join("council-backup.partial");
        if partial.exists() {
            std::fs::remove_file(&partial)?;
        }
        Connection::open(root.join("council.sqlite3"))?
            .execute("VACUUM INTO ?", [partial.to_string_lossy()])?;
        std::fs::rename(&partial, root.join(BACKUP))?;
        self.put("progress-backup", &json!(now()))
    }
    pub fn recent_jobs(&self, folder: &str, limit: usize) -> Result<Vec<Job>> {
        let db = self.0.lock().unwrap();
        let mut statement =
            db.prepare("SELECT value FROM jobs WHERE folder=? ORDER BY rowid DESC LIMIT ?")?;
        let rows = statement
            .query_map(params![folder_key(folder), limit.min(20) as i64], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|row| Ok(serde_json::from_str(&row)?))
            .collect()
    }
    pub fn job_by_id(&self, id: &str) -> Result<Option<Job>> {
        let db = self.0.lock().unwrap();
        let value: Option<String> = db
            .query_row("SELECT value FROM jobs WHERE id=?", [id], |row| row.get(0))
            .optional()?;
        value
            .map(|text| serde_json::from_str(&text).map_err(Into::into))
            .transpose()
    }
    pub fn event(&self, mut e: Event) -> Result<Event> {
        let db = self.0.lock().unwrap();
        db.execute(
            "INSERT INTO events(value) VALUES(?)",
            [serde_json::to_string(&e)?],
        )?;
        e.id = db.last_insert_rowid();
        Ok(e)
    }
    pub fn events(&self, after: i64) -> Result<Vec<Event>> {
        let db = self.0.lock().unwrap();
        let mut s = db.prepare("SELECT id,value FROM events WHERE id>? ORDER BY id LIMIT 250")?;
        let rows = s
            .query_map([after], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|(id, s)| {
                let mut e: Event = serde_json::from_str(&s)?;
                e.id = id;
                Ok(e)
            })
            .collect()
    }
    pub fn cursor(&self) -> Result<i64> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .query_row("SELECT COALESCE(MAX(id),0) FROM events", [], |r| r.get(0))?)
    }
    pub fn job_events(&self, job: &str) -> Result<Vec<Event>> {
        let db = self.0.lock().unwrap();
        let mut s=db.prepare("SELECT id,value FROM events WHERE json_extract(value,'$.job')=? ORDER BY id DESC LIMIT 1000")?;
        let rows = s
            .query_map([job], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut result = rows
            .into_iter()
            .map(|(id, s)| {
                let mut e: Event = serde_json::from_str(&s)?;
                e.id = id;
                Ok(e)
            })
            .collect::<Result<Vec<_>>>()?;
        result.reverse();
        Ok(result)
    }
    pub fn job_usage(&self, job: &str) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT json_extract(value,'$.agent'), json_extract(value,'$.stage'), SUM(CAST(json_extract(value,'$.data.input_tokens') AS INTEGER)), SUM(CAST(json_extract(value,'$.data.output_tokens') AS INTEGER)), SUM(CAST(json_extract(value,'$.data.uncached_input_tokens') AS INTEGER)), SUM(CAST(json_extract(value,'$.data.cache_read_input_tokens') AS INTEGER)), SUM(CAST(json_extract(value,'$.data.cache_creation_input_tokens') AS INTEGER)), SUM(CAST(json_extract(value,'$.data.prompt_chars') AS INTEGER)) FROM events WHERE json_extract(value,'$.job')=? AND json_extract(value,'$.kind')='usage' GROUP BY 1,2 ORDER BY MIN(id)")?;
        let rows = query.query_map([job], |row| {
            Ok(json!({"agent":row.get::<_, String>(0)?,"stage":row.get::<_, String>(1)?,"input_tokens":row.get::<_, i64>(2)?,"output_tokens":row.get::<_, i64>(3)?,"uncached_input_tokens":row.get::<_, Option<i64>>(4)?,"cache_read_input_tokens":row.get::<_, Option<i64>>(5)?,"cache_creation_input_tokens":row.get::<_, Option<i64>>(6)?,"prompt_chars":row.get::<_, Option<i64>>(7)?}))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
    pub fn job_quality(&self, job: &str) -> Result<Value> {
        let db = self.0.lock().unwrap();
        db.query_row("SELECT COALESCE(SUM(CASE WHEN json_extract(value,'$.kind')='review_verdict' AND json_extract(value,'$.text')='pass' THEN 1 ELSE 0 END),0), COALESCE(SUM(CASE WHEN json_extract(value,'$.kind')='review_verdict' AND json_extract(value,'$.text')='fix_required' THEN 1 ELSE 0 END),0), COALESCE(SUM(CASE WHEN json_extract(value,'$.kind')='workflow' AND json_extract(value,'$.stage')='refinement' THEN 1 ELSE 0 END),0), COALESCE(SUM(CASE WHEN json_extract(value,'$.kind')='phase' AND json_extract(value,'$.text')='Failed' THEN 1 ELSE 0 END),0) FROM events WHERE json_extract(value,'$.job')=?", [job], |row| Ok(json!({"review_pass":row.get::<_,i64>(0)?,"review_fix_required":row.get::<_,i64>(1)?,"correction_passes":row.get::<_,i64>(2)?,"failed_calls":row.get::<_,i64>(3)?}))).map_err(Into::into)
    }
    pub fn snapshot_job_events(&self, job: &str) -> Result<Vec<Event>> {
        let db = self.0.lock().unwrap();
        let mut rows = Vec::new();
        let mut notes = db.prepare(
            "SELECT id,value FROM events WHERE id IN (
            SELECT MAX(id) FROM events WHERE json_extract(value,'$.job')=?
            AND json_extract(value,'$.kind')='note' GROUP BY json_extract(value,'$.agent'))",
        )?;
        rows.extend(
            notes
                .query_map([job], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        let mut activity=db.prepare("SELECT id,value FROM events WHERE json_extract(value,'$.job')=? AND json_extract(value,'$.kind')=? ORDER BY id DESC LIMIT 40")?;
        // Later review/discussion rounds must not erase early delegation task outcomes.
        let mut tasks = db.prepare("SELECT id,value FROM events WHERE id IN (SELECT MAX(id) FROM events WHERE json_extract(value,'$.job')=? AND json_extract(value,'$.kind')='phase' AND json_extract(value,'$.stage') LIKE 'delegate:%' GROUP BY json_extract(value,'$.stage'))")?;
        rows.extend(
            tasks
                .query_map([job], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        for kind in [
            "workflow",
            "delegation_plan",
            "task_merge",
            "evidence_request",
            "phase",
            "tool",
            "usage",
            "error",
            "done",
        ] {
            rows.extend(
                activity
                    .query_map(params![job, kind], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            );
        }
        rows.sort_by_key(|(id, _)| *id);
        rows.dedup_by_key(|(id, _)| *id);
        rows.into_iter()
            .map(|(id, value)| {
                let mut event: Event = serde_json::from_str(&value)?;
                event.id = id;
                Ok(event)
            })
            .collect()
    }
    pub fn usage(&self, folder: &str, agent: &str, input: u64, output: u64) -> Result<()> {
        let key = format!("usage:{}", folder_key(folder));
        // Parallel agents must merge under one lock or one agent's totals can
        // overwrite another's read-modify-write.
        let db = self.0.lock().unwrap();
        let saved: Option<String> = db
            .query_row("SELECT value FROM kv WHERE key=?", [&key], |r| r.get(0))
            .optional()?;
        let mut value = saved
            .map(|s| serde_json::from_str::<Value>(&s))
            .transpose()?
            .filter(Value::is_object)
            .unwrap_or(json!({}));
        value[agent] = json!({"input_tokens":value[agent]["input_tokens"].as_u64().unwrap_or(0).saturating_add(input),"output_tokens":value[agent]["output_tokens"].as_u64().unwrap_or(0).saturating_add(output)});
        db.execute(
            "INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, serde_json::to_string(&value)?],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delegation_outcomes_survive_later_rounds_and_restart() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        for index in 0..70 {
            store
                .event(Event {
                    id: 0,
                    job: "j".into(),
                    folder: "p".into(),
                    agent: "grok".into(),
                    kind: "phase".into(),
                    text: "Done".into(),
                    stage: if index == 0 {
                        "delegate:1".into()
                    } else {
                        format!("later:{index}")
                    },
                    time: now(),
                    data: Value::Null,
                })
                .unwrap();
        }
        store
            .event(Event {
                id: 0,
                job: "j".into(),
                folder: "p".into(),
                agent: "grok".into(),
                kind: "task_merge".into(),
                text: "Applied 1 changed files".into(),
                stage: "delegate:1".into(),
                time: now(),
                data: json!({"task":1,"changed_files":1}),
            })
            .unwrap();
        drop(store);
        let store = Store::open(&root).unwrap();
        let events = store.snapshot_job_events("j").unwrap();
        assert!(events
            .iter()
            .any(|e| e.stage == "delegate:1" && e.text == "Done"));
        assert!(events
            .iter()
            .any(|e| e.kind == "task_merge" && e.data["task"] == 1));
        assert_eq!(
            events
                .iter()
                .map(|e| e.id)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            events.len()
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn snapshot_milestones_survive_verbose_tools() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        for (kind, text, data) in [
            ("workflow", "review", json!({"participants":["codex"]})),
            ("phase", "Done", Value::Null),
            (
                "delegation_plan",
                "Assignments",
                json!({"tasks":[{"agent":"grok"}]}),
            ),
        ] {
            store
                .event(Event {
                    id: 0,
                    job: "j".into(),
                    folder: "p".into(),
                    agent: if kind == "phase" { "codex" } else { "" }.into(),
                    kind: kind.into(),
                    text: text.into(),
                    stage: "review".into(),
                    time: now(),
                    data,
                })
                .unwrap();
        }
        for _ in 0..200 {
            store
                .event(Event {
                    id: 0,
                    job: "j".into(),
                    folder: "p".into(),
                    agent: "grok".into(),
                    kind: "tool".into(),
                    text: "Reading".into(),
                    stage: "review".into(),
                    time: now(),
                    data: Value::Null,
                })
                .unwrap();
        }
        let compact = store.snapshot_job_events("j").unwrap();
        assert_eq!(compact.iter().filter(|e| e.kind == "tool").count(), 40);
        assert!(compact.iter().any(|e| e.kind == "delegation_plan"));
        assert!(compact
            .iter()
            .any(|e| e.kind == "workflow" && e.data["participants"][0] == "codex"));
        assert!(compact
            .iter()
            .any(|e| e.kind == "phase" && e.text == "Done"));
        drop(store);
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn companion_snapshots_keep_latest_complete_notes_without_erasing_history() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        for text in ["old note", "new note with [file](main.rs:2)"] {
            store
                .event(Event {
                    id: 0,
                    job: "job".into(),
                    folder: "project".into(),
                    agent: "codex".into(),
                    kind: "note".into(),
                    text: text.into(),
                    stage: "work".into(),
                    time: now(),
                    data: Value::Null,
                })
                .unwrap();
        }
        let compact = store.snapshot_job_events("job").unwrap();
        assert_eq!(compact.len(), 1);
        assert!(compact[0].text.ends_with("[file](main.rs:2)"));
        assert_eq!(store.job_events("job").unwrap().len(), 2);
        drop(store);
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn concurrent_agents_keep_every_usage_increment() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        std::thread::scope(|scope| {
            for agent in ["claude", "codex", "grok", "agy"] {
                let s = &store;
                scope.spawn(move || {
                    for _ in 0..50 {
                        s.usage("project", agent, 3, 2).unwrap();
                    }
                });
            }
        });
        let totals = store
            .get(&format!("usage:{}", folder_key("project")))
            .unwrap()
            .unwrap();
        for agent in ["claude", "codex", "grok", "agy"] {
            assert_eq!(totals[agent]["input_tokens"], 150);
            assert_eq!(totals[agent]["output_tokens"], 100);
        }
        drop(store);
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
    fn sample_job(id: &str, folder: &str, status: &str) -> Job {
        Job {
            id: id.into(),
            folder: folder.into(),
            thread: "main".into(),
            request: format!("request {id}"),
            broadcast_agents: Vec::new(),
            broadcast_threads: Vec::new(),
            desktop_mode: false,
            files: Vec::new(),
            evidence_mode: crate::model::EvidenceMode::Compact,
            fresh_context: false,
            setup_hash: String::new(),
            baseline_hash: None,
            baseline_skipped: None,
            request_id: format!("req-{id}"),
            status: status.into(),
            time: now(),
        }
    }
    fn sample_event(job: &str, kind: &str) -> Event {
        Event {
            id: 0,
            job: job.into(),
            folder: home(),
            agent: "codex".into(),
            kind: kind.into(),
            text: "x".repeat(64),
            stage: String::new(),
            time: now(),
            data: Value::Null,
        }
    }
    #[test]
    fn state_window_is_bounded_and_counts_omitted_messages() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let s = Store::open(&root).unwrap();
        let folder = home();
        for i in 0..50 {
            let message = Message {
                thread: "main".into(),
                role: "codex".into(),
                text: format!("{i}:{}", "y".repeat(100)),
                report_summary: None,
                stage: String::new(),
                time: now(),
            };
            s.message(&folder, &message).unwrap();
        }
        let (messages, omitted) = s.recent_messages(&folder, 10, usize::MAX).unwrap();
        assert_eq!((messages.len(), omitted), (10, 40));
        assert!(messages[0].text.starts_with("40:") && messages[9].text.starts_with("49:"));
        // The byte budget trims oldest-first but always keeps the newest message.
        let newest_two_bytes = messages[8..]
            .iter()
            .map(|message| serde_json::to_string(message).unwrap().len())
            .sum::<usize>();
        let (messages, omitted) = s.recent_messages(&folder, 10, newest_two_bytes).unwrap();
        assert_eq!((messages.len(), omitted), (2, 48));
        let (messages, _) = s.recent_messages(&folder, 10, 1).unwrap();
        assert!(messages.len() == 1 && messages[0].text.starts_with("49:"));
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn conversations_keep_messages_and_running_jobs_separate() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let s = Store::open(&root).unwrap();
        let folder = home();
        let mut main = sample_job("main", &folder, "running");
        main.request = "Implement feature".into();
        s.accept(&main).unwrap();
        let mut review = sample_job("review", &folder, "running");
        review.thread = "review2".into();
        review.request = "What did the lead say?".into();
        s.accept(&review).unwrap();
        assert_eq!(s.latest_job(&folder).unwrap().unwrap().id, "main");
        assert_eq!(
            s.latest_thread_job(&folder, "review2").unwrap().unwrap().id,
            "review"
        );
        assert!(s.running_in_thread(&folder, "main").unwrap());
        assert!(s.running_in_thread(&folder, "review2").unwrap());
        assert!(!s.running_in_thread(&folder, "review3").unwrap());
        assert_eq!(
            s.recent_messages(&folder, 10, usize::MAX).unwrap().0[0].text,
            "Implement feature"
        );
        assert_eq!(
            s.thread_messages(&folder, "review2", 10, usize::MAX)
                .unwrap()
                .0[0]
                .text,
            "What did the lead say?"
        );
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn newer_database_schema_is_not_modified() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root).unwrap();
        let db = Connection::open(root.join("council.sqlite3")).unwrap();
        db.pragma_update(None, "user_version", SCHEMA + 1).unwrap();
        drop(db);
        assert!(Store::open(&root).is_err());
        let db = Connection::open(root.join("council.sqlite3")).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA + 1);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn prune_keeps_recent_jobs_whole_and_summaries_of_old_jobs() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let s = Store::open(&root).unwrap();
        let folder = home();
        for i in 0..22 {
            let id = format!("j{i:02}");
            s.accept(&sample_job(
                &id,
                &folder,
                if i == 0 { "running" } else { "done" },
            ))
            .unwrap();
            for kind in ["note", "tool", "usage", "phase", "done"] {
                s.event(sample_event(&id, kind)).unwrap();
            }
        }
        let latest = s.latest_job(&folder).unwrap().unwrap();
        assert_eq!(latest.id, "j21");
        assert!(s.running_in(&folder).unwrap());
        assert_eq!(s.job_by_request_id("req-j05").unwrap().unwrap().id, "j05");
        // j00 is oldest but still running; only j01 falls outside the newest 20.
        assert!(!root.join(BACKUP).exists());
        assert_eq!(s.prune_events(&root).unwrap(), 2);
        assert!(root.join(BACKUP).exists());
        assert_eq!(s.prune_events(&root).unwrap(), 0);
        let kinds = |job: &str| {
            s.job_events(job)
                .unwrap()
                .into_iter()
                .map(|e| e.kind)
                .collect::<Vec<_>>()
        };
        assert_eq!(kinds("j01"), ["usage", "phase", "done"]);
        assert_eq!(kinds("j00").len(), 5);
        assert_eq!(kinds("j02").len(), 5);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn interrupted_jobs_and_cursor_survive_restart() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        {
            let s = Store::open(&root).unwrap();
            let job = Job {
                id: "a".into(),
                folder: home(),
                thread: "main".into(),
                request: "hello".into(),
                broadcast_agents: Vec::new(),
                broadcast_threads: Vec::new(),
                desktop_mode: false,
                files: Vec::new(),
                evidence_mode: crate::model::EvidenceMode::Compact,
                fresh_context: false,
                setup_hash: String::new(),
                baseline_hash: None,
                baseline_skipped: None,
                request_id: "req1".into(),
                status: "running".into(),
                time: now(),
            };
            s.accept(&job).unwrap();
            assert!(s.accept(&job).is_err());
            assert_eq!(
                s.recent_messages(&home(), 10, usize::MAX).unwrap().0.len(),
                1
            );
            s.event(Event {
                id: 0,
                job: "a".into(),
                folder: home(),
                agent: "codex".into(),
                kind: "phase".into(),
                text: "Working".into(),
                stage: String::new(),
                time: now(),
                data: Value::Null,
            })
            .unwrap();
        }
        let s = Store::open(&root).unwrap();
        assert_eq!(s.job_by_id("a").unwrap().unwrap().status, "interrupted");
        assert!(!s.running_in(&home()).unwrap());
        assert_eq!(s.events(0).unwrap()[0].id, 1);
        assert!(s.events(1).unwrap().is_empty());
        drop(s);
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn legacy_settings_chat_and_draft_import_only_once() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let project = root.join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir(root.join("chats")).unwrap();
        let folder = canonical(project.to_str().unwrap()).unwrap();
        std::fs::write(root.join("settings.json"),json!({"folder":folder,"coder":"claude","reviewers":["codex"],"full_access":true,"draft":"이어서 입력","references":[root.join("missing")] }).to_string()).unwrap();
        let hash = format!("{:x}", Sha256::digest(folder.to_lowercase().as_bytes()));
        let original = root.join("chats").join(format!("{hash}.json"));
        std::fs::write(&original,json!({"messages":[{"role":"You","text":"기존 대화"}],"usage":{"codex":{"input_tokens":23,"output_tokens":7}}}).to_string()).unwrap();
        let store = Store::open(&root).unwrap();
        let settings: Settings =
            serde_json::from_value(store.get("settings").unwrap().unwrap()).unwrap();
        assert_eq!(settings.permissions, "coder");
        assert!(settings.references.is_empty());
        store.import_chat(&root, &folder).unwrap();
        store.import_chat(&root, &folder).unwrap();
        assert_eq!(
            store
                .recent_messages(&folder, 10, usize::MAX)
                .unwrap()
                .0
                .len(),
            1
        );
        assert_eq!(
            store
                .get(&format!("draft:{}", folder_key(&folder)))
                .unwrap()
                .unwrap(),
            json!("이어서 입력")
        );
        assert!(original.is_file());
        assert_eq!(
            store
                .get(&format!("usage:{}", folder_key(&folder)))
                .unwrap()
                .unwrap()["codex"]["input_tokens"],
            23
        );
        drop(store);
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
}
