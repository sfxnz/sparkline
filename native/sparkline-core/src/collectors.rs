use std::fs::File;
use std::io::{self, Read};

use sparkline_core::wire::MetricRegistry;

#[derive(Clone, Copy)]
struct FixedMetricIds {
    cpu_util: u16,
    cpu_load1: u16,
    cpu_load5: u16,
    cpu_load15: u16,
    mem_used: u16,
    mem_available: u16,
    mem_anon: u16,
    mem_cache: u16,
    mem_shmem: u16,
    mem_kernel: u16,
    mem_other: u16,
    mem_swap_used: u16,
    mem_used_pct: u16,
}

#[derive(Clone, Copy)]
struct NetMetricIds {
    rx_bps: u16,
    tx_bps: u16,
    errors: u16,
    drops: u16,
}

#[derive(Clone, Copy)]
struct NetCounters {
    rx_bytes: u64,
    tx_bytes: u64,
    errors: u64,
    drops: u64,
}

struct NetIfState {
    name: Vec<u8>,
    ids: NetMetricIds,
    prev: Option<NetCounters>,
}

#[derive(Clone, Copy)]
struct DiskMetricIds {
    read_bps: u16,
    write_bps: u16,
    read_iops: u16,
    write_iops: u16,
    busy_pct: u16,
}

#[derive(Clone, Copy)]
struct DiskCounters {
    reads: u64,
    sectors_read: u64,
    writes: u64,
    sectors_written: u64,
    io_ticks_ms: u64,
}

struct DiskState {
    name: Vec<u8>,
    ids: DiskMetricIds,
    prev: Option<DiskCounters>,
}

/// Zero-allocation (steady-state) native Linux `/proc` collector.
/// Reuses a single `Vec<u8>` read buffer across all `/proc` files and caches all
/// `MetricRegistry` u16 IDs after first discovery.
pub struct ProcCollector {
    buf: Vec<u8>,
    fixed: FixedMetricIds,
    last_ts: Option<f64>,
    prev_cpu_agg: Option<(u64, u64)>,
    prev_cores: Vec<Option<(u64, u64)>>,
    core_ids: Vec<u16>,
    net_ifs: Vec<NetIfState>,
    disks: Vec<DiskState>,
}

#[inline]
fn reg_id(registry: &mut MetricRegistry, name: &str) -> u16 {
    registry
        .get_or_insert(name)
        .expect("MetricRegistry u16 capacity exceeded")
}

impl ProcCollector {
    pub fn new(registry: &mut MetricRegistry) -> Self {
        let fixed = FixedMetricIds {
            cpu_util: reg_id(registry, "cpu.util"),
            cpu_load1: reg_id(registry, "cpu.load1"),
            cpu_load5: reg_id(registry, "cpu.load5"),
            cpu_load15: reg_id(registry, "cpu.load15"),
            mem_used: reg_id(registry, "mem.used"),
            mem_available: reg_id(registry, "mem.available"),
            mem_anon: reg_id(registry, "mem.anon"),
            mem_cache: reg_id(registry, "mem.cache"),
            mem_shmem: reg_id(registry, "mem.shmem"),
            mem_kernel: reg_id(registry, "mem.kernel"),
            mem_other: reg_id(registry, "mem.other"),
            mem_swap_used: reg_id(registry, "mem.swap_used"),
            mem_used_pct: reg_id(registry, "mem.used_pct"),
        };
        Self {
            buf: Vec::with_capacity(64 * 1024),
            fixed,
            last_ts: None,
            prev_cpu_agg: None,
            prev_cores: Vec::with_capacity(64),
            core_ids: Vec::with_capacity(64),
            net_ifs: Vec::with_capacity(16),
            disks: Vec::with_capacity(8),
        }
    }

