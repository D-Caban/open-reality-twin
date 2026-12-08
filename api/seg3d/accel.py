"""Optional GPU acceleration on NVIDIA CUDA-X (CuPy and cupyx.scipy), with the CPU as the fallback.

The engine's heavy array work is 3-D image processing on voxel and floor grids (morphology, connected components,
distance transforms) and sorting / searching voxel keys. CuPy runs the same SciPy / NumPy calls on an NVIDIA GPU,
so this module dispatches them:

    from seg3d.accel import ndimage        # instead of: from scipy import ndimage
    lab, n = ndimage.label(grid, structure=s)

Each call runs on the GPU when one is usable and the array is big enough to be worth the copy (VOXELMIND_GPU_MIN
elements, default 2 million), else on SciPy. Any GPU error (out of memory, a missing CUDA library) falls back to
SciPy for that call and is reported once in info()["last_error"]. Results are always NumPy arrays.

VOXELMIND_GPU: auto (default; use the GPU when CuPy finds one), off (CPU only).

Nothing here is needed on a machine without an NVIDIA GPU. To use one: install the NVIDIA driver, then CuPy for its
CUDA version into the engine's Python (pip install cupy-cuda12x), and check with `python -m seg3d.accel`.
"""
from __future__ import annotations

import functools
import os
import shutil
import subprocess
import sys
import threading
import time
from typing import Any

import numpy as np

_lock = threading.Lock()
_state: dict[str, Any] = {"last_error": None, "gpu_calls": 0, "cpu_calls": 0}


def _min_elems() -> int:
    try:
        return int(float(os.environ.get("VOXELMIND_GPU_MIN", "2e6")))
    except ValueError:
        return 2_000_000


@functools.lru_cache(maxsize=1)
def _nvidia_smi() -> dict[str, Any] | None:
    """The NVIDIA GPU the driver reports, whether or not CuPy is installed (so the app can say one is there)."""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return None
    try:
        kw: dict[str, Any] = {"capture_output": True, "text": True, "timeout": 4}
        if sys.platform == "win32":  # no console window from the desktop app
            kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        out = subprocess.run([exe, "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"], **kw)
        line = out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else ""
        if not line:
            return None
        name, mem, driver = [x.strip() for x in line.split(",")[:3]]
        return {"name": name, "memory_gb": round(float(mem) / 1024, 1), "driver": driver}
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None


@functools.lru_cache(maxsize=1)
def _cupy() -> tuple[Any, Any, str | None]:
    """(cupy, cupyx.scipy.ndimage, why not) once per process."""
    if os.environ.get("VOXELMIND_GPU", "auto").strip().lower() in ("0", "off", "no", "false", "cpu"):
        return None, None, "turned off (VOXELMIND_GPU=off)"
    try:
        import cupy as cp
        import cupyx.scipy.ndimage as cndi
    except Exception as exc:  # noqa: BLE001 - ImportError, or a CUDA library missing at import
        return None, None, f"CuPy not installed ({type(exc).__name__})"
    try:
        if cp.cuda.runtime.getDeviceCount() < 1:
            return None, None, "CuPy found no CUDA device"
        cp.asarray([1.0]).sum().get()  # a kernel actually runs
    except Exception as exc:  # noqa: BLE001
        return None, None, f"CUDA not usable: {str(exc)[:160]}"
    return cp, cndi, None


def enabled() -> bool:
    return _cupy()[0] is not None


