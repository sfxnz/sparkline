"""Cluster: owns node sources, the stale/offline watchdog, alert engine, events and browser fan-out."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import Callable

from pydantic import TypeAdapter

from ..common.schema import (
    AlertRule,
    ClusterState,
    ConsoleSettings,
    Event,
    NodeState,
    Onboarding,
    OnboardingPatch,
    Problem,
    Sample,
)
from ..common.version import PACKAGE_VERSION
from .alerts import DEFAULT_RULES, AlertEngine
from .hub import Hub
from .nodes import NodeSource
from .onboarding import OnboardingStore
from .store import Store

log = logging.getLogger("sparkline.console.cluster")
PING_S = 15.0
SESSION_CHECK_S = 60.0
VERSION = PACKAGE_VERSION

GPU0_DEFAULT_UPGRADES: dict[tuple[str, str | None], str] = {
    ("gpu_temp_high", "gpu0.temp_c"): "gpu*.temp_c",
    ("gpu_temp_critical", "gpu0.temp_c"): "gpu*.temp_c",
    ("gpu_throttle", "gpu0.throttle_mask"): "gpu*.throttle_mask",
    ("gpu_power_cap", "gpu0.throttle_mask"): "gpu*.throttle_mask",
}


RULES_KEY = "alert_rules"
# Each rule's metric as this console saved it. Older consoles read and write RULES_KEY only, so a rule whose
# stored metric still matches its entry here was last saved by a console that knows the gpu* defaults.
RULE_METRICS_KEY = "alert_rule_metrics"
_ROWS = TypeAdapter(list[object])
_METRICS = TypeAdapter(dict[str, object])


def _stored_metric(r: AlertRule) -> str | None:
    """The metric as RULES_KEY holds it. An older console reads a throttle rule's metric as one literal key,
    so the every-GPU glob is stored as GPU 0, the key it always watched."""
    return "gpu0.throttle_mask" if r.kind == "throttle" and r.metric == "gpu*.throttle_mask" else r.metric


def _saved_rule_metrics(store: Store, row: dict[str, object] | None) -> dict[str, str | None] | None:
    if row is None:
        return None
    metrics = {k: v for k, v in row.items() if v is None or isinstance(v, str)}
    if not_metrics := sorted(row.keys() - metrics.keys()):
        aside = store.kv_set_aside(RULE_METRICS_KEY)
        log.warning(
            "Ignoring the stored %r entries for %s: they are not metrics. Kept the row's text as %r",
            RULE_METRICS_KEY,
            ", ".join(not_metrics),
            aside,
        )
    return metrics


def _saved_settings(row: object) -> ConsoleSettings | None:
    return ConsoleSettings.model_validate(row) if row != {} else None


def load_rules(saved: list[object], metrics: dict[str, str | None] | None) -> list[AlertRule]:
    rules = []
    for raw in saved:
        r = AlertRule.model_validate(raw)
        if metrics is not None and r.id in metrics:
            meant = r.model_copy(update={"metric": metrics[r.id]})
            unchanged_since_saved_here = _stored_metric(meant) == r.metric
            rules.append(meant if unchanged_since_saved_here else r)
        elif upgrade := GPU0_DEFAULT_UPGRADES.get((r.id, r.metric)):
            rules.append(r.model_copy(update={"metric": upgrade}))
        else:
            rules.append(r)
    return rules


class Cluster:
    def __init__(
        self,
        store: Store,
        hub: Hub,
        default_settings: ConsoleSettings,
        demo: bool = False,
        notify: Callable[[Event], None] = lambda ev: None,
        onboarding: OnboardingStore | None = None,
        adopt: Callable[[list[Event]], None] = lambda left_open: None,
    ):
        self.store = store
        self.hub = hub
        self.demo = demo
        self.notify = notify
        self.onboarding = onboarding or OnboardingStore.open(store, [], time.time())
        self.adopt = adopt
        saved: ConsoleSettings | None = store.kv_read("settings", _saved_settings)
        self.settings = saved or default_settings
        metrics = _saved_rule_metrics(store, store.kv_read(RULE_METRICS_KEY, _METRICS.validate_python))
        rules = store.kv_read(RULES_KEY, lambda rows: load_rules(_ROWS.validate_python(rows), metrics))
        self.rules_reset = rules is None and store.kv_has(RULES_KEY)
        self.alerts = AlertEngine(
            DEFAULT_RULES if rules is None else rules, self.add_event, self.resolve_event
        )
        self.sources: dict[str, NodeSource] = {}
        self._tasks: list[asyncio.Task] = []

    def add_source(self, src: NodeSource) -> None:
        src.state.first_seen = self.onboarding.first_seen.get(src.node_id)
        self.sources[src.node_id] = src

    # -- lifecycle ----------------------------------------------------------------------------------
    async def start(self) -> None:
        left_open = self.store.open_alerts()
        self.adopt(left_open)
        self.alerts.adopt(left_open, self.sources.keys(), time.time())
        self.store.prune()
        self._tasks = [asyncio.create_task(s.run(), name=f"node:{s.node_id}") for s in self.sources.values()]
        self._tasks += [asyncio.create_task(self._watchdog()), asyncio.create_task(self._housekeeping())]

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t
        await self.hub.close()

    # -- state --------------------------------------------------------------------------------------
    def cluster_state(self) -> ClusterState:
        return ClusterState(
            nodes=[s.state for s in self.sources.values()],
            settings=self.settings,
            onboarding=self.onboarding.row,
            demo=self.demo,
            version=VERSION,
            server_time=time.time(),
        )

    def latest_samples(self) -> list[Sample]:
        """Each node's newest sample, carrying its last process list (procs come every few ticks), so a
        browser that just connected shows processes and current values at once, even for an offline node."""
        return [s for src in self.sources.values() if (s := src.latest_sample()) is not None]

    def update_settings(self, s: ConsoleSettings) -> None:
        self.store.kv_set("settings", s.model_dump())
        self.settings = s
        self.hub.broadcast({"type": "settings", "settings": s.model_dump(mode="json")})

    def update_onboarding(self, patch: OnboardingPatch) -> Onboarding:
        row = self.onboarding.patch(patch, time.time())
        self.hub.broadcast({"type": "onboarding", "onboarding": row.model_dump(mode="json")})
        return row

    def update_rules(self, rules: list[AlertRule]) -> None:
        self.store.kv_set_atomically(
            {
                RULE_METRICS_KEY: {r.id: r.metric for r in rules},
                RULES_KEY: [{**r.model_dump(), "metric": _stored_metric(r)} for r in rules],
            }
        )
        self.rules_reset = False
        self.alerts.set_rules(rules, time.time())

    # -- events -------------------------------------------------------------------------------------
    def add_event(self, ev: Event) -> Event:
        ev = self.store.add_event(ev)
        self.hub.broadcast({"type": "event", "event": ev.model_dump(mode="json")})
        self.notify(ev)
        return ev

    def resolve_event(self, ev: Event, ts: float) -> None:
        updated = self.store.update_event(ev.id, resolved_ts=ts)
        if updated:
            self.hub.broadcast({"type": "event", "event": updated.model_dump(mode="json")})

    def ack_event(self, event_id: int) -> Event | None:
        ev = self.store.update_event(event_id, acked=1)
        if ev:
            self.hub.broadcast({"type": "event", "event": ev.model_dump(mode="json")})
        return ev

    # -- Listener (called by node sources) ----------------------------------------------------------
    def on_hello(self, src: NodeSource) -> None:
        self.hub.broadcast({"type": "node_status", "node": src.state.model_dump(mode="json")})

    def on_sample(self, src: NodeSource, s: Sample) -> None:
        has_text = self.hub.has_text_clients()
        has_bin = self.hub.has_binary_clients()
        if has_text or has_bin:
            sample_json = s.model_dump_json()
            if has_text:
                self.hub.broadcast_text(
                    f'{{"type":"sample","node_id":{json.dumps(src.node_id)},"sample":{sample_json}}}',
                    droppable=True,
                    text_only=True,
                )
            if has_bin:
                self.hub.enqueue_sample(
                    src.node_id,
                    s.ts,
                    s.seq,
                    s.interval_ms,
                    src.latest_flat(),
                    sample_json.encode("utf-8"),
                )
        try:
            self.alerts.evaluate_sample(
                src.node_id, s, src.state.info, flat=src.latest_flat(), now_mono=src.last_sample_mono
            )
        except Exception:
            log.exception("alert evaluation failed for %s", src.node_id)

    def on_status(self, src: NodeSource, old: NodeState) -> None:
        new = src.state
        if new.status == "online" and new.first_seen is None:
            # Only a sample turns a node online, so this is its first one here. Stamped before the broadcast:
            # the message that says online is the one that says the node is no longer new.
            new.first_seen = time.time()
            self.onboarding.node_seen(src.node_id, new.first_seen)
        self.hub.broadcast({"type": "node_status", "node": new.model_dump(mode="json")})
        if new.status == old.status:
            return
        try:  # outages are recorded by the node_offline alert (one alert + one recovery), not separate events
            self._evaluate_status(src, time.time(), time.monotonic())
        except Exception:
            log.exception("status handling failed for %s", src.node_id)

    def _evaluate_status(self, src: NodeSource, now: float, now_mono: float | None = None) -> None:
        """node_offline for a node that has answered this console at least once. One that never has is not
        connected yet, which is not an outage: no alert, no event, no notification."""
        if src.state.first_seen is not None:
            self.alerts.evaluate_status(
                src.node_id, src.state.status, src.state.error, now, now_mono=now_mono
            )

    # -- background loops ---------------------------------------------------------------------------
    async def _watchdog(self) -> None:
        last_ping = last_session_check = time.monotonic()
        while True:
            await asyncio.sleep(1.0)
            now = time.time()
            mono = time.monotonic()
            for src in list(self.sources.values()):
                try:
                    self._check(src, now, mono)
                except Exception:
                    log.exception("watchdog failed for %s", src.node_id)
            if mono - last_ping >= PING_S:
                last_ping = mono
                self.hub.broadcast({"type": "ping", "ts": now}, droppable=True)
            if mono - last_session_check >= SESSION_CHECK_S:  # expired sign-ins stop streaming
                last_session_check = mono
                for c in list(self.hub.clients):
                    if c.session and not self.store.session_valid(c.session):
                        c.kick()

    def _check(self, src: NodeSource, now: float, now_mono: float | None = None) -> None:
        st = src.state
        if src.connected_at is not None:
            # never flag a gap the agent's own interval explains (interval_ms may be up to 5000)
            floor = 2 * (st.info.sample_interval_ms if st.info else 1000) / 1000 + 1
            if now_mono is not None and src.connected_mono is not None:
                age = now_mono - max(src.connected_mono, src.last_sample_mono or 0.0)
            else:
                age = now - max(src.connected_at, st.last_sample_ts or 0.0)
            if age > max(self.settings.offline_after_s, floor):
                src.force_reconnect(
                    "offline",
                    Problem(
                        message=f"No data from {src.node_id}",
                        cause=f"Connected, but the agent sent no samples for {age:.0f} s",
                        fix=(
                            f"Check `journalctl -u sparkline-agent` on {src.node_id}; the console reconnects "
                            "automatically"
                        ),
                    ),
                )
            elif age > max(self.settings.stale_after_s, floor) and st.status == "online":
                src.set_status("stale", None, None)
        if src.state.status != "online" or self.alerts.has_offline_state(src.node_id):
            self._evaluate_status(src, now, now_mono)

    async def _housekeeping(self) -> None:
        while True:
            await asyncio.sleep(3600)
            try:
                self.store.prune()
            except Exception:
                log.exception("prune failed")
