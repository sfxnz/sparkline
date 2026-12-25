mod alerts;
mod collectors;
mod hub;

use std::env;
use std::fs;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use rusqlite::Connection;
use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::broadcast;

use sparkline_core::prom;
use sparkline_core::tsdb::{
    bucket_width, ColumnarStore, AGG_AVG, AGG_LAST, AGG_OR, AGG_SUM, CHUNK_ROWS,
};
use sparkline_core::wire::{encode_batch, BatchSample, MetricRegistry};

use crate::alerts::{AlertEngine, AlertRule, RuleOp, Severity};
use crate::collectors::{read_self_vm_rss_kib, ProcCollector};
use crate::hub::{build_router, unix_now_s, HubState, DEFAULT_COALESCE_MS};

const BENCH_ROWS_30D_R60: usize = 43_200;
const BENCH_KEYS_COUNT: usize = 111;

fn print_usage() {
    eprintln!(
        "Usage:
  sparkline-core agent   [--listen 127.0.0.1:9701] [--data-dir /tmp/sparkline-agent] [--node-id <name>] [--interval-ms 1000]
  sparkline-core console [--listen 127.0.0.1:9700] [--data-dir /tmp/sparkline-console] [--static-dir <path>] [--coalesce-ms 250]
  sparkline-core bench   [--db <path>]"
    );
}

fn next_arg(args: &mut std::vec::IntoIter<String>, flag: &str) -> String {
    args.next().unwrap_or_else(|| {
        eprintln!("Missing value for {flag}");
        std::process::exit(2);
    })
}

fn main() {
    let mut args = env::args().skip(1).collect::<Vec<_>>().into_iter();
    let Some(cmd) = args.next() else {
        print_usage();
        std::process::exit(2);
    };

    match cmd.as_str() {
        "agent" => {
            let mut listen = "127.0.0.1:9701".to_owned();
            let mut data_dir = PathBuf::from("/tmp/sparkline-agent");
            let mut node_id = default_hostname();
            let mut interval_ms: u64 = 1000;

            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--listen" => listen = next_arg(&mut args, "--listen"),
                    "--data-dir" => data_dir = PathBuf::from(next_arg(&mut args, "--data-dir")),
                    "--node-id" => node_id = next_arg(&mut args, "--node-id"),
                    "--interval-ms" => {
                        interval_ms = next_arg(&mut args, "--interval-ms")
                            .parse()
                            .unwrap_or(1000);
                    }
                    "-h" | "--help" => {
                        print_usage();
                        return;
                    }
                    other => {
                        eprintln!("Unknown argument: {other}");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }

            run_tokio(run_agent(listen, data_dir, node_id, interval_ms));
        }
        "console" => {
            let mut listen = "127.0.0.1:9700".to_owned();
            let mut data_dir = PathBuf::from("/tmp/sparkline-console");
            let mut static_dir: Option<PathBuf> = None;
            let mut coalesce_ms: u64 = DEFAULT_COALESCE_MS;

            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--listen" => listen = next_arg(&mut args, "--listen"),
                    "--data-dir" => data_dir = PathBuf::from(next_arg(&mut args, "--data-dir")),
                    "--static-dir" => {
                        static_dir = Some(PathBuf::from(next_arg(&mut args, "--static-dir")));
                    }
                    "--coalesce-ms" => {
                        coalesce_ms = next_arg(&mut args, "--coalesce-ms")
                            .parse()
                            .unwrap_or(DEFAULT_COALESCE_MS);
                    }
                    "-h" | "--help" => {
                        print_usage();
                        return;
                    }
                    other => {
                        eprintln!("Unknown argument: {other}");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }

            run_tokio(run_console(listen, data_dir, static_dir, coalesce_ms));
        }
        "bench" => {
            let mut db_path: Option<PathBuf> = None;
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--db" => db_path = Some(PathBuf::from(next_arg(&mut args, "--db"))),
                    "-h" | "--help" => {
                        print_usage();
                        return;
                    }
                    other => {
                        eprintln!("Unknown argument: {other}");
                        print_usage();
                        std::process::exit(2);
                    }
                }
            }
            if let Err(e) = run_bench(db_path) {
                eprintln!("bench failed: {e}");
                std::process::exit(1);
            }
        }
        "-h" | "--help" => print_usage(),
        other => {
            eprintln!("Unknown subcommand: {other}");
            print_usage();
            std::process::exit(2);
        }
    }
}

