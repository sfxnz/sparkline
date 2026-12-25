use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use sparkline_core::tsdb::ColumnarStore;
use sparkline_core::wire::{
    decode_batch, decode_registry, encode_batch, BatchSample, MetricRegistry, FRAME_BATCH,
    FRAME_REGISTRY, HEADER_SIZE, MAGIC,
};

use crate::alerts::{AlertEngine, AlertEvent};
use crate::collectors::read_self_vm_rss_kib;

pub const DEFAULT_COALESCE_MS: u64 = 250;
const BROADCAST_CAPACITY: usize = 128;

pub struct HubState {
    pub mode: String,
    pub node_id: String,
    pub db_path: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub registry: Mutex<MetricRegistry>,
    pub alerts: Mutex<AlertEngine>,
    pub pending: Mutex<HashMap<String, BatchSample>>,
    pub tx: broadcast::Sender<Arc<Bytes>>,
    pub client_count: AtomicUsize,
    pub coalesce_ms: AtomicU64,
    pub ingested_samples: AtomicU64,
}

impl HubState {
    pub fn new(
        mode: impl Into<String>,
        node_id: impl Into<String>,
        db_path: PathBuf,
        static_dir: Option<PathBuf>,
        registry: MetricRegistry,
        alerts: AlertEngine,
    ) -> Arc<Self> {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Arc::new(Self {
            mode: mode.into(),
            node_id: node_id.into(),
            db_path,
            static_dir,
            registry: Mutex::new(registry),
            alerts: Mutex::new(alerts),
            pending: Mutex::new(HashMap::new()),
            tx,
            client_count: AtomicUsize::new(0),
            coalesce_ms: AtomicU64::new(DEFAULT_COALESCE_MS),
            ingested_samples: AtomicU64::new(0),
        })
    }

    /// Ingest a node sample: evaluate compiled alert rules and enqueue for the next coalesced SPK1 flush.
    pub fn ingest(&self, sample: BatchSample) -> Vec<AlertEvent> {
        let events = {
            let mut eng = self.alerts.lock().expect("alerts lock poisoned");
            eng.evaluate(&sample.node_id, sample.ts, &sample.metrics)
        };
        {
            let mut pending = self.pending.lock().expect("pending lock poisoned");
            pending.insert(sample.node_id.clone(), sample);
        }
        self.ingested_samples.fetch_add(1, Ordering::Relaxed);
        if self.coalesce_ms.load(Ordering::Relaxed) == 0 {
            self.flush_coalesced();
        }
        events
    }

    /// Ingest a batch of node samples under single lock acquisitions for alerts and pending map.
    pub fn ingest_batch(&self, samples: Vec<BatchSample>) -> usize {
        if samples.is_empty() {
            return 0;
        }
        let count = samples.len();
        let mut events = Vec::new();
        {
            let mut eng = self.alerts.lock().expect("alerts lock poisoned");
            for sample in &samples {
                eng.evaluate_into(&sample.node_id, sample.ts, &sample.metrics, &mut events);
            }
        }
        {
            let mut pending = self.pending.lock().expect("pending lock poisoned");
            for sample in samples {
                pending.insert(sample.node_id.clone(), sample);
            }
        }
        self.ingested_samples
            .fetch_add(count as u64, Ordering::Relaxed);
        if self.coalesce_ms.load(Ordering::Relaxed) == 0 {
            self.flush_coalesced();
        }
        count
    }

    /// Drain pending samples, broadcast any registry delta first, then broadcast one shared
    /// `Arc<Bytes>` SPK1 batch frame to all connected WebSocket clients.
    pub fn flush_coalesced(&self) -> usize {
        let batch: Vec<BatchSample> = {
            let mut pending = self.pending.lock().expect("pending lock poisoned");
            if pending.is_empty() {
                return 0;
            }
            pending.drain().map(|(_, s)| s).collect()
        };

        let delta_frame: Option<Vec<u8>> = {
            let mut reg = self.registry.lock().expect("registry lock poisoned");
            reg.encode_delta().ok().flatten()
        };

        if let Some(delta) = delta_frame {
            let shared = Arc::new(Bytes::from(delta));
            let _ = self.tx.send(shared);
        }

        let count = batch.len();
        if let Ok(encoded) = encode_batch(&batch) {
            let shared = Arc::new(Bytes::from(encoded));
            let _ = self.tx.send(shared);
        }
        count
    }

