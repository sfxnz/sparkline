"""Shared cluster-level node reservation coordinator for BenchManager and ServeManager.

Provides symmetric mutual exclusion and refcounted recovery tracking across benchmarks and recipe serves:
- Benchmarks cannot start on a node that has an active benchmark, a recovering benchmark, or a recipe
  that is currently ``starting`` or ``stopping`` (a recipe already ``serving`` can be benchmarked).
- Recipe serves cannot start on a node that has an active benchmark, a recovering benchmark, or an active
  serve (``starting``, ``serving``, or ``stopping``).
- During a multi-node serve stop, healthy nodes that have already stopped are released immediately so an
  unreachable peer does not lock them out.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from ..common.schema import Problem, Serve


@dataclass(frozen=True)
class BenchReservation:
    run_id: str
    bench_id: str


@dataclass(frozen=True)
class ServeReservation:
    serve_id: str
    name: str
    status: str
    serve: Serve | None = None


class ClusterWorkload:
    """In-memory cluster node coordinator shared by BenchManager and ServeManager."""

    def __init__(self) -> None:
        self._bench_active: dict[str, BenchReservation] = {}
        self._bench_recovering: dict[str, int] = {}  # node -> refcount of recovering runs
        self._serve_active: dict[str, ServeReservation] = {}

    # -- benchmark recovery (refcounted) -----------------------------------------------------------
    def begin_bench_recovery(self, nodes: Iterable[str]) -> None:
        for n in nodes:
            self._bench_recovering[n] = self._bench_recovering.get(n, 0) + 1

    def end_bench_recovery(self, nodes: Iterable[str]) -> None:
        for n in nodes:
            count = self._bench_recovering.get(n, 0)
            if count <= 1:
                self._bench_recovering.pop(n, None)
            else:
                self._bench_recovering[n] = count - 1

    def is_bench_recovering(self, node: str) -> bool:
        return self._bench_recovering.get(node, 0) > 0

    # -- benchmark reservations --------------------------------------------------------------------
    def reserve_bench(self, run_id: str, bench_id: str, nodes: Iterable[str]) -> None:
        res = BenchReservation(run_id=run_id, bench_id=bench_id)
        for n in nodes:
            self._bench_active[n] = res

    def release_bench(self, run_id: str, nodes: Iterable[str] | None = None) -> None:
        targets = list(self._bench_active) if nodes is None else list(nodes)
        for n in targets:
            res = self._bench_active.get(n)
            if res is not None and res.run_id == run_id:
                del self._bench_active[n]

    def bench_on(self, node: str) -> BenchReservation | None:
        return self._bench_active.get(node)

    # -- serve reservations ------------------------------------------------------------------------
    def set_serve(
        self, serve_id: str, name: str, status: str, nodes: Iterable[str], *, serve: Serve | None = None
    ) -> None:
        res = ServeReservation(serve_id=serve_id, name=name, status=status, serve=serve)
        for n in nodes:
            self._serve_active[n] = res

    def serving_on(self, node: str) -> Serve | None:
        reservation = self._serve_active.get(node)
        return reservation.serve if reservation and reservation.status == "serving" else None

    def release_serve_node(self, serve_id: str, node: str) -> None:
        """Release a single node from a serve reservation (e.g. once that node has stopped)."""
        res = self._serve_active.get(node)
        if res is not None and res.serve_id == serve_id:
            del self._serve_active[node]

    def release_serve(self, serve_id: str, nodes: Iterable[str] | None = None) -> None:
        targets = list(self._serve_active) if nodes is None else list(nodes)
        for n in targets:
            res = self._serve_active.get(n)
            if res is not None and res.serve_id == serve_id:
                del self._serve_active[n]

    # -- conflict checks ---------------------------------------------------------------------------
    def bench_conflict(self, node: str) -> Problem | None:
        """Why a benchmark cannot start on ``node`` right now, or None."""
        other = self._bench_active.get(node)
        if other is not None or self.is_bench_recovering(node):
            return Problem(
                message=f"A benchmark is already running on {node}",
                cause=f"Run {other.run_id} ({other.bench_id})" if other else "A run is being recovered",
                fix="Wait for it to finish, or cancel it",
            )
        serve = self._serve_active.get(node)
        if serve is not None and serve.status in ("starting", "stopping"):
            return Problem(
                message=f"A recipe is {serve.status} on {node}",
                cause=f"{serve.name} (serve {serve.serve_id}) is {serve.status} there",
                fix="Run the benchmark when it serves, or stop it on the Recipes page",
            )
        return None

    def serve_taken(self) -> dict[str, Problem]:
        """Map of node -> Problem for every node that cannot start a new serve right now."""
        out: dict[str, Problem] = {}
        for n, b in self._bench_active.items():
            out[n] = Problem(
                message=f"A benchmark is running on {n}",
                cause=f"Run {b.run_id} ({b.bench_id}) is in progress, and a start would compete with it",
                fix="Wait for it to finish, or cancel it on the Benchmarks page",
            )
        for n, count in self._bench_recovering.items():
            if count > 0 and n not in out:
                out[n] = Problem(
                    message=f"A benchmark is running on {n}",
                    cause="A benchmark run is being recovered after a console restart",
                    fix="Wait a few seconds for recovery to finish, then try again",
                )
        for n, s in self._serve_active.items():
            out[n] = Problem(
                message=f"{n} is already serving {s.name}",
                cause=f"A node serves one recipe at a time, and serve {s.serve_id} is {s.status} there",
                fix="Stop it on the Recipes page, then start this recipe",
            )
        return out
