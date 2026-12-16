use crate::model::*;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Mutex};

pub struct Store(pub Mutex<Connection>);
/// Raise this with a migration step in `open` when a stored shape changes.
const SCHEMA: i64 = 1;
/// Finished jobs per project that keep their full progress log.
const DETAILED_JOBS: i64 = 20;
const IDLE_EVENTS: i64 = 5000;
/// Copy of the database from before progress was first removed.
const BACKUP: &str = "council-backup.sqlite3";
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
            CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS event_job ON events(json_extract(value,'$.job'),id);
            CREATE INDEX IF NOT EXISTS event_companion ON events(json_extract(value,'$.job'),json_extract(value,'$.kind'),json_extract(value,'$.agent'),id);
            CREATE INDEX IF NOT EXISTS job_folder ON jobs(folder);
            CREATE INDEX IF NOT EXISTS job_status ON jobs(status);")?;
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
        for mut job in store.running_jobs()? {
            job.status = "interrupted".into();
            store.update_job(&job)?;
        }
        Ok(store)
    }
    /// Drops progress that no view shows: notes, tool steps and message copies of
    /// older finished jobs, and old quota readings. Conversations, reports, jobs
    /// and the token, review and phase events stay. The first cleanup saves a copy
    /// of the database; without that copy nothing is deleted. Deletes in small
    /// steps, so a long log cannot hold up the engine.
    pub fn trim_progress(&self, root: &Path) -> Result<()> {
        for (old, keep) in [
            (
                "SELECT id FROM events
                    WHERE json_extract(value,'$.job') IN (SELECT id FROM (
                        SELECT id,ROW_NUMBER() OVER (PARTITION BY folder ORDER BY rowid DESC) AS age FROM jobs
                    ) WHERE age>?1)
                    AND json_extract(value,'$.kind') IN ('note','tool','message') LIMIT 500",
                DETAILED_JOBS,
            ),
            (
                "SELECT id FROM events
                    WHERE json_extract(value,'$.job')=''
                    AND id<(SELECT MAX(id) FROM events)-?1 LIMIT 500",
                IDLE_EVENTS,
            ),
        ] {
            let found: bool =
                self.0
                    .lock()
                    .unwrap()
                    .query_row(&format!("SELECT EXISTS({old})"), [keep], |r| r.get(0))?;
            if !found {
                continue;
            }
            self.back_up_once(root)?;
            let delete = format!("DELETE FROM events WHERE id IN ({old})");
            while self.0.lock().unwrap().execute(&delete, [keep])? > 0 {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        Ok(())
    }
    fn back_up_once(&self, root: &Path) -> Result<()> {
        const DONE: &str = "progress-backup";
        if self.get(DONE)?.is_some() {
            return Ok(());
        }
        let partial = root.join("council-backup.partial");
        if partial.exists() {
            std::fs::remove_file(&partial)?;
        }
        // A separate connection reads a snapshot while the engine keeps working.
        Connection::open(root.join("council.sqlite3"))?
            .execute("VACUUM INTO ?", [partial.to_string_lossy()])?;
        std::fs::rename(&partial, root.join(BACKUP))?;
        self.put(DONE, &json!(now()))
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
    /// The latest messages in order, and how many earlier ones were left out.
    /// At least one message is returned even when it alone exceeds `max_bytes`.
    pub fn messages(
        &self,
        folder: &str,
        limit: usize,
        max_bytes: usize,
    ) -> Result<(Vec<Message>, usize)> {
        let db = self.0.lock().unwrap();
        let key = folder_key(folder);
        let total: i64 = db.query_row(
            "SELECT COUNT(*) FROM messages WHERE folder=?",
            [&key],
            |r| r.get(0),
        )?;
        let mut query =
            db.prepare("SELECT value FROM messages WHERE folder=? ORDER BY id DESC LIMIT ?")?;
        let mut rows = query.query(params![key, limit as i64])?;
        let mut recent = Vec::new();
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            let value: String = row.get(0)?;
            bytes += value.len();
            if bytes > max_bytes && !recent.is_empty() {
                break;
            }
            recent.push(serde_json::from_str(&value)?);
        }
        recent.reverse();
        let earlier = (total as usize).saturating_sub(recent.len());
        Ok((recent, earlier))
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
    pub fn job_by_request(&self, request_id: &str) -> Result<Option<Job>> {
        let db = self.0.lock().unwrap();
        let value: Option<String> = db
            .query_row(
                "SELECT value FROM jobs WHERE request_id=?",
                [request_id],
                |row| row.get(0),
            )
            .optional()?;
        value
            .map(|text| serde_json::from_str(&text).map_err(Into::into))
            .transpose()
    }
    pub fn running_jobs(&self) -> Result<Vec<Job>> {
        let db = self.0.lock().unwrap();
        let mut s = db.prepare("SELECT value FROM jobs WHERE status='running'")?;
        let rows = s
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|s| Ok(serde_json::from_str(&s)?))
            .collect()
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
    fn fixture_job(id: &str, folder: &str) -> Job {
        Job {
            id: id.into(),
            folder: folder.into(),
            request: format!("request {id}"),
            files: Vec::new(),
            evidence_mode: crate::model::EvidenceMode::Compact,
            fresh_context: false,
            setup_hash: String::new(),
            baseline_hash: None,
            baseline_skipped: None,
            request_id: format!("request-{id}"),
            status: "done".into(),
            time: now(),
        }
    }
    #[test]
    fn recent_messages_are_bounded_and_report_what_is_left_out() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        for index in 0..10 {
            store.accept(&fixture_job(&index.to_string(), "p")).unwrap();
        }
        let texts = |limit, bytes| {
            let (messages, earlier) = store.messages("p", limit, bytes).unwrap();
            (
                messages.into_iter().map(|m| m.text).collect::<Vec<_>>(),
                earlier,
            )
        };
        assert_eq!(
            texts(3, 1 << 20),
            (
                vec!["request 7".into(), "request 8".into(), "request 9".into()],
                7
            )
        );
        assert_eq!(texts(100, 1 << 20).1, 0);
        assert_eq!(texts(100, 1), (vec!["request 9".into()], 9));
        assert_eq!(store.messages("other", 3, 100).unwrap().1, 0);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn old_progress_is_trimmed_without_losing_conversations_or_measurements() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        let jobs = DETAILED_JOBS + 2;
        for index in 0..jobs {
            let job = fixture_job(&index.to_string(), "p");
            store.accept(&job).unwrap();
            for kind in ["note", "tool", "message", "usage", "phase"] {
                store
                    .event(Event {
                        id: 0,
                        job: job.id.clone(),
                        folder: "p".into(),
                        agent: "codex".into(),
                        kind: kind.into(),
                        text: "text".into(),
                        stage: "work".into(),
                        time: now(),
                        data: json!({"input_tokens":1,"output_tokens":1}),
                    })
                    .unwrap();
            }
        }
        // An older project with a single job is not affected by a busy one.
        let other = fixture_job("other", "q");
        store.accept(&other).unwrap();
        let cursor = store.cursor().unwrap();
        drop(store);
        let store = Store::open(&root).unwrap();
        // Without a backup nothing is deleted.
        std::fs::create_dir_all(root.join(BACKUP).join("in-the-way")).unwrap();
        assert!(store.trim_progress(&root).is_err());
        assert_eq!(store.job_events("0").unwrap().len(), 5);
        std::fs::remove_dir_all(root.join(BACKUP)).unwrap();
        store.trim_progress(&root).unwrap();
        let backup = |job: &str| -> i64 {
            Connection::open(root.join(BACKUP))
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM events WHERE json_extract(value,'$.job')=?",
                    [job],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert_eq!(backup("0"), 5);
        assert_eq!(store.cursor().unwrap(), cursor);
        assert_eq!(
            store.messages("p", 100, 1 << 20).unwrap().0.len() as i64,
            jobs
        );
        assert_eq!(store.job_events("0").unwrap().len(), 2);
        assert_eq!(store.job_usage("0").unwrap()[0]["input_tokens"], 1);
        assert_eq!(store.job_events("1").unwrap().len(), 2);
        assert_eq!(store.job_events("2").unwrap().len(), 5);
        assert!(store.job_by_request("request-0").unwrap().is_some());
        // Later cleanups keep the first backup.
        store.accept(&fixture_job("later", "p")).unwrap();
        store.trim_progress(&root).unwrap();
        assert_eq!(store.job_events("2").unwrap().len(), 2);
        assert_eq!(backup("2"), 5);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn data_from_a_newer_app_is_left_untouched() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&root).unwrap();
        store
            .0
            .lock()
            .unwrap()
            .pragma_update(None, "user_version", SCHEMA + 1)
            .unwrap();
        drop(store);
        let error = Store::open(&root).err().unwrap().to_string();
        assert!(error.contains("newer Agent Council"), "{error}");
        std::fs::remove_dir_all(root).unwrap();
    }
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
    #[test]
    fn interrupted_jobs_and_cursor_survive_restart() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        {
            let s = Store::open(&root).unwrap();
            let job = Job {
                id: "a".into(),
                folder: home(),
                request: "hello".into(),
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
            assert_eq!(s.messages(&home(), 10, 1000).unwrap().0.len(), 1);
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
        assert_eq!(
            s.job_by_request("req1").unwrap().unwrap().status,
            "interrupted"
        );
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
        assert_eq!(store.messages(&folder, 10, 1000).unwrap().0.len(), 1);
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
