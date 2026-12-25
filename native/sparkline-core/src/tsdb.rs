use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use flate2::read::ZlibDecoder;
use rusqlite::{params, params_from_iter, Connection, OpenFlags};
use serde::ser::{SerializeMap, Serializer};
use serde::Serialize;

pub const CHUNK_ROWS_10: i64 = 360;
pub const CHUNK_ROWS_60: i64 = 720;
pub const CHUNK_ROWS: i64 = CHUNK_ROWS_60;
pub const MAX_CHUNK_ROWS: i64 = CHUNK_ROWS_60;

#[inline]
pub const fn chunk_rows_for_res(res: i32) -> i64 {
    if res <= 10 {
        CHUNK_ROWS_10
    } else {
        CHUNK_ROWS_60
    }
}

pub const AGG_AVG: i32 = 0;
pub const AGG_LAST: i32 = 1;
pub const AGG_OR: i32 = 2;
pub const AGG_SUM: i32 = 3;

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS metric_dict (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    agg INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS col_meta (
    res INTEGER NOT NULL,
    chunk_ts INTEGER NOT NULL,
    n INTEGER NOT NULL,
    ts_arr BLOB NOT NULL,
    cov_arr BLOB NOT NULL,
    PRIMARY KEY (res, chunk_ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS col_chunks (
    res INTEGER NOT NULL,
    metric_id INTEGER NOT NULL,
    chunk_ts INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (res, metric_id, chunk_ts)
) WITHOUT ROWID;
";

pub struct ColumnarStore {
    conn: Connection,
}

#[derive(Clone, Copy)]
struct BucketAcc {
    sum_or_last: f64,
    w_sum: f64,
    min: f64,
    max: f64,
    found: bool,
}

impl BucketAcc {
    const EMPTY: Self = Self {
        sum_or_last: 0.0,
        w_sum: 0.0,
        min: 0.0,
        max: 0.0,
        found: false,
    };
}

struct OrderedSeriesMap(Vec<(String, Vec<Option<f64>>)>);

impl Serialize for OrderedSeriesMap {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (k, v) in &self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

#[derive(Serialize)]
struct HistoryResponseJson<'a> {
    node_id: &'a str,
    resolution_s: f64,
    ts: Vec<f64>,
    series: OrderedSeriesMap,
    min: OrderedSeriesMap,
    max: OrderedSeriesMap,
}

/// Width of the buckets used by downsample for [t0, t1]: a multiple of source resolution `res`.
pub fn bucket_width(t0: f64, t1: f64, points: usize, res: f64) -> f64 {
    let pts = points.max(1) as f64;
    let mult = (((t1 - t0) / pts / res) - 0.01).ceil().max(1.0);
    res * mult
}

#[inline]
fn round3(v: f64) -> f64 {
    let int_part = v.trunc();
    let frac = ((v - int_part) * 1000.0).round_ties_even() / 1000.0;
    let r = int_part + frac;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

#[inline]
fn finite_opt(v: f64) -> Option<f64> {
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

#[inline(always)]
fn read_i64_le(blob: &[u8], idx: usize) -> i64 {
    let off = idx * 8;
    i64::from_le_bytes(blob[off..off + 8].try_into().unwrap())
}

#[inline(always)]
fn read_f64_le(blob: &[u8], idx: usize) -> f64 {
    let off = idx * 8;
    f64::from_le_bytes(blob[off..off + 8].try_into().unwrap())
}

#[inline]
fn bisect_right_i64_blob(blob: &[u8], n: usize, target: f64) -> usize {
    let mut lo = 0usize;
    let mut hi = n;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if (read_i64_le(blob, mid) as f64) <= target {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

fn encode_i64_le(vals: &[i64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vals.len() * 8);
    for &v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn encode_f64_le(vals: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vals.len() * 8);
    for &v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn compress_f64_triples(vals: &[f64]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(1 + vals.len() * 8);
    out.push(0u8);
    for &v in vals {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

impl ColumnarStore {
    pub fn open_ro<P: AsRef<Path>>(path: P) -> Result<Self, String> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags)
            .map_err(|e| format!("sqlite open_ro failed: {e}"))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("sqlite busy_timeout failed: {e}"))?;
        let _ = conn.execute_batch("PRAGMA mmap_size=268435456;");
        Ok(Self { conn })
    }

    pub fn open_rw<P: AsRef<Path>>(path: P) -> Result<Self, String> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags)
            .map_err(|e| format!("sqlite open_rw failed: {e}"))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("sqlite busy_timeout failed: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;",
        )
        .map_err(|e| format!("sqlite pragma setup failed: {e}"))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("sqlite schema init failed: {e}"))?;
        Ok(Self { conn })
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory()
            .map_err(|e| format!("sqlite open_in_memory failed: {e}"))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("sqlite schema init failed: {e}"))?;
        Ok(Self { conn })
    }

    pub fn register_metric(&self, name: &str, agg: i32) -> Result<i64, String> {
        self.conn
            .execute(
                "INSERT OR IGNORE INTO metric_dict (name, agg) VALUES (?1, ?2)",
                params![name, agg],
            )
            .map_err(|e| format!("register_metric insert failed: {e}"))?;
        self.conn
            .query_row(
                "SELECT id FROM metric_dict WHERE name = ?1",
                params![name],
                |row| row.get(0),
            )
            .map_err(|e| format!("register_metric select failed: {e}"))
    }

    /// Write a columnar chunk matching Python `agent/store.py` byte layout.
    /// `metrics` entries are `(metric_id, triples)` where `triples.len() <= 3 * ts_arr.len()`.
    pub fn write_chunk(
        &mut self,
        res: i32,
        chunk_ts: i64,
        ts_arr: &[i64],
        cov_arr: &[f64],
        metrics: &[(i64, &[f64])],
    ) -> Result<(), String> {
        if ts_arr.len() != cov_arr.len() {
            return Err("ts_arr and cov_arr length mismatch".to_string());
        }
        let n = ts_arr.len() as i64;
        let ts_blob = encode_i64_le(ts_arr);
        let cov_blob = encode_f64_le(cov_arr);

        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("begin transaction failed: {e}"))?;
        tx.execute(
            "INSERT OR REPLACE INTO col_meta (res, chunk_ts, n, ts_arr, cov_arr) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![res, chunk_ts, n, ts_blob, cov_blob],
        )
        .map_err(|e| format!("insert col_meta failed: {e}"))?;

        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO col_chunks (res, metric_id, chunk_ts, data) VALUES (?1, ?2, ?3, ?4)",
                )
                .map_err(|e| format!("prepare col_chunks failed: {e}"))?;
            for &(mid, triples) in metrics {
                let compressed = compress_f64_triples(triples)?;
                stmt.execute(params![res, mid, chunk_ts, compressed])
                    .map_err(|e| format!("insert col_chunks failed: {e}"))?;
            }
        }

        tx.commit()
            .map_err(|e| format!("commit write_chunk failed: {e}"))?;
        Ok(())
    }

    pub fn query_history_json(
        &self,
        node_id: &str,
        res: i32,
        t0: f64,
        t1: f64,
        points: usize,
        keys: Option<&[String]>,
    ) -> Result<String, String> {
        self.query_history_with_tail_json(node_id, res, t0, t1, points, keys, None)
    }

    pub fn query_history_with_tail_json(
        &self,
        node_id: &str,
        res: i32,
        t0: f64,
        t1: f64,
        points: usize,
        keys: Option<&[String]>,
        tail_buf: Option<&[u8]>,
    ) -> Result<String, String> {
        let points = points.max(1);
        let res_f = res as f64;
        let half_res = res_f / 2.0;
        let lo_bound = t0 - res_f;
        let max_chunk_span = (res as i64) * MAX_CHUNK_ROWS;

        let tail = match tail_buf {
            Some(buf) => Some(decode_ring_tail(buf)?),
            None => None,
        };

        let chunk_lo: i64 = if lo_bound.is_infinite() && lo_bound < 0.0 {
            -(1_i64 << 62)
        } else {
            (lo_bound.floor() as i64).saturating_sub(max_chunk_span)
        };
        let chunk_hi: i64 = if t1.is_infinite() && t1 > 0.0 {
            1_i64 << 62
        } else {
            t1.floor() as i64
        };

        // Pass 1: Read col_meta zero-copy via ValueRef::as_blob() to build timestamps,
        // weights, and chunk slot offsets.
        let mut ts_list: Vec<f64> = Vec::new();
        let mut cov_list: Vec<f64> = Vec::new();
        let mut chunk_map: HashMap<i64, (usize, usize, usize)> = HashMap::with_capacity(64);
        let mut first_chunk_ts: Option<i64> = None;
        let mut last_chunk_ts: Option<i64> = None;

        {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT chunk_ts, n, ts_arr, cov_arr FROM col_meta \
                     WHERE res = ?1 AND chunk_ts >= ?2 AND chunk_ts <= ?3 ORDER BY chunk_ts",
                )
                .map_err(|e| format!("prepare col_meta query failed: {e}"))?;

            let mut rows = stmt
                .query(params![res, chunk_lo, chunk_hi])
                .map_err(|e| format!("execute col_meta query failed: {e}"))?;

            while let Some(row) = rows
                .next()
                .map_err(|e| format!("read col_meta row failed: {e}"))?
            {
                let chunk_ts: i64 = row.get(0).map_err(|e| e.to_string())?;
                let n: i64 = row.get(1).map_err(|e| e.to_string())?;
                if n <= 0 {
                    continue;
                }
                let n_usize = n as usize;
                let ts_blob = row
                    .get_ref(2)
                    .map_err(|e| e.to_string())?
                    .as_blob()
                    .map_err(|e| e.to_string())?;
                let cov_blob = row
                    .get_ref(3)
                    .map_err(|e| e.to_string())?
                    .as_blob()
                    .map_err(|e| e.to_string())?;
                if ts_blob.len() < n_usize * 8 {
                    return Err(format!(
                        "ts_arr blob too short: {} bytes for {} rows",
                        ts_blob.len(),
                        n_usize
                    ));
                }
                if cov_blob.len() < n_usize * 8 {
                    return Err(format!(
                        "cov_arr blob too short: {} bytes for {} rows",
                        cov_blob.len(),
                        n_usize
                    ));
                }

                let lo = if (read_i64_le(ts_blob, 0) as f64) > lo_bound {
                    0
                } else {
                    bisect_right_i64_blob(ts_blob, n_usize, lo_bound)
                };
                let mut hi = if (read_i64_le(ts_blob, n_usize - 1) as f64) <= t1 {
                    n_usize
                } else {
                    bisect_right_i64_blob(ts_blob, n_usize, t1)
                };
                if lo >= hi {
                    continue;
                }

                if let Some(t) = &tail {
                    let mut kept = lo;
                    while kept < hi {
                        let ts_center = read_i64_le(ts_blob, kept) as f64 + half_res;
                        if ts_center + half_res <= t.ring_oldest {
                            kept += 1;
                        } else {
                            break;
                        }
                    }
                    hi = kept;
                    if lo >= hi {
                        continue;
                    }
                }

                let out_off = ts_list.len();
                chunk_map.insert(chunk_ts, (lo, hi, out_off));
                if first_chunk_ts.is_none() {
                    first_chunk_ts = Some(chunk_ts);
                }
                last_chunk_ts = Some(chunk_ts);
                ts_list.reserve(hi - lo);
                cov_list.reserve(hi - lo);
                for i in lo..hi {
                    ts_list.push(read_i64_le(ts_blob, i) as f64 + half_res);
                    cov_list.push(read_f64_le(cov_blob, i));
                }
            }
        }

        let older = ts_list.len();
        if older == 0 || first_chunk_ts.is_none() || last_chunk_ts.is_none() {
            if let Some(t) = &tail {
                return serialize_ring_only_history(node_id, t0, t1, points, keys, t);
            }
            return serialize_empty_history(node_id, res_f, keys);
        }

        let first_cts = first_chunk_ts.unwrap();
        let last_cts = last_chunk_ts.unwrap();

        if let Some(t) = &tail {
            ts_list.reserve(t.n_ts);
            cov_list.reserve(t.n_ts);
            for j in 0..t.n_ts {
                ts_list.push(read_f64_le(t.ts_bytes, j));
                cov_list.push(t.interval);
            }
        }

        let total_n = ts_list.len();
        let mixed = tail.is_some();

        // Build output timestamps and slot -> bucket index mapping ONCE for all metrics.
        let bucketed = mixed || total_n > points;
        let resolution_s: f64;
        let out_ts: Vec<f64>;
        let slot_to_bucket: Vec<u32>;
        let first_kept_slot: usize;

        if !bucketed {
            resolution_s = res_f;
            out_ts = ts_list;
            slot_to_bucket = (0..total_n as u32).collect();
            first_kept_slot = 0;
        } else {
            let width = bucket_width(t0, t1, points, res_f);
            resolution_s = width;
            let (b_ts, map, kept_slot) =
                build_weighted_buckets(&ts_list, &cov_list, width, points);
            out_ts = b_ts;
            slot_to_bucket = map;
            first_kept_slot = kept_slot;
        }

        let rounded_ts: Vec<f64> = out_ts.into_iter().map(round3).collect();
        let n_out = rounded_ts.len();

        // Load metric dictionary
        let mut id_to_metric: HashMap<i64, (String, i32)> = HashMap::new();
        let mut name_to_id: HashMap<String, i64> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT id, name, agg FROM metric_dict")
                .map_err(|e| format!("prepare metric_dict query failed: {e}"))?;
            let mut rows = stmt
                .query([])
                .map_err(|e| format!("execute metric_dict query failed: {e}"))?;
            while let Some(row) = rows
                .next()
                .map_err(|e| format!("read metric_dict row failed: {e}"))?
            {
                let id: i64 = row.get(0).map_err(|e| e.to_string())?;
                let name: String = row.get(1).map_err(|e| e.to_string())?;
                let agg: i32 = row.get(2).map_err(|e| e.to_string())?;
                name_to_id.insert(name.clone(), id);
                id_to_metric.insert(id, (name, agg));
            }
        }

        let ring_col_map: HashMap<&str, usize> = tail
            .as_ref()
            .map(|t| {
                t.cols
                    .iter()
                    .enumerate()
                    .map(|(idx, c)| (c.key, idx))
                    .collect()
            })
            .unwrap_or_default();
        let mut ring_consumed: Vec<bool> = tail
            .as_ref()
            .map(|t| vec![false; t.cols.len()])
            .unwrap_or_default();

        // Pass 2: Stream col_chunks ordered by (metric_id, chunk_ts) zero-copy via
        // ValueRef::as_blob() and accumulate directly into a single L1-resident BucketAcc buffer.
        let mut out_cols: DownsampledCols = BTreeMap::new();
        let mut acc: Vec<BucketAcc> = vec![BucketAcc::EMPTY; n_out];
        let mut zlib_buf: Vec<u8> = Vec::new();

        if let Some(req_keys) = keys {
            let mut mids: Vec<i64> = Vec::new();
            let mut seen: HashSet<i64> = HashSet::new();
            for k in req_keys {
                if let Some(&mid) = name_to_id.get(k) {
                    if seen.insert(mid) {
                        mids.push(mid);
                    }
                }
            }
            for batch in mids.chunks(500) {
                let mut placeholders = String::with_capacity(batch.len() * 2);
                for i in 0..batch.len() {
                    if i > 0 {
                        placeholders.push(',');
                    }
                    placeholders.push('?');
                }
                let sql = format!(
                    "SELECT metric_id, chunk_ts, data FROM col_chunks \
                     WHERE res = ? AND metric_id IN ({placeholders}) \
                     AND chunk_ts >= ? AND chunk_ts <= ? \
                     ORDER BY metric_id, chunk_ts"
                );
                let mut bind_vals: Vec<i64> = Vec::with_capacity(batch.len() + 3);
                bind_vals.push(res as i64);
                bind_vals.extend_from_slice(batch);
                bind_vals.push(first_cts);
                bind_vals.push(last_cts);

                let mut stmt = self
                    .conn
                    .prepare(&sql)
                    .map_err(|e| format!("prepare col_chunks batch query failed: {e}"))?;
                let mut rows = stmt
                    .query(params_from_iter(bind_vals))
                    .map_err(|e| format!("execute col_chunks batch query failed: {e}"))?;

                let mut cur_mid: Option<i64> = None;
                let mut cur_agg: i32 = AGG_AVG;

                while let Some(row) = rows
                    .next()
                    .map_err(|e| format!("read col_chunks row failed: {e}"))?
                {
                    let mid: i64 = row.get(0).map_err(|e| e.to_string())?;
                    if cur_mid != Some(mid) {
                        if let Some(prev_mid) = cur_mid {
                            if let Some((name, _)) = id_to_metric.get(&prev_mid) {
                                if let Some(t) = &tail {
                                    if let Some(&r_idx) = ring_col_map.get(name.as_str()) {
                                        ingest_ring_tail_into_buckets(
                                            &mut acc,
                                            cur_agg,
                                            older,
                                            t.n_ts,
                                            &slot_to_bucket,
                                            t.interval,
                                            t.cols[r_idx].vals_bytes,
                                        );
                                        ring_consumed[r_idx] = true;
                                    }
                                }
                                finalize_metric_by_name(
                                    name,
                                    cur_agg,
                                    bucketed,
                                    &acc,
                                    &mut out_cols,
                                );
                            }
                            acc.fill(BucketAcc::EMPTY);
                        }
                        if let Some((_, agg_code)) = id_to_metric.get(&mid) {
                            cur_mid = Some(mid);
                            cur_agg = *agg_code;
                        } else {
                            cur_mid = None;
                            continue;
                        }
                    }

                    let chunk_ts: i64 = row.get(1).map_err(|e| e.to_string())?;
                    if let Some(&(lo, hi, out_off)) = chunk_map.get(&chunk_ts) {
                        if out_off + (hi - lo) <= first_kept_slot {
                            continue;
                        }
                        let blob = row
                            .get_ref(2)
                            .map_err(|e| e.to_string())?
                            .as_blob()
                            .map_err(|e| e.to_string())?;
                        ingest_chunk_into_buckets(
                            &mut acc,
                            cur_agg,
                            bucketed,
                            lo,
                            hi,
                            out_off,
                            &slot_to_bucket,
                            &cov_list,
                            blob,
                            &mut zlib_buf,
                        )?;
                    }
                }

                if let Some(prev_mid) = cur_mid {
                    if let Some((name, _)) = id_to_metric.get(&prev_mid) {
                        if let Some(t) = &tail {
                            if let Some(&r_idx) = ring_col_map.get(name.as_str()) {
                                ingest_ring_tail_into_buckets(
                                    &mut acc,
                                    cur_agg,
                                    older,
                                    t.n_ts,
                                    &slot_to_bucket,
                                    t.interval,
                                    t.cols[r_idx].vals_bytes,
                                );
                                ring_consumed[r_idx] = true;
                            }
                        }
                        finalize_metric_by_name(name, cur_agg, bucketed, &acc, &mut out_cols);
                    }
                    acc.fill(BucketAcc::EMPTY);
                }
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT metric_id, chunk_ts, data FROM col_chunks \
                     WHERE res = ?1 AND chunk_ts >= ?2 AND chunk_ts <= ?3 \
                     ORDER BY metric_id, chunk_ts",
                )
                .map_err(|e| format!("prepare col_chunks all query failed: {e}"))?;
            let mut rows = stmt
                .query(params![res, first_cts, last_cts])
                .map_err(|e| format!("execute col_chunks all query failed: {e}"))?;

            let mut cur_mid: Option<i64> = None;
            let mut cur_agg: i32 = AGG_AVG;

            while let Some(row) = rows
                .next()
                .map_err(|e| format!("read col_chunks row failed: {e}"))?
            {
                let mid: i64 = row.get(0).map_err(|e| e.to_string())?;
                if cur_mid != Some(mid) {
                    if let Some(prev_mid) = cur_mid {
                        if let Some((name, _)) = id_to_metric.get(&prev_mid) {
                            if let Some(t) = &tail {
                                if let Some(&r_idx) = ring_col_map.get(name.as_str()) {
                                    ingest_ring_tail_into_buckets(
                                        &mut acc,
                                        cur_agg,
                                        older,
                                        t.n_ts,
                                        &slot_to_bucket,
                                        t.interval,
                                        t.cols[r_idx].vals_bytes,
                                    );
                                    ring_consumed[r_idx] = true;
                                }
                            }
                            finalize_metric_by_name(name, cur_agg, bucketed, &acc, &mut out_cols);
                        }
                        acc.fill(BucketAcc::EMPTY);
                    }
                    if let Some((_, agg_code)) = id_to_metric.get(&mid) {
                        cur_mid = Some(mid);
                        cur_agg = *agg_code;
                    } else {
                        cur_mid = None;
                        continue;
                    }
                }

                let chunk_ts: i64 = row.get(1).map_err(|e| e.to_string())?;
                if let Some(&(lo, hi, out_off)) = chunk_map.get(&chunk_ts) {
                    if out_off + (hi - lo) <= first_kept_slot {
                        continue;
                    }
                    let blob = row
                        .get_ref(2)
                        .map_err(|e| e.to_string())?
                        .as_blob()
                        .map_err(|e| e.to_string())?;
                    ingest_chunk_into_buckets(
                        &mut acc,
                        cur_agg,
                        bucketed,
                        lo,
                        hi,
                        out_off,
                        &slot_to_bucket,
                        &cov_list,
                        blob,
                        &mut zlib_buf,
                    )?;
                }
            }

            if let Some(prev_mid) = cur_mid {
                if let Some((name, _)) = id_to_metric.get(&prev_mid) {
                    if let Some(t) = &tail {
                        if let Some(&r_idx) = ring_col_map.get(name.as_str()) {
                            ingest_ring_tail_into_buckets(
                                &mut acc,
                                cur_agg,
                                older,
                                t.n_ts,
                                &slot_to_bucket,
                                t.interval,
                                t.cols[r_idx].vals_bytes,
                            );
                            ring_consumed[r_idx] = true;
                        }
                    }
                    finalize_metric_by_name(name, cur_agg, bucketed, &acc, &mut out_cols);
                }
            }
        }

        // Fold any ring-only metrics not yet present in SQLite col_chunks for this window.
        if let Some(t) = &tail {
            let req_set: Option<HashSet<&str>> =
                keys.map(|ks| ks.iter().map(String::as_str).collect());
            for (r_idx, col) in t.cols.iter().enumerate() {
                if ring_consumed[r_idx] {
                    continue;
                }
                if let Some(set) = &req_set {
                    if !set.contains(col.key) {
                        continue;
                    }
                }
                acc.fill(BucketAcc::EMPTY);
                ingest_ring_tail_into_buckets(
                    &mut acc,
                    col.agg_code,
                    older,
                    t.n_ts,
                    &slot_to_bucket,
                    t.interval,
                    col.vals_bytes,
                );
                finalize_metric_by_name(col.key, col.agg_code, bucketed, &acc, &mut out_cols);
            }
        }

        serialize_history_response(node_id, resolution_s, rounded_ts, keys, out_cols)
    }
}

