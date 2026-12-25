use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum RuleOp {
    Gt,
    Lt,
    Bitmask(u64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[allow(dead_code)]
pub enum Severity {
    Info,
    Warning,
    Critical,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertRule {
    pub id: String,
    pub name: String,
    pub metric_id: u16,
    pub op: RuleOp,
    pub threshold: f64,
    pub hysteresis: f64,
    pub for_s: f64,
    pub severity: Severity,
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RuleState {
    Idle,
    Pending { since_ts: f64 },
    Firing { since_ts: f64, fired_ts: f64, last_value: f64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlertTransition {
    Fired,
    Resolved,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertEvent {
    pub node_id: String,
    pub rule_id: String,
    pub rule_name: String,
    pub severity: Severity,
    pub metric_id: u16,
    pub value: f64,
    pub ts: f64,
    pub transition: AlertTransition,
}

#[derive(Debug, Clone)]
struct CompiledRule {
    id: String,
    name: String,
    metric_id: u16,
    op: RuleOp,
    threshold: f64,
    hysteresis: f64,
    for_s: f64,
    severity: Severity,
}

impl CompiledRule {
    #[inline]
    fn is_breached(&self, value: f64) -> bool {
        if !value.is_finite() {
            return false;
        }
        match self.op {
            RuleOp::Gt => value > self.threshold,
            RuleOp::Lt => value < self.threshold,
            RuleOp::Bitmask(mask) => ((value as u64) & mask) != 0,
        }
    }

    #[inline]
    fn is_recovered(&self, value: f64) -> bool {
        if !value.is_finite() {
            return false;
        }
        let hyst = self.hysteresis.max(0.0);
        match self.op {
            RuleOp::Gt => value <= self.threshold - hyst,
            RuleOp::Lt => value >= self.threshold + hyst,
            RuleOp::Bitmask(mask) => ((value as u64) & mask) == 0,
        }
    }
}

/// Compiled alert engine with O(1) array-indexed metric_id dispatch and per-node state vectors.
pub struct AlertEngine {
    rules: Vec<CompiledRule>,
    /// Direct O(1) dispatch table: `dispatch[metric_id as usize]` holds indices into `rules`.
    dispatch: Vec<Vec<usize>>,
    /// Per-node rule state, parallel to `rules`.
    node_states: HashMap<String, Vec<RuleState>>,
}

impl AlertEngine {
    pub fn compile(rules: &[AlertRule]) -> Self {
        let mut compiled = Vec::with_capacity(rules.len());
        let mut max_metric_id: usize = 0;
        for r in rules {
            if !r.enabled {
                continue;
            }
            max_metric_id = max_metric_id.max(r.metric_id as usize);
            compiled.push(CompiledRule {
                id: r.id.clone(),
                name: r.name.clone(),
                metric_id: r.metric_id,
                op: r.op,
                threshold: r.threshold,
                hysteresis: r.hysteresis,
                for_s: r.for_s.max(0.0),
                severity: r.severity,
            });
        }

        let mut dispatch = if compiled.is_empty() {
            Vec::new()
        } else {
            vec![Vec::new(); max_metric_id + 1]
        };
        for (idx, r) in compiled.iter().enumerate() {
            dispatch[r.metric_id as usize].push(idx);
        }

        Self {
            rules: compiled,
            dispatch,
            node_states: HashMap::new(),
        }
    }

    #[inline]
    pub fn rule_count(&self) -> usize {
        self.rules.len()
    }

    #[inline]
    pub fn node_count(&self) -> usize {
        self.node_states.len()
    }

    pub fn active_alert_count(&self) -> usize {
        self.node_states
            .values()
            .flat_map(|v| v.iter())
            .filter(|s| matches!(s, RuleState::Firing { .. }))
            .count()
    }

    #[allow(dead_code)]
    pub fn node_states(&self, node_id: &str) -> Option<&[RuleState]> {
        self.node_states.get(node_id).map(|v| v.as_slice())
    }

    /// Evaluate a metric slice for `node_id` at timestamp `ts`, appending any transitions to `out`.
    /// Steady-state path performs zero heap allocations when no alert fires or resolves.
    pub fn evaluate_into(
        &mut self,
        node_id: &str,
        ts: f64,
        metrics: &[(u16, f64)],
        out: &mut Vec<AlertEvent>,
    ) {
        if self.rules.is_empty() || metrics.is_empty() {
            return;
        }
        let rule_len = self.rules.len();
        let states = if let Some(s) = self.node_states.get_mut(node_id) {
            s
        } else {
            self.node_states
                .entry(node_id.to_owned())
                .or_insert_with(|| vec![RuleState::Idle; rule_len])
        };

        let dispatch_len = self.dispatch.len();
        for &(metric_id, value) in metrics {
            let mid = metric_id as usize;
            if mid >= dispatch_len {
                continue;
            }
            let rule_indices = &self.dispatch[mid];
            if rule_indices.is_empty() {
                continue;
            }
            for &rule_idx in rule_indices {
                let rule = &self.rules[rule_idx];
                let st = &mut states[rule_idx];
                match *st {
                    RuleState::Idle => {
                        if rule.is_breached(value) {
                            if rule.for_s <= 0.0 {
                                *st = RuleState::Firing {
                                    since_ts: ts,
                                    fired_ts: ts,
                                    last_value: value,
                                };
                                out.push(AlertEvent {
                                    node_id: node_id.to_owned(),
                                    rule_id: rule.id.clone(),
                                    rule_name: rule.name.clone(),
                                    severity: rule.severity,
                                    metric_id: rule.metric_id,
                                    value,
                                    ts,
                                    transition: AlertTransition::Fired,
                                });
                            } else {
                                *st = RuleState::Pending { since_ts: ts };
                            }
                        }
                    }
                    RuleState::Pending { since_ts } => {
                        if rule.is_breached(value) {
                            if ts - since_ts >= rule.for_s {
                                *st = RuleState::Firing {
                                    since_ts,
                                    fired_ts: ts,
                                    last_value: value,
                                };
                                out.push(AlertEvent {
                                    node_id: node_id.to_owned(),
                                    rule_id: rule.id.clone(),
                                    rule_name: rule.name.clone(),
                                    severity: rule.severity,
                                    metric_id: rule.metric_id,
                                    value,
                                    ts,
                                    transition: AlertTransition::Fired,
                                });
                            }
                        } else if rule.is_recovered(value) {
                            *st = RuleState::Idle;
                        }
                    }
                    RuleState::Firing {
                        since_ts,
                        fired_ts,
                        ..
                    } => {
                        if rule.is_recovered(value) {
                            *st = RuleState::Idle;
                            out.push(AlertEvent {
                                node_id: node_id.to_owned(),
                                rule_id: rule.id.clone(),
                                rule_name: rule.name.clone(),
                                severity: rule.severity,
                                metric_id: rule.metric_id,
                                value,
                                ts,
                                transition: AlertTransition::Resolved,
                            });
                        } else {
                            *st = RuleState::Firing {
                                since_ts,
                                fired_ts,
                                last_value: value,
                            };
                        }
                    }
                }
            }
        }
    }

    pub fn evaluate(&mut self, node_id: &str, ts: f64, metrics: &[(u16, f64)]) -> Vec<AlertEvent> {
        let mut out = Vec::new();
        self.evaluate_into(node_id, ts, metrics, &mut out);
        out
    }
}
