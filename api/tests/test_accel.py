"""Optional GPU acceleration (seg3d.accel): the CPU path matches SciPy / the reference, and the GPU dispatch moves
arrays to the device and back, and falls back to the CPU on a GPU error. No GPU is needed: the device is
stood in for by NumPy arrays of a different type."""
import sys
import types
from pathlib import Path

import numpy as np
import pytest
from scipy import ndimage as sndi

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from seg3d import accel  # noqa: E402
from seg3d.voxcore import VoxelIndex  # noqa: E402


def _reference_edges(ijk, connectivity):
    """Brute force: every pair of voxels whose cells differ by a neighbour offset."""
    cell = {tuple(c): n for n, c in enumerate(ijk)}
    offs = VoxelIndex.offsets(connectivity)
    pairs = sorted((n, cell[tuple(c + o)]) for n, c in enumerate(ijk) for o in offs if tuple(c + o) in cell)
    return np.array(pairs, np.int64).T.reshape(2, -1)


@pytest.mark.parametrize("connectivity", [6, 18, 26])
def test_voxel_edges_cpu(connectivity):
    rng = np.random.default_rng(connectivity)
    dims = (9, 7, 5)
    grid = rng.random(dims) < 0.35
    ijk = np.argwhere(grid)
    rng.shuffle(ijk)
    got = VoxelIndex(ijk, dims).edges(connectivity)
    assert np.array_equal(got, _reference_edges(ijk, connectivity))
    assert VoxelIndex(np.zeros((0, 3)), dims).edges(connectivity).shape == (2, 0)


def test_cpu_info_and_dispatch():
    info = accel.info()
    assert info["backend"] in ("cpu", "cuda")
    if info["backend"] == "cpu":
        assert info["reason"] and info["note"]
    g = np.random.default_rng(1).random((20, 18, 16)) < 0.3
    s = np.ones((3, 3, 3), bool)
    a, n = accel.ndimage.label(g, structure=s)
    b, m = sndi.label(g, structure=s)
    assert n == m and np.array_equal(a, b)
    assert np.array_equal(accel.ndimage.binary_closing(g, structure=s), sndi.binary_closing(g, structure=s))
    assert accel.ndimage.generate_binary_structure is sndi.generate_binary_structure  # cheap calls stay on SciPy


class _Dev(np.ndarray):
    """An array 'on the device'."""


@pytest.fixture
def fake_gpu(monkeypatch):
    """CuPy stood in for by NumPy: device arrays are _Dev, cupyx.scipy.ndimage calls check they get them."""
    seen = []

    def dev(x, dtype=None):
        return np.asarray(x, dtype).view(_Dev)

    cp = types.SimpleNamespace(
        ndarray=_Dev, asarray=dev, asnumpy=lambda a: np.asarray(a).view(np.ndarray), int64=np.int64,
        argsort=np.argsort, arange=np.arange, all=np.all, minimum=np.minimum, searchsorted=np.searchsorted,
        concatenate=np.concatenate, zeros=np.zeros, lexsort=np.lexsort, stack=np.stack,
        get_default_memory_pool=lambda: types.SimpleNamespace(free_all_blocks=lambda: None))

    def on_device(name):
        def f(*args, **kw):
            assert isinstance(args[0], _Dev), f"{name} got a host array"
            seen.append(name)
            res = getattr(sndi, name)(*[np.asarray(a) if isinstance(a, _Dev) else a for a in args],
                                     **{k: np.asarray(v) if isinstance(v, _Dev) else v for k, v in kw.items()})
            return tuple(dev(r) if isinstance(r, np.ndarray) else r for r in res) if isinstance(res, tuple) else dev(res)
        return f

    cndi = types.SimpleNamespace(**{n: on_device(n) for n in ("label", "binary_closing", "distance_transform_edt")})
    monkeypatch.setattr(accel, "_cupy", lambda: (cp, cndi, None))
    monkeypatch.setenv("VOXELMIND_GPU_MIN", "1000")
    return cndi, seen


def test_gpu_dispatch(fake_gpu):
    cndi, seen = fake_gpu
    before = accel.info()["gpu_calls"]
    g = np.random.default_rng(2).random((24, 20, 12)) < 0.3  # 5760 cells >= 1000: on the device
    s = np.ones((3, 3, 3), bool)
    lab, n = accel.ndimage.label(g, structure=s)
    assert type(lab) is np.ndarray and isinstance(n, int)  # back on the host, as SciPy returns it
    assert np.array_equal(lab, sndi.label(g, structure=s)[0])
    small = np.ones((10, 10), bool)  # 100 cells: not worth the copy
    accel.ndimage.binary_closing(small)
    assert seen == ["label"]
    big = np.random.default_rng(3).random((40, 40)) < 0.5
    dist, ind = accel.ndimage.distance_transform_edt(big, return_indices=True)
    rd, ri = sndi.distance_transform_edt(big, return_indices=True)
    assert np.allclose(dist, rd) and np.array_equal(ind, ri) and type(ind) is np.ndarray
    # the voxel graph on the device: the same edges
    ijk = np.argwhere(np.random.default_rng(4).random((12, 12, 12)) < 0.4)
    e = VoxelIndex(ijk, (12, 12, 12)).edges(26)
    assert type(e) is np.ndarray and np.array_equal(e, _reference_edges(ijk, 26))
    assert accel.info()["gpu_calls"] >= before + 3


def test_gpu_error_falls_back(fake_gpu, monkeypatch):
    cndi, _ = fake_gpu

    def oom(*a, **k):
        raise MemoryError("out of device memory")

    monkeypatch.setattr(cndi, "label", oom)
    g = np.random.default_rng(5).random((30, 30, 30)) < 0.3
    lab, n = accel.ndimage.label(g)
    assert np.array_equal(lab, sndi.label(g)[0])
    assert "out of device memory" in accel.info()["last_error"]


def test_health_reports_compute():
    from fastapi.testclient import TestClient

    from app.main import _GPU_PROBE, app

    _GPU_PROBE.join(30)
    gpu = TestClient(app).get("/health").json()["gpu"]
    assert gpu["backend"] in ("cpu", "cuda") and "note" in gpu