fn run_tokio<F: Future<Output = Result<(), String>>>(fut: F) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");
    if let Err(e) = rt.block_on(fut) {
        eprintln!("fatal: {e}");
        std::process::exit(1);
    }
}

fn default_hostname() -> String {
    fs::read_to_string("/etc/hostname")
        .map(|s| s.trim().to_owned())
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".to_owned())
}

#[inline]
fn reg_id(reg: &mut MetricRegistry, name: &str) -> u16 {
    reg.get_or_insert(name)
        .expect("MetricRegistry u16 capacity exceeded")
}

fn build_default_alerts(reg: &mut MetricRegistry) -> AlertEngine {
    let rules = vec![
        AlertRule {
            id: "gpu_temp_high".to_owned(),
            name: "GPU temperature high".to_owned(),
            metric_id: reg_id(reg, "gpu0.temp_c"),
            op: RuleOp::Gt,
            threshold: 80.0,
            hysteresis: 2.0,
            for_s: 30.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "gpu_temp_critical".to_owned(),
            name: "GPU temperature critical".to_owned(),
            metric_id: reg_id(reg, "gpu0.temp_c"),
            op: RuleOp::Gt,
            threshold: 85.0,
            hysteresis: 2.0,
            for_s: 10.0,
            severity: Severity::Critical,
            enabled: true,
        },
        AlertRule {
            id: "gpu_throttle".to_owned(),
            name: "GPU throttling".to_owned(),
            metric_id: reg_id(reg, "gpu0.throttle_mask"),
            op: RuleOp::Bitmask(0x8 | 0x20 | 0x40 | 0x80),
            threshold: 0.0,
            hysteresis: 0.0,
            for_s: 10.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "mem_available_low".to_owned(),
            name: "Memory running low".to_owned(),
            metric_id: reg_id(reg, "mem.available"),
            op: RuleOp::Lt,
            threshold: (8u64 << 30) as f64,
            hysteresis: (512u64 << 20) as f64,
            for_s: 30.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "mem_used_pct_high".to_owned(),
            name: "Memory usage high".to_owned(),
            metric_id: reg_id(reg, "mem.used_pct"),
            op: RuleOp::Gt,
            threshold: 92.0,
            hysteresis: 2.0,
            for_s: 30.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "cpu_util_high".to_owned(),
            name: "CPU saturation".to_owned(),
            metric_id: reg_id(reg, "cpu.util"),
            op: RuleOp::Gt,
            threshold: 95.0,
            hysteresis: 5.0,
            for_s: 60.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "disk_full".to_owned(),
            name: "Disk almost full".to_owned(),
            metric_id: reg_id(reg, "fs.root.used_pct"),
            op: RuleOp::Gt,
            threshold: 90.0,
            hysteresis: 1.0,
            for_s: 60.0,
            severity: Severity::Warning,
            enabled: true,
        },
        AlertRule {
            id: "nvme_temp_high".to_owned(),
            name: "NVMe temperature high".to_owned(),
            metric_id: reg_id(reg, "temp.nvme.composite"),
            op: RuleOp::Gt,
            threshold: 70.0,
            hysteresis: 2.0,
            for_s: 60.0,
            severity: Severity::Warning,
            enabled: true,
        },
    ];
    AlertEngine::compile(&rules)
}