type DownsampledCols = BTreeMap<String, (Vec<Option<f64>>, Vec<Option<f64>>, Vec<Option<f64>>)>;

#[allow(clippy::too_many_arguments)]
fn ingest_chunk_into_buckets(
    acc: &mut [BucketAcc],
    agg_code: i32,
    bucketed: bool,
    lo: usize,
    hi: usize,
    out_off: usize,
    slot_to_bucket: &[u32],
    cov_list: &[f64],
    blob: &[u8],
    zlib_buf: &mut Vec<u8>,
) -> Result<(), String> {
    // 0x00 header = raw little-endian f64 triples (zero copy, zero decompression);
    // otherwise legacy zlib-compressed stream (CMF 0x78).
    let raw: &[u8] = if blob.first() == Some(&0u8) {
        &blob[1..]
    } else {
        zlib_buf.clear();
        let mut decoder = ZlibDecoder::new(blob);
        decoder
            .read_to_end(zlib_buf)
            .map_err(|e| format!("zlib decompress failed: {e}"))?;
        zlib_buf.as_slice()
    };

    if raw.len() % 8 != 0 {
        return Err(format!(
            "decompressed chunk length {} not multiple of 8",
            raw.len()
        ));
    }

    let m_slots = raw.len() / 24;
    let end = hi.min(m_slots);
    if lo >= end {
        return Ok(());
    }

    if !bucketed {
        for idx in lo..end {
            let slot = out_off + (idx - lo);
            let base = idx * 24;
            let v = f64::from_le_bytes(raw[base..base + 8].try_into().unwrap());
            if !v.is_finite() {
                continue;
            }
            let mn_v = f64::from_le_bytes(raw[base + 8..base + 16].try_into().unwrap());
            let mx_v = f64::from_le_bytes(raw[base + 16..base + 24].try_into().unwrap());
            let a = &mut acc[slot];
            a.sum_or_last = v;
            a.min = mn_v;
            a.max = mx_v;
            a.found = true;
        }
        return Ok(());
    }

    match agg_code {
        AGG_AVG => {
            for idx in lo..end {
                let slot = out_off + (idx - lo);
                let b = slot_to_bucket[slot];
                if b == u32::MAX {
                    continue;
                }
                let base = idx * 24;
                let v = f64::from_le_bytes(raw[base..base + 8].try_into().unwrap());
                if v.is_nan() {
                    continue;
                }
                let mn_v = f64::from_le_bytes(raw[base + 8..base + 16].try_into().unwrap());
                let mx_v = f64::from_le_bytes(raw[base + 16..base + 24].try_into().unwrap());
                let w = cov_list[slot];
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v * w;
                    a.w_sum = w;
                    a.min = mn_v;
                    a.max = mx_v;
                    a.found = true;
                } else {
                    a.sum_or_last += v * w;
                    a.w_sum += w;
                    if mn_v < a.min {
                        a.min = mn_v;
                    }
                    if mx_v > a.max {
                        a.max = mx_v;
                    }
                }
            }
        }
        AGG_SUM => {
            for idx in lo..end {
                let slot = out_off + (idx - lo);
                let b = slot_to_bucket[slot];
                if b == u32::MAX {
                    continue;
                }
                let base = idx * 24;
                let v = f64::from_le_bytes(raw[base..base + 8].try_into().unwrap());
                if v.is_nan() {
                    continue;
                }
                let mn_v = f64::from_le_bytes(raw[base + 8..base + 16].try_into().unwrap());
                let mx_v = f64::from_le_bytes(raw[base + 16..base + 24].try_into().unwrap());
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = mn_v;
                    a.max = mx_v;
                    a.found = true;
                } else {
                    a.sum_or_last += v;
                    if mn_v < a.min {
                        a.min = mn_v;
                    }
                    if mx_v > a.max {
                        a.max = mx_v;
                    }
                }
            }
        }
        AGG_LAST => {
            for idx in lo..end {
                let slot = out_off + (idx - lo);
                let b = slot_to_bucket[slot];
                if b == u32::MAX {
                    continue;
                }
                let base = idx * 24;
                let v = f64::from_le_bytes(raw[base..base + 8].try_into().unwrap());
                if v.is_nan() {
                    continue;
                }
                let mn_v = f64::from_le_bytes(raw[base + 8..base + 16].try_into().unwrap());
                let mx_v = f64::from_le_bytes(raw[base + 16..base + 24].try_into().unwrap());
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = mn_v;
                    a.max = mx_v;
                    a.found = true;
                } else {
                    a.sum_or_last = v;
                    if mn_v < a.min {
                        a.min = mn_v;
                    }
                    if mx_v > a.max {
                        a.max = mx_v;
                    }
                }
            }
        }
        _ => {
            // AGG_OR
            for idx in lo..end {
                let slot = out_off + (idx - lo);
                let b = slot_to_bucket[slot];
                if b == u32::MAX {
                    continue;
                }
                let base = idx * 24;
                let v = f64::from_le_bytes(raw[base..base + 8].try_into().unwrap());
                if v.is_nan() {
                    continue;
                }
                let mn_v = f64::from_le_bytes(raw[base + 8..base + 16].try_into().unwrap());
                let mx_v = f64::from_le_bytes(raw[base + 16..base + 24].try_into().unwrap());
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = mn_v;
                    a.max = mx_v;
                    a.found = true;
                } else {
                    a.sum_or_last = ((a.sum_or_last as i64) | (v as i64)) as f64;
                    if mn_v < a.min {
                        a.min = mn_v;
                    }
                    if mx_v > a.max {
                        a.max = mx_v;
                    }
                }
            }
        }
    }

    Ok(())
}

