use rand::{rngs::OsRng, TryRngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
};

const DEFAULT_PORT: u16 = 18_765;
const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECS: u64 = 300;

#[derive(Clone)]
pub struct LocalBridgeState {
    token: Arc<String>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<BridgeCompletion>>>>,
    busy: Arc<AtomicBool>,
    sequence: Arc<AtomicU64>,
}

impl LocalBridgeState {
    pub fn new(app: &AppHandle) -> Result<Self, String> {
        let token = match std::env::var("MULTI_AI_BRIDGE_TOKEN") {
            Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
            _ => {
                let dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
                fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                let generated = generate_token();
                fs::write(dir.join("bridge_token.txt"), format!("{generated}\n"))
                    .map_err(|error| error.to_string())?;
                generated
            }
        };
        Ok(Self {
            token: Arc::new(token),
            pending: Arc::new(Mutex::new(HashMap::new())),
            busy: Arc::new(AtomicBool::new(false)),
            sequence: Arc::new(AtomicU64::new(0)),
        })
    }

    fn request_id(&self) -> String {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        format!(
            "bridge-{:x}-{:x}",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos(),
            sequence
        )
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    mode: String,
    prompt: String,
    #[serde(default)]
    providers: Vec<String>,
    #[serde(rename = "new_session", default)]
    new_session: bool,
    #[serde(rename = "timeout_sec", default)]
    timeout_sec: Option<u64>,
    #[serde(rename = "output_dir")]
    output_dir: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewSessionRequest {
    providers: Option<Vec<String>>,
    #[serde(rename = "timeout_sec", default)]
    timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeCompletion {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub transcript: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub providers_ok: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
struct RunResponse {
    ok: bool,
    mode: String,
    transcript_path: Option<String>,
    latest_path: Option<String>,
    providers_ok: Vec<String>,
    summary: Option<String>,
    error: Option<String>,
}

#[derive(Debug)]
struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

pub fn start(app: AppHandle, state: LocalBridgeState) {
    tauri::async_runtime::spawn(async move {
        let port = std::env::var("MULTI_AI_BRIDGE_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(DEFAULT_PORT);
        let listener = match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("local bridge failed to bind 127.0.0.1:{port}: {error}");
                return;
            }
        };
        eprintln!("local bridge listening on 127.0.0.1:{port}");
        loop {
            let Ok((stream, _)) = listener.accept().await else { break };
            let app = app.clone();
            let state = state.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = handle_connection(stream, app, state).await {
                    eprintln!("local bridge request failed: {error}");
                }
            });
        }
    });
}

#[tauri::command(rename_all = "camelCase")]
pub async fn bridge_complete(
    webview: tauri::Webview,
    state: State<'_, LocalBridgeState>,
    request_id: String,
    result: BridgeCompletion,
) -> Result<(), String> {
    crate::webviews::ensure_control_webview(&webview)?;
    let sender = state
        .pending
        .lock()
        .map_err(|_| "local bridge pending map poisoned".to_string())?
        .remove(&request_id)
        .ok_or_else(|| "local bridge request is unknown or already timed out".to_string())?;
    sender
        .send(result)
        .map_err(|_| "local bridge request receiver dropped".to_string())
}

async fn handle_connection(mut stream: TcpStream, app: AppHandle, state: LocalBridgeState) -> Result<(), String> {
    let request = read_request(&mut stream).await?;
    if request.method == "GET" && request.path == "/health" {
        return write_json(&mut stream, 200, health_response(&app)).await;
    }
    let authorized = request
        .headers
        .get("authorization")
        .is_some_and(|value| value == &format!("Bearer {}", state.token.as_str()));
    if !authorized {
        return write_json(&mut stream, 401, json!({ "ok": false, "error": "unauthorized" })).await;
    }
    match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/run") => {
            let payload: RunRequest = serde_json::from_slice(&request.body).map_err(|error| error.to_string())?;
            let response = run_request(&app, &state, payload).await;
            write_json(&mut stream, if response.ok { 200 } else { 409 }, serde_json::to_value(response).map_err(|error| error.to_string())?).await
        }
        ("POST", "/new_session") => {
            let payload: NewSessionRequest = if request.body.is_empty() {
                NewSessionRequest { providers: None, timeout_sec: None }
            } else {
                serde_json::from_slice(&request.body).map_err(|error| error.to_string())?
            };
            let response = new_session_request(&app, &state, payload).await;
            write_json(&mut stream, if response.get("ok").and_then(Value::as_bool).unwrap_or(false) { 200 } else { 409 }, response).await
        }
        _ => write_json(&mut stream, 404, json!({ "ok": false, "error": "not found" })).await,
    }
}

