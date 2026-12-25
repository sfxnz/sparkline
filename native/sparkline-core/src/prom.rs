use std::borrow::Cow;

use serde::ser::{SerializeMap, SerializeSeq, Serializer};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq)]
pub struct PromSample<'a> {
    pub name: &'a str,
    pub labels: Vec<(&'a str, Cow<'a, str>)>,
    pub value: f64,
}

#[inline]
fn is_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b':'
}

#[inline]
fn is_name_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b':'
}

#[inline]
fn is_label_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_label_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_ws(b: u8) -> bool {
    b == b' ' || b == b'\t'
}

fn unescape_label_value<'a>(raw: &'a [u8]) -> Option<Cow<'a, str>> {
    let s = std::str::from_utf8(raw).ok()?;
    if !raw.contains(&b'\\') {
        return Some(Cow::Borrowed(s));
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some(other) => out.push(other),
                None => out.push('\\'),
            }
        } else {
            out.push(ch);
        }
    }
    Some(Cow::Owned(out))
}

fn parse_labels<'a>(bytes: &'a [u8]) -> Option<(Vec<(&'a str, Cow<'a, str>)>, usize)> {
    // bytes[0] is guaranteed to be b'{'
    let mut i = 1usize;
    let len = bytes.len();
    let mut labels = Vec::with_capacity(4);

    loop {
        while i < len && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= len {
            return None;
        }
        if bytes[i] == b'}' {
            return Some((labels, i + 1));
        }

        let k_start = i;
        if !is_label_start(bytes[i]) {
            return None;
        }
        i += 1;
        while i < len && is_label_cont(bytes[i]) {
            i += 1;
        }
        let key = std::str::from_utf8(&bytes[k_start..i]).ok()?;

        while i < len && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= len || bytes[i] != b'=' {
            return None;
        }
        i += 1;
        while i < len && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= len || bytes[i] != b'"' {
            return None;
        }
        i += 1;

        let v_start = i;
        while i < len {
            match bytes[i] {
                b'\\' => {
                    i += 2;
                }
                b'"' => break,
                _ => i += 1,
            }
        }
        if i >= len || bytes[i] != b'"' {
            return None;
        }
        let val = unescape_label_value(&bytes[v_start..i])?;
        i += 1; // consume closing '"'
        labels.push((key, val));

        while i < len && is_ws(bytes[i]) {
            i += 1;
        }
        if i < len && bytes[i] == b',' {
            i += 1;
        } else if i < len && bytes[i] == b'}' {
            return Some((labels, i + 1));
        } else {
            return None;
        }
    }
}

/// Zero-allocation streaming byte-slice Prometheus exposition scanner.
/// Skips comments, empty lines, and any line whose metric name does not start with
/// one of `prefixes` before parsing labels or float values.
/// An empty `prefixes` slice accepts all metrics.
pub fn parse_filtered<'a>(input: &'a [u8], prefixes: &[&str]) -> Vec<PromSample<'a>> {
    let mut out = Vec::with_capacity(64);
    let mut first_byte_ok = [false; 256];
    let mut min_prefix_len = usize::MAX;
    let mut has_empty_prefix = false;
    for p in prefixes {
        let pb = p.as_bytes();
        if pb.is_empty() {
            has_empty_prefix = true;
            min_prefix_len = 0;
        } else {
            first_byte_ok[pb[0] as usize] = true;
            if pb.len() < min_prefix_len {
                min_prefix_len = pb.len();
            }
        }
    }
    let check_prefix = !prefixes.is_empty() && !has_empty_prefix;

    let mut pos = 0usize;
    let total_len = input.len();
    while pos < total_len {
        let b0 = input[pos];
        if check_prefix {
            if !first_byte_ok[b0 as usize] {
                if b0 == b'\n' {
                    pos += 1;
                } else if let Some(rel) = input[pos + 1..].iter().position(|&b| b == b'\n') {
                    pos += 2 + rel;
                } else {
                    break;
                }
                continue;
            }
        } else if b0 == b'#' || !is_name_start(b0) {
            if b0 == b'\n' {
                pos += 1;
            } else if let Some(rel) = input[pos + 1..].iter().position(|&b| b == b'\n') {
                pos += 2 + rel;
            } else {
                break;
            }
            continue;
        }

        let (mut line, next_pos) = match input[pos..].iter().position(|&b| b == b'\n') {
            Some(rel) => (&input[pos..pos + rel], pos + rel + 1),
            None => (&input[pos..], total_len),
        };
        pos = next_pos;

        if let Some(&b'\r') = line.last() {
            line = &line[..line.len() - 1];
        }
        if line.is_empty() || !is_name_start(line[0]) {
            continue;
        }
        if check_prefix && line.len() < min_prefix_len {
            continue;
        }

        // Scan metric name
        let mut i = 1usize;
        let len = line.len();
        while i < len && is_name_cont(line[i]) {
            i += 1;
        }
        let name_bytes = &line[..i];

        // Prefix filter BEFORE label or float parsing
        if check_prefix
            && (i < min_prefix_len
                || !prefixes
                    .iter()
                    .any(|p| name_bytes.starts_with(p.as_bytes())))
        {
            continue;
        }

        let name = match std::str::from_utf8(name_bytes) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let pre_ws_start = i;
        while i < len && is_ws(line[i]) {
            i += 1;
        }
        let had_ws = i > pre_ws_start;

        let labels = if i < len && line[i] == b'{' {
            match parse_labels(&line[i..]) {
                Some((lbls, consumed)) => {
                    i += consumed;
                    let post_ws_start = i;
                    while i < len && is_ws(line[i]) {
                        i += 1;
                    }
                    if i == post_ws_start || i >= len {
                        continue;
                    }
                    lbls
                }
                None => continue,
            }
        } else {
            if !had_ws || i >= len {
                continue;
            }
            Vec::new()
        };

        let val_start = i;
        while i < len && !is_ws(line[i]) {
            i += 1;
        }
        let val_str = match std::str::from_utf8(&line[val_start..i]) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let value: f64 = match val_str.parse::<f64>() {
            Ok(v) if v.is_finite() => v,
            _ => continue,
        };

        out.push(PromSample {
            name,
            labels,
            value,
        });
    }

    out
}