struct RingTailCol<'a> {
    key: &'a str,
    agg_code: i32,
    vals_bytes: &'a [u8],
}

struct RingTail<'a> {
    ring_oldest: f64,
    interval: f64,
    n_ts: usize,
    ts_bytes: &'a [u8],
    cols: Vec<RingTailCol<'a>>,
}

fn decode_ring_tail(buf: &[u8]) -> Result<RingTail<'_>, String> {
    if buf.len() < 24 {
        return Err(format!("ring tail buffer too short: {} bytes", buf.len()));
    }
    let ring_oldest = f64::from_le_bytes(buf[0..8].try_into().unwrap());
    let interval = f64::from_le_bytes(buf[8..16].try_into().unwrap());
    let n_ts = u32::from_le_bytes(buf[16..20].try_into().unwrap()) as usize;
    let ts_byte_len = n_ts
        .checked_mul(8)
        .ok_or_else(|| "ring tail n_ts overflow".to_string())?;
    let ts_end = 20usize
        .checked_add(ts_byte_len)
        .ok_or_else(|| "ring tail ts_end overflow".to_string())?;
    if buf.len() < ts_end + 4 {
        return Err(format!(
            "ring tail buffer truncated before n_cols: {} < {}",
            buf.len(),
            ts_end + 4
        ));
    }
    let ts_bytes = &buf[20..ts_end];
    let n_cols = u32::from_le_bytes(buf[ts_end..ts_end + 4].try_into().unwrap()) as usize;
    let mut off = ts_end + 4;
    let mut cols = Vec::with_capacity(n_cols);
    for _ in 0..n_cols {
        if off + 2 > buf.len() {
            return Err("ring tail truncated at key_len".to_string());
        }
        let key_len = u16::from_le_bytes(buf[off..off + 2].try_into().unwrap()) as usize;
        off += 2;
        if off + key_len + 1 > buf.len() {
            return Err("ring tail truncated at key/agg_code".to_string());
        }
        let key = std::str::from_utf8(&buf[off..off + key_len])
            .map_err(|e| format!("ring tail invalid utf8 key: {e}"))?;
        off += key_len;
        let agg_code = buf[off] as i32;
        off += 1;
        let vals_end = off
            .checked_add(ts_byte_len)
            .ok_or_else(|| "ring tail vals_end overflow".to_string())?;
        if vals_end > buf.len() {
            return Err("ring tail truncated at vals".to_string());
        }
        let vals_bytes = &buf[off..vals_end];
        off = vals_end;
        cols.push(RingTailCol {
            key,
            agg_code,
            vals_bytes,
        });
    }
    Ok(RingTail {
        ring_oldest,
        interval,
        n_ts,
        ts_bytes,
        cols,
    })
}

