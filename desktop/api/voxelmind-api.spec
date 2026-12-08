# PyInstaller spec: the VoxelMind engine (FastAPI + seg3d + model readers) as one folder, `voxelmind-api/`.
# Build from the repository root after `pip install ./api[formats,interop,llm,models] pyinstaller`:
#   pyinstaller desktop/api/voxelmind-api.spec --noconfirm --distpath desktop/build/api
# Native libraries (Open3D, OpenCASCADE in IfcOpenShell, gmsh, OpenUSD) are collected whole: PyInstaller's import
# scan misses what they load at run time.
# ruff: noqa
import importlib.util
import os

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

ROOT = os.path.abspath(os.path.join(SPECPATH, "..", ".."))  # noqa: F821 (SPECPATH is set by PyInstaller)

datas, binaries, hidden = [], [], []

# packages that load native code or data files at run time; optional ones are skipped when not installed
for pkg in ("open3d", "ifcopenshell", "pxr", "rhino3dm", "trimesh", "shapely", "rtree", "laspy", "lazrs", "pye57",
            "plyfile", "rdflib", "ezdxf", "anthropic", "uvicorn", "scipy", "pandas", "lxml", "networkx"):
    if importlib.util.find_spec(pkg) is None:
        print(f"[spec] {pkg} not installed: skipped")
        continue
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hidden += h

# gmsh is one module plus a shared library it looks for next to itself
if importlib.util.find_spec("gmsh") is not None:
    import gmsh

    if gmsh.libpath:
        binaries.append((gmsh.libpath, "."))
    hidden.append("gmsh")

# the app's own packages (job workers are imported by name in spawned processes) and their data files
hidden += collect_submodules("app") + collect_submodules("seg3d")
datas += collect_data_files("app", includes=["knowledge/*.ttl", "knowledge/*.clp"])
datas += collect_data_files("seg3d")

# parts VoxelMind never loads: Open3D's TensorFlow / PyTorch ops and examples (~90 MB)
SKIP = ("open3d_tf_ops", "open3d_torch_ops", os.path.join("open3d", "examples"), os.path.join("open3d", "_ml3d"))
datas = [d for d in datas if not any(s in d[0] for s in SKIP)]
binaries = [b for b in binaries if not any(s in b[0] for s in SKIP)]
hidden = [h for h in hidden if not h.startswith(("open3d.ml", "open3d._ml3d", "open3d.examples"))]

a = Analysis(  # noqa: F821
    [os.path.join(SPECPATH, "voxelmind_api.py")],  # noqa: F821
    pathex=[os.path.join(ROOT, "api")],
    binaries=binaries,
    datas=datas,
    hiddenimports=hidden,
    runtime_hooks=[os.path.join(SPECPATH, "rthook_ifcopenshell.py")],  # noqa: F821
    # not plotly / dash: open3d.visualization imports them, and seg3d imports that
    # not CuPy either (seg3d.accel, a few hundred MB of CUDA libraries): the desktop engine runs on the CPU
    excludes=["tkinter", "matplotlib", "IPython", "jupyter", "notebook", "pytest", "vercel",
              "cupy", "cupyx", "cupy_backends"],
    noarchive=False,
)
# PyInstaller's own Open3D hook adds these back: drop them from the result too
a.binaries = [t for t in a.binaries if not any(s in t[0] or s in t[1] for s in SKIP)]
a.datas = [t for t in a.datas if not any(s in t[0] or s in t[1] for s in SKIP)]
pyz = PYZ(a.pure)  # noqa: F821
exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="voxelmind-api",
    console=True,  # its log goes to the shell's log file; no window is shown (the shell starts it hidden)
    upx=False,
)
COLLECT(exe, a.binaries, a.datas, name="voxelmind-api", upx=False)  # noqa: F821