    /// Collect all `/proc` metrics into `out` (clears `out` first, preserving capacity).
    pub fn collect_into(
        &mut self,
        registry: &mut MetricRegistry,
        now_s: f64,
        out: &mut Vec<(u16, f64)>,
    ) -> io::Result<()> {
        out.clear();
        let dt = self
            .last_ts
            .map(|prev| (now_s - prev).max(1e-6))
            .unwrap_or(0.0);
        self.last_ts = Some(now_s);

        if read_file_into("/proc/stat", &mut self.buf).is_ok() {
            self.parse_proc_stat(registry, out);
        }
        if read_file_into("/proc/loadavg", &mut self.buf).is_ok() {
            self.parse_loadavg(out);
        }
        if read_file_into("/proc/meminfo", &mut self.buf).is_ok() {
            self.parse_meminfo(out);
        }
        if read_file_into("/proc/net/dev", &mut self.buf).is_ok() {
            self.parse_net_dev(registry, dt, out);
        }
        if read_file_into("/proc/diskstats", &mut self.buf).is_ok() {
            self.parse_diskstats(registry, dt, out);
        }
        Ok(())
    }

    #[allow(dead_code)]
    pub fn collect(
        &mut self,
        registry: &mut MetricRegistry,
        now_s: f64,
    ) -> io::Result<Vec<(u16, f64)>> {
        let mut out = Vec::with_capacity(128);
        self.collect_into(registry, now_s, &mut out)?;
        Ok(out)
    }

    fn parse_proc_stat(&mut self, registry: &mut MetricRegistry, out: &mut Vec<(u16, f64)>) {
        for line in self.buf.split(|&b| b == b'\n') {
            if !line.starts_with(b"cpu") {
                if !line.is_empty() && !line.starts_with(b"cpu") && self.prev_cpu_agg.is_some() {
                    // All cpu* lines appear contiguously at the top of /proc/stat.
                    break;
                }
                continue;
            }
            let mut fields = AsciiFields::new(line);
            let Some(label) = fields.next() else {
                continue;
            };
            let mut total: u64 = 0;
            let mut idle: u64 = 0;
            let mut idx: usize = 0;
            for tok in fields {
                if let Some(v) = parse_u64_ascii(tok) {
                    total = total.wrapping_add(v);
                    if idx == 3 || idx == 4 {
                        // idle + iowait
                        idle = idle.wrapping_add(v);
                    }
                    idx += 1;
                }
            }
            if idx < 4 {
                continue;
            }

            if label == b"cpu" {
                let pct = cpu_util_pct(self.prev_cpu_agg, (total, idle));
                self.prev_cpu_agg = Some((total, idle));
                out.push((self.fixed.cpu_util, pct));
            } else if let Some(core_idx) = parse_u64_ascii(&label[3..]).map(|v| v as usize) {
                if core_idx >= self.core_ids.len() {
                    let old_len = self.core_ids.len();
                    self.core_ids.reserve(core_idx + 1 - old_len);
                    self.prev_cores.resize(core_idx + 1, None);
                    for i in old_len..=core_idx {
                        let name = format!("cpu.core{i}.util");
                        self.core_ids.push(reg_id(registry, &name));
                    }
                }
                let pct = cpu_util_pct(self.prev_cores[core_idx], (total, idle));
                self.prev_cores[core_idx] = Some((total, idle));
                out.push((self.core_ids[core_idx], pct));
            }
        }
    }

    fn parse_loadavg(&self, out: &mut Vec<(u16, f64)>) {
        let mut fields = AsciiFields::new(&self.buf);
        if let (Some(a), Some(b), Some(c)) = (fields.next(), fields.next(), fields.next()) {
            if let (Some(l1), Some(l5), Some(l15)) = (
                parse_f64_ascii(a),
                parse_f64_ascii(b),
                parse_f64_ascii(c),
            ) {
                out.push((self.fixed.cpu_load1, l1));
                out.push((self.fixed.cpu_load5, l5));
                out.push((self.fixed.cpu_load15, l15));
            }
        }
    }