async fn run_request(app: &AppHandle, state: &LocalBridgeState, request: RunRequest) -> RunResponse {
    let mode = request.mode.clone();
    if !matches!(mode.as_str(), "free" | "debate" | "consult" | "coding" | "roundtable") {
        return failed_run(mode, "unsupported mode".into());
    }
    if request.prompt.trim().is_empty() {
        return failed_run(mode, "prompt is empty".into());
    }
    let request_id = state.request_id();
    let Some(receiver) = start_request(state, &request_id) else {
        return failed_run(mode, "another bridge request is running".into());
    };
    if let Err(error) = app.emit_to("main", "bridge:run", json!({
        "requestId": request_id.clone(),
        "mode": request.mode,
        "prompt": request.prompt,
        "providers": request.providers,
        "newSession": request.new_session,
        "timeoutSec": request.timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SECS),
    })) {
        remove_request(state, &request_id);
        state.busy.store(false, Ordering::Release);
        return failed_run(mode, error.to_string());
    }
    let completion = await_completion(receiver, request.timeout_sec).await;
    remove_request(state, &request_id);
    state.busy.store(false, Ordering::Release);
    let Some(completion) = completion else {
        return failed_run(mode, "bridge request timed out".into());
    };
    let mode = completion.mode.clone().unwrap_or(mode);
    let summary = completion.summary.clone().filter(|text| !text.trim().is_empty());
    if let Some(error) = completion.error.clone() {
        return RunResponse { ok: false, mode, transcript_path: None, latest_path: None, providers_ok: completion.providers_ok, summary, error: Some(error) };
    }
    let Some(output_dir) = request.output_dir.as_deref().map(PathBuf::from) else {
        return RunResponse { ok: true, mode, transcript_path: None, latest_path: None, providers_ok: completion.providers_ok, summary, error: None };
    };
    match write_transcript(&output_dir, &mode, &completion.transcript.unwrap_or_default()) {
        Ok((transcript_path, latest_path)) => RunResponse { ok: true, mode, transcript_path: Some(transcript_path), latest_path: Some(latest_path), providers_ok: completion.providers_ok, summary, error: None },
        Err(error) => RunResponse { ok: false, mode, transcript_path: None, latest_path: None, providers_ok: completion.providers_ok, summary, error: Some(error) },
    }
}

async fn new_session_request(app: &AppHandle, state: &LocalBridgeState, request: NewSessionRequest) -> Value {
    let request_id = state.request_id();
    let Some(receiver) = start_request(state, &request_id) else {
        return json!({ "ok": false, "error": "another bridge request is running" });
    };
    if let Err(error) = app.emit_to("main", "bridge:new-session", json!({
        "requestId": request_id.clone(),
        "providers": request.providers,
        "timeoutSec": request.timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SECS),
    })) {
        remove_request(state, &request_id);
        state.busy.store(false, Ordering::Release);
        return json!({ "ok": false, "error": error.to_string() });
    }
    let completion = await_completion(receiver, request.timeout_sec).await;
    remove_request(state, &request_id);
    state.busy.store(false, Ordering::Release);
    match completion {
        Some(result) => json!({ "ok": result.error.is_none(), "providers_ok": result.providers_ok, "error": result.error }),
        None => json!({ "ok": false, "error": "bridge request timed out" }),
    }
}

fn start_request(state: &LocalBridgeState, request_id: &str) -> Option<oneshot::Receiver<BridgeCompletion>> {
    if state.busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return None;
    }
    let (sender, receiver) = oneshot::channel();
    if let Ok(mut pending) = state.pending.lock() {
        pending.insert(request_id.to_string(), sender);
        Some(receiver)
    } else {
        state.busy.store(false, Ordering::Release);
        None
    }
}

fn remove_request(state: &LocalBridgeState, request_id: &str) {
    if let Ok(mut pending) = state.pending.lock() { pending.remove(request_id); }
}

