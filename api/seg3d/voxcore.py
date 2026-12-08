"""Voxel core: a compact sparse-octree file, fast neighbour lookups and a training-graph export.

Ideas taken from VoxelForge (andrewrgarcia/voxelforge, BSD-3): a voxel grid that carries data per voxel,
a sparse octree that stores occupancy as child bit masks, and the voxel grid as a graph for GNNs. Rebuilt
here in numpy so it needs no C++ build, no torch and no Eigen, and so it scales to millions of voxels
(VoxelForge's graph compares every voxel with every other one; this is a sorted-key lookup).

VXM file (voxels.vxm), version 1, little-endian:

    b"VXM1" | uint32 header length | header (UTF-8 JSON) | section bytes ...

The header holds every scalar field of voxels.json (voxel_size_ft, origin_ft, dims, n, classes, frame,
...) plus "depth", "order": "morton" and "sections": [{name, offset, size, raw, codec, layout}], offsets
counted from the first byte after the header. Sections, each zlib-deflated:

    octree  one byte per internal node, breadth first, bit b set = child b occupied, where
            b = (i & 1) | (j & 1) << 1 | (k & 1) << 2 at that level. The leaves, read in order, are
            the voxels in Morton (Z-order) order.
    rgb     layout "palette8" / "palette16": `palette` x 3 uint8 colours, then one index per voxel
            (uint8, or uint16 as two planes: low bytes, then high bytes); layout "rgb": n x 3 uint8
    cls     n uint8
    obj     n int16, stored as two planes (low bytes, then high bytes)

Voxels are written in Morton order, so the attribute arrays follow the octree's leaves. A surface model
costs about a bit or two per voxel for its coordinates instead of six bytes, and neighbouring voxels sit
next to each other in the attribute arrays, which is what the deflate stage needs.
"""
from __future__ import annotations

import base64
import io
import json
import struct
import zlib
from pathlib import Path
from typing import Any

import numpy as np

MAGIC = b"VXM1"
ARRAYS = ("ijk", "rgb", "cls", "obj")
_OFFSETS_26 = np.array([(a, b, c) for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)
                        if (a, b, c) != (0, 0, 0)], np.int64)


# ---------------------------------------------------------------------------------------------- payload


def arrays(vox: dict) -> dict[str, np.ndarray]:
    """The per-voxel arrays of a voxels.json dict (base64 strings or arrays) as numpy arrays."""
    n = int(vox["n"])

    def get(key: str, dtype: str, width: int) -> np.ndarray:
        v = vox[key]
        a = np.frombuffer(base64.b64decode(v), dtype) if isinstance(v, str) else np.asarray(v, dtype).ravel()
        return a.reshape(n, width) if width > 1 else a.reshape(n)

    return {"ijk": get("ijk", "<u2", 3), "rgb": get("rgb", "u1", 3), "cls": get("cls", "u1", 1),
            "obj": get("obj", "<i2", 1)}


def to_json_payload(meta: dict, a: dict[str, np.ndarray]) -> dict:
    """Inverse of arrays(): a voxels.json dict with base64 arrays."""
    b64 = lambda x: base64.b64encode(np.ascontiguousarray(x).tobytes()).decode("ascii")  # noqa: E731
    out = {k: v for k, v in meta.items() if k not in ARRAYS and k not in _VXM_KEYS}
    out.update(n=int(len(a["cls"])), ijk=b64(a["ijk"].astype("<u2")), rgb=b64(a["rgb"].astype("u1")),
               cls=b64(a["cls"].astype("u1")), obj=b64(a["obj"].astype("<i2")))
    return out


_VXM_KEYS = ("format", "version", "depth", "order", "sections")


def find_payload(folder: Path) -> Path | None:
    """The voxel model in a folder: voxels.json, else voxels.vxm."""
    for name in ("voxels.json", "voxels.vxm"):
        if (folder / name).is_file():
            return folder / name
    return None


def read_payload(path: Path) -> dict:
    """voxels.json or voxels.vxm -> the voxels.json dict (base64 arrays)."""
    if path.suffix == ".vxm":
        return to_json_payload(*decode(path.read_bytes()))
    return json.loads(path.read_text(encoding="utf-8"))