    fn parse_meminfo(&self, out: &mut Vec<(u16, f64)>) {
        let mut mem_total: u64 = 0;
        let mut mem_free: u64 = 0;
        let mut mem_available: Option<u64> = None;
        let mut cached: u64 = 0;
        let mut shmem: u64 = 0;
        let mut slab: u64 = 0;
        let mut kernel_stack: u64 = 0;
        let mut page_tables: u64 = 0;
        let mut vmalloc_used: u64 = 0;
        let mut anon_pages: u64 = 0;
        let mut swap_total: u64 = 0;
        let mut swap_free: u64 = 0;

        for line in self.buf.split(|&b| b == b'\n') {
            let Some(colon) = memchr_byte(line, b':') else {
                continue;
            };
            let key = &line[..colon];
            let rest = &line[colon + 1..];
            let mut fields = AsciiFields::new(rest);
            let Some(val_tok) = fields.next() else {
                continue;
            };
            let Some(mut val) = parse_u64_ascii(val_tok) else {
                continue;
            };
            if fields.next() == Some(b"kB") {
                val = val.saturating_mul(1024);
            }
            match key {
                b"MemTotal" => mem_total = val,
                b"MemFree" => mem_free = val,
                b"MemAvailable" => mem_available = Some(val),
                b"Cached" => cached = val,
                b"Shmem" => shmem = val,
                b"Slab" => slab = val,
                b"KernelStack" => kernel_stack = val,
                b"PageTables" => page_tables = val,
                b"VmallocUsed" => vmalloc_used = val,
                b"AnonPages" => anon_pages = val,
                b"SwapTotal" => swap_total = val,
                b"SwapFree" => swap_free = val,
                _ => {}
            }
        }

        if mem_total == 0 {
            return;
        }
        let available = mem_available.unwrap_or(mem_free);
        let used = mem_total.saturating_sub(available);
        if vmalloc_used > mem_total / 4 {
            vmalloc_used = 0;
        }
        let kernel_raw = slab
            .saturating_add(kernel_stack)
            .saturating_add(page_tables)
            .saturating_add(vmalloc_used);

        let mut left = used;
        let anon = anon_pages.min(left);
        left = left.saturating_sub(anon);
        let shmem_take = shmem.min(left);
        left = left.saturating_sub(shmem_take);
        let kernel = kernel_raw.min(left);
        left = left.saturating_sub(kernel);
        let other = left;
        let cache = cached.saturating_sub(shmem);
        let swap_used = swap_total.saturating_sub(swap_free);
        let used_pct = 100.0 * (used as f64) / (mem_total as f64);

        out.push((self.fixed.mem_used, used as f64));
        out.push((self.fixed.mem_available, available as f64));
        out.push((self.fixed.mem_anon, anon as f64));
        out.push((self.fixed.mem_cache, cache as f64));
        out.push((self.fixed.mem_shmem, shmem_take as f64));
        out.push((self.fixed.mem_kernel, kernel as f64));
        out.push((self.fixed.mem_other, other as f64));
        out.push((self.fixed.mem_swap_used, swap_used as f64));
        out.push((self.fixed.mem_used_pct, used_pct));
    }