async fn run_agent(
    listen: String,
    data_dir: PathBuf,
    node_id: String,
    interval_ms: u64,
) -> Result<(), String> {
    fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let db_path = data_dir.join("history.db");
    ensure_columnar_schema(&db_path)?;

    let mut reg = MetricRegistry::new();
    let alerts = build_default_alerts(&mut reg);
    let mut collector = ProcCollector::new(&mut reg);
    let state = HubState::new("agent", node_id.clone(), db_path, None, reg, alerts);
    let _coalescer = state.spawn_coalescer(DEFAULT_COALESCE_MS);

    // Spawn native /proc collector loop.
    let poll_state = Arc::clone(&state);
    let poll_node_id = node_id.clone();
    let poll_ms = interval_ms.max(100);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut seq: u32 = 0;
        let mut scratch: Vec<(u16, f64)> = Vec::with_capacity(128);
        loop {
            ticker.tick().await;
            let now = unix_now_s();
            {
                let mut reg_guard = poll_state.registry.lock().expect("registry lock poisoned");
                let _ = collector.collect_into(&mut reg_guard, now, &mut scratch);
            }
            seq = seq.wrapping_add(1);
            let sample = BatchSample {
                node_id: poll_node_id.clone(),
                ts: now,
                seq,
                interval_ms: poll_ms.min(u16::MAX as u64) as u16,
                metrics: scratch.clone(),
                meta_json: Vec::new(),
            };
            poll_state.ingest(sample);
        }
    });

    serve_http(&listen, state).await
}

async fn run_console(
    listen: String,
    data_dir: PathBuf,
    static_dir: Option<PathBuf>,
    coalesce_ms: u64,
) -> Result<(), String> {
    fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let db_path = data_dir.join("history.db");
    ensure_columnar_schema(&db_path)?;

    let resolved_static = static_dir.filter(|p| p.exists());
    let mut reg = MetricRegistry::new();
    let alerts = build_default_alerts(&mut reg);
    let state = HubState::new(
        "console",
        default_hostname(),
        db_path,
        resolved_static,
        reg,
        alerts,
    );
    let _coalescer = state.spawn_coalescer(coalesce_ms);

    serve_http(&listen, state).await
}

async fn serve_http(listen: &str, state: Arc<HubState>) -> Result<(), String> {
    let addr: SocketAddr = listen
        .parse()
        .map_err(|e| format!("invalid listen address {listen}: {e}"))?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))?;
    let app = build_router(state);
    eprintln!("sparkline-core listening on http://{addr}");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("server error: {e}"))
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

// ============================================================================
// Benchmarks (`sparkline-core bench`)
// ============================================================================

#[derive(Serialize)]
struct BenchReport {
    proc_collector: ProcBenchResult,
    prom_parser: PromBenchResult,
    columnar_sqlite_30d: SqliteBenchResult,
    cluster_100n_100c: ClusterBenchResult,
    process_vm_rss_kib: Option<u64>,
    process_vm_rss_mib: Option<f64>,
}

#[derive(Serialize)]
struct ProcBenchResult {
    ticks: usize,
    metrics_per_tick: usize,
    mean_us_per_tick: f64,
    p50_us: f64,
    p95_us: f64,
}

#[derive(Serialize)]
struct PromBenchResult {
    lines: usize,
    scrapes: usize,
    matched_series: usize,
    mean_ms_per_scrape: f64,
    p50_ms: f64,
    p95_ms: f64,
}

#[derive(Serialize)]
struct SqliteQueryResult {
    keys: usize,
    points_out: usize,
    mean_ms: f64,
    p50_ms: f64,
    p95_ms: f64,
}

#[derive(Serialize)]
struct SqliteBenchResult {
    rows: usize,
    total_keys: usize,
    resolution_s: i32,
    bucket_width_s: i32,
    seeded_temp_db: bool,
    queries: Vec<SqliteQueryResult>,
}

#[derive(Serialize)]
struct ClusterBenchResult {
    nodes: usize,
    clients: usize,
    metrics_per_node: usize,
    ticks: usize,
    rules: usize,
    spk1_frame_bytes: usize,
    ms_per_100node_tick: f64,
    node_samples_per_sec: f64,
    metric_values_per_sec: f64,
    client_deliveries_per_sec: f64,
}