fn build_weighted_buckets(
    ts_list: &[f64],
    cov_list: &[f64],
    width: f64,
    points: usize,
) -> (Vec<f64>, Vec<u32>, usize) {
    let total_n = ts_list.len();
    let mut spans: Vec<(usize, usize)> = Vec::with_capacity(points + 2);
    let mut b_ts: Vec<f64> = Vec::with_capacity(points + 2);
    let mut cur_b = (ts_list[0] / width).floor() as i64;
    let mut start = 0usize;
    let w0 = cov_list[0];
    let mut ts_sum = ts_list[0] * w0;
    let mut ts_n = w0;

    for i in 1..total_n {
        let ts = ts_list[i];
        let w = cov_list[i];
        let b = (ts / width).floor() as i64;
        if b != cur_b {
            spans.push((start, i));
            b_ts.push(if ts_n > 0.0 {
                ts_sum / ts_n
            } else {
                ts_list[start]
            });
            cur_b = b;
            start = i;
            ts_sum = ts * w;
            ts_n = w;
        } else {
            ts_sum += ts * w;
            ts_n += w;
        }
    }
    spans.push((start, total_n));
    b_ts.push(if ts_n > 0.0 {
        ts_sum / ts_n
    } else {
        ts_list[start]
    });

    if spans.len() > points {
        let drop_n = spans.len() - points;
        spans.drain(..drop_n);
        b_ts.drain(..drop_n);
    }

    let first_kept_slot = spans.first().map(|&(s, _)| s).unwrap_or(0);
    let mut map = vec![u32::MAX; total_n];
    for (b_idx, &(s_lo, s_hi)) in spans.iter().enumerate() {
        for slot in s_lo..s_hi {
            map[slot] = b_idx as u32;
        }
    }
    (b_ts, map, first_kept_slot)
}