    fn parse_net_dev(
        &mut self,
        registry: &mut MetricRegistry,
        dt: f64,
        out: &mut Vec<(u16, f64)>,
    ) {
        let mut lines = self.buf.split(|&b| b == b'\n');
        // Skip 2 header lines.
        let _ = lines.next();
        let _ = lines.next();

        for line in lines {
            let Some(colon) = memchr_byte(line, b':') else {
                continue;
            };
            let iface = trim_ascii(&line[..colon]);
            if iface.is_empty() || iface == b"lo" {
                continue;
            }
            let mut fields = AsciiFields::new(&line[colon + 1..]);
            let Some(rx_bytes) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _rx_packets = fields.next();
            let Some(rx_errs) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let Some(rx_drop) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            // Skip rx_fifo, rx_frame, rx_compressed, rx_multicast (4 cols).
            for _ in 0..4 {
                let _ = fields.next();
            }
            let Some(tx_bytes) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _tx_packets = fields.next();
            let Some(tx_errs) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let Some(tx_drop) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };

            let cur = NetCounters {
                rx_bytes,
                tx_bytes,
                errors: rx_errs.saturating_add(tx_errs),
                drops: rx_drop.saturating_add(tx_drop),
            };

            let slot = match self.net_ifs.iter().position(|n| n.name.as_slice() == iface) {
                Some(idx) => idx,
                None => {
                    let name_str = String::from_utf8_lossy(iface);
                    let ids = NetMetricIds {
                        rx_bps: reg_id(registry, &format!("net.{name_str}.rx_bps")),
                        tx_bps: reg_id(registry, &format!("net.{name_str}.tx_bps")),
                        errors: reg_id(registry, &format!("net.{name_str}.errors")),
                        drops: reg_id(registry, &format!("net.{name_str}.drops")),
                    };
                    self.net_ifs.push(NetIfState {
                        name: iface.to_vec(),
                        ids,
                        prev: None,
                    });
                    self.net_ifs.len() - 1
                }
            };

            let st = &mut self.net_ifs[slot];
            if let Some(prev) = st.prev {
                if dt > 0.0 {
                    let rx_bps = cur.rx_bytes.saturating_sub(prev.rx_bytes) as f64 / dt;
                    let tx_bps = cur.tx_bytes.saturating_sub(prev.tx_bytes) as f64 / dt;
                    let errs = cur.errors.saturating_sub(prev.errors) as f64;
                    let drops = cur.drops.saturating_sub(prev.drops) as f64;
                    out.push((st.ids.rx_bps, rx_bps));
                    out.push((st.ids.tx_bps, tx_bps));
                    out.push((st.ids.errors, errs));
                    out.push((st.ids.drops, drops));
                }
            }
            st.prev = Some(cur);
        }
    }

    fn parse_diskstats(
        &mut self,
        registry: &mut MetricRegistry,
        dt: f64,
        out: &mut Vec<(u16, f64)>,
    ) {
        for line in self.buf.split(|&b| b == b'\n') {
            if line.is_empty() {
                continue;
            }
            let mut fields = AsciiFields::new(line);
            let _major = fields.next();
            let _minor = fields.next();
            let Some(dev) = fields.next() else {
                continue;
            };
            if !is_whole_disk(dev) {
                continue;
            }
            let Some(reads) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _reads_merged = fields.next();
            let Some(sectors_read) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _ms_reading = fields.next();
            let Some(writes) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _writes_merged = fields.next();
            let Some(sectors_written) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };
            let _ms_writing = fields.next();
            let _ios_in_progress = fields.next();
            let Some(io_ticks_ms) = fields.next().and_then(parse_u64_ascii) else {
                continue;
            };

            let cur = DiskCounters {
                reads,
                sectors_read,
                writes,
                sectors_written,
                io_ticks_ms,
            };

            let slot = match self.disks.iter().position(|d| d.name.as_slice() == dev) {
                Some(idx) => idx,
                None => {
                    let name_str = String::from_utf8_lossy(dev);
                    let ids = DiskMetricIds {
                        read_bps: reg_id(registry, &format!("disk.{name_str}.read_bps")),
                        write_bps: reg_id(registry, &format!("disk.{name_str}.write_bps")),
                        read_iops: reg_id(registry, &format!("disk.{name_str}.read_iops")),
                        write_iops: reg_id(registry, &format!("disk.{name_str}.write_iops")),
                        busy_pct: reg_id(registry, &format!("disk.{name_str}.busy_pct")),
                    };
                    self.disks.push(DiskState {
                        name: dev.to_vec(),
                        ids,
                        prev: None,
                    });
                    self.disks.len() - 1
                }
            };

            let st = &mut self.disks[slot];
            if let Some(prev) = st.prev {
                if dt > 0.0 {
                    let read_bps =
                        cur.sectors_read.saturating_sub(prev.sectors_read) as f64 * 512.0 / dt;
                    let write_bps =
                        cur.sectors_written.saturating_sub(prev.sectors_written) as f64 * 512.0
                            / dt;
                    let read_iops = cur.reads.saturating_sub(prev.reads) as f64 / dt;
                    let write_iops = cur.writes.saturating_sub(prev.writes) as f64 / dt;
                    let busy_pct = (cur.io_ticks_ms.saturating_sub(prev.io_ticks_ms) as f64
                        / (dt * 1000.0)
                        * 100.0)
                        .clamp(0.0, 100.0);
                    out.push((st.ids.read_bps, read_bps));
                    out.push((st.ids.write_bps, write_bps));
                    out.push((st.ids.read_iops, read_iops));
                    out.push((st.ids.write_iops, write_iops));
                    out.push((st.ids.busy_pct, busy_pct));
                }
            }
            st.prev = Some(cur);
        }
    }
}