    /// Spawn the background coalescing broadcast loop. `coalesce_ms == 0` flushes immediately on ingest.
    pub fn spawn_coalescer(self: &Arc<Self>, coalesce_ms: u64) -> tokio::task::JoinHandle<()> {
        self.coalesce_ms.store(coalesce_ms, Ordering::Relaxed);
        let state = Arc::clone(self);
        tokio::spawn(async move {
            if coalesce_ms == 0 {
                std::future::pending::<()>().await;
                return;
            }
            let mut interval = tokio::time::interval(Duration::from_millis(coalesce_ms));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                state.flush_coalesced();
            }
        })
    }
}

pub fn build_router(state: Arc<HubState>) -> Router {
    let mut app = Router::new()
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/history", get(history_handler))
        .route("/api/v1/stream", get(stream_handler))
        .route("/api/v1/ingest", get(ingest_handler));

    if state.static_dir.is_some() {
        app = app
            .route("/", get(static_index_handler))
            .route("/{*path}", get(static_file_handler));
    }

    app.with_state(state)
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    mode: String,
    node_id: String,
    clients: usize,
    nodes: usize,
    metrics: usize,
    active_alerts: usize,
    coalesce_ms: u64,
    ingested_samples: u64,
    rss_kib: Option<u64>,
}

async fn health_handler(State(state): State<Arc<HubState>>) -> Response {
    let (nodes, active_alerts) = {
        let eng = state.alerts.lock().expect("alerts lock poisoned");
        (eng.node_count(), eng.active_alert_count())
    };
    let metrics = {
        let reg = state.registry.lock().expect("registry lock poisoned");
        reg.len()
    };
    let body = HealthResponse {
        ok: true,
        mode: state.mode.clone(),
        node_id: state.node_id.clone(),
        clients: state.client_count.load(Ordering::Relaxed),
        nodes,
        metrics,
        active_alerts,
        coalesce_ms: state.coalesce_ms.load(Ordering::Relaxed),
        ingested_samples: state.ingested_samples.load(Ordering::Relaxed),
        rss_kib: read_self_vm_rss_kib(),
    };
    json_bytes_response(StatusCode::OK, serde_json::to_vec(&body).unwrap_or_default())
}

#[derive(Deserialize)]
struct HistoryQuery {
    node: Option<String>,
    keys: Option<String>,
    #[serde(rename = "from")]
    from_ts: Option<f64>,
    to: Option<f64>,
    points: Option<i32>,
    res: Option<i32>,
}

async fn history_handler(
    State(state): State<Arc<HubState>>,
    Query(q): Query<HistoryQuery>,
) -> Response {
    let now = unix_now_s();
    let t1 = q.to.unwrap_or(now);
    let t0 = q.from_ts.unwrap_or(t1 - 3600.0);
    if !t0.is_finite() || !t1.is_finite() || t0 >= t1 {
        return json_bytes_response(
            StatusCode::BAD_REQUEST,
            br#"{"error":"'from' must be earlier than 'to'"}"#.to_vec(),
        );
    }

    let points = q.points.unwrap_or(600).clamp(1, 5000);
    let res = q.res.unwrap_or_else(|| if t1 - t0 <= 6.0 * 3600.0 { 10 } else { 60 });
    let node_id = q.node.unwrap_or_else(|| state.node_id.clone());
    let keys: Option<Vec<String>> = q.keys.and_then(|raw| {
        let parsed: Vec<String> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        if parsed.is_empty() {
            None
        } else {
            Some(parsed)
        }
    });

    let db_path = state.db_path.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let store = ColumnarStore::open_ro(&db_path)?;
        let json = store.query_history_json(
            &node_id,
            res,
            t0,
            t1,
            points as usize,
            keys.as_deref(),
        )?;
        Ok(json.into_bytes())
    })
    .await;

    match result {
        Ok(Ok(bytes)) => json_bytes_response(StatusCode::OK, bytes),
        Ok(Err(msg)) => {
            let err = serde_json::json!({ "error": msg });
            json_bytes_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::to_vec(&err).unwrap_or_default(),
            )
        }
        Err(join_err) => {
            let err = serde_json::json!({ "error": join_err.to_string() });
            json_bytes_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::to_vec(&err).unwrap_or_default(),
            )
        }
    }
}