fn serialize_empty_history(
    node_id: &str,
    resolution_s: f64,
    keys: Option<&[String]>,
) -> Result<String, String> {
    let empty_series = match keys {
        Some(ks) => {
            let mut seen_k = HashSet::with_capacity(ks.len());
            let mut uniq = Vec::with_capacity(ks.len());
            for k in ks {
                if seen_k.insert(k.as_str()) {
                    uniq.push((k.clone(), Vec::new()));
                }
            }
            uniq
        }
        None => Vec::new(),
    };
    let resp = HistoryResponseJson {
        node_id,
        resolution_s,
        ts: Vec::new(),
        series: OrderedSeriesMap(empty_series.clone()),
        min: OrderedSeriesMap(empty_series.clone()),
        max: OrderedSeriesMap(empty_series),
    };
    serde_json::to_string(&resp)
        .map_err(|e| format!("serialize empty HistoryResponse failed: {e}"))
}

fn serialize_history_response(
    node_id: &str,
    resolution_s: f64,
    rounded_ts: Vec<f64>,
    keys: Option<&[String]>,
    mut out_cols: DownsampledCols,
) -> Result<String, String> {
    let n_out = rounded_ts.len();
    let ordered_keys: Vec<String> = match keys {
        Some(ks) => {
            let mut seen_k = HashSet::with_capacity(ks.len());
            let mut uniq = Vec::with_capacity(ks.len());
            for k in ks {
                if seen_k.insert(k.as_str()) {
                    uniq.push(k.clone());
                }
            }
            uniq
        }
        None => out_cols.keys().cloned().collect(),
    };

    let mut series_vec = Vec::with_capacity(ordered_keys.len());
    let mut min_vec = Vec::with_capacity(ordered_keys.len());
    let mut max_vec = Vec::with_capacity(ordered_keys.len());

    for k in ordered_keys {
        if let Some((s, mn, mx)) = out_cols.remove(&k) {
            series_vec.push((k.clone(), s));
            min_vec.push((k.clone(), mn));
            max_vec.push((k, mx));
        } else {
            let nulls = vec![None; n_out];
            series_vec.push((k.clone(), nulls.clone()));
            min_vec.push((k.clone(), nulls.clone()));
            max_vec.push((k, nulls));
        }
    }

    let resp = HistoryResponseJson {
        node_id,
        resolution_s,
        ts: rounded_ts,
        series: OrderedSeriesMap(series_vec),
        min: OrderedSeriesMap(min_vec),
        max: OrderedSeriesMap(max_vec),
    };
    serde_json::to_string(&resp).map_err(|e| format!("serialize HistoryResponse failed: {e}"))
}

