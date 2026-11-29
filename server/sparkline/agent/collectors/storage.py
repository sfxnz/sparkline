"""Storage: /proc/diskstats (whole devices) and filesystem capacity via statvfs."""

from __future__ import annotations

import re
import time

from ...common.metrics import mount_key
from ...common.schema import DiskInfo, DiskSample, FsSample, Unsupported
from ..sources import RootFs, Sources
from . import SLOW_EVERY_S, Caps, PeriodicCache, counter_delta

WHOLE_DISK = re.compile(r"^(nvme\d+n\d+|sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+)$")
# An eMMC's boot partitions are block devices of their own, but they are part of the mmcblkN disk.
EMMC_BOOT = re.compile(r"^mmcblk\d+boot\d+$")
REAL_FS = {"ext4", "xfs", "btrfs", "f2fs", "zfs"}
MOUNT_REFRESH_S = 60.0


def parse_diskstats(text: str) -> dict[str, tuple[int, int, int, int, int]]:
    """-> {dev: (reads, sectors_read, writes, sectors_written, io_ticks_ms)} for whole disks only."""
    out = {}
    for line in text.splitlines():
        f = line.split()
        if len(f) < 14 or not WHOLE_DISK.match(f[2]):
            continue
        out[f[2]] = (int(f[3]), int(f[5]), int(f[7]), int(f[9]), int(f[12]))
    return out


def disk_rates(
    prev: tuple[int, ...] | None, cur: tuple[int, ...], elapsed: float
) -> tuple[float, float, float, float, float]:
    """-> (read_bps, write_bps, read_iops, write_iops, busy_pct). Sectors are always 512 B in diskstats."""
    if prev is None or elapsed <= 0:
        return 0.0, 0.0, 0.0, 0.0, 0.0
    d = [counter_delta(p, c) for p, c in zip(prev, cur, strict=True)]
    return (
        d[1] * 512 / elapsed,
        d[3] * 512 / elapsed,
        d[0] / elapsed,
        d[2] / elapsed,
        min(100.0, d[4] / (elapsed * 1000) * 100),
    )


def _unescape(s: str) -> str:
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), s)


def parse_mounts(text: str) -> list[tuple[str, str]]:
    """-> [(device, mount)] for real local filesystems; skips /boot*, /snap*, and bind duplicates
    (the shortest mount path per device wins)."""
    best: dict[str, str] = {}
    for line in text.splitlines():
        f = line.split()
        if len(f) < 3 or f[2] not in REAL_FS:
            continue
        dev, mnt = _unescape(f[0]), _unescape(f[1])
        if mnt.startswith(("/boot", "/snap")):
            continue
        if dev not in best or len(mnt) < len(best[dev]):
            best[dev] = mnt
    return sorted(((d, m) for d, m in best.items()), key=lambda x: x[1])


def no_disks(fs: RootFs, diskstats: str) -> Unsupported:
    unread = [
        name
        for name in (line.split()[2] for line in diskstats.splitlines() if len(line.split()) > 2)
        if not EMMC_BOOT.match(name)
        and fs.exists(f"/sys/block/{name}")
        and "/devices/virtual/" not in fs.realpath(f"/sys/block/{name}")
    ]
    if unread:
        return Unsupported(
            metric="disk",
            reason=f"Disk I/O is not collected yet for {', '.join(unread)} "
            "(Sparkline reads NVMe, SATA/SAS and virtio disks)",
            kind="agent",
        )
    return Unsupported(metric="disk", reason="No physical disks exposed in /proc/diskstats")


class StorageCollector:
    name = "storage"

    def __init__(self, src: Sources) -> None:
        self.fs = src.fs
        self._statvfs = src.statvfs
        diskstats = self.fs.read("/proc/diskstats")
        self.disks = sorted(parse_diskstats(diskstats))
        self._no_disks = None if self.disks else no_disks(self.fs, diskstats)
        self._prev: dict[str, tuple] = {}
        self._prev_t: float | None = None
        self._mounts: list[tuple[str, str]] = []
        self._mounts_t = 0.0
        self._fs_cache: PeriodicCache[list[FsSample]] = PeriodicCache(SLOW_EVERY_S)
        self._refresh_mounts()

    def _refresh_mounts(self) -> None:
        mounts = parse_mounts(self.fs.read("/proc/self/mounts"))
        if mounts != self._mounts:
            self._mounts = mounts
            self._fs_cache.invalidate()
        self._mounts_t = time.monotonic()

    def info(self) -> list[DiskInfo]:
        out = []
        for d in self.disks:
            size = self.fs.read_once(f"/sys/block/{d}/size")
            mounts = [
                m
                for dev, m in self._mounts
                if dev.startswith("/dev/") and (dev[5:] == d or self.fs.exists(f"/sys/block/{d}/{dev[5:]}"))
            ]
            out.append(
                DiskInfo(
                    name=d,
                    model=self.fs.read_once(f"/sys/block/{d}/device/model"),
                    size_bytes=int(size) * 512 if size else None,
                    mounts=mounts,
                )
            )
        return out

    def caps(self) -> Caps:
        fields = ("read_bps", "write_bps", "read_iops", "write_iops", "busy_pct")
        if self._no_disks:
            return {"disk": self._no_disks, "fs": None}
        return {**dict.fromkeys(f"disk.{d}.{f}" for d in self.disks for f in fields), "fs": None}

    def collect(self) -> dict:
        now = time.monotonic()
        if now - self._mounts_t > MOUNT_REFRESH_S:
            self._refresh_mounts()
        cur = parse_diskstats(self.fs.read("/proc/diskstats"))
        elapsed = now - self._prev_t if self._prev_t is not None else 0.0
        self._prev_t = now
        disks = []
        for d in self.disks:
            if d not in cur:
                continue
            r = disk_rates(self._prev.get(d), cur[d], elapsed)
            disks.append(
                DiskSample(
                    name=d, read_bps=r[0], write_bps=r[1], read_iops=r[2], write_iops=r[3], busy_pct=r[4]
                )
            )
        self._prev = cur
        fs = self._fs_cache.get(now, self._read_fs) or []
        return {"disk": disks, "fs": fs}

    def _read_fs(self) -> list[FsSample]:
        fs = []
        for dev, mnt in self._mounts:
            try:
                st = self._statvfs(mnt)
            except OSError:
                continue
            total = st.f_blocks * st.f_frsize
            fs.append(
                FsSample(
                    mount=mnt,
                    key=mount_key(mnt),
                    device=dev,
                    total=total,
                    used=(st.f_blocks - st.f_bfree) * st.f_frsize,
                    free=st.f_bavail * st.f_frsize,
                )
            )
        return fs
