from __future__ import annotations

import math
import tracemalloc

from sparkline.common.ring import SampleRing


def test_columnar_ring_basic_len_clear_oldest_latest() -> None:
    ring = SampleRing(seconds=60.0, max_rows=10)
    assert len(ring) == 0
    assert ring.oldest_ts() is None
    assert ring.latest() is None
    assert ring.rows() == []
    assert ring.since(0.0) == []
    assert ring.columns() == ([], {})

    a1 = ring.add(10.0, {"a": 1.0, "b": 2.0})
    a2 = ring.add(11.0, {"a": 3.0})
    a3 = ring.add(12.0, {"b": 4.0, "c": 5.0})

    assert len(ring) == 3
    assert ring.oldest_ts() == 10.0
    assert ring.latest() == (12.0, {"b": 4.0, "c": 5.0})
    assert ring.holds(a1) and ring.holds(a2) and ring.holds(a3)

    assert ring.rows() == [
        (10.0, {"a": 1.0, "b": 2.0}),
        (11.0, {"a": 3.0}),
        (12.0, {"b": 4.0, "c": 5.0}),
    ]
    assert ring.since(11.0) == [
        (11.0, {"a": 3.0}),
        (12.0, {"b": 4.0, "c": 5.0}),
    ]
    assert ring.columns() == (
        [10.0, 11.0, 12.0],
        {
            "a": [1.0, 3.0, None],
            "b": [2.0, None, 4.0],
            "c": [None, None, 5.0],
        },
    )

    ring.clear()
    assert len(ring) == 0
    assert ring.oldest_ts() is None
    assert ring.latest() is None
    assert ring.rows() == []
    assert ring.columns() == ([], {})
    assert not ring.holds(a3)


def test_columnar_ring_wraparound_and_stale_slot_clearing() -> None:
    ring = SampleRing(seconds=math.inf, max_rows=5)
    for i in range(13):
        sample: dict[str, float] = {"always": float(i)}
        if i % 2 == 0:
            sample["even"] = float(i * 10)
        if i < 5:
            sample["early_only"] = float(i)
        ring.add(float(i), sample)

    assert len(ring) == 5
    assert ring.oldest_ts() == 8.0
    assert ring.latest() == (12.0, {"always": 12.0, "even": 120.0})

    # Verify early_only was overwritten with NaN on wraparound (never leaks old values)
    rows = ring.rows()
    assert rows == [
        (8.0, {"always": 8.0, "even": 80.0}),
        (9.0, {"always": 9.0}),
        (10.0, {"always": 10.0, "even": 100.0}),
        (11.0, {"always": 11.0}),
        (12.0, {"always": 12.0, "even": 120.0}),
    ]

    ts, cols = ring.columns()
    assert ts == [8.0, 9.0, 10.0, 11.0, 12.0]
    assert cols == {
        "always": [8.0, 9.0, 10.0, 11.0, 12.0],
        "even": [80.0, None, 100.0, None, 120.0],
    }

    # Range query spanning the circular wrap boundary
    assert ring.rows(9.0, 11.0) == [
        (9.0, {"always": 9.0}),
        (10.0, {"always": 10.0, "even": 100.0}),
        (11.0, {"always": 11.0}),
    ]
    assert ring.columns(9.0, 11.0) == (
        [9.0, 10.0, 11.0],
        {"always": [9.0, 10.0, 11.0], "even": [None, 100.0, None]},
    )
    assert ring.since(10.0, keys=["even", "missing"]) == [
        (10.0, {"even": 100.0}),
        (11.0, {}),
        (12.0, {"even": 120.0}),
    ]
    assert ring.columns(10.0, 12.0, keys=["even", "missing"]) == (
        [10.0, 11.0, 12.0],
        {"even": [100.0, None, 120.0]},
    )


def test_columnar_ring_growth_past_initial_capacity_and_wrap() -> None:
    ring = SampleRing(seconds=1000.0, max_rows=200)
    for i in range(350):
        ring.add(float(i), {"x": float(i), "y": float(-i)})

    assert len(ring) == 200
    assert ring.oldest_ts() == 150.0
    ts, cols = ring.columns(200.0, 204.0)
    assert ts == [200.0, 201.0, 202.0, 203.0, 204.0]
    assert cols["x"] == [200.0, 201.0, 202.0, 203.0, 204.0]
    assert cols["y"] == [-200.0, -201.0, -202.0, -203.0, -204.0]
    assert ring.rows(200.0, 201.0) == [
        (200.0, {"x": 200.0, "y": -200.0}),
        (201.0, {"x": 201.0, "y": -201.0}),
    ]