fn serialize_ring_only_history(
    node_id: &str,
    t0: f64,
    t1: f64,
    points: usize,
    keys: Option<&[String]>,
    tail: &RingTail<'_>,
) -> Result<String, String> {
    if tail.n_ts == 0 {
        return serialize_empty_history(node_id, tail.interval, keys);
    }

    let req_set: Option<HashSet<&str>> = keys.map(|ks| ks.iter().map(String::as_str).collect());
    let mut out_cols: DownsampledCols = BTreeMap::new();

    if tail.n_ts <= points {
        let mut rounded_ts = Vec::with_capacity(tail.n_ts);
        for j in 0..tail.n_ts {
            rounded_ts.push(round3(read_f64_le(tail.ts_bytes, j)));
        }
        for col in &tail.cols {
            if let Some(set) = &req_set {
                if !set.contains(col.key) {
                    continue;
                }
            }
            let mut s_out = Vec::with_capacity(tail.n_ts);
            let mut has_any = false;
            for j in 0..tail.n_ts {
                let v = read_f64_le(col.vals_bytes, j);
                if let Some(fv) = finite_opt(v) {
                    has_any = true;
                    s_out.push(Some(fv));
                } else {
                    s_out.push(None);
                }
            }
            if has_any {
                out_cols.insert(col.key.to_string(), (s_out.clone(), s_out.clone(), s_out));
            }
        }
        return serialize_history_response(node_id, tail.interval, rounded_ts, keys, out_cols);
    }

    let width = bucket_width(t0, t1, points, tail.interval);
    let mut spans: Vec<(usize, usize)> = Vec::with_capacity(points + 2);
    let mut b_ts: Vec<f64> = Vec::with_capacity(points + 2);
    let ts0 = read_f64_le(tail.ts_bytes, 0);
    let mut cur_b = (ts0 / width).floor() as i64;
    let mut start = 0usize;
    let mut ts_sum = ts0;
    let mut ts_n = 1.0_f64;

    for j in 1..tail.n_ts {
        let ts = read_f64_le(tail.ts_bytes, j);
        let b = (ts / width).floor() as i64;
        if b != cur_b {
            spans.push((start, j));
            b_ts.push(ts_sum / ts_n);
            cur_b = b;
            start = j;
            ts_sum = ts;
            ts_n = 1.0;
        } else {
            ts_sum += ts;
            ts_n += 1.0;
        }
    }
    spans.push((start, tail.n_ts));
    b_ts.push(ts_sum / ts_n);

    if spans.len() > points {
        let drop_n = spans.len() - points;
        spans.drain(..drop_n);
        b_ts.drain(..drop_n);
    }

    let mut slot_to_bucket = vec![u32::MAX; tail.n_ts];
    for (b_idx, &(s_lo, s_hi)) in spans.iter().enumerate() {
        for slot in s_lo..s_hi {
            slot_to_bucket[slot] = b_idx as u32;
        }
    }

    let rounded_ts: Vec<f64> = b_ts.into_iter().map(round3).collect();
    let mut acc = vec![BucketAcc::EMPTY; rounded_ts.len()];

    for col in &tail.cols {
        if let Some(set) = &req_set {
            if !set.contains(col.key) {
                continue;
            }
        }
        acc.fill(BucketAcc::EMPTY);
        ingest_ring_tail_into_buckets(
            &mut acc,
            col.agg_code,
            0,
            tail.n_ts,
            &slot_to_bucket,
            1.0,
            col.vals_bytes,
        );
        finalize_metric_by_name(col.key, col.agg_code, true, &acc, &mut out_cols);
    }

    serialize_history_response(node_id, width, rounded_ts, keys, out_cols)
}

fn ingest_ring_tail_into_buckets(
    acc: &mut [BucketAcc],
    agg_code: i32,
    slot_offset: usize,
    n_ts: usize,
    slot_to_bucket: &[u32],
    weight: f64,
    vals_bytes: &[u8],
) {
    match agg_code {
        AGG_AVG => {
            for j in 0..n_ts {
                let b = slot_to_bucket[slot_offset + j];
                if b == u32::MAX {
                    continue;
                }
                let v = read_f64_le(vals_bytes, j);
                if v.is_nan() {
                    continue;
                }
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v * weight;
                    a.w_sum = weight;
                    a.min = v;
                    a.max = v;
                    a.found = true;
                } else {
                    a.sum_or_last += v * weight;
                    a.w_sum += weight;
                    if v < a.min {
                        a.min = v;
                    }
                    if v > a.max {
                        a.max = v;
                    }
                }
            }
        }
        AGG_SUM => {
            for j in 0..n_ts {
                let b = slot_to_bucket[slot_offset + j];
                if b == u32::MAX {
                    continue;
                }
                let v = read_f64_le(vals_bytes, j);
                if v.is_nan() {
                    continue;
                }
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = v;
                    a.max = v;
                    a.found = true;
                } else {
                    a.sum_or_last += v;
                    if v < a.min {
                        a.min = v;
                    }
                    if v > a.max {
                        a.max = v;
                    }
                }
            }
        }
        AGG_LAST => {
            for j in 0..n_ts {
                let b = slot_to_bucket[slot_offset + j];
                if b == u32::MAX {
                    continue;
                }
                let v = read_f64_le(vals_bytes, j);
                if v.is_nan() {
                    continue;
                }
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = v;
                    a.max = v;
                    a.found = true;
                } else {
                    a.sum_or_last = v;
                    if v < a.min {
                        a.min = v;
                    }
                    if v > a.max {
                        a.max = v;
                    }
                }
            }
        }
        _ => {
            // AGG_OR
            for j in 0..n_ts {
                let b = slot_to_bucket[slot_offset + j];
                if b == u32::MAX {
                    continue;
                }
                let v = read_f64_le(vals_bytes, j);
                if v.is_nan() {
                    continue;
                }
                let a = &mut acc[b as usize];
                if !a.found {
                    a.sum_or_last = v;
                    a.min = v;
                    a.max = v;
                    a.found = true;
                } else {
                    a.sum_or_last = ((a.sum_or_last as i64) | (v as i64)) as f64;
                    if v < a.min {
                        a.min = v;
                    }
                    if v > a.max {
                        a.max = v;
                    }
                }
            }
        }
    }
}