/// Read VmRSS in KiB from `/proc/self/status` (returns None on non-Linux or parse failure).
pub fn read_self_vm_rss_kib() -> Option<u64> {
    let mut buf = Vec::with_capacity(4096);
    read_file_into("/proc/self/status", &mut buf).ok()?;
    for line in buf.split(|&b| b == b'\n') {
        if let Some(rest) = line.strip_prefix(b"VmRSS:") {
            let mut fields = AsciiFields::new(rest);
            return fields.next().and_then(parse_u64_ascii);
        }
    }
    None
}

#[inline]
fn read_file_into<'a>(path: &str, buf: &'a mut Vec<u8>) -> io::Result<&'a [u8]> {
    let mut f = File::open(path)?;
    buf.clear();
    f.read_to_end(buf)?;
    Ok(buf.as_slice())
}

#[inline]
fn cpu_util_pct(prev: Option<(u64, u64)>, cur: (u64, u64)) -> f64 {
    let Some((pt, pi)) = prev else {
        return 0.0;
    };
    let dt = cur.0.saturating_sub(pt);
    if dt == 0 {
        return 0.0;
    }
    let di = cur.1.saturating_sub(pi);
    let busy = dt.saturating_sub(di);
    (busy as f64 * 100.0 / dt as f64).clamp(0.0, 100.0)
}

#[inline]
fn memchr_byte(haystack: &[u8], needle: u8) -> Option<usize> {
    haystack.iter().position(|&b| b == needle)
}

#[inline]
fn trim_ascii(mut s: &[u8]) -> &[u8] {
    while let Some(&b) = s.first() {
        if b.is_ascii_whitespace() {
            s = &s[1..];
        } else {
            break;
        }
    }
    while let Some(&b) = s.last() {
        if b.is_ascii_whitespace() {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

struct AsciiFields<'a> {
    s: &'a [u8],
}

impl<'a> AsciiFields<'a> {
    #[inline]
    fn new(s: &'a [u8]) -> Self {
        Self { s }
    }
}

impl<'a> Iterator for AsciiFields<'a> {
    type Item = &'a [u8];

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        let mut i = 0;
        while i < self.s.len() && self.s[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= self.s.len() {
            self.s = &[];
            return None;
        }
        let start = i;
        while i < self.s.len() && !self.s[i].is_ascii_whitespace() {
            i += 1;
        }
        let tok = &self.s[start..i];
        self.s = &self.s[i..];
        Some(tok)
    }
}

#[inline]
fn parse_u64_ascii(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() {
        return None;
    }
    let mut acc: u64 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add((b - b'0') as u64)?;
    }
    Some(acc)
}

#[inline]
fn parse_f64_ascii(bytes: &[u8]) -> Option<f64> {
    std::str::from_utf8(bytes).ok()?.parse::<f64>().ok()
}

/// Match whole-disk names: `nvme\d+n\d+`, `sd[a-z]+`, `vd[a-z]+`, `xvd[a-z]+`, `hd[a-z]+`.
#[inline]
fn is_whole_disk(name: &[u8]) -> bool {
    if let Some(rest) = name.strip_prefix(b"nvme") {
        let mut i = 0;
        while i < rest.len() && rest[i].is_ascii_digit() {
            i += 1;
        }
        if i == 0 || i >= rest.len() || rest[i] != b'n' {
            return false;
        }
        let ns = &rest[i + 1..];
        return !ns.is_empty() && ns.iter().all(|b| b.is_ascii_digit());
    }
    let suffix = if let Some(r) = name.strip_prefix(b"xvd") {
        r
    } else if let Some(r) = name.strip_prefix(b"sd") {
        r
    } else if let Some(r) = name.strip_prefix(b"vd") {
        r
    } else if let Some(r) = name.strip_prefix(b"hd") {
        r
    } else {
        return false;
    };
    !suffix.is_empty() && suffix.iter().all(|b| b.is_ascii_lowercase())
}