fn run_bench(db_opt: Option<PathBuf>) -> Result<(), String> {
    let proc_res = bench_proc_collector(1_000)?;
    let prom_res = bench_prom_parser(500);
    let sqlite_res = bench_columnar_sqlite(db_opt)?;
    let cluster_res = bench_cluster_100n_100c(100, 100, 200);
    let rss_kib = read_self_vm_rss_kib();
    let rss_mib = rss_kib.map(|k| (k as f64) / 1024.0);

    let report = BenchReport {
        proc_collector: proc_res,
        prom_parser: prom_res,
        columnar_sqlite_30d: sqlite_res,
        cluster_100n_100c: cluster_res,
        process_vm_rss_kib: rss_kib,
        process_vm_rss_mib: rss_mib.map(round3),
    };

    // Human-readable table on stderr/stdout followed by machine-readable JSON.
    println!("=========================================================================");
    println!("sparkline-core Native Rust Data Plane Benchmark");
    println!("=========================================================================");
    println!(
        "{:<44} {:>12} {:>14}",
        "Benchmark", "Mean", "Detail"
    );
    println!("-------------------------------------------------------------------------");
    println!(
        "{:<44} {:>9.2} us {:>14}",
        "1. /proc native collector (1,000 ticks)",
        report.proc_collector.mean_us_per_tick,
        format!("{} metrics/tick", report.proc_collector.metrics_per_tick)
    );
    println!(
        "{:<44} {:>9.3} ms {:>14}",
        "2. Streaming Prom parser (2,500 lines)",
        report.prom_parser.mean_ms_per_scrape,
        format!("{} matched", report.prom_parser.matched_series)
    );
    for q in &report.columnar_sqlite_30d.queries {
        println!(
            "{:<44} {:>9.3} ms {:>14}",
            format!("3. Columnar SQLite 30d r60 ({} keys)", q.keys),
            q.mean_ms,
            format!("{} pts out", q.points_out)
        );
    }
    println!(
        "{:<44} {:>9.3} ms {:>14}",
        "4. 100-node x 100-client tick (alert+SPK1)",
        report.cluster_100n_100c.ms_per_100node_tick,
        format!("{:.0} smp/s", report.cluster_100n_100c.node_samples_per_sec)
    );
    println!(
        "{:<44} {:>8.2} MiB {:>14}",
        "5. Process VmRSS (/proc/self/status)",
        report.process_vm_rss_mib.unwrap_or(0.0),
        format!("{} KiB", report.process_vm_rss_kib.unwrap_or(0))
    );
    println!("=========================================================================");
    println!(
        "{}",
        serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn bench_proc_collector(ticks: usize) -> Result<ProcBenchResult, String> {
    let mut reg = MetricRegistry::new();
    let mut collector = ProcCollector::new(&mut reg);
    let mut scratch: Vec<(u16, f64)> = Vec::with_capacity(128);

    // Warmup 5 ticks to populate interface/disk/core caches and previous counter snapshots.
    for i in 0..5 {
        collector
            .collect_into(&mut reg, 1_700_000_000.0 + i as f64, &mut scratch)
            .map_err(|e| format!("proc warmup: {e}"))?;
    }

    let mut samples_us = Vec::with_capacity(ticks);
    let mut metrics_per_tick = 0usize;
    let total_start = Instant::now();
    for i in 0..ticks {
        let t0 = Instant::now();
        collector
            .collect_into(&mut reg, 1_700_000_010.0 + i as f64, &mut scratch)
            .map_err(|e| format!("proc tick: {e}"))?;
        samples_us.push(t0.elapsed().as_secs_f64() * 1_000_000.0);
        metrics_per_tick = scratch.len();
    }
    let total_us = total_start.elapsed().as_secs_f64() * 1_000_000.0;
    samples_us.sort_by(|a, b| a.total_cmp(b));

    Ok(ProcBenchResult {
        ticks,
        metrics_per_tick,
        mean_us_per_tick: round3(total_us / ticks as f64),
        p50_us: round3(percentile(&samples_us, 0.50)),
        p95_us: round3(percentile(&samples_us, 0.95)),
    })
}

fn build_realistic_vllm_metrics(target_lines: usize) -> Vec<u8> {
    let mut s = String::with_capacity(target_lines * 110);
    s.push_str("# HELP vllm:num_requests_running Number of requests currently running on GPU.\n");
    s.push_str("# TYPE vllm:num_requests_running gauge\n");
    s.push_str("vllm:num_requests_running{engine=\"0\",model_name=\"Qwen/Qwen3-235B-FP8\"} 12\n");
    s.push_str("# HELP vllm:num_requests_waiting Number of requests waiting to be processed.\n");
    s.push_str("# TYPE vllm:num_requests_waiting gauge\n");
    s.push_str("vllm:num_requests_waiting{engine=\"0\",model_name=\"Qwen/Qwen3-235B-FP8\"} 3\n");
    s.push_str("# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.\n");
    s.push_str("# TYPE vllm:kv_cache_usage_perc gauge\n");
    s.push_str("vllm:kv_cache_usage_perc{engine=\"0\",model_name=\"Qwen/Qwen3-235B-FP8\"} 0.642\n");
    s.push_str("# TYPE vllm:prompt_tokens_total counter\n");
    s.push_str("vllm:prompt_tokens_total{engine=\"0\",model_name=\"Qwen/Qwen3-235B-FP8\"} 48291042\n");
    s.push_str("# TYPE vllm:generation_tokens_total counter\n");
    s.push_str("vllm:generation_tokens_total{engine=\"0\",model_name=\"Qwen/Qwen3-235B-FP8\"} 9182736\n");

    // Realistic TTFT and ITL histogram buckets (matching vllm: prefix).
    let buckets = [
        "0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1.0", "2.5", "5.0", "10.0",
        "+Inf",
    ];
    for (idx, le) in buckets.iter().enumerate() {
        s.push_str(&format!(
            "vllm:time_to_first_token_seconds_bucket{{engine=\"0\",le=\"{le}\",model_name=\"Qwen/Qwen3-235B-FP8\"}} {}\n",
            (idx + 1) * 420
        ));
        s.push_str(&format!(
            "vllm:time_per_output_token_seconds_bucket{{engine=\"0\",le=\"{le}\",model_name=\"Qwen/Qwen3-235B-FP8\"}} {}\n",
            (idx + 1) * 1850
        ));
    }

    // Fill remainder up to ~2,500 lines with realistic vLLM/uvicorn/python/prometheus noise lines.
    let mut line_count = s.lines().count();
    let mut i = 0usize;
    while line_count < target_lines {
        match i % 5 {
            0 => s.push_str(&format!(
                "http_request_duration_seconds_bucket{{handler=\"/v1/chat/completions\",le=\"{:.3}\",method=\"POST\",status=\"200\"}} {}\n",
                0.01 * ((i % 50) + 1) as f64,
                i * 13 + 7
            )),
            1 => s.push_str(&format!(
                "python_gc_objects_collected_total{{generation=\"{}\",worker=\"{}\"}} {}\n",
                i % 3,
                i % 16,
                i * 1024
            )),
            2 => s.push_str(&format!(
                "process_open_fds{{instance=\"worker-{}\",pool=\"async\"}} {}\n",
                i % 32,
                64 + (i % 128)
            )),
            3 => s.push_str(&format!(
                "starlette_requests_in_progress{{app_name=\"vllm\",path=\"/v1/completions\",slot=\"{}\"}} {}\n",
                i % 64,
                i % 8
            )),
            _ => s.push_str(&format!(
                "# HELP synthetic_exporter_metric_{i} Autogenerated exporter metric for benchmark.\n"
            )),
        }
        line_count += 1;
        i += 1;
    }

    s.into_bytes()
}

fn bench_prom_parser(scrapes: usize) -> PromBenchResult {
    let payload = build_realistic_vllm_metrics(2_500);
    let line_count = payload.iter().filter(|&&b| b == b'\n').count();
    let prefixes = ["vllm:"];

    // Warmup.
    let first = prom::parse_filtered(&payload, &prefixes);
    let matched_series = first.len();

    let mut samples_ms = Vec::with_capacity(scrapes);
    let total_start = Instant::now();
    for _ in 0..scrapes {
        let t0 = Instant::now();
        let parsed = prom::parse_filtered(&payload, &prefixes);
        std::hint::black_box(parsed.len());
        samples_ms.push(t0.elapsed().as_secs_f64() * 1_000.0);
    }
    let total_ms = total_start.elapsed().as_secs_f64() * 1_000.0;
    samples_ms.sort_by(|a, b| a.total_cmp(b));

    PromBenchResult {
        lines: line_count,
        scrapes,
        matched_series,
        mean_ms_per_scrape: round3(total_ms / scrapes as f64),
        p50_ms: round3(percentile(&samples_ms, 0.50)),
        p95_ms: round3(percentile(&samples_ms, 0.95)),
    }
}

fn inspect_db_bounds(db_path: &Path, res: i32) -> Result<(Vec<String>, f64, f64, usize), String> {
    let conn = Connection::open(db_path).map_err(|e| format!("inspect db: {e}"))?;
    let mut keys = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT name FROM metric_dict ORDER BY id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            keys.push(row.map_err(|e| e.to_string())?);
        }
    }
    let (min_ts, max_ts, total_rows): (Option<i64>, Option<i64>, i64) = conn
        .query_row(
            "SELECT MIN(chunk_ts), MAX(chunk_ts), COALESCE(SUM(n), 0) FROM col_meta WHERE res = ?1",
            [res],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| e.to_string())?;

    let chunk_span = (res as i64) * CHUNK_ROWS;
    let t0 = min_ts.unwrap_or(1_700_002_800) as f64;
    let t1 = (max_ts.unwrap_or(1_700_002_800) + chunk_span) as f64;
    Ok((keys, t0, t1, total_rows as usize))
}