async fn await_completion(receiver: oneshot::Receiver<BridgeCompletion>, timeout_sec: Option<u64>) -> Option<BridgeCompletion> {
    let timeout = Duration::from_secs(timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SECS).clamp(1, 900));
    match tokio::time::timeout(timeout, receiver).await {
        Ok(Ok(result)) => Some(result),
        _ => None,
    }
}

fn health_response(app: &AppHandle) -> Value {
    json!({
        "ok": true,
        "version": app.package_info().version.to_string(),
        "bridge": "ok",
        "providers": crate::webviews::connections_snapshot(),
    })
}

fn failed_run(mode: String, error: String) -> RunResponse {
    RunResponse { ok: false, mode, transcript_path: None, latest_path: None, providers_ok: Vec::new(), summary: None, error: Some(error) }
}

fn write_transcript(output_dir: &Path, mode: &str, transcript: &str) -> Result<(String, String), String> {
    fs::create_dir_all(output_dir).map_err(|error| error.to_string())?;
    let (year, month, day, hour, minute, second) = utc_components();
    let safe_mode: String = mode.chars().filter(|character| character.is_ascii_alphanumeric() || *character == '_' || *character == '-').collect();
    let safe_mode = if safe_mode.is_empty() { "run" } else { safe_mode.as_str() };
    let path = output_dir.join(format!("{year:04}-{month:02}-{day:02}_{hour:02}{minute:02}{second:02}_{safe_mode}.md"));
    fs::write(&path, transcript.as_bytes()).map_err(|error| error.to_string())?;
    let latest = output_dir.join("latest.md");
    fs::copy(&path, &latest).map_err(|error| error.to_string())?;
    Ok((path.to_string_lossy().into_owned(), latest.to_string_lossy().into_owned()))
}

fn utc_components() -> (i64, u32, u32, u32, u32, u32) {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    (year, month, day, (day_seconds / 3600) as u32, ((day_seconds % 3600) / 60) as u32, (day_seconds % 60) as u32)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let month_index = (5 * doy + 2) / 153;
    let day = doy - (153 * month_index + 2) / 5 + 1;
    let month = month_index + if month_index < 10 { 3 } else { -9 };
    (year + if month <= 2 { 1 } else { 0 }, month as u32, day as u32)
}

fn generate_token() -> String {
    let mut bytes = [0_u8; 32];
    let _ = OsRng.try_fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn read_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 8192];
    let header_end;
    loop {
        let count = stream.read(&mut chunk).await.map_err(|error| error.to_string())?;
        if count == 0 { return Err("request ended before headers".into()); }
        bytes.extend_from_slice(&chunk[..count]);
        if bytes.len() > MAX_REQUEST_BYTES { return Err("request too large".into()); }
        if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") { header_end = index + 4; break; }
    }
    let headers_text = std::str::from_utf8(&bytes[..header_end]).map_err(|error| error.to_string())?;
    let mut lines = headers_text.split("\r\n");
    let request_line = lines.next().ok_or("missing request line")?;
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or_default().to_string();
    let path = request_parts.next().unwrap_or_default().to_string();
    let mut headers = HashMap::new();
    for line in lines.filter(|line| !line.is_empty()) {
        if let Some((name, value)) = line.split_once(':') { headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string()); }
    }
    let content_length = headers.get("content-length").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
    if content_length > MAX_REQUEST_BYTES { return Err("request body too large".into()); }
    while bytes.len() < header_end + content_length {
        let count = stream.read(&mut chunk).await.map_err(|error| error.to_string())?;
        if count == 0 { return Err("request ended before body".into()); }
        bytes.extend_from_slice(&chunk[..count]);
    }
    Ok(HttpRequest { method, path, headers, body: bytes[header_end..header_end + content_length].to_vec() })
}

async fn write_json(stream: &mut TcpStream, status: u16, body: Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(&body).map_err(|error| error.to_string())?;
    let reason = match status { 200 => "OK", 401 => "Unauthorized", 404 => "Not Found", 409 => "Conflict", _ => "Bad Request" };
    let header = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len());
    stream.write_all(header.as_bytes()).await.map_err(|error| error.to_string())?;
    stream.write_all(&bytes).await.map_err(|error| error.to_string())?;
    Ok(())
}
