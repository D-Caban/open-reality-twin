"""Render cost of the sample warehouse at three camera poses: merged chunks, ray marching and per-face meshes.

    cd web && npm run build && npx vite preview --port 4173 &
    python tests/render_benchmark.py

Headless Chromium uses software WebGL, so the milliseconds are only comparable with each other; the
triangle and draw-call counts are what a GPU sees.
"""
import json
import os

from playwright.sync_api import sync_playwright

URL = os.environ.get("ORT_URL", "http://127.0.0.1:4173")
POSES = {"overview": ((52, 26, 14), (20, 3, -12.5)), "walk": ((8, 1.7, -12.5), (30, 1.7, -12.5)),
         "aisle": ((20, 1.7, -2), (20, 1.7, -20))}


def run(pw, query):
    b = pw.chromium.launch(args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
    pg = b.new_page(viewport={"width": 1180, "height": 720})
    pg.goto(f"{URL}/?sample=warehouse{query}")
    pg.wait_for_function("() => window.__nav && window.__nav.index() && window.__voxelStats", timeout=180_000)
    pg.wait_for_timeout(2000)
    out = {"model": pg.evaluate("() => window.__voxelStats")}
    for name, (pos, at) in POSES.items():
        pg.evaluate("""([pos, at]) => { const c = window.__nav.ctl, V = c.pivot.constructor; c.settings.transitionMs = 0
            c.camera.position.set(...pos); c.lookAtPoint(new V(...at)); c.camera.updateMatrixWorld() }""", [list(pos), list(at)])
        r = pg.evaluate("() => window.__nav.bench(3)")
        out[name] = {"ms": round(r["ms"], 1), "triangles": r["triangles"], "draw_calls": r["calls"]}
    b.close()
    return out


if __name__ == "__main__":
    with sync_playwright() as pw:
        vol = run(pw, "")
        ray = run(pw, "&render=raymarch")
        faces = run(pw, "&voxels=faces")
    print(json.dumps({"volumetric": vol, "raymarch": ray, "per_face": faces}, indent=1))
    print("pose       per-face tris  merged tris  ray-marched tris | software ms: per-face  merged  ray-marched")
    for pose in POSES:
        print(f"{pose:9s} {faces[pose]['triangles']:>14,} {vol[pose]['triangles']:>12,} {ray[pose]['triangles']:>17,} |"
              f" {faces[pose]['ms']:>20} {vol[pose]['ms']:>7} {ray[pose]['ms']:>12}")