async fn stream_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<HubState>>,
) -> Response {
    ws.on_upgrade(move |socket| handle_ws_client(socket, state))
}

async fn ingest_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<HubState>>,
) -> Response {
    ws.on_upgrade(move |socket| handle_ws_ingest(socket, state))
}

async fn handle_ws_ingest(mut socket: WebSocket, state: Arc<HubState>) {
    while let Some(incoming) = socket.recv().await {
        match incoming {
            Ok(Message::Binary(payload)) => {
                if payload.len() < HEADER_SIZE || &payload[0..4] != MAGIC {
                    continue;
                }
                match payload[4] {
                    FRAME_REGISTRY => {
                        if let Ok(entries) = decode_registry(&payload) {
                            let mut reg = state.registry.lock().expect("registry lock poisoned");
                            for (_, name) in entries {
                                let _ = reg.get_or_insert(&name);
                            }
                        }
                    }
                    FRAME_BATCH => {
                        if let Ok(samples) = decode_batch(&payload) {
                            state.ingest_batch(samples);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Ping(payload)) => {
                if socket.send(Message::Pong(payload)).await.is_err() {
                    break;
                }
            }
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

async fn handle_ws_client(mut socket: WebSocket, state: Arc<HubState>) {
    state.client_count.fetch_add(1, Ordering::Relaxed);
    let mut rx = state.tx.subscribe();

    // Send full SPK1 metric registry snapshot immediately on connect.
    let snapshot: Bytes = {
        let reg = state.registry.lock().expect("registry lock poisoned");
        Bytes::from(reg.encode_snapshot().unwrap_or_default())
    };
    if socket.send(Message::Binary(snapshot)).await.is_err() {
        state.client_count.fetch_sub(1, Ordering::Relaxed);
        return;
    }

    loop {
        tokio::select! {
            recv = rx.recv() => {
                match recv {
                    Ok(frame) => {
                        // Zero-copy Bytes clone from shared Arc<Bytes> frame.
                        if socket.send(Message::Binary(frame.as_ref().clone())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Droppable sample frames: skip lagged frames and continue with latest.
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    state.client_count.fetch_sub(1, Ordering::Relaxed);
}

async fn static_index_handler(State(state): State<Arc<HubState>>) -> Response {
    serve_static_path(&state, "index.html").await
}

async fn static_file_handler(
    State(state): State<Arc<HubState>>,
    AxumPath(path): AxumPath<String>,
) -> Response {
    serve_static_path(&state, &path).await
}

async fn serve_static_path(state: &HubState, rel_path: &str) -> Response {
    let Some(root) = &state.static_dir else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let clean = match sanitize_rel_path(rel_path) {
        Some(p) => p,
        None => return StatusCode::BAD_REQUEST.into_response(),
    };
    let mut full = root.join(&clean);
    if full.is_dir() {
        full = full.join("index.html");
    }
    let data = match tokio::fs::read(&full).await {
        Ok(b) => b,
        Err(_) => {
            // SPA fallback to index.html for non-asset routes.
            if !rel_path.contains('.') {
                match tokio::fs::read(root.join("index.html")).await {
                    Ok(b) => {
                        return (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"))],
                            b,
                        )
                            .into_response();
                    }
                    Err(_) => return StatusCode::NOT_FOUND.into_response(),
                }
            }
            return StatusCode::NOT_FOUND.into_response();
        }
    };

    let mime = content_type_for(&full);
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, HeaderValue::from_static(mime))],
        data,
    )
        .into_response()
}

fn sanitize_rel_path(rel: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn json_bytes_response(status: StatusCode, body: Vec<u8>) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, HeaderValue::from_static("application/json"))],
        body,
    )
        .into_response()
}

pub fn unix_now_s() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}