fn finalize_metric_by_name(
    name: &str,
    agg_code: i32,
    bucketed: bool,
    acc: &[BucketAcc],
    out_cols: &mut DownsampledCols,
) {
    let n = acc.len();
    let mut s_out = Vec::with_capacity(n);
    let mut mn_out = Vec::with_capacity(n);
    let mut mx_out = Vec::with_capacity(n);
    let mut has_any = false;

    if !bucketed {
        for a in acc {
            if a.found {
                has_any = true;
                s_out.push(Some(a.sum_or_last));
                mn_out.push(finite_opt(a.min));
                mx_out.push(finite_opt(a.max));
            } else {
                s_out.push(None);
                mn_out.push(None);
                mx_out.push(None);
            }
        }
    } else if agg_code == AGG_AVG {
        for a in acc {
            if a.found {
                has_any = true;
                let avg = if a.w_sum > 0.0 {
                    a.sum_or_last / a.w_sum
                } else {
                    a.sum_or_last
                };
                s_out.push(Some(round3(avg)));
                mn_out.push(Some(round3(a.min)));
                mx_out.push(Some(round3(a.max)));
            } else {
                s_out.push(None);
                mn_out.push(None);
                mx_out.push(None);
            }
        }
    } else {
        for a in acc {
            if a.found {
                has_any = true;
                s_out.push(Some(round3(a.sum_or_last)));
                mn_out.push(Some(round3(a.min)));
                mx_out.push(Some(round3(a.max)));
            } else {
                s_out.push(None);
                mn_out.push(None);
                mx_out.push(None);
            }
        }
    }

    if has_any {
        out_cols.insert(name.to_string(), (s_out, mn_out, mx_out));
    }
}