@functools.lru_cache(maxsize=1)
def _static_info() -> dict[str, Any]:
    cp, _, why = _cupy()
    smi = _nvidia_smi()
    out: dict[str, Any] = {"backend": "cpu", "device": None, "library": None, "nvidia_gpu": smi}
    if cp is not None:
        try:
            props = cp.cuda.runtime.getDeviceProperties(0)
            name = props["name"].decode() if isinstance(props["name"], bytes) else str(props["name"])
            mem = round(props["totalGlobalMem"] / 2**30, 1)
        except Exception:  # noqa: BLE001
            name, mem = (smi or {}).get("name", "CUDA device"), (smi or {}).get("memory_gb")
        out.update(backend="cuda", device=name, memory_gb=mem, library=f"CuPy {cp.__version__} (CUDA-X)")
        out["note"] = "3-D morphology, labelling, distance transforms and voxel-graph building run on the GPU"
    else:
        out["reason"] = why
        if smi and getattr(sys, "frozen", False):  # the desktop app's bundled engine leaves CuPy out
            out["note"] = (f"{smi['name']} found; the installed app's engine runs on the CPU. To use the GPU, run "
                           "the app from the repository with a Python that has CuPy (README: GPU acceleration)")
        elif smi:
            out["note"] = (f"{smi['name']} found: install CuPy for its CUDA version into the engine's Python "
                           "(pip install cupy-cuda12x) to use it")
        else:
            out["note"] = "no NVIDIA GPU found; everything runs on the CPU (NumPy / SciPy)"
    return out


def info() -> dict[str, Any]:
    """What the engine computes on: backend cuda or cpu, the device, why not the GPU, and call counts."""
    out = dict(_static_info())
    out.update(min_elements=_min_elems(), gpu_calls=_state["gpu_calls"], cpu_calls=_state["cpu_calls"],
               last_error=_state["last_error"])
    return out


def _use_gpu(size: int) -> bool:
    return size >= _min_elems() and enabled()


def _to_gpu(cp, v):
    if isinstance(v, np.ndarray):
        return cp.asarray(v)
    if isinstance(v, (list, tuple)) and any(isinstance(x, np.ndarray) for x in v):
        return type(v)(_to_gpu(cp, x) for x in v)
    return v


def _to_cpu(cp, v):
    if isinstance(v, cp.ndarray):
        return cp.asnumpy(v)
    if isinstance(v, (list, tuple)):
        return type(v)(_to_cpu(cp, x) for x in v)
    return v


def _failed(name: str, exc: Exception) -> None:
    with _lock:
        _state["last_error"] = f"{name}: {type(exc).__name__}: {str(exc)[:200]}"
    try:  # free what the failed call left on the device before trying again on the CPU
        _cupy()[0].get_default_memory_pool().free_all_blocks()
    except Exception:  # noqa: BLE001
        pass


class _NDImage:
    """scipy.ndimage, with the big calls on the GPU (cupyx.scipy.ndimage) when there is one."""

    # calls worth a GPU (the rest, e.g. generate_binary_structure, stay on SciPy)
    GPU = {"label", "binary_erosion", "binary_dilation", "binary_closing", "binary_opening", "binary_fill_holes",
           "distance_transform_edt", "uniform_filter", "maximum_filter", "minimum_filter", "gaussian_filter",
           "convolve", "zoom", "map_coordinates"}

    def __getattr__(self, name: str):
        from scipy import ndimage as sndi

        cpu = getattr(sndi, name)
        if name not in self.GPU:
            return cpu

        def call(*args, **kw):
            a0 = args[0] if args else kw.get("input")
            if isinstance(a0, np.ndarray) and _use_gpu(a0.size):
                cp, cndi, _ = _cupy()
                try:
                    res = getattr(cndi, name)(*_to_gpu(cp, args), **{k: _to_gpu(cp, v) for k, v in kw.items()})
                    res = _to_cpu(cp, res)
                    if name == "label" and isinstance(res, tuple):  # scipy gives n as an int
                        res = (res[0], int(res[1]))
                    with _lock:
                        _state["gpu_calls"] += 1
                    return res
                except Exception as exc:  # noqa: BLE001 - out of memory, unsupported option...
                    _failed(name, exc)
            with _lock:
                _state["cpu_calls"] += 1
            return cpu(*args, **kw)

        call.__name__ = name
        call.__doc__ = cpu.__doc__
        return call


ndimage = _NDImage()