fn bench_columnar_sqlite(db_opt: Option<PathBuf>) -> Result<SqliteBenchResult, String> {
    let res = 60i32;
    let points = 600usize;
    let (db_path, seeded_temp) = match db_opt {
        Some(p) if p.exists() => (p, false),
        _ => {
            let p = PathBuf::from(format!(
                "/tmp/sparkline-core-bench-{}.db",
                std::process::id()
            ));
            seed_30d_columnar_db(&p)?;
            (p, true)
        }
    };

    let (all_keys, t0, t1, total_rows) = inspect_db_bounds(&db_path, res)?;
    let total_keys = all_keys.len();
    let bw = bucket_width(t0, t1, points, res as f64) as i32;
    let store = ColumnarStore::open_ro(&db_path)?;

    let mut results = Vec::new();
    for &kcount in &[5usize, 20, 40] {
        let take_n = kcount.min(all_keys.len());
        let keys: Vec<String> = all_keys.iter().take(take_n).cloned().collect();
        // Warmup 3 queries.
        let mut points_out = 0usize;
        for _ in 0..3 {
            let json = store
                .query_history_json("bench-node", res, t0, t1, points, Some(&keys))
                .map_err(|e| format!("query warmup: {e}"))?;
            if points_out == 0 {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&json) {
                    points_out = v["ts"].as_array().map(|a| a.len()).unwrap_or(0);
                }
            }
        }

        let iters = 20usize;
        let mut samples_ms = Vec::with_capacity(iters);
        let total_start = Instant::now();
        for _ in 0..iters {
            let q0 = Instant::now();
            let json = store
                .query_history_json("bench-node", res, t0, t1, points, Some(&keys))
                .map_err(|e| format!("query iter: {e}"))?;
            std::hint::black_box(json.len());
            samples_ms.push(q0.elapsed().as_secs_f64() * 1_000.0);
        }
        let total_ms = total_start.elapsed().as_secs_f64() * 1_000.0;
        samples_ms.sort_by(|a, b| a.total_cmp(b));

        results.push(SqliteQueryResult {
            keys: take_n,
            points_out,
            mean_ms: round3(total_ms / iters as f64),
            p50_ms: round3(percentile(&samples_ms, 0.50)),
            p95_ms: round3(percentile(&samples_ms, 0.95)),
        });
    }

    drop(store);
    if seeded_temp {
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("db-wal"));
        let _ = fs::remove_file(db_path.with_extension("db-shm"));
    }

    Ok(SqliteBenchResult {
        rows: total_rows,
        total_keys,
        resolution_s: res,
        bucket_width_s: bw,
        seeded_temp_db: seeded_temp,
        queries: results,
    })
}

