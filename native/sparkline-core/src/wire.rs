use std::collections::HashMap;

pub const MAGIC: &[u8; 4] = b"SPK1";
pub const FRAME_REGISTRY: u8 = 0x01;
pub const FRAME_BATCH: u8 = 0x02;
pub const HEADER_SIZE: usize = 6;

#[derive(Debug, Clone, PartialEq)]
pub struct BatchSample {
    pub node_id: String,
    pub ts: f64,
    pub seq: u32,
    pub interval_ms: u16,
    pub metrics: Vec<(u16, f64)>,
    pub meta_json: Vec<u8>,
}

#[derive(Debug, Default, Clone)]
pub struct MetricRegistry {
    name_to_id: HashMap<String, u16>,
    id_to_name: Vec<String>,
    pending_delta: Vec<(u16, String)>,
}

impl MetricRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.id_to_name.len()
    }

    pub fn is_empty(&self) -> bool {
        self.id_to_name.is_empty()
    }

    pub fn get_id(&self, name: &str) -> Option<u16> {
        self.name_to_id.get(name).copied()
    }

    pub fn get_name(&self, metric_id: u16) -> Option<&str> {
        self.id_to_name.get(metric_id as usize).map(String::as_str)
    }

    pub fn get_or_insert(&mut self, name: &str) -> Result<u16, String> {
        if let Some(&id) = self.name_to_id.get(name) {
            return Ok(id);
        }
        let next = self.id_to_name.len();
        if next > u16::MAX as usize {
            return Err("MetricRegistry exceeded u16 capacity (65536 metrics)".to_string());
        }
        let id = next as u16;
        let owned = name.to_string();
        self.name_to_id.insert(owned.clone(), id);
        self.id_to_name.push(owned.clone());
        self.pending_delta.push((id, owned));
        Ok(id)
    }

    pub fn entries(&self) -> Vec<(u16, &str)> {
        self.id_to_name
            .iter()
            .enumerate()
            .map(|(i, s)| (i as u16, s.as_str()))
            .collect()
    }

    pub fn drain_delta(&mut self) -> Vec<(u16, String)> {
        std::mem::take(&mut self.pending_delta)
    }

    pub fn encode_delta(&mut self) -> Result<Option<Vec<u8>>, String> {
        let delta = self.drain_delta();
        if delta.is_empty() {
            return Ok(None);
        }
        encode_registry(&delta).map(Some)
    }

    pub fn encode_snapshot(&self) -> Result<Vec<u8>, String> {
        let entries = self.entries();
        encode_registry(&entries)
    }
}

fn check_header(buf: &[u8], expected_type: u8) -> Result<usize, String> {
    if buf.len() < HEADER_SIZE + 2 {
        return Err(format!("SPK1 frame too short: {} bytes", buf.len()));
    }
    if &buf[0..4] != MAGIC {
        return Err(format!("invalid SPK1 magic: {:?}", &buf[0..4]));
    }
    let frame_type = buf[4];
    if frame_type != expected_type {
        return Err(format!(
            "unexpected SPK1 frame type: {:#x} (expected {:#x})",
            frame_type, expected_type
        ));
    }
    let count = u16::from_le_bytes([buf[6], buf[7]]) as usize;
    Ok(count)
}

pub fn encode_registry<S: AsRef<str>>(entries: &[(u16, S)]) -> Result<Vec<u8>, String> {
    if entries.len() > u16::MAX as usize {
        return Err("SPK1 registry entry count exceeds u16".to_string());
    }
    let mut total = HEADER_SIZE + 2;
    for (_, name) in entries {
        let nlen = name.as_ref().len();
        if nlen > u16::MAX as usize {
            return Err(format!("metric name exceeds u16 length: {nlen}"));
        }
        total += 4 + nlen;
    }

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MAGIC);
    out.push(FRAME_REGISTRY);
    out.push(0x00);
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());

    for (metric_id, name) in entries {
        let nb = name.as_ref().as_bytes();
        out.extend_from_slice(&metric_id.to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(nb);
    }
    Ok(out)
}

pub fn decode_registry(buf: &[u8]) -> Result<Vec<(u16, String)>, String> {
    let count = check_header(buf, FRAME_REGISTRY)?;
    let mut off = HEADER_SIZE + 2;
    let end = buf.len();
    let mut entries = Vec::with_capacity(count);

    for _ in 0..count {
        if off + 4 > end {
            return Err("truncated SPK1 registry entry header".to_string());
        }
        let metric_id = u16::from_le_bytes([buf[off], buf[off + 1]]);
        let name_len = u16::from_le_bytes([buf[off + 2], buf[off + 3]]) as usize;
        off += 4;
        if off + name_len > end {
            return Err("truncated SPK1 registry entry name".to_string());
        }
        let name = std::str::from_utf8(&buf[off..off + name_len])
            .map_err(|e| format!("invalid UTF-8 in SPK1 registry name: {e}"))?
            .to_string();
        off += name_len;
        entries.push((metric_id, name));
    }

    Ok(entries)
}

