use crate::{engine::Engine, model::*};
use anyhow::Result;
use axum::{
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event as SseEvent, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::get,
    Json, Router,
};
pub use council_core::Runtime;
use council_core::RUNTIME_REVISION;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, convert::Infallible, sync::Arc, time::Duration};
use tower_http::cors::CorsLayer;

#[derive(Clone)]
pub struct Server {
    pub engine: Arc<Engine>,
    pub token: String,
    pub companion: Arc<crate::companion::Companion>,
}
type ApiResult = std::result::Result<Json<Value>, ApiError>;
pub struct ApiError(StatusCode, String);
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        let text = e.to_string();
        let status = if text.contains("already running") {
            StatusCode::CONFLICT
        } else {
            StatusCode::BAD_REQUEST
        };
        Self(status, text)
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
/// Compares secrets without stopping at the first differing byte, so response
/// timing does not reveal how much of a guessed token was correct.
fn same_secret(given: &[u8], expected: &[u8]) -> bool {
    let mut diff = given.len() ^ expected.len();
    for (i, byte) in expected.iter().enumerate() {
        diff |= usize::from(given.get(i).copied().unwrap_or(0) ^ byte);
    }
    diff == 0
}
async fn auth(State(s): State<Server>, req: Request, next: Next) -> Response {
    let expected = format!("Bearer {}", s.token);
    let given = req
        .headers()
        .get("authorization")
        .map(|h| h.as_bytes())
        .unwrap_or_default();
    if !same_secret(given, expected.as_bytes()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"Authentication required"})),
        )
            .into_response();
    }
    next.run(req).await
}
pub fn router(s: Server) -> Router {
    let mut origins = [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://127.0.0.1:1420",
    ]
    .map(|s| s.parse::<HeaderValue>().unwrap())
    .to_vec();
    // A browser test can use its own loopback Vite port without touching the
    // user's running preview. The bearer token and loopback listener remain required.
    if let Ok(port) = std::env::var("AGENT_COUNCIL_DEV_PORT") {
        if let Ok(port) = port.parse::<std::num::NonZeroU16>() {
            origins.push(format!("http://127.0.0.1:{port}").parse().unwrap());
        }
    }
    Router::new()
        .route(
            "/v1/health",
            get(|| async { Json(json!({"version":VERSION,"pid":std::process::id()})) }),
        )
        .route("/v1/state", get(snapshot))
        .route("/v1/settings", axum::routing::put(settings))
        .route("/v1/{provider}/accounts", get(agent_accounts))
        .route(
            "/v1/{provider}/accounts/check",
            axum::routing::post(check_agent_account),
        )
        .route(
            "/v1/{provider}/accounts/prepare",
            axum::routing::post(prepare_agent_account),
        )
        .route("/v1/draft", axum::routing::put(draft))
        .route("/v1/files/read", axum::routing::post(read_file))
        .route(
            "/v1/files/fingerprint",
            axum::routing::post(file_fingerprint),
        )
        .route("/v1/files/list", get(list_files))
        .route("/v1/jobs", axum::routing::post(start))
        .route("/v1/jobs/{id}/changes", get(job_changes))
        .route("/v1/jobs/efficiency", get(recent_efficiency))
        .route("/v1/jobs/{id}/efficiency", get(job_efficiency))
        .route(
            "/v1/jobs/{id}/assessment",
            axum::routing::put(job_assessment),
        )
        .route("/v1/jobs/{id}/cancel", axum::routing::post(cancel))
        .route("/v1/events", get(events))
        .route("/v1/usage/refresh", axum::routing::post(refresh))
        .route("/v1/update", get(update))
        .route("/v1/maintenance", axum::routing::post(maintenance))
        .route(
            "/v1/companion",
            get(crate::companion::status).put(crate::companion::configure),
        )
        .route(
            "/v1/companion/invitations",
            axum::routing::post(crate::companion::invite),
        )
        .route(
            "/v1/companion/invitations/{id}/approve",
            axum::routing::post(crate::companion::approve),
        )
        .route(
            "/v1/companion/invitations/{id}",
            axum::routing::delete(crate::companion::reject),
        )
        .route(
            "/v1/companion/devices/{id}",
            axum::routing::delete(crate::companion::revoke),
        )
        .route_layer(middleware::from_fn_with_state(s.clone(), auth))
        .layer(DefaultBodyLimit::max(131072))
        .layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::PUT, Method::POST, Method::DELETE])
                .allow_headers([
                    axum::http::header::AUTHORIZATION,
                    axum::http::header::CONTENT_TYPE,
                ]),
        )
        .with_state(s)
}
/// State assembly reads SQLite and probes CLI launchers; keep it off async workers.
async fn blocking_state(s: &Server) -> ApiResult {
    let engine = s.engine.clone();
    Ok(Json(
        tokio::task::spawn_blocking(move || engine.state())
            .await
            .map_err(anyhow::Error::from)??,
    ))
}
#[derive(Deserialize)]
struct ThreadQuery {
    #[serde(default = "council_core::main_thread")]
    thread: String,
}
async fn snapshot(
    State(s): State<Server>,
    axum::extract::Query(query): axum::extract::Query<ThreadQuery>,
) -> ApiResult {
    let engine = s.engine.clone();
    Ok(Json(
        tokio::task::spawn_blocking(move || engine.thread_state(&query.thread))
            .await
            .map_err(anyhow::Error::from)??,
    ))
}
async fn job_changes(
    State(s): State<Server>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = uuid::Uuid::parse_str(&id)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Invalid job ID.".into()))?;
    let changes = s.engine.store.get(&format!("changes:{id}"))?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(changes)).into_response())
}
async fn job_efficiency(
    State(s): State<Server>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = uuid::Uuid::parse_str(&id)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Invalid job ID.".into()))?;
    let job = s
        .engine
        .store
        .job_by_id(&id.to_string())?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Job not found.".into()))?;
    let usage = s.engine.store.job_usage(&job.id)?;
    let quality = s.engine.store.job_quality(&job.id)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"job":job,"usage":usage,"review_process":quality})),
    )
        .into_response())
}
async fn recent_efficiency(State(s): State<Server>) -> ApiResult {
    use sha2::{Digest, Sha256};
    let folder = s.engine.settings.lock().unwrap().folder.clone();
    let jobs = s.engine.store.recent_jobs(&folder, 20)?;
    let mut rows = Vec::with_capacity(jobs.len());
    for job in jobs {
        let usage = s.engine.store.job_usage(&job.id)?;
        let quality = s.engine.store.job_quality(&job.id)?;
        let changes = s.engine.store.get(&format!("changes:{}", job.id))?;
        let assessment = s.engine.store.get(&format!("assessment:{}", job.id))?;
        let request_hash = format!("{:x}", Sha256::digest(job.request.as_bytes()));
        let request_excerpt: String = job.request.chars().take(160).collect();
        rows.push(json!({"id":job.id,"time":job.time,"status":job.status,"evidence_mode":job.evidence_mode,"fresh_context":job.fresh_context,"setup_hash":job.setup_hash,"baseline_hash":job.baseline_hash,"baseline_skipped":job.baseline_skipped,"request_excerpt":request_excerpt,"request_hash":request_hash,"usage":usage,"review_process":quality,"change_count":changes.as_ref().and_then(|v|v["files"].as_array()).map(|v|v.len()),"assessment":assessment}));
    }
    Ok(Json(json!(rows)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Assessment {
    result: String,
    #[serde(default)]
    note: String,
}
async fn job_assessment(
    State(s): State<Server>,
    Path(id): Path<String>,
    Json(input): Json<Assessment>,
) -> ApiResult {
    let id = uuid::Uuid::parse_str(&id)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Invalid job ID.".into()))?;
    let job = s
        .engine
        .store
        .job_by_id(&id.to_string())?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Job not found.".into()))?;
    let folder = s.engine.settings.lock().unwrap().folder.clone();
    if crate::model::folder_key(&job.folder) != crate::model::folder_key(&folder) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Select the job's project first.".into(),
        ));
    }
    if !matches!(input.result.as_str(), "unreviewed" | "pass" | "issues") || input.note.len() > 500
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Invalid assessment".into(),
        ));
    }
    s.engine.store.put(
        &format!("assessment:{}", job.id),
        &json!({"result":input.result,"note":input.note}),
    )?;
    Ok(Json(json!({"ok":true})))
}
async fn settings(State(s): State<Server>, Json(config): Json<Settings>) -> ApiResult {
    let engine = s.engine.clone();
    tokio::task::spawn_blocking(move || engine.save_settings(config))
        .await
        .map_err(anyhow::Error::from)??;
    blocking_state(&s).await
}
fn account_reply(value: impl serde::Serialize) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}
fn account_provider(provider: &str) -> Result<&str, ApiError> {
    if crate::agent_accounts::PROVIDERS.contains(&provider) {
        Ok(provider)
    } else {
        Err(ApiError(
            StatusCode::NOT_FOUND,
            "Account profiles are unavailable for this provider.".into(),
        ))
    }
}
async fn agent_accounts(
    State(s): State<Server>,
    Path(provider): Path<String>,
) -> Result<Response, ApiError> {
    let settings = s.engine.settings.lock().unwrap().clone();
    Ok(account_reply(
        crate::agent_accounts::discover(account_provider(&provider)?, settings).await,
    ))
}
#[derive(Deserialize)]
struct AgentAccountFolder {
    config_dir: String,
}
async fn check_agent_account(
    Path(provider): Path<String>,
    Json(input): Json<AgentAccountFolder>,
) -> Result<Response, ApiError> {
    Ok(account_reply(
        crate::agent_accounts::check(account_provider(&provider)?, &input.config_dir).await?,
    ))
}
#[derive(Deserialize)]
struct AgentAccountPreparation {
    request_id: Option<String>,
}
async fn prepare_agent_account(
    Path(provider): Path<String>,
    input: Option<Json<AgentAccountPreparation>>,
) -> Result<Response, ApiError> {
    let id = input.as_ref().and_then(|input| input.request_id.as_deref());
    Ok(account_reply(crate::agent_accounts::prepare(
        account_provider(&provider)?,
        id,
    )?))
}
#[derive(Deserialize)]
struct Maintenance {
    enabled: bool,
}
async fn maintenance(State(s): State<Server>, Json(input): Json<Maintenance>) -> ApiResult {
    s.engine.maintenance(input.enabled)?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct Draft {
    folder: String,
    #[serde(default = "council_core::main_thread")]
    thread: String,
    text: String,
    #[serde(default)]
    attachments: Vec<crate::files::AttachmentHint>,
}
async fn draft(State(s): State<Server>, Json(draft): Json<Draft>) -> ApiResult {
    if !matches!(draft.thread.as_str(), "main" | "review2" | "review3") {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Unknown conversation.".into(),
        ));
    }
    let saved = crate::files::SavedDraft {
        text: draft.text,
        attachments: draft.attachments,
    };
    saved.validate()?;
    let key = draft_storage_key(&draft.folder)?;
    let key = if draft.thread == "main" {
        key
    } else {
        format!("{key}:{}", draft.thread)
    };
    s.engine.store.put(&key, &json!(saved))?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct FileLink {
    target: String,
}
#[derive(Deserialize)]
struct SelectedFile {
    path: String,
}
async fn file_fingerprint(State(s): State<Server>, Json(input): Json<SelectedFile>) -> ApiResult {
    let settings = s.engine.settings.lock().unwrap().clone();
    let fingerprint = tokio::task::spawn_blocking(move || {
        crate::files::selection_fingerprint(&settings.folder, &settings.agent_profiles, &input.path)
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(json!({"fingerprint":fingerprint})))
}
async fn read_file(State(s): State<Server>, Json(link): Json<FileLink>) -> ApiResult {
    let settings = s.engine.settings.lock().unwrap().clone();
    let preview = tokio::task::spawn_blocking(move || {
        crate::files::read(
            &settings.folder,
            &settings.references,
            &settings.agent_profiles,
            &link.target,
        )
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(json!(preview)))
}
#[derive(Deserialize)]
struct FileQuery {
    #[serde(default)]
    path: String,
    #[serde(default)]
    query: String,
}
async fn list_files(
    State(s): State<Server>,
    axum::extract::Query(input): axum::extract::Query<FileQuery>,
) -> ApiResult {
    let settings = s.engine.settings.lock().unwrap().clone();
    let listing = tokio::task::spawn_blocking(move || {
        crate::files::list(
            &settings.folder,
            &settings.agent_profiles,
            &input.path,
            &input.query,
        )
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(json!(listing)))
}
#[derive(Deserialize)]
struct Start {
    request: String,
    request_id: String,
    #[serde(default = "council_core::main_thread")]
    thread: String,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    broadcast_agents: Vec<String>,
    #[serde(default)]
    broadcast_threads: Vec<String>,
    #[serde(default)]
    attachments: Vec<crate::files::AttachmentHint>,
    #[serde(default)]
    evidence_mode: crate::model::EvidenceMode,
    #[serde(default)]
    fresh_context: bool,
}
async fn start(State(s): State<Server>, Json(input): Json<Start>) -> ApiResult {
    let engine = s.engine.clone();
    let job = tokio::task::spawn_blocking(move || {
        if input.thread == "main" {
            if let Some(agent) = input.agent.as_deref() {
                anyhow::ensure!(
                    !input.fresh_context,
                    "Unsupported desktop conversation option."
                );
                engine.start_desktop(
                    input.request,
                    input.request_id,
                    agent,
                    input.broadcast_agents,
                    input.broadcast_threads,
                    &input.attachments,
                )
            } else {
                anyhow::ensure!(
                    input.broadcast_agents.is_empty(),
                    "Shared work needs a main agent."
                );
                anyhow::ensure!(
                    input.broadcast_threads.is_empty(),
                    "Shared panes need a main agent."
                );
                engine.start(
                    input.request,
                    input.request_id,
                    &input.attachments,
                    input.evidence_mode,
                    input.fresh_context,
                )
            }
        } else {
            anyhow::ensure!(
                input.attachments.is_empty()
                    && !input.fresh_context
                    && input.broadcast_agents.is_empty()
                    && input.broadcast_threads.is_empty(),
                "Unsupported parallel conversation options."
            );
            engine.start_thread(
                &input.thread,
                input.agent.as_deref().unwrap_or(""),
                input.request,
                input.request_id,
            )
        }
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(json!(job)))
}
async fn cancel(State(s): State<Server>, Path(id): Path<String>) -> ApiResult {
    s.engine.cancel(&id)?;
    Ok(Json(json!({"ok":true})))
}
async fn refresh(State(s): State<Server>) -> ApiResult {
    tokio::spawn(s.engine.refresh_limits());
    Ok(Json(json!({"ok":true})))
}
async fn update() -> ApiResult {
    Ok(Json(crate::updates::available().await?))
}
async fn events(
    State(s): State<Server>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let mut after = q
        .get("after")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let stream = async_stream::stream! {
        loop {match s.engine.store.events(after){Ok(events)=>{let empty=events.is_empty();for event in events {after=event.id;yield Ok::<_,Infallible>(SseEvent::default().id(after.to_string()).data(serde_json::to_string(&event).unwrap()));}if !empty{continue;}},Err(_)=>break}
            tokio::time::sleep(Duration::from_millis(180)).await;
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}
pub async fn serve() -> Result<()> {
    use fs2::FileExt;
    std::fs::create_dir_all(data_dir())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(data_dir(), std::fs::Permissions::from_mode(0o700))?;
    }
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(data_dir().join("runtime.lock"))?;
    if lock.try_lock_exclusive().is_err() {
        return Ok(());
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let runtime = Runtime {
        url: format!("http://{}", listener.local_addr()?),
        token: format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        ),
        version: VERSION.into(),
        pid: std::process::id(),
        revision: RUNTIME_REVISION,
    };
    let engine = Engine::new()?;
    let companion = crate::companion::Companion::new(engine.clone())?;
    tokio::spawn(companion.clone().run());
    let path = data_dir().join("runtime.json");
    let temp = data_dir().join("runtime.json.tmp");
    {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&temp)?
            .write_all(&serde_json::to_vec(&runtime)?)?;
    }
    std::fs::rename(temp, path)?;
    let s = Server {
        engine: engine.clone(),
        token: runtime.token,
        companion,
    };
    #[cfg(unix)]
    let shutdown_engine = engine.clone();
    tokio::spawn(async move {
        loop {
            engine.clone().refresh_limits().await;
            tokio::time::sleep(Duration::from_secs(300)).await;
        }
    });
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = async { axum::serve(listener, router(s)).await } => result?,
            _ = async { tokio::select! { _ = terminate.recv() => {}, _ = tokio::signal::ctrl_c() => {} } } => {
                shutdown_engine.shutdown().await;
            }
        }
    }
    #[cfg(not(unix))]
    axum::serve(listener, router(s)).await?;
    drop(lock);
    Ok(())
}
pub async fn running() -> Option<Runtime> {
    let runtime: Runtime =
        serde_json::from_slice(&std::fs::read(data_dir().join("runtime.json")).ok()?).ok()?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
        .ok()?;
    let response = client
        .get(format!("{}/v1/health", runtime.url))
        .bearer_auth(&runtime.token)
        .send()
        .await
        .ok()?;
    if response.status().is_success() {
        Some(runtime)
    } else {
        None
    }
}
pub async fn connect() -> Result<Runtime> {
    if let Some(runtime) = running().await {
        if runtime.version == VERSION && runtime.revision == RUNTIME_REVISION {
            return Ok(runtime);
        }
        anyhow::ensure!(
            runtime.revision <= RUNTIME_REVISION,
            "A newer Agent Council engine is running. Open the newer app to reconnect."
        );
        // Reserve the old engine first: maintenance mode atomically checks that no
        // job is running and refuses new starts, so none can begin between the
        // check and the forced stop below.
        let client = reqwest::Client::new();
        let reserve = client
            .post(format!("{}/v1/maintenance", runtime.url))
            .bearer_auth(&runtime.token)
            .json(&serde_json::json!({"enabled": true}))
            .send()
            .await?;
        if reserve.status() == reqwest::StatusCode::NOT_FOUND {
            // Engines older than the maintenance route only offer the snapshot check.
            let snapshot: Value = client
                .get(format!("{}/v1/state", runtime.url))
                .bearer_auth(&runtime.token)
                .send()
                .await?
                .json()
                .await?;
            anyhow::ensure!(
                snapshot["running_jobs"].as_u64() == Some(0),
                "Finish or cancel the older app's running tasks before restarting."
            );
        } else {
            anyhow::ensure!(
                reserve.status().is_success(),
                "Finish or cancel the older app's running tasks before restarting."
            );
        }
        #[cfg(windows)]
        {
            let mut stop = tokio::process::Command::new("taskkill.exe");
            stop.args(["/PID", &runtime.pid.to_string(), "/T", "/F"]);
            crate::process::hidden(&mut stop);
            stop.output().await?;
        }
        #[cfg(not(windows))]
        {
            tokio::process::Command::new("kill")
                .args(["-TERM", &runtime.pid.to_string()])
                .output()
                .await?;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let mut command = tokio::process::Command::new(std::env::current_exe()?);
    command
        .arg("--serve")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    crate::process::hidden(&mut command);
    command.spawn()?;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if let Some(runtime) = running().await {
            if runtime.version == VERSION && runtime.revision == RUNTIME_REVISION {
                return Ok(runtime);
            }
        }
    }
    anyhow::bail!(
        "The Rust runtime did not start. See the runtime log in the AgentCouncil data folder."
    )
}
#[cfg(test)]
mod secret_tests {
    use super::same_secret;
    #[test]
    fn secrets_must_match_exactly() {
        assert!(same_secret(b"Bearer abc", b"Bearer abc"));
        assert!(!same_secret(b"Bearer abd", b"Bearer abc"));
        assert!(!same_secret(b"Bearer ab", b"Bearer abc"));
        assert!(!same_secret(b"Bearer abcd", b"Bearer abc"));
        assert!(!same_secret(b"", b"Bearer abc"));
    }
}