def test_columnar_ring_seconds_expiration_and_duplicates() -> None:
    ring = SampleRing(seconds=5.0, max_rows=100)
    for ts in (1.0, 2.0, 2.0, 2.0, 4.0, 6.0):
        ring.add(ts, {"v": ts})

    assert len(ring) == 6
    assert [t for t, _ in ring.rows(2.0, 2.0)] == [2.0, 2.0, 2.0]
    assert ring.columns(2.0, 2.0) == ([2.0, 2.0, 2.0], {"v": [2.0, 2.0, 2.0]})

    # Advance past cutoff: ts < 10.0 - 5.0 (= 5.0) are dropped
    ring.add(10.0, {"v": 10.0})
    assert len(ring) == 2
    assert ring.oldest_ts() == 6.0
    assert [t for t, _ in ring.rows()] == [6.0, 10.0]

    # Jump far ahead: drops all previous rows
    ring.add(100.0, {"v": 100.0})
    assert len(ring) == 1
    assert ring.oldest_ts() == 100.0
    assert ring.columns() == ([100.0], {"v": [100.0]})


def test_columnar_ring_out_of_order_queries() -> None:
    ring = SampleRing(seconds=60.0, max_rows=10)
    ring.add(10.0, {"a": 1.0})
    ring.add(12.0, {"a": 2.0, "b": 20.0})
    ring.add(11.0, {"a": 3.0})
    assert ring._out_of_order is True

    assert ring.rows(11.0, 12.0) == [
        (12.0, {"a": 2.0, "b": 20.0}),
        (11.0, {"a": 3.0}),
    ]
    assert ring.columns(11.0, 12.0) == (
        [12.0, 11.0],
        {"a": [2.0, 3.0], "b": [20.0, None]},
    )
    assert ring.since(11.0, keys=["a"]) == [
        (12.0, {"a": 2.0}),
        (11.0, {"a": 3.0}),
    ]


def test_columnar_ring_float64_precision_for_large_counters() -> None:
    ring = SampleRing(seconds=60.0, max_rows=10)
    ts = 1_770_000_000.123456
    mem_used = float((128 * 1024**3) + 4096)  # > 1.37e11 bytes (beyond float32 precision)
    energy_j = 123_456_789_012.375

    ring.add(ts, {"mem.used": mem_used, "energy_j": energy_j})
    got_rows = ring.rows()
    assert got_rows[0][0] == ts
    assert got_rows[0][1]["mem.used"] == mem_used
    assert got_rows[0][1]["energy_j"] == energy_j

    got_ts, got_cols = ring.columns()
    assert got_ts == [ts]
    assert got_cols["mem.used"] == [mem_used]
    assert got_cols["energy_j"] == [energy_j]


def test_columnar_ring_prunes_dead_columns() -> None:
    ring = SampleRing(seconds=math.inf, max_rows=16)
    # Churn 600 ephemeral keys across 600 rows; only the newest 16 rows remain active.
    for i in range(600):
        ring.add(float(i), {"live": float(i), f"ephemeral_{i}": float(i)})

    assert len(ring) == 16
    # Dead columns from expired rows were pruned once count exceeded threshold (512).
    assert len(ring._cols) < 120
    assert "live" in ring._cols
    assert "ephemeral_599" in ring._cols
    assert "ephemeral_0" not in ring._cols


def test_columnar_ring_memory_footprint_900x131() -> None:
    keys = [f"metric.group_{i // 10}.field_{i}" for i in range(131)]
    sample = {k: float(i) for i, k in enumerate(keys)}

    tracemalloc.start()
    try:
        before, _ = tracemalloc.get_traced_memory()
        ring = SampleRing(seconds=900.0, max_rows=3600)
        for t in range(900):
            ring.add(1_700_000_000.0 + float(t), sample)
        after, _ = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    used_bytes = after - before
    assert len(ring) == 900
    assert used_bytes < 2.5 * 1024 * 1024, f"Expected < 2.5 MB, got {used_bytes / (1024 * 1024):.2f} MB"