def voxel_edges(ijk: np.ndarray, dims, half_offsets: np.ndarray, both_directions: bool = True) -> np.ndarray:
    """Edge index (2, E) of a sparse voxel set's adjacency (seg3d.voxcore.VoxelIndex.edges), rows sorted by
    source then target: sort the cell keys once, binary-search every neighbour. On the GPU for big sets."""
    ijk = np.asarray(ijk, np.int64).reshape(-1, 3)
    if _use_gpu(len(ijk) * len(half_offsets)):
        cp = _cupy()[0]
        try:
            return cp.asnumpy(_voxel_edges(cp, cp.asarray(ijk), dims, cp.asarray(half_offsets), both_directions))
        except Exception as exc:  # noqa: BLE001
            _failed("voxel_edges", exc)
    return _voxel_edges(np, ijk, dims, half_offsets, both_directions)


def _voxel_edges(xp, ijk, dims, half, both: bool):
    X, Y, Z = (int(d) for d in dims)
    key = (ijk[:, 2] * Y + ijk[:, 1]) * X + ijk[:, 0]
    order = xp.argsort(key)
    keys = key[order]
    idx = xp.arange(len(ijk), dtype=xp.int64)
    src, dst = [], []
    dmax = xp.asarray([X, Y, Z], dtype=xp.int64)
    for o in half:
        c = ijk + o
        inside = xp.all((c >= 0) & (c < dmax), axis=1)
        q = (c[:, 2] * Y + c[:, 1]) * X + c[:, 0]
        pos = xp.minimum(xp.searchsorted(keys, q), max(len(keys) - 1, 0))
        hit = inside & (keys[pos] == q) if len(keys) else inside & False
        src.append(idx[hit])
        dst.append(order[pos[hit]])
    s = xp.concatenate(src) if src else xp.zeros(0, xp.int64)
    d = xp.concatenate(dst) if dst else xp.zeros(0, xp.int64)
    if both:
        s, d = xp.concatenate([s, d]), xp.concatenate([d, s])
    o = xp.lexsort(xp.stack([d, s]))  # by source, then target
    with _lock:
        _state["cpu_calls" if xp is np else "gpu_calls"] += 1
    return xp.stack([s[o], d[o]])


def benchmark(n: int = 160) -> dict[str, Any]:
    """CPU vs GPU on this machine: 3-D closing + labelling of an n^3 grid, and a voxel graph."""
    rng = np.random.default_rng(0)
    grid = rng.random((n, n, n)) < 0.08
    ijk = np.argwhere(grid)
    from scipy import ndimage as sndi

    from .voxcore import VoxelIndex

    half = VoxelIndex.offsets(26)
    half = half[[tuple(o) > (0, 0, 0) for o in half[:, ::-1]]]

    def timed(fn) -> float:
        t = time.perf_counter()
        fn()
        return round(time.perf_counter() - t, 3)

    def work_cpu():
        sndi.label(sndi.binary_closing(grid, structure=np.ones((3, 3, 3))), structure=np.ones((3, 3, 3)))
        _voxel_edges(np, ijk, (n, n, n), half, True)

    out = {"grid": f"{n}^3", "voxels": int(len(ijk)), "cpu_s": timed(work_cpu)}
    if enabled():
        cp, cndi, _ = _cupy()

        def work_gpu():
            g = cp.asarray(grid)
            s = cp.ones((3, 3, 3), bool)
            cndi.label(cndi.binary_closing(g, structure=s), structure=s)
            _voxel_edges(cp, cp.asarray(ijk), (n, n, n), cp.asarray(half), True)
            cp.cuda.Device().synchronize()

        work_gpu()  # compile the kernels once
        out["gpu_s"] = timed(work_gpu)
        out["speedup"] = round(out["cpu_s"] / max(out["gpu_s"], 1e-6), 1)
    return out


if __name__ == "__main__":  # python -m seg3d.accel
    import json

    print(json.dumps(info(), indent=1))
    print(json.dumps(benchmark(int(sys.argv[1]) if len(sys.argv) > 1 else 160), indent=1))