def write_payload(path: Path, vox: dict) -> None:
    """Write a voxels.json dict as JSON or VXM, by the file's suffix."""
    if path.suffix == ".vxm":
        path.write_bytes(encode(vox))
    else:
        path.write_text(json.dumps(vox, separators=(",", ":")), encoding="utf-8")


# ----------------------------------------------------------------------------------------------- morton


def _spread(v: np.ndarray) -> np.ndarray:
    """Insert two zero bits after each of the low 21 bits."""
    x = v.astype(np.uint64) & np.uint64(0x1FFFFF)
    x = (x | (x << np.uint64(32))) & np.uint64(0x1F00000000FFFF)
    x = (x | (x << np.uint64(16))) & np.uint64(0x1F0000FF0000FF)
    x = (x | (x << np.uint64(8))) & np.uint64(0x100F00F00F00F00F)
    x = (x | (x << np.uint64(4))) & np.uint64(0x10C30C30C30C30C3)
    x = (x | (x << np.uint64(2))) & np.uint64(0x1249249249249249)
    return x


def _compact(x: np.ndarray) -> np.ndarray:
    x = x & np.uint64(0x1249249249249249)
    x = (x | (x >> np.uint64(2))) & np.uint64(0x10C30C30C30C30C3)
    x = (x | (x >> np.uint64(4))) & np.uint64(0x100F00F00F00F00F)
    x = (x | (x >> np.uint64(8))) & np.uint64(0x1F0000FF0000FF)
    x = (x | (x >> np.uint64(16))) & np.uint64(0x1F00000000FFFF)
    x = (x | (x >> np.uint64(32))) & np.uint64(0x1FFFFF)
    return x


def morton(ijk: np.ndarray) -> np.ndarray:
    """(n, 3) integer coordinates -> uint64 Morton codes (i in the lowest bit of each triple)."""
    ijk = np.asarray(ijk)
    return _spread(ijk[:, 0]) | (_spread(ijk[:, 1]) << np.uint64(1)) | (_spread(ijk[:, 2]) << np.uint64(2))


def unmorton(code: np.ndarray) -> np.ndarray:
    code = np.asarray(code, np.uint64)
    return np.stack([_compact(code), _compact(code >> np.uint64(1)), _compact(code >> np.uint64(2))], 1).astype(np.int64)


def depth_for(dims) -> int:
    """Octree depth that covers the grid: the root cell is 2**depth voxels on a side."""
    return max(1, int(np.ceil(np.log2(max(int(max(dims)), 2)))))


# ----------------------------------------------------------------------------------------------- octree


def octree_masks(codes: np.ndarray, depth: int) -> np.ndarray:
    """Sorted, unique Morton codes -> child bit masks of every internal node, breadth first."""
    codes = np.asarray(codes, np.uint64)
    if not len(codes):
        return np.zeros(0, np.uint8)
    out = []
    for level in range(depth):  # level 0 = the root's children
        shift = np.uint64(3 * (depth - level - 1))
        child = np.unique(codes >> shift)  # occupied nodes one level below `level`, sorted
        parent = child >> np.uint64(3)
        bit = (np.uint8(1) << (child & np.uint64(7)).astype(np.uint8)).astype(np.uint8)
        starts = np.flatnonzero(np.r_[True, parent[1:] != parent[:-1]])
        out.append(np.bitwise_or.reduceat(bit, starts).astype(np.uint8))
    return np.concatenate(out) if out else np.zeros(0, np.uint8)


def octree_leaves(masks: np.ndarray, depth: int) -> np.ndarray:
    """Inverse of octree_masks: the (n, 3) voxel coordinates in Morton order."""
    masks = np.asarray(masks, np.uint8)
    i = j = k = np.zeros(1, np.int64)
    pos = 0
    bits = np.arange(8, dtype=np.uint8)
    for _ in range(depth):
        m = masks[pos:pos + len(i)]
        if len(m) != len(i):
            raise ValueError("truncated octree")
        pos += len(i)
        has = ((m[:, None] >> bits[None, :]) & 1).astype(bool)  # (nodes, 8), node-major then bit
        b = np.broadcast_to(bits.astype(np.int64), has.shape)[has]
        rep = has.sum(1)
        i = (np.repeat(i, rep) << 1) | (b & 1)
        j = (np.repeat(j, rep) << 1) | ((b >> 1) & 1)
        k = (np.repeat(k, rep) << 1) | ((b >> 2) & 1)
    if pos != len(masks):
        raise ValueError("octree has trailing bytes")
    return np.stack([i, j, k], 1)