/// Seed a synthetic columnar SQLite database for `sparkline-core bench`.
pub fn seed_bench_db<P: AsRef<Path>>(
    path: P,
    res: i32,
    num_rows: usize,
    num_metrics: usize,
    start_ts: i64,
) -> Result<(), String> {
    let mut store = ColumnarStore::open_rw(path)?;
    let mut mids = Vec::with_capacity(num_metrics);
    for m in 0..num_metrics {
        let agg = match m % 4 {
            0 => AGG_AVG,
            1 => AGG_LAST,
            2 => AGG_OR,
            _ => AGG_SUM,
        };
        let name = format!("gpu{}.metric_{}", m % 8, m);
        let id = store.register_metric(&name, agg)?;
        mids.push((id, agg));
    }

    let chunk_rows_i64 = chunk_rows_for_res(res);
    let chunk_rows = chunk_rows_i64 as usize;
    let res_i64 = res as i64;
    let chunk_span = res_i64 * chunk_rows_i64;
    let base_ts = start_ts.div_euclid(chunk_span) * chunk_span;

    let mut row_idx = 0usize;
    while row_idx < num_rows {
        let count = (num_rows - row_idx).min(chunk_rows);
        let chunk_ts = base_ts + ((row_idx as i64) / chunk_rows_i64) * chunk_span;
        let mut ts_arr = Vec::with_capacity(count);
        let mut cov_arr = Vec::with_capacity(count);
        for i in 0..count {
            ts_arr.push(chunk_ts + (i as i64) * res_i64);
            cov_arr.push(res as f64);
        }

        let mut metric_bufs: Vec<(i64, Vec<f64>)> = Vec::with_capacity(mids.len());
        for (m_idx, &(mid, agg)) in mids.iter().enumerate() {
            let mut triples = Vec::with_capacity(count * 3);
            for i in 0..count {
                let global_i = (row_idx + i) as f64;
                let base = match agg {
                    AGG_OR => ((m_idx + i) % 8) as f64,
                    AGG_LAST => global_i * 10.0 + m_idx as f64,
                    AGG_SUM => ((i % 5) + 1) as f64,
                    _ => (global_i * 0.1 + m_idx as f64).sin() * 50.0 + 50.0,
                };
                triples.push(base);
                triples.push(base - 1.0);
                triples.push(base + 1.0);
            }
            metric_bufs.push((mid, triples));
        }

        let refs: Vec<(i64, &[f64])> = metric_bufs
            .iter()
            .map(|(mid, buf)| (*mid, buf.as_slice()))
            .collect();
        store.write_chunk(res, chunk_ts, &ts_arr, &cov_arr, &refs)?;
        row_idx += count;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn test_bucket_width_alignment() {
        // 24h over 480 points at 60s -> 180s
        assert_eq!(bucket_width(0.0, 86_400.0, 480, 60.0), 180.0);
        // 7d over 600 points at 60s -> 1020s
        assert_eq!(bucket_width(0.0, 7.0 * 86_400.0, 600, 60.0), 1020.0);
        // 30d over 600 points at 60s -> 4320s
        assert_eq!(bucket_width(0.0, 30.0 * 86_400.0, 600, 60.0), 4320.0);
        // Skew tolerance (-0.01)
        assert_eq!(bucket_width(0.0, 86_400.05, 480, 60.0), 180.0);
    }

    #[test]
    fn test_query_history_all_aggs_partial_cov_and_gaps() {
        let mut store = ColumnarStore::open_in_memory().unwrap();
        let id_avg = store.register_metric("gpu0.util", AGG_AVG).unwrap();
        let id_last = store.register_metric("gpu0.ecc.total", AGG_LAST).unwrap();
        let id_or = store.register_metric("gpu0.throttle", AGG_OR).unwrap();
        let id_sum = store.register_metric("gpu0.xid.count", AGG_SUM).unwrap();

        // 6 rows at res=60s: timestamps 0, 60, 120, 180, 240, 300 (centers 30, 90, 150, 210, 270, 330)
        // With t0=0, t1=360, points=2, res=60 -> bucket_width = 180s
        // Bucket 0: [0, 180) -> rows 0, 1, 2 (centers 30, 90, 150)
        // Bucket 1: [180, 360) -> rows 3, 4, 5 (centers 210, 270, 330)
        let ts_arr = [0_i64, 60, 120, 180, 240, 300];
        let cov_arr = [60.0, 30.0, 60.0, 60.0, 60.0, 60.0];

        // avg: bucket0 weighted = (10*60 + 40*30 + 20*60)/(60+30+60) = 3000/150 = 20.0
        // bucket1 has a gap (NaN) at row 4: (50*60 + 70*60)/120 = 60.0
        let avg_data = [
            10.0, 5.0, 15.0,
            40.0, 35.0, 45.0,
            20.0, 18.0, 22.0,
            50.0, 48.0, 52.0,
            f64::NAN, f64::NAN, f64::NAN,
            70.0, 65.0, 75.0,
        ];
        // last: bucket0 -> 300.0, bucket1 -> 600.0
        let last_data = [
            100.0, 100.0, 100.0,
            200.0, 200.0, 200.0,
            300.0, 300.0, 300.0,
            400.0, 400.0, 400.0,
            500.0, 500.0, 500.0,
            600.0, 600.0, 600.0,
        ];
        // or: bucket0 -> 1 | 4 | 2 = 7, bucket1 -> 8 | 16 = 24
        let or_data = [
            1.0, 1.0, 1.0,
            4.0, 4.0, 4.0,
            2.0, 2.0, 2.0,
            8.0, 8.0, 8.0,
            f64::NAN, f64::NAN, f64::NAN,
            16.0, 16.0, 16.0,
        ];
        // sum: bucket0 -> 1 + 2 + 3 = 6, bucket1 -> 4 + 5 + 6 = 15
        let sum_data = [
            1.0, 1.0, 1.0,
            2.0, 2.0, 2.0,
            3.0, 3.0, 3.0,
            4.0, 4.0, 4.0,
            5.0, 5.0, 5.0,
            6.0, 6.0, 6.0,
        ];

        store
            .write_chunk(
                60,
                0,
                &ts_arr,
                &cov_arr,
                &[
                    (id_avg, &avg_data),
                    (id_last, &last_data),
                    (id_or, &or_data),
                    (id_sum, &sum_data),
                ],
            )
            .unwrap();

        let json_str = store
            .query_history_json("node-a", 60, 0.0, 360.0, 2, None)
            .unwrap();
        let v: Value = serde_json::from_str(&json_str).unwrap();

        assert_eq!(v["node_id"], "node-a");
        assert_eq!(v["resolution_s"], 180.0);

        // Weighted ts for bucket0: (30*60 + 90*30 + 150*60) / 150 = 13500 / 150 = 90.0
        // Weighted ts for bucket1: (210*60 + 270*60 + 330*60) / 180 = 270.0
        assert_eq!(v["ts"], serde_json::json!([90.0, 270.0]));

        assert_eq!(v["series"]["gpu0.util"], serde_json::json!([20.0, 60.0]));
        assert_eq!(v["min"]["gpu0.util"], serde_json::json!([5.0, 48.0]));
        assert_eq!(v["max"]["gpu0.util"], serde_json::json!([45.0, 75.0]));

        assert_eq!(v["series"]["gpu0.ecc.total"], serde_json::json!([300.0, 600.0]));
        assert_eq!(v["series"]["gpu0.throttle"], serde_json::json!([7.0, 24.0]));
        assert_eq!(v["series"]["gpu0.xid.count"], serde_json::json!([6.0, 15.0]));
    }

    #[test]
    fn test_query_history_no_downsample_and_missing_key() {
        let mut store = ColumnarStore::open_in_memory().unwrap();
        let id_avg = store.register_metric("cpu.util", AGG_AVG).unwrap();
        let ts_arr = [60_i64, 120];
        let cov_arr = [60.0, 60.0];
        let data = [12.5, 10.0, 15.0, 22.5, 20.0, 25.0];
        store
            .write_chunk(60, 0, &ts_arr, &cov_arr, &[(id_avg, &data)])
            .unwrap();

        let keys = vec!["cpu.util".to_string(), "missing.metric".to_string()];
        let json_str = store
            .query_history_json("node-b", 60, 60.0, 180.0, 10, Some(&keys))
            .unwrap();
        let v: Value = serde_json::from_str(&json_str).unwrap();

        assert_eq!(v["resolution_s"], 60.0);
        assert_eq!(v["ts"], serde_json::json!([90.0, 150.0]));
        assert_eq!(v["series"]["cpu.util"], serde_json::json!([12.5, 22.5]));
        assert_eq!(v["series"]["missing.metric"], serde_json::json!([null, null]));
    }

    fn pack_test_tail(
        ring_oldest: f64,
        interval: f64,
        ts: &[f64],
        cols: &[(&str, u8, &[f64])],
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&ring_oldest.to_le_bytes());
        buf.extend_from_slice(&interval.to_le_bytes());
        buf.extend_from_slice(&(ts.len() as u32).to_le_bytes());
        for &t in ts {
            buf.extend_from_slice(&t.to_le_bytes());
        }
        buf.extend_from_slice(&(cols.len() as u32).to_le_bytes());
        for &(key, agg, vals) in cols {
            buf.extend_from_slice(&(key.len() as u16).to_le_bytes());
            buf.extend_from_slice(key.as_bytes());
            buf.push(agg);
            for &v in vals {
                buf.extend_from_slice(&v.to_le_bytes());
            }
        }
        buf
    }

    #[test]
    fn test_query_history_with_tail_mixed_and_ring_only() {
        let mut store = ColumnarStore::open_in_memory().unwrap();
        let id_avg = store.register_metric("gpu0.util", AGG_AVG).unwrap();
        let id_last = store.register_metric("gpu0.energy_j", AGG_LAST).unwrap();

        // SQLite buckets at 0, 60, 120 (centers 30, 90, 150; ends 60, 120, 180).
        // With ring_oldest = 120.0, only rows 0 and 1 (ends 60 and 120 <= 120) are older.
        let ts_arr = [0_i64, 60, 120];
        let cov_arr = [60.0, 60.0, 60.0];
        let avg_data = [10.0, 8.0, 12.0, 20.0, 18.0, 22.0, 999.0, 999.0, 999.0];
        let last_data = [100.0, 100.0, 100.0, 200.0, 200.0, 200.0, 999.0, 999.0, 999.0];
        store
            .write_chunk(
                60,
                0,
                &ts_arr,
                &cov_arr,
                &[(id_avg, &avg_data), (id_last, &last_data)],
            )
            .unwrap();

        // Ring tail starts at 120.0 with interval 1.0s: 2 samples at 125.0 and 135.0.
        // Bucket width for t0=0, t1=180, points=2, res=60 -> 120s:
        // Bucket 0 [0, 120): SQLite rows 0 and 1 (centers 30, 90)
        // Bucket 1 [120, 240): ring samples 125.0 and 135.0
        let tail = pack_test_tail(
            120.0,
            1.0,
            &[125.0, 135.0],
            &[
                ("gpu0.util", AGG_AVG as u8, &[50.0, 70.0]),
                ("gpu0.energy_j", AGG_LAST as u8, &[300.0, 310.0]),
                ("ring.only", AGG_SUM as u8, &[2.0, 3.0]),
            ],
        );

        let json_str = store
            .query_history_with_tail_json("node-t", 60, 0.0, 180.0, 2, None, Some(&tail))
            .unwrap();
        let v: Value = serde_json::from_str(&json_str).unwrap();

        assert_eq!(v["resolution_s"], 120.0);
        assert_eq!(v["ts"], serde_json::json!([60.0, 130.0]));
        assert_eq!(v["series"]["gpu0.util"], serde_json::json!([15.0, 60.0]));
        assert_eq!(v["min"]["gpu0.util"], serde_json::json!([8.0, 50.0]));
        assert_eq!(v["max"]["gpu0.util"], serde_json::json!([22.0, 70.0]));
        assert_eq!(v["series"]["gpu0.energy_j"], serde_json::json!([200.0, 310.0]));
        assert_eq!(v["series"]["ring.only"], serde_json::json!([null, 5.0]));

        // Young agent (older == 0): ring_oldest = 30.0 excludes all SQLite rows (ends 60, 120, 180).
        let young_tail = pack_test_tail(
            30.0,
            1.0,
            &[31.0, 32.0],
            &[("gpu0.util", AGG_AVG as u8, &[42.5, 43.5])],
        );
        let young_json = store
            .query_history_with_tail_json("node-t", 60, 0.0, 180.0, 10, None, Some(&young_tail))
            .unwrap();
        let yv: Value = serde_json::from_str(&young_json).unwrap();
        assert_eq!(yv["resolution_s"], 1.0);
        assert_eq!(yv["ts"], serde_json::json!([31.0, 32.0]));
        assert_eq!(yv["series"]["gpu0.util"], serde_json::json!([42.5, 43.5]));
    }
}
