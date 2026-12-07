"""VoxelMind engine for the desktop app: the API (and the web viewer it serves) on 127.0.0.1.

Frozen with PyInstaller (voxelmind-api.spec) and started by the Electron shell (desktop/main.js) with:
  PORT           the port to listen on (the shell picks a free one)
  ORT_DATA_DIR   where jobs are kept (the user's app-data folder)
  ORT_WEB_DIST   the built web viewer, served at /
Run it unfrozen from the repository root for development:  python desktop/api/voxelmind_api.py
"""

from __future__ import annotations

import multiprocessing
import os
import sys
import threading
import time
from pathlib import Path


def _exit_with_parent(pid: int) -> None:
    """End this engine when the desktop app that started it is gone (a crash or a kill skips its normal stop)."""
    if os.name == "nt":
        import ctypes

        synchronize = 0x00100000
        handle = ctypes.windll.kernel32.OpenProcess(synchronize, False, pid)
        if not handle:
            return
        ctypes.windll.kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)
    else:
        while True:
            time.sleep(2)
            try:
                os.kill(pid, 0)
            except OSError:
                break
    os._exit(0)


def main() -> None:
    # job steps run in spawned processes (app.main._in_process): a frozen build must hand them back to their target
    multiprocessing.freeze_support()
    parent = os.environ.get("VOXELMIND_PARENT_PID")
    if parent and parent.isdigit():
        threading.Thread(target=_exit_with_parent, args=(int(parent),), daemon=True).start()
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "api"))
    import uvicorn

    from app.main import app

    port = int(os.environ.get("PORT", "8787"))
    # loopback only: the engine serves this computer's window, never the network
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