# -------------------------------------------------------------------------------------------- vxm codec


def _planes(a: np.ndarray, width: int) -> bytes:
    return np.ascontiguousarray(a.reshape(-1, width).T).tobytes()


def _unplanes(b: bytes, dtype: str, n: int, width: int) -> np.ndarray:
    return np.frombuffer(b, np.uint8).reshape(width, n).T.copy().view(dtype).reshape(n, width // np.dtype(dtype).itemsize)


def _rgb_section(rgb: np.ndarray) -> tuple[bytes, dict]:
    """Colours as a palette plus one index per voxel when there are at most 65,536 distinct colours (models
    coloured per element, most scans after voxel averaging), else plain interleaved RGB."""
    key = (rgb[:, 0].astype(np.uint32) << 16) | (rgb[:, 1].astype(np.uint32) << 8) | rgb[:, 2]
    pal, inv = np.unique(key, return_inverse=True)
    if len(pal) > 65536:
        return rgb.tobytes(), {"layout": "rgb"}
    p = np.stack([(pal >> 16) & 255, (pal >> 8) & 255, pal & 255], 1).astype(np.uint8).tobytes()
    if len(pal) <= 256:
        return p + inv.astype(np.uint8).tobytes(), {"layout": "palette8", "palette": int(len(pal))}
    return p + _planes(inv.astype("<u2").view(np.uint8), 2), {"layout": "palette16", "palette": int(len(pal))}


def _rgb_decode(b: bytes, meta: dict, n: int) -> np.ndarray:
    if meta["layout"] == "rgb":
        return np.frombuffer(b, np.uint8).reshape(n, 3).copy()
    P = int(meta["palette"])
    pal = np.frombuffer(b[:3 * P], np.uint8).reshape(P, 3)
    if meta["layout"] == "palette8":
        idx = np.frombuffer(b[3 * P:], np.uint8)
    else:
        idx = _unplanes(b[3 * P:], "<u2", n, 2).reshape(n)
    return pal[idx]


def encode(vox: dict, level: int = 6) -> bytes:
    """voxels.json dict -> VXM bytes (voxels reordered to Morton order)."""
    a = arrays(vox)
    n = len(a["cls"])
    dims = [int(d) for d in vox["dims"]]
    depth = depth_for(dims)
    codes = morton(a["ijk"].astype(np.int64))
    order = np.argsort(codes, kind="stable")
    codes = codes[order]
    if n and np.any(codes[1:] == codes[:-1]):
        raise ValueError("duplicate voxel coordinates")
    rgb, rgb_meta = _rgb_section(a["rgb"][order].astype(np.uint8))
    raw = {
        "octree": (octree_masks(codes, depth).tobytes(), {"layout": "bytes"}),
        "rgb": (rgb, rgb_meta),
        "cls": (a["cls"][order].astype(np.uint8).tobytes(), {"layout": "bytes"}),
        "obj": (_planes(a["obj"][order].astype("<i2").view(np.uint8), 2), {"layout": "planar2"}),
    }
    body, sections, off = io.BytesIO(), [], 0
    for name, (data, meta) in raw.items():
        z = zlib.compress(data, level)
        sections.append({"name": name, "offset": off, "size": len(z), "raw": len(data), "codec": "deflate", **meta})
        body.write(z)
        off += len(z)
    header = {k: v for k, v in vox.items() if k not in ARRAYS}
    header.update(format="vxm", version=1, n=n, dims=dims, depth=depth, order="morton", sections=sections)
    hb = json.dumps(header, separators=(",", ":")).encode("utf-8")
    return MAGIC + struct.pack("<I", len(hb)) + hb + body.getvalue()


def decode(data: bytes) -> tuple[dict, dict[str, np.ndarray]]:
    """VXM bytes -> (header, arrays in Morton order)."""
    if data[:4] != MAGIC:
        raise ValueError("not a VXM voxel file")
    (hl,) = struct.unpack_from("<I", data, 4)
    header = json.loads(data[8:8 + hl].decode("utf-8"))
    base = 8 + hl
    meta = {s["name"]: s for s in header["sections"]}
    sec = {k: zlib.decompress(data[base + s["offset"]:base + s["offset"] + s["size"]]) for k, s in meta.items()}
    n = int(header["n"])
    ijk = octree_leaves(np.frombuffer(sec["octree"], np.uint8), int(header["depth"])) if n else np.zeros((0, 3), np.int64)
    if len(ijk) != n:
        raise ValueError(f"octree holds {len(ijk)} voxels, header says {n}")
    a = {"ijk": ijk.astype(np.uint16), "rgb": _rgb_decode(sec["rgb"], meta["rgb"], n),
         "cls": np.frombuffer(sec["cls"], np.uint8).copy(), "obj": _unplanes(sec["obj"], "<i2", n, 2).reshape(n)}
    return header, a


# ------------------------------------------------------------------------------------------ spatial index


class VoxelIndex:
    """Occupancy lookups on a sparse voxel set: which voxel (if any) sits at a cell, and its neighbours.

    Cells are keyed (k * Y + j) * X + i; the keys are sorted once and every lookup is a binary search,
    so a batch of m lookups costs O(m log n) with no dense grid in memory."""

    def __init__(self, ijk: np.ndarray, dims):
        self.ijk = np.asarray(ijk, np.int64).reshape(-1, 3)
        self.dims = np.array([int(d) for d in dims], np.int64)
        key = self._key(self.ijk)
        self.order = np.argsort(key, kind="stable")
        self.keys = key[self.order]

    def __len__(self) -> int:
        return len(self.ijk)

    def _key(self, ijk: np.ndarray) -> np.ndarray:
        X, Y, _ = self.dims
        return (ijk[:, 2] * Y + ijk[:, 1]) * X + ijk[:, 0]

    def lookup(self, cells: np.ndarray) -> np.ndarray:
        """(m, 3) cells -> voxel index into ijk, or -1 where the cell is empty or outside the grid."""
        cells = np.asarray(cells, np.int64).reshape(-1, 3)
        inside = np.all((cells >= 0) & (cells < self.dims), axis=1)
        out = np.full(len(cells), -1, np.int64)
        if not len(self.keys) or not inside.any():
            return out
        q = self._key(cells[inside])
        pos = np.minimum(np.searchsorted(self.keys, q), len(self.keys) - 1)
        hit = self.keys[pos] == q
        res = np.full(len(q), -1, np.int64)
        res[hit] = self.order[pos[hit]]
        out[inside] = res
        return out

    def occupied(self, cells: np.ndarray) -> np.ndarray:
        return self.lookup(cells) >= 0

    @staticmethod
    def offsets(connectivity: int) -> np.ndarray:
        """Neighbour offsets: 6 share a face, 18 a face or an edge, 26 also a corner."""
        if connectivity not in (6, 18, 26):
            raise ValueError("connectivity must be 6, 18 or 26")
        o = _OFFSETS_26
        return o[np.abs(o).sum(1) <= {6: 1, 18: 2, 26: 3}[connectivity]]

    def neighbours(self, idx: int, connectivity: int = 26) -> np.ndarray:
        """Indices of the occupied neighbours of voxel idx."""
        found = self.lookup(self.ijk[idx] + self.offsets(connectivity))
        return found[found >= 0]

    def edges(self, connectivity: int = 6, both_directions: bool = True) -> np.ndarray:
        """Edge index (2, E) of the voxel adjacency graph, PyTorch Geometric layout, rows sorted."""
        offs = self.offsets(connectivity)
        half = offs[[tuple(o) > (0, 0, 0) for o in offs[:, ::-1]]]  # one of each +/- pair
        src, dst = [], []
        idx = np.arange(len(self.ijk), dtype=np.int64)
        for o in half:
            nb = self.lookup(self.ijk + o)
            m = nb >= 0
            src.append(idx[m])
            dst.append(nb[m])
        s = np.concatenate(src) if src else np.zeros(0, np.int64)
        d = np.concatenate(dst) if dst else np.zeros(0, np.int64)
        if both_directions:
            s, d = np.concatenate([s, d]), np.concatenate([d, s])
        order = np.lexsort((d, s))
        return np.stack([s[order], d[order]])

    def in_box(self, lo, hi) -> np.ndarray:
        """Indices of voxels with lo <= ijk <= hi (inclusive, per axis)."""
        lo, hi = np.asarray(lo), np.asarray(hi)
        return np.flatnonzero(np.all((self.ijk >= lo) & (self.ijk <= hi), axis=1))

    def column_top(self) -> dict[tuple[int, int], int]:
        """Highest occupied k for each (i, j) column, e.g. for clearance and floor maps."""
        ij = self.ijk[:, 0] * self.dims[1] + self.ijk[:, 1]
        u, inv = np.unique(ij, return_inverse=True)
        top = np.full(len(u), -1, np.int64)
        np.maximum.at(top, inv, self.ijk[:, 2])
        return {(int(c // self.dims[1]), int(c % self.dims[1])): int(t) for c, t in zip(u, top)}


# ------------------------------------------------------------------------------------------------- LOD


def coarsen(a: dict[str, np.ndarray], levels: int = 1) -> dict[str, np.ndarray]:
    """Merge 2**levels-voxel cubes into one voxel (an octree level up): the most common class and object
    of the voxels inside, their mean colour."""
    if levels <= 0:
        return a
    cell = a["ijk"].astype(np.int64) >> levels
    X, Y = int(cell[:, 0].max()) + 1, int(cell[:, 1].max()) + 1
    key = (cell[:, 2] * Y + cell[:, 1]) * X + cell[:, 0]
    u, inv = np.unique(key, return_inverse=True)
    m = len(u)
    cnt = np.bincount(inv, minlength=m)
    rgb = np.stack([np.bincount(inv, a["rgb"][:, c].astype(np.float64), m) for c in range(3)], 1) / cnt[:, None]

    def mode(vals: np.ndarray) -> np.ndarray:
        v = vals.astype(np.int64)
        pair, pc = np.unique(inv * 65536 + (v + 32768), return_counts=True)
        g, val = pair // 65536, pair % 65536 - 32768
        best = np.lexsort((-pc, g))  # per group, highest count first
        first = np.r_[True, g[best][1:] != g[best][:-1]]
        out = np.zeros(m, np.int64)
        out[g[best][first]] = val[best][first]
        return out

    return {"ijk": np.stack([u % X, (u // X) % Y, u // (X * Y)], 1).astype(np.uint16),
            "rgb": np.clip(rgb.round(), 0, 255).astype(np.uint8),
            "cls": mode(a["cls"]).astype(np.uint8), "obj": mode(a["obj"]).astype(np.int16)}


# ------------------------------------------------------------------------------------------ graph export


def graph(vox: dict, connectivity: int = 6, levels: int = 0) -> dict[str, Any]:
    """The voxel model as a graph for GNN training (PyTorch Geometric layout, numpy arrays):

    pos         (n, 3) float32  voxel centres, metres, scene frame (Z up, floor at 0)
    x           (n, 4) float32  node features: r, g, b in 0..1 and height above the floor in metres
    y           (n,)   int64    class code (see `classes`)
    obj         (n,)   int64    scene-graph object index, -1 for none
    ijk         (n, 3) int32    grid cell
    edge_index  (2, E) int64    voxel adjacency, both directions, sorted by source

    levels > 0 merges 2**levels-voxel cubes first (fewer, larger nodes)."""
    a = coarsen(arrays(vox), levels)
    vs_m = float(vox["voxel_size_ft"]) * 0.3048 * (2 ** levels)
    origin_m = np.asarray(vox["origin_ft"], np.float64) * 0.3048
    ijk = a["ijk"].astype(np.int64)
    pos = (origin_m + (ijk + 0.5) * vs_m).astype(np.float32)
    dims = (ijk.max(0) + 1) if len(ijk) else np.ones(3, np.int64)
    idx = VoxelIndex(ijk, dims)
    x = np.concatenate([a["rgb"].astype(np.float32) / 255.0, pos[:, 2:3]], 1)
    return {"pos": pos, "x": x, "y": a["cls"].astype(np.int64), "obj": a["obj"].astype(np.int64),
            "ijk": ijk.astype(np.int32), "edge_index": idx.edges(connectivity),
            "voxel_size_m": np.float32(vs_m), "connectivity": np.int32(connectivity),
            "classes": np.array(sorted(vox["classes"], key=vox["classes"].get))}


def graph_npz(vox: dict, connectivity: int = 6, levels: int = 0) -> bytes:
    buf = io.BytesIO()
    np.savez_compressed(buf, **graph(vox, connectivity, levels))
    return buf.getvalue()