pub fn encode_batch(samples: &[BatchSample]) -> Result<Vec<u8>, String> {
    if samples.len() > u16::MAX as usize {
        return Err("SPK1 batch node_count exceeds u16".to_string());
    }
    let mut total = HEADER_SIZE + 2;
    for s in samples {
        let nid_len = s.node_id.len();
        if nid_len > u16::MAX as usize {
            return Err(format!("node_id exceeds u16 length: {nid_len}"));
        }
        if s.metrics.len() > u16::MAX as usize {
            return Err(format!("metric_count exceeds u16: {}", s.metrics.len()));
        }
        if s.meta_json.len() > u32::MAX as usize {
            return Err(format!("meta_json exceeds u32 length: {}", s.meta_json.len()));
        }
        total += 2 + nid_len + 16 + 10 * s.metrics.len() + 4 + s.meta_json.len();
    }

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MAGIC);
    out.push(FRAME_BATCH);
    out.push(0x00);
    out.extend_from_slice(&(samples.len() as u16).to_le_bytes());

    for s in samples {
        let nid_b = s.node_id.as_bytes();
        out.extend_from_slice(&(nid_b.len() as u16).to_le_bytes());
        out.extend_from_slice(nid_b);
        out.extend_from_slice(&s.ts.to_le_bytes());
        out.extend_from_slice(&s.seq.to_le_bytes());
        out.extend_from_slice(&s.interval_ms.to_le_bytes());
        out.extend_from_slice(&(s.metrics.len() as u16).to_le_bytes());
        for &(metric_id, value) in &s.metrics {
            out.extend_from_slice(&metric_id.to_le_bytes());
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&(s.meta_json.len() as u32).to_le_bytes());
        out.extend_from_slice(&s.meta_json);
    }

    Ok(out)
}

pub fn decode_batch(buf: &[u8]) -> Result<Vec<BatchSample>, String> {
    let node_count = check_header(buf, FRAME_BATCH)?;
    let mut off = HEADER_SIZE + 2;
    let end = buf.len();
    let mut out = Vec::with_capacity(node_count);

    for _ in 0..node_count {
        if off + 2 > end {
            return Err("truncated SPK1 batch node_id_len".to_string());
        }
        let nid_len = u16::from_le_bytes([buf[off], buf[off + 1]]) as usize;
        off += 2;
        if off + nid_len + 16 > end {
            return Err("truncated SPK1 batch node header".to_string());
        }
        let node_id = std::str::from_utf8(&buf[off..off + nid_len])
            .map_err(|e| format!("invalid UTF-8 in SPK1 node_id: {e}"))?
            .to_string();
        off += nid_len;

        let ts = f64::from_le_bytes(buf[off..off + 8].try_into().unwrap());
        let seq = u32::from_le_bytes(buf[off + 8..off + 12].try_into().unwrap());
        let interval_ms = u16::from_le_bytes([buf[off + 12], buf[off + 13]]);
        let metric_count = u16::from_le_bytes([buf[off + 14], buf[off + 15]]) as usize;
        off += 16;

        let metrics_bytes = metric_count * 10;
        if off + metrics_bytes + 4 > end {
            return Err("truncated SPK1 batch metrics".to_string());
        }
        let mut metrics = Vec::with_capacity(metric_count);
        for _ in 0..metric_count {
            let mid = u16::from_le_bytes([buf[off], buf[off + 1]]);
            let val = f64::from_le_bytes(buf[off + 2..off + 10].try_into().unwrap());
            off += 10;
            metrics.push((mid, val));
        }

        let meta_len = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
        off += 4;
        if off + meta_len > end {
            return Err("truncated SPK1 batch meta_json".to_string());
        }
        let meta_json = buf[off..off + meta_len].to_vec();
        off += meta_len;

        out.push(BatchSample {
            node_id,
            ts,
            seq,
            interval_ms,
            metrics,
            meta_json,
        });
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_registry_roundtrip_and_layout() {
        let entries = vec![(0u16, "gpu0.util"), (1u16, "cpu.util")];
        let encoded = encode_registry(&entries).unwrap();
        assert_eq!(&encoded[0..4], b"SPK1");
        assert_eq!(encoded[4], FRAME_REGISTRY);
        assert_eq!(encoded[5], 0x00);
        assert_eq!(u16::from_le_bytes([encoded[6], encoded[7]]), 2);

        let decoded = decode_registry(&encoded).unwrap();
        assert_eq!(
            decoded,
            vec![
                (0u16, "gpu0.util".to_string()),
                (1u16, "cpu.util".to_string())
            ]
        );
    }

    #[test]
    fn test_batch_roundtrip_and_errors() {
        let samples = vec![
            BatchSample {
                node_id: "spark1".to_string(),
                ts: 1_700_000_000.25,
                seq: 42,
                interval_ms: 1000,
                metrics: vec![(0, 99.5), (1, 12.25)],
                meta_json: br#"{"ok":true}"#.to_vec(),
            },
            BatchSample {
                node_id: "spark2".to_string(),
                ts: 1_700_000_000.5,
                seq: 7,
                interval_ms: 500,
                metrics: vec![],
                meta_json: vec![],
            },
        ];

        let encoded = encode_batch(&samples).unwrap();
        assert_eq!(&encoded[0..4], b"SPK1");
        assert_eq!(encoded[4], FRAME_BATCH);

        let decoded = decode_batch(&encoded).unwrap();
        assert_eq!(decoded, samples);

        assert!(decode_registry(b"SPK1").is_err());
        assert!(decode_registry(b"BAD!0000").is_err());
        assert!(decode_registry(&encoded).is_err());
        assert!(decode_batch(&encoded[..encoded.len() - 1]).is_err());
    }
}
