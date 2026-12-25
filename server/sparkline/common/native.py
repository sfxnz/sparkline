"""Optional native Rust data-plane FFI bridge (libsparkline_core.so).

Lazily discovers and loads ``libsparkline_core.so`` via ``ctypes.CDLL``, releasing the GIL
during every native call. When the shared library is absent or fails to load, every helper
returns ``None`` (and ``is_available()`` returns ``False``) so Python-only environments
continue working without error.
"""

from __future__ import annotations

import ctypes
import json
import logging
import math
import os
import struct
import sys
import threading
from array import array
from collections.abc import Mapping
from pathlib import Path

from .metrics import BITMASK_KEYS_SUFFIX, COUNTER_KEYS_SUFFIX, SUM_KEYS_SUFFIX

log = logging.getLogger(__name__)

_AGG_AVG = 0
_AGG_LAST = 1
_AGG_OR = 2
_AGG_SUM = 3
_AGG_CODE_CACHE: dict[str, int] = {}
_AGG_CACHE_MAX = 16384


def _agg_code(key: str) -> int:
    code = _AGG_CODE_CACHE.get(key)
    if code is not None:
        return code
    if key.endswith(COUNTER_KEYS_SUFFIX):
        code = _AGG_LAST
    elif key.endswith(BITMASK_KEYS_SUFFIX):
        code = _AGG_OR
    elif key.endswith(SUM_KEYS_SUFFIX):
        code = _AGG_SUM
    else:
        code = _AGG_AVG
    if len(_AGG_CODE_CACHE) < _AGG_CACHE_MAX:
        _AGG_CODE_CACHE[key] = code
    return code


_REPO_ROOT = Path(__file__).resolve().parents[3]
_LIB_NAME = "libsparkline_core.so"

_lock = threading.Lock()
_loaded = False
_lib: ctypes.CDLL | None = None


def _candidate_paths() -> list[Path]:
    paths: list[Path] = []
    env_path = os.environ.get("SPARKLINE_NATIVE_LIB")
    if env_path:
        paths.append(Path(env_path))
    target_dir = _REPO_ROOT / "native" / "sparkline-core" / "target"
    paths.append(target_dir / "release" / _LIB_NAME)
    paths.append(target_dir / "debug" / _LIB_NAME)
    return paths


def _configure_symbols(lib: ctypes.CDLL) -> ctypes.CDLL:
    lib.sparkline_query_history_json.argtypes = [
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.c_int32,
        ctypes.c_double,
        ctypes.c_double,
        ctypes.c_int32,
        ctypes.c_char_p,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_size_t),
    ]
    lib.sparkline_query_history_json.restype = ctypes.c_int32

    lib.sparkline_query_history_with_tail_json.argtypes = [
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.c_int32,
        ctypes.c_double,
        ctypes.c_double,
        ctypes.c_int32,
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.c_size_t,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_size_t),
    ]
    lib.sparkline_query_history_with_tail_json.restype = ctypes.c_int32

    lib.sparkline_prom_extract_json.argtypes = [
        ctypes.c_char_p,
        ctypes.c_size_t,
        ctypes.c_char_p,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_size_t),
    ]
    lib.sparkline_prom_extract_json.restype = ctypes.c_int32

    lib.sparkline_free_buf.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
    lib.sparkline_free_buf.restype = None
    return lib


def _get_lib() -> ctypes.CDLL | None:
    global _loaded, _lib
    if _loaded:
        return _lib
    with _lock:
        if _loaded:
            return _lib
        for path in _candidate_paths():
            if not path.is_file():
                continue
            try:
                _lib = _configure_symbols(ctypes.CDLL(str(path)))
                log.debug("loaded native sparkline core from %s", path)
                break
            except (OSError, AttributeError) as exc:
                log.warning("failed to load native sparkline core from %s: %s", path, exc)
                _lib = None
        _loaded = True
        return _lib


def _reset_for_tests() -> None:
    """Clear the cached library handle so tests can exercise fallback or alternate paths."""
    global _loaded, _lib
    with _lock:
        _loaded = False
        _lib = None


def is_available() -> bool:
    """Return True if libsparkline_core.so is loaded and ready."""
    return _get_lib() is not None


def query_history_json(
    db_path: str,
    node_id: str,
    res: int,
    t0: float,
    t1: float,
    points: int,
    keys: list[str] | None,
) -> str | None:
    """Query columnar SQLite history via Rust and return UTF-8 HistoryResponse JSON."""
    lib = _get_lib()
    if lib is None:
        return None
    db_bytes = db_path.encode("utf-8")
    node_bytes = node_id.encode("utf-8")
    keys_bytes = json.dumps(keys, separators=(",", ":")).encode("utf-8") if keys is not None else None
    out_ptr = ctypes.c_void_p()
    out_len = ctypes.c_size_t(0)
    try:
        rc = lib.sparkline_query_history_json(
            db_bytes,
            node_bytes,
            int(res),
            float(t0),
            float(t1),
            int(points),
            keys_bytes,
            ctypes.byref(out_ptr),
            ctypes.byref(out_len),
        )
        if rc != 0 or not out_ptr.value:
            return None
        return ctypes.string_at(out_ptr.value, out_len.value).decode("utf-8")
    finally:
        if out_ptr.value:
            lib.sparkline_free_buf(out_ptr, out_len)