fn bench_metric_names() -> Vec<String> {
    let mut names = Vec::with_capacity(BENCH_KEYS_COUNT);
    for g in 0..4 {
        for field in [
            "util",
            "sm_mhz",
            "temp_c",
            "power_w",
            "energy_j",
            "throttle_mask",
            "vram_used",
            "shared_used",
        ] {
            names.push(format!("gpu{g}.{field}"));
        }
    }
    for field in [
        "used",
        "available",
        "anon",
        "cache",
        "shmem",
        "kernel",
        "other",
        "swap_used",
        "used_pct",
    ] {
        names.push(format!("mem.{field}"));
    }
    names.push("cpu.util".to_owned());
    names.push("cpu.load1".to_owned());
    names.push("cpu.load5".to_owned());
    names.push("cpu.load15".to_owned());
    for core in 0..20 {
        names.push(format!("cpu.core{core}.util"));
    }
    for idx in 0..4 {
        for field in ["rx_bps", "tx_bps", "errors", "drops"] {
            names.push(format!("net.eth{idx}.{field}"));
        }
    }
    for idx in 0..2 {
        for field in ["read_bps", "write_bps", "read_iops", "write_iops", "busy_pct"] {
            names.push(format!("disk.nvme{idx}n1.{field}"));
        }
    }
    while names.len() < BENCH_KEYS_COUNT {
        names.push(format!("llm.8000.metric_{}", names.len()));
    }
    names.truncate(BENCH_KEYS_COUNT);
    names
}