struct LabelsObj<'a>(&'a [(&'a str, Cow<'a, str>)]);

impl<'a> Serialize for LabelsObj<'a> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (k, v) in self.0 {
            map.serialize_entry(k, v.as_ref())?;
        }
        map.end()
    }
}

struct SampleTuple<'a>(&'a PromSample<'a>);

impl<'a> Serialize for SampleTuple<'a> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(3))?;
        seq.serialize_element(self.0.name)?;
        seq.serialize_element(&LabelsObj(&self.0.labels))?;
        seq.serialize_element(&self.0.value)?;
        seq.end()
    }
}

/// Filter, parse, and serialize Prometheus exposition lines as a JSON array of
/// `[name, labels_obj, value]`.
pub fn extract_filtered_json(input: &[u8], prefixes: &[&str]) -> Result<String, String> {
    let samples = parse_filtered(input, prefixes);
    let tuples: Vec<SampleTuple<'_>> = samples.iter().map(SampleTuple).collect();
    serde_json::to_string(&tuples).map_err(|e| format!("serialize prom samples failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn test_vllm_histograms_counters_escaped_labels_and_prefix_skip() {
        let exposition = b"\
# HELP python_gc_objects_collected_total Objects collected during gc
# TYPE python_gc_objects_collected_total counter
python_gc_objects_collected_total{generation=\"0\"} 12345.0
process_resident_memory_bytes 987654321
# HELP vllm:num_requests_running Number of requests currently running on GPU.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine=\"0\",model_name=\"org/model\\\"v1\\\"\\nline2\"} 4.0
vllm:generation_tokens_total{engine=\"0\",model_name=\"qwen\"} 128901 1700000000000
vllm:time_to_first_token_seconds_bucket{engine=\"0\",le=\"0.05\"} 12.0
vllm:time_to_first_token_seconds_bucket{engine=\"0\",le=\"+Inf\"} 40.0
vllm:nan_metric{engine=\"0\"} NaN
vllm:inf_metric{engine=\"0\"} +Inf
trtllm_request_queue_size 2
";
        let samples = parse_filtered(exposition, &["vllm:"]);
        assert_eq!(samples.len(), 4);

        assert_eq!(samples[0].name, "vllm:num_requests_running");
        assert_eq!(samples[0].value, 4.0);
        assert_eq!(samples[0].labels.len(), 2);
        assert_eq!(samples[0].labels[0], ("engine", Cow::Borrowed("0")));
        assert_eq!(
            samples[0].labels[1],
            ("model_name", Cow::Owned("org/model\"v1\"\nline2".to_string()))
        );

        assert_eq!(samples[1].name, "vllm:generation_tokens_total");
        assert_eq!(samples[1].value, 128901.0);
        // Zero-allocation borrow when no escapes
        assert!(matches!(samples[1].labels[1].1, Cow::Borrowed("qwen")));

        assert_eq!(samples[2].name, "vllm:time_to_first_token_seconds_bucket");
        assert_eq!(samples[2].labels[1], ("le", Cow::Borrowed("0.05")));
        assert_eq!(samples[2].value, 12.0);

        assert_eq!(samples[3].name, "vllm:time_to_first_token_seconds_bucket");
        assert_eq!(samples[3].labels[1], ("le", Cow::Borrowed("+Inf")));
        assert_eq!(samples[3].value, 40.0);

        let json_str = extract_filtered_json(exposition, &["vllm:", "trtllm_"]).unwrap();
        let parsed: Value = serde_json::from_str(&json_str).unwrap();
        let arr = parsed.as_array().unwrap();
        assert_eq!(arr.len(), 5);
        assert_eq!(arr[4][0], "trtllm_request_queue_size");
        assert_eq!(arr[4][1], serde_json::json!({}));
        assert_eq!(arr[4][2], 2.0);
    }

    #[test]
    fn test_empty_prefixes_accepts_all() {
        let exposition = b"foo 1.5\r\nbar{a=\"b\"} 2.5\r\n";
        let samples = parse_filtered(exposition, &[]);
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[0].name, "foo");
        assert_eq!(samples[0].value, 1.5);
        assert_eq!(samples[1].name, "bar");
        assert_eq!(samples[1].value, 2.5);
    }
}
