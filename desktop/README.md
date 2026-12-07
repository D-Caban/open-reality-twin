# VoxelMind desktop

The VoxelMind app on your own computer: the same viewer and engine as the web app, in a window. Scans and models
are opened from disk and processed on this machine; nothing is uploaded.

```
VoxelMind.exe (Electron) ── starts ──► voxelmind-api (the API, frozen with PyInstaller) on 127.0.0.1:<free port>
        └── window on http://127.0.0.1:<port>/  ◄── the engine serves the viewer (web/dist) itself
```

* Jobs are kept in the app-data folder (`%APPDATA%\VoxelMind\jobs` on Windows) for 30 days
  (`ORT_JOB_TTL_HOURS`, default 720 here). The engine's log is in `%APPDATA%\VoxelMind\logs\engine.log`.
* Claude answers questions when `ANTHROPIC_API_KEY` is set in your environment; otherwise the offline rule router
  answers. (A settings screen for the key comes later.)
* Without a usable GPU (VMs, Remote Desktop) WebGL falls back to software rendering: slower, but it works.

## Getting the installer

GitHub Actions builds it (`.github/workflows/desktop.yml`) on every push that changes `desktop/`, on version tags
(`v*`, also attached to a GitHub Release) and by hand (Actions → Desktop → Run workflow). Download the
**VoxelMind-Windows** artifact of a run and run `VoxelMind-Setup-<version>.exe`.

The installer is not code-signed yet, so Windows SmartScreen says "Windows protected your PC": choose
**More info → Run anyway**.

## Building it yourself

```bash
pip install "./api[formats,interop,llm,models]" pyinstaller         # from the repository root
pyinstaller desktop/api/voxelmind-api.spec --noconfirm --distpath desktop/build/api
(cd web && npm ci && npm run build)
cd desktop && npm ci
npm start                     # development: runs the engine from the Python sources (VOXELMIND_USE_FROZEN=1: the frozen one)
npx electron-builder --win    # installer in desktop/release/ (--linux dir / --mac on those systems)
```

## Not in this first version

* FBX, Collada, 3DS and Blender models (they need the `assimp` tool next to the engine)
* `.sog` / `.ksplat` splats (they need the Node `splat-transform` tool)
* Revit / Navisworks / DWG through Autodesk (needs Autodesk keys and the svf tools)
* Code signing, auto-update, a Mac build