fn ensure_columnar_schema(db_path: &Path) -> Result<(), String> {
    let _store = ColumnarStore::open_rw(db_path)?;
    Ok(())
}

fn seed_30d_columnar_db(db_path: &Path) -> Result<(), String> {
    let _ = fs::remove_file(db_path);
    let mut store = ColumnarStore::open_rw(db_path)?;

    let names = bench_metric_names();
    let mut metric_ids = Vec::with_capacity(names.len());
    for name in &names {
        let agg = if name.ends_with(".energy_j") {
            AGG_LAST
        } else if name.ends_with(".throttle_mask") {
            AGG_OR
        } else if name.ends_with(".errors") || name.ends_with(".drops") {
            AGG_SUM
        } else {
            AGG_AVG
        };
        metric_ids.push(store.register_metric(name, agg)?);
    }

    let res: i32 = 60;
    let chunk_rows = CHUNK_ROWS as usize;
    let chunk_span = (res as i64) * CHUNK_ROWS;
    let num_chunks = BENCH_ROWS_30D_R60 / chunk_rows;
    let base_ts: i64 = (1_700_000_000_i64).div_euclid(chunk_span) * chunk_span;

    let mut ts_arr = vec![0_i64; chunk_rows];
    let cov_arr = vec![60.0_f64; chunk_rows];
    let mut metric_bufs: Vec<Vec<f64>> = (0..BENCH_KEYS_COUNT)
        .map(|_| vec![0.0_f64; chunk_rows * 3])
        .collect();

    for c in 0..num_chunks {
        let chunk_ts = base_ts + (c as i64) * chunk_span;
        for (r, slot) in ts_arr.iter_mut().enumerate() {
            *slot = chunk_ts + (r as i64) * (res as i64);
        }
        for (m, buf) in metric_bufs.iter_mut().enumerate() {
            let base_v = 20.0 + (m as f64) * 0.75;
            for r in 0..chunk_rows {
                let wave = ((r + c * 7 + m * 3) % 60) as f64 * 0.25;
                let agg = base_v + wave;
                buf[r * 3] = agg;
                buf[r * 3 + 1] = agg - 1.5;
                buf[r * 3 + 2] = agg + 1.5;
            }
        }
        let metric_refs: Vec<(i64, &[f64])> = metric_ids
            .iter()
            .zip(metric_bufs.iter())
            .map(|(&mid, buf)| (mid, buf.as_slice()))
            .collect();
        store.write_chunk(res, chunk_ts, &ts_arr, &cov_arr, &metric_refs)?;
    }

    Ok(())
}

