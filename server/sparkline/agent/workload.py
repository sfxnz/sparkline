"""Explicit node-level workload coordinator unifying Bench, Serve, tune, and update mutual exclusion.

Both ``BenchRunner`` and ``ServeRunner`` perform multi-second async preparation before committing a job or
container (bench: ``sweep`` + ``env`` + ``suite_hashes``; serve: Docker check + GitHub tarball fetch).
Without a shared reservation lock, two requests can pass each other's point-in-time checks and run
concurrently on unified memory.

The coordinator tracks explicit bench and serve phases under one ``asyncio.Lock``:
- Bench phase: ``idle`` | ``starting`` | ``running``
- Serve phase: ``idle`` | ``starting`` | ``serving`` | ``stopping`` | ``failed``

Rules:
- A benchmark may start only when bench is ``idle`` and serve is NOT ``starting`` or ``stopping`` (a recipe
  that is already ``serving`` can be benchmarked, e.g. with llm-inference or tool-eval).
- A serve may start only when bench is ``idle`` (neither ``starting`` nor ``running``) and serve is not
  already ``starting`` / ``serving`` / ``stopping``.
- Tune may run only when bench is ``idle``.
- Update may run only when bench is ``idle`` and serve is NOT ``starting`` or ``stopping``.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Literal

from ..common.schema import Problem

BenchPhase = Literal["idle", "starting", "running"]
ServePhase = Literal["idle", "starting", "serving", "stopping", "failed"]


@dataclass(frozen=True)
class BenchSlot:
    bench_id: str
    run_id: str
    status: str


@dataclass(frozen=True)
class ServeSlot:
    owner: str
    repo: str
    serve_id: str
    phase: str
    port: int | None = None
    nodes: int | None = None  # topology is unknown for a container rediscovered after an agent restart


class WorkloadCoordinator:
    """Single source of truth for mutual exclusion on one agent node."""

    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        self._lock = asyncio.Lock()
        self.bench_phase: BenchPhase = "idle"
        self.bench_slot: BenchSlot | None = None
        self.serve_phase: ServePhase = "idle"
        self.serve_slot: ServeSlot | None = None

    @property
    def lock(self) -> asyncio.Lock:
        return self._lock

    # -- problem builders ----------------------------------------------------------------------------
    def _bench_busy_problem(self, fix: str, *, already: bool = False) -> Problem:
        slot = self.bench_slot
        cause = f"{slot.bench_id} (run {slot.run_id}) is {slot.status}" if slot else "A benchmark is starting"
        verb = "already running" if already else "running"
        return Problem(message=f"A benchmark is {verb} on {self.node_id}", cause=cause, fix=fix)

    def _serve_transition_problem(self, *, for_bench: bool) -> Problem:
        slot = self.serve_slot
        verb = "stopping" if self.serve_phase == "stopping" else "starting"
        if for_bench:
            cause = f"{slot.repo} is at {slot.phase}" if slot else f"A recipe is {verb}"
            return Problem(
                message=f"A recipe is {verb} on {self.node_id}",
                cause=cause,
                fix="Run the benchmark when it serves, or stop it on the Recipes page",
            )
        cause = f"{slot.owner}/{slot.repo} is at: {slot.phase}" if slot else f"A recipe is {verb}"
        return Problem(
            message=f"A recipe is {verb} on {self.node_id}",
            cause=cause,
            fix="Update again when it serves, or stop it",
        )

    # -- bench reservations --------------------------------------------------------------------------
    async def reserve_bench_start(self, bench_id: str, run_id: str) -> Problem | None:
        """Atomically reserve the bench slot before slow start prep. Returns a 409 Problem if blocked."""
        async with self._lock:
            if self.serve_phase in ("starting", "stopping"):
                return self._serve_transition_problem(for_bench=True)
            if self.bench_phase != "idle":
                return self._bench_busy_problem("Wait for it to finish or cancel it", already=True)
            self.bench_phase = "starting"
            self.bench_slot = BenchSlot(bench_id=bench_id, run_id=run_id, status="starting")
            return None

    async def mark_bench_running(self, bench_id: str, run_id: str) -> None:
        async with self._lock:
            self.bench_phase = "running"
            self.bench_slot = BenchSlot(bench_id=bench_id, run_id=run_id, status="running")

    def mark_bench_idle(self, run_id: str | None = None) -> None:
        """Release the bench slot (sync: safe from finally/sync completion on the event loop)."""
        if run_id is None or self.bench_slot is None or self.bench_slot.run_id == run_id:
            self.bench_phase = "idle"
            self.bench_slot = None

    # -- serve reservations --------------------------------------------------------------------------
    async def reserve_serve_start(self, owner: str, repo: str, serve_id: str) -> Problem | None:
        """Atomically reserve the serve slot before Docker look + GitHub fetch.

        Returns a 409 Problem if a benchmark is starting/running, or if a serve is already active.
        """
        async with self._lock:
            if self.bench_phase != "idle":
                return self._bench_busy_problem("Start the recipe when it finishes, or cancel it")
            if self.serve_phase in ("starting", "serving", "stopping"):
                slot = self.serve_slot
                cause = (
                    f"{slot.owner}/{slot.repo} (serve {slot.serve_id}) is {self.serve_phase}"
                    if slot
                    else f"A serve is {self.serve_phase}"
                )
                return Problem(
                    message=f"{self.node_id} already serves a recipe",
                    cause=cause,
                    fix="Stop it on the Recipes page, then start this one",
                )
            self.serve_phase = "starting"
            self.serve_slot = ServeSlot(owner=owner, repo=repo, serve_id=serve_id, phase="Starting")
            return None

    def set_serve_state(
        self,
        phase: ServePhase,
        *,
        owner: str = "",
        repo: str = "",
        serve_id: str = "",
        step_phase: str = "",
        port: int | None = None,
        nodes: int | None = None,
    ) -> None:
        """Update tracked serve phase (sync: called on the event loop on every serve transition)."""
        self.serve_phase = phase
        if phase == "idle":
            self.serve_slot = None
        else:
            self.serve_slot = ServeSlot(
                owner=owner,
                repo=repo,
                serve_id=serve_id,
                phase=step_phase or phase.capitalize(),
                port=port,
                nodes=nodes,
            )

    def release_serve_reservation(self, serve_id: str) -> None:
        """Roll back a failed serve start reservation before a serve task was committed."""
        if (
            self.serve_phase == "starting"
            and self.serve_slot is not None
            and self.serve_slot.serve_id == serve_id
        ):
            self.serve_phase = "idle"
            self.serve_slot = None

    # -- tune / update checks ------------------------------------------------------------------------
    def check_tune(self) -> Problem | None:
        if self.bench_phase != "idle":
            return self._bench_busy_problem("Change the setting when it finishes, or cancel it")
        return None

    def check_update(self) -> Problem | None:
        if self.bench_phase != "idle":
            return self._bench_busy_problem("Update again when it finishes, or cancel it")
        if self.serve_phase in ("starting", "stopping"):
            return self._serve_transition_problem(for_bench=False)
        return None