def pack_ring_tail(
    ring_oldest: float,
    interval: float,
    r_ts: list[float],
    r_cols: Mapping[str, list[float | None]],
) -> bytes:
    """Pack a live ring tail slice into a compact little-endian binary buffer for Rust."""
    n_ts = len(r_ts)
    ts_arr = array("d", r_ts)
    if sys.byteorder != "little":
        ts_arr.byteswap()
    parts: list[bytes] = [
        struct.pack("<ddI", float(ring_oldest), float(interval), n_ts),
        ts_arr.tobytes(),
        struct.pack("<I", len(r_cols)),
    ]
    nan = math.nan
    for k, vals in r_cols.items():
        if len(vals) != n_ts:
            raise ValueError(f"ring column {k!r} length {len(vals)} != n_ts {n_ts}")
        k_bytes = k.encode("utf-8")
        parts.append(struct.pack("<H", len(k_bytes)))
        parts.append(k_bytes)
        parts.append(struct.pack("<B", _agg_code(k)))
        v_arr = array("d", (nan if v is None else v for v in vals))
        if sys.byteorder != "little":
            v_arr.byteswap()
        parts.append(v_arr.tobytes())
    return b"".join(parts)


def query_history_with_tail_json(
    db_path: str,
    node_id: str,
    res: int,
    t0: float,
    t1: float,
    points: int,
    keys: list[str] | None,
    tail_bytes: bytes | None,
) -> str | None:
    """Query columnar SQLite history merged with an optional binary ring tail via Rust."""
    lib = _get_lib()
    if lib is None:
        return None
    db_bytes = db_path.encode("utf-8")
    node_bytes = node_id.encode("utf-8")
    keys_bytes = json.dumps(keys, separators=(",", ":")).encode("utf-8") if keys is not None else None
    tail_len = len(tail_bytes) if tail_bytes else 0
    out_ptr = ctypes.c_void_p()
    out_len = ctypes.c_size_t(0)
    try:
        rc = lib.sparkline_query_history_with_tail_json(
            db_bytes,
            node_bytes,
            int(res),
            float(t0),
            float(t1),
            int(points),
            keys_bytes,
            tail_bytes if tail_len else None,
            tail_len,
            ctypes.byref(out_ptr),
            ctypes.byref(out_len),
        )
        if rc != 0 or not out_ptr.value:
            return None
        return ctypes.string_at(out_ptr.value, out_len.value).decode("utf-8")
    finally:
        if out_ptr.value:
            lib.sparkline_free_buf(out_ptr, out_len)


def _prom_extract_raw(text: str | bytes, prefixes: list[str]) -> str | None:
    lib = _get_lib()
    if lib is None:
        return None
    raw = text.encode("utf-8") if isinstance(text, str) else bytes(text)
    prefixes_bytes = json.dumps(prefixes, separators=(",", ":")).encode("utf-8")
    out_ptr = ctypes.c_void_p()
    out_len = ctypes.c_size_t(0)
    try:
        rc = lib.sparkline_prom_extract_json(
            raw,
            len(raw),
            prefixes_bytes,
            ctypes.byref(out_ptr),
            ctypes.byref(out_len),
        )
        if rc != 0 or not out_ptr.value:
            return None
        return ctypes.string_at(out_ptr.value, out_len.value).decode("utf-8")
    finally:
        if out_ptr.value:
            lib.sparkline_free_buf(out_ptr, out_len)


def prom_extract(text: str | bytes, prefixes: list[str]) -> list[tuple[str, dict[str, str], float]] | None:
    """Filter and parse Prometheus exposition lines matching any prefix via Rust."""
    payload = _prom_extract_raw(text, prefixes)
    if payload is None:
        return None
    parsed = json.loads(payload)
    return [(str(item[0]), {str(k): str(v) for k, v in item[1].items()}, float(item[2])) for item in parsed]


def prom_extract_pairs(
    text: str | bytes, prefixes: list[str]
) -> list[tuple[str, tuple[tuple[str, str], ...], float]] | None:
    """Filter and parse Prometheus exposition lines preserving duplicate label pairs."""
    payload = _prom_extract_raw(text, prefixes)
    if payload is None:
        return None
    parsed = json.loads(payload, object_pairs_hook=list)
    return [(str(item[0]), tuple((str(k), str(v)) for k, v in item[1]), float(item[2])) for item in parsed]