fn bench_cluster_100n_100c(nodes: usize, clients: usize, ticks: usize) -> ClusterBenchResult {
    let mut reg = MetricRegistry::new();
    let names = bench_metric_names();
    let metric_ids: Vec<u16> = names.iter().map(|n| reg_id(&mut reg, n)).collect();
    let mut alerts = build_default_alerts(&mut reg);
    let rule_count = alerts.rule_count();

    let node_ids: Vec<String> = (0..nodes).map(|i| format!("node-{i:03}")).collect();
    let (tx, _) = broadcast::channel::<Arc<Bytes>>(128);
    let mut receivers: Vec<broadcast::Receiver<Arc<Bytes>>> =
        (0..clients).map(|_| tx.subscribe()).collect();

    // Pre-build reusable per-node metric buffers.
    let mut batch: Vec<BatchSample> = node_ids
        .iter()
        .enumerate()
        .map(|(n, id)| {
            let metrics = metric_ids
                .iter()
                .enumerate()
                .map(|(m, &mid)| (mid, 30.0 + ((n + m) % 50) as f64))
                .collect();
            BatchSample {
                node_id: id.clone(),
                ts: 1_700_000_000.0,
                seq: 0,
                interval_ms: 1000,
                metrics,
                meta_json: Vec::new(),
            }
        })
        .collect();
    let mut event_buf = Vec::with_capacity(32);

    let mut last_frame_bytes = 0usize;
    let start = Instant::now();
    for tick in 0..ticks {
        let ts = 1_700_000_000.0 + tick as f64;
        event_buf.clear();

        // 1. Ingest all 100 nodes + run compiled O(1) AlertEngine.
        for (n, sample) in batch.iter_mut().enumerate() {
            sample.ts = ts;
            sample.seq = tick as u32;
            // Perturb a few values realistically so branch predictors see real transitions.
            sample.metrics[2].1 = 65.0 + ((tick + n) % 25) as f64;
            alerts.evaluate_into(&sample.node_id, ts, &sample.metrics, &mut event_buf);
        }

        // 2. Encode single coalesced SPK1 binary batch frame for all 100 nodes.
        let encoded = encode_batch(&batch).expect("encode_batch failed");
        last_frame_bytes = encoded.len();
        let shared = Arc::new(Bytes::from(encoded));

        // 3. Fan out shared Arc<Bytes> frame to all 100 client subscribers.
        let _ = tx.send(shared);
        for rx in &mut receivers {
            if let Ok(frame) = rx.try_recv() {
                std::hint::black_box(frame.len());
            }
        }
    }
    let elapsed_s = start.elapsed().as_secs_f64();
    let ms_per_tick = (elapsed_s * 1_000.0) / ticks as f64;
    let total_node_samples = (nodes * ticks) as f64;
    let total_metric_values = (nodes * metric_ids.len() * ticks) as f64;
    let total_client_deliveries = (clients * ticks) as f64;

    ClusterBenchResult {
        nodes,
        clients,
        metrics_per_node: metric_ids.len(),
        ticks,
        rules: rule_count,
        spk1_frame_bytes: last_frame_bytes,
        ms_per_100node_tick: round3(ms_per_tick),
        node_samples_per_sec: round3(total_node_samples / elapsed_s),
        metric_values_per_sec: round3(total_metric_values / elapsed_s),
        client_deliveries_per_sec: round3(total_client_deliveries / elapsed_s),
    }
}

fn percentile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * q).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}
