"""Acceptance tests for the Navisworks-style navigation (headless Chromium, software WebGL).

    cd web && npm run build && npx vite preview --port 4173 &
    python tests/navigation_acceptance.py                 # ORT_URL to test another server

Each test drives the real UI with the mouse and keyboard and checks the camera through the page's
test hook (window.__nav). Results print as a table; the exit code is the number of failures.
"""
from __future__ import annotations

import json
import re
import math
import os
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

URL = os.environ.get("ORT_URL", "http://127.0.0.1:4173")
SHOTS = os.environ.get("ORT_SHOTS")  # directory for screenshots (optional)
ONLY = set(filter(None, os.environ.get("ORT_ONLY", "").split(",")))  # run only these tests (t_ask,t_clash)

results: list[tuple[str, bool, str]] = []


def check(name):
    def wrap(fn):
        def run(pg):
            try:
                detail = fn(pg) or ""
                results.append((name, True, str(detail)))
            except Exception as exc:  # noqa: BLE001
                results.append((name, False, f"{exc}\n{traceback.format_exc(limit=2)}"))
            if SHOTS:
                pg.evaluate("() => window.__nav.setDrawn(true)")
                pg.wait_for_timeout(2500)
                pg.screenshot(path=os.path.join(SHOTS, f"{len(results):02d}-{name.split()[0].lower().strip(':')}.png"))
                pg.evaluate("() => window.__nav.setDrawn(false)")
        run.__name__ = fn.__name__
        return run
    return wrap


# ------------------------------------------------------------------ page helpers
def state(pg):
    return pg.evaluate("() => window.__nav.state()")


def settle(pg, timeout=8000):
    pg.wait_for_function("() => !window.__nav.state().animating", timeout=timeout)
    pg.wait_for_timeout(120)


def canvas_box(pg):
    return pg.locator(".viewer canvas").first.bounding_box()


def centre(pg):
    b = canvas_box(pg)
    return b["x"] + b["width"] / 2, b["y"] + b["height"] / 2


def project(pg, p):
    return pg.evaluate("(p) => window.__nav.project(p)", list(p))


def pick(pg, x, y):
    return pg.evaluate("([x, y]) => { const h = window.__nav.ctl.pick(x, y); return h ? {p: h.point.toArray(), d: h.distance, payload: h.payload} : null }", [x, y])


def open_panel(pg, key):
    """Open a pop-up panel from its key (left side), unless it is open already."""
    if pg.locator(f'[data-key="{key}"][aria-pressed="true"]').count() == 0:
        pg.locator(f'[data-key="{key}"]').click()
        pg.wait_for_timeout(150)


def close_panels(pg):
    pg.locator(".pop-close").click() if pg.locator(".pop-close").count() else None


def set_tool(pg, key):
    pg.locator(".viewer canvas").first.focus()
    pg.keyboard.press(key)
    pg.wait_for_timeout(80)


def pose(pg, pos, look_at, instant=True):
    """Place the camera (test setup)."""
    pg.evaluate("""([pos, at, instant]) => {
        const c = window.__nav.ctl, V = c.pivot.constructor
        const ms = c.settings.transitionMs
        if (instant) c.settings.transitionMs = 0
        c.camera.position.set(...pos)
        c.lookAtPoint(new V(...at))
        c.settings.transitionMs = ms
    }""", [list(pos), list(look_at), instant])
    pg.wait_for_timeout(100)


def drag(pg, x0, y0, x1, y1, steps=24, button="left", hold=None):
    pg.mouse.move(x0, y0)
    pg.mouse.down(button=button)
    for k in range(1, steps + 1):
        pg.mouse.move(x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps)
    if hold:
        hold()
    pg.mouse.up(button=button)
    pg.wait_for_timeout(100)


def turn_sign(f0, f1):
    """> 0 when the view turned right (clockwise seen from above, Y up)."""
    return -(f0[2] * f1[0] - f0[0] * f1[2])


def dist(a, b):
    return math.dist(a, b)


def angle_deg(a, b):
    na, nb = math.hypot(*a), math.hypot(*b)
    c = sum(x * y for x, y in zip(a, b)) / (na * nb)
    return math.degrees(math.acos(max(-1, min(1, c))))


def hold_key(pg, key, ms):
    pg.keyboard.down(key)
    pg.wait_for_timeout(ms)
    pg.keyboard.up(key)
    pg.wait_for_timeout(150)


OVERVIEW = ((52, 26, 14), (20, 3, -12.5))   # outside, south-east, above the warehouse
INSIDE = ((8, 1.7, -12.5), (30, 1.7, -12.5))  # standing in the cross aisle, looking east


# ------------------------------------------------------------------ tests
@check("Orbit rotates around the pivot (pivot stays put on screen, distance kept)")
def t_orbit(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "2")
    piv = state(pg)["pivot"]
    s0 = state(pg)
    p0 = project(pg, piv)
    cx, cy = centre(pg)
    drag(pg, cx, cy, cx + 220, cy + 60)
    s1 = state(pg)
    p1 = project(pg, piv)
    d0, d1 = dist(s0["position"], piv), dist(s1["position"], piv)
    assert abs(d0 - d1) / d0 < 0.01, f"distance to pivot changed {d0:.3f} -> {d1:.3f}"
    assert math.hypot(p0[0] - p1[0], p0[1] - p1[1]) < 3, f"pivot moved on screen {p0[:2]} -> {p1[:2]}"
    assert angle_deg(s0["forward"], s1["forward"]) > 10, "view did not rotate"
    assert s1["up"] == [0, 1, 0], "camera rolled"
    return f"rotated {angle_deg(s0['forward'], s1['forward']):.0f}°, distance {d0:.2f} m kept, pivot drift {math.hypot(p0[0]-p1[0], p0[1]-p1[1]):.1f}px"


@check("Orbit: horizontal drag turns about the vertical axis, vertical drag tilts; no flipping")
def t_orbit_axes(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "2")
    cx, cy = centre(pg)
    s0 = state(pg)
    drag(pg, cx, cy, cx + 150, cy)
    s1 = state(pg)
    assert abs(s0["forward"][1] - s1["forward"][1]) < 0.01, "horizontal drag changed the elevation"
    drag(pg, cx, cy - 200, cx, cy + 600, steps=60)  # far past the pole
    s2 = state(pg)
    elev = math.degrees(math.asin(-s2["forward"][1]))
    assert elev <= 88.5 and s2["up"] == [0, 1, 0], f"elevation {elev:.1f}° / up {s2['up']}"
    drag(pg, cx, cy + 300, cx, cy - 900, steps=60)
    s3 = state(pg)
    elev3 = math.degrees(math.asin(-s3["forward"][1]))
    assert elev3 >= -88.5, f"elevation {elev3:.1f}°"
    return f"elevation stops at {elev:.1f}° and {elev3:.1f}°, up stays +Y"


@check("Clicking geometry in Orbit sets the pivot there")
def t_pivot_click(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "2")
    cx, cy = centre(pg)
    x, y = cx - 120, cy + 40
    hit = pick(pg, x, y)
    assert hit, "nothing under the cursor"
    pg.mouse.click(x, y)
    piv = state(pg)["pivot"]
    assert dist(piv, hit["p"]) < 0.05, f"pivot {piv} != hit {hit['p']}"
    p0 = project(pg, piv)
    drag(pg, cx, cy, cx + 160, cy - 40)
    p1 = project(pg, piv)
    assert math.hypot(p0[0] - p1[0], p0[1] - p1[1]) < 3, "orbit did not use the clicked pivot"
    return f"pivot at {[round(v, 2) for v in piv]}"


@check("Pan keeps the orientation and the grabbed point under the cursor")
def t_pan(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "4")
    cx, cy = centre(pg)
    hit = pick(pg, cx, cy)
    s0 = state(pg)
    drag(pg, cx, cy, cx + 180, cy + 90)
    s1 = state(pg)
    assert max(abs(a - b) for a, b in zip(s0["quaternion"], s1["quaternion"])) < 1e-9, "orientation changed"
    p = project(pg, hit["p"])
    err = math.hypot(p[0] - (cx + 180), p[1] - (cy + 90))
    assert err < 4, f"grabbed point drifted {err:.1f}px"
    # speed scales with distance: the same drag moves a far view more
    pose(pg, (120, 70, 60), OVERVIEW[1])
    s2 = state(pg)
    drag(pg, cx, cy, cx + 180, cy + 90)
    s3 = state(pg)
    near_move, far_move = dist(s0["position"], s1["position"]), dist(s2["position"], s3["position"])
    assert far_move > near_move * 1.5, f"far pan {far_move:.2f} m vs near {near_move:.2f} m"
    return f"drift {err:.1f}px; same drag moves {near_move:.2f} m near, {far_move:.2f} m far"


@check("Wheel zooms toward the cursor and never enters geometry")
def t_zoom_cursor(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "2")
    cx, cy = centre(pg)
    x, y = cx + 140, cy + 70
    hit = pick(pg, x, y)
    d0 = hit["d"]
    pg.mouse.move(x, y)
    for _ in range(4):
        pg.mouse.wheel(0, -100)
        pg.wait_for_timeout(60)
    pg.wait_for_timeout(700)
    p = project(pg, hit["p"])
    err = math.hypot(p[0] - x, p[1] - y)
    d1 = dist(state(pg)["position"], hit["p"])
    assert d1 < d0 * 0.8, f"did not zoom in ({d0:.2f} -> {d1:.2f} m)"
    assert err < 5, f"point under the cursor drifted {err:.1f}px"
    for _ in range(60):
        pg.mouse.wheel(0, -300)
        pg.wait_for_timeout(15)
    pg.wait_for_timeout(1200)
    s = state(pg)
    occupied = pg.evaluate("(p) => window.__nav.ctl.index.occupied(new window.__nav.ctl.pivot.constructor(...p))", s["position"])
    d2 = dist(s["position"], hit["p"])
    assert not occupied and d2 > 0.25, f"entered geometry (distance {d2:.2f} m, occupied {occupied})"
    return f"{d0:.1f} m -> {d1:.1f} m, drift {err:.1f}px; 60 more notches stop {d2:.2f} m short"


@check("Zoom Window frames the geometry inside the rectangle")
def t_zoom_window(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "6")
    cx, cy = centre(pg)
    x0, y0, x1, y1 = cx - 60, cy - 40, cx + 60, cy + 40
    pts = [pick(pg, x0 + (x1 - x0) * a / 4, y0 + (y1 - y0) * b / 4) for a in range(5) for b in range(5)]
    pts = [h["p"] for h in pts if h]
    drag(pg, x0, y0, x1, y1)
    settle(pg)
    box = canvas_box(pg)
    scr = [project(pg, p) for p in pts]
    xs, ys = [p[0] for p in scr], [p[1] for p in scr]
    fill = max((max(xs) - min(xs)) / box["width"], (max(ys) - min(ys)) / box["height"])
    mid = ((max(xs) + min(xs)) / 2 - (box["x"] + box["width"] / 2), (max(ys) + min(ys)) / 2 - (box["y"] + box["height"] / 2))
    assert fill > 0.6, f"region fills only {fill:.0%} of the view"
    assert abs(mid[0]) < box["width"] * 0.15 and abs(mid[1]) < box["height"] * 0.15, f"region off centre {mid}"
    assert state(pg)["tool"] == "zoomWindow"
    return f"a 120x80 px window now fills {fill:.0%} of the view"


@check("Fit to View frames the selection, then the whole model")
def t_fit(pg):
    pose(pg, *OVERVIEW)
    open_panel(pg, "objects")
    pg.locator('[data-object-id="R1"]').click()
    close_panels(pg)
    pg.locator('[data-tool="fit"]').click()
    settle(pg)
    box = canvas_box(pg)
    b = pg.evaluate("() => { const b = window.__nav.ctl.hooks.selectionBounds(); return [b.min.toArray(), b.max.toArray()] }")
    corners = [[b[i & 1][0], b[(i >> 1) & 1][1], b[(i >> 2) & 1][2]] for i in range(8)]
    scr = [project(pg, c) for c in corners]
    xs, ys = [p[0] for p in scr], [p[1] for p in scr]
    inside = min(xs) >= box["x"] - 2 and max(xs) <= box["x"] + box["width"] + 2 and min(ys) >= box["y"] - 2 and max(ys) <= box["y"] + box["height"] + 2
    fill = max((max(xs) - min(xs)) / box["width"], (max(ys) - min(ys)) / box["height"])
    assert inside and fill > 0.5, f"selection not framed (inside {inside}, fill {fill:.0%})"
    pg.locator(".viewer canvas").first.focus()
    pg.keyboard.press("Escape")
    pg.evaluate("() => window.__nav.ctl.hooks.onSelect(null, {shift:false, ctrl:false})")
    pg.wait_for_timeout(200)
    pg.keyboard.press("f")
    settle(pg)
    m = pg.evaluate("() => { const b = window.__nav.ctl.bounds; return [b.min.toArray(), b.max.toArray()] }")
    scr = [project(pg, [m[i & 1][0], m[(i >> 1) & 1][1], m[(i >> 2) & 1][2]]) for i in range(8)]
    xs = [p[0] for p in scr]
    assert min(xs) >= box["x"] - 2 and max(xs) <= box["x"] + box["width"] + 2, "model not inside the view"
    return f"R1 fills {fill:.0%}; F frames the whole model"


@check("Walk: first person at eye height, WASD moves level, gravity keeps feet on the floor")
def t_walk(pg):
    pose(pg, (8, 4.5, -12.5), (30, 4.5, -12.5))  # in the air above the cross aisle
    set_tool(pg, "7")
    settle(pg)
    s = state(pg)
    floor = pg.evaluate("(p) => window.__nav.ctl.floorAt(p[0], p[1] - 1.5, p[2])", s["position"])
    eye = s["position"][1] - floor
    assert abs(eye - 1.7) < 0.12, f"eye {eye:.2f} m above the floor"
    assert s["tool"] == "walk" and abs(s["forward"][1]) < 0.02, "not level / not walking"
    p0 = s["position"]
    hold_key(pg, "w", 1500)
    p1 = state(pg)["position"]
    moved = dist(p0, p1)
    assert moved > 0.4 and abs(p1[1] - p0[1]) < 0.05 and p1[0] > p0[0], f"walk moved {moved:.2f} m, dy {p1[1]-p0[1]:.3f}"
    hold_key(pg, "a", 800)
    p2 = state(pg)["position"]
    assert p2[2] < p1[2] - 0.1, "strafe left (A) did not move north"
    hold_key(pg, "Space", 600)
    assert abs(state(pg)["position"][1] - p2[1]) < 0.02, "Space moved up with gravity on"
    pg.evaluate("() => window.__nav.ctl.setSettings({ gravity: false, freeMove: true })")
    hold_key(pg, "Space", 800)
    up = state(pg)["position"][1] - p2[1]
    assert up > 0.1, "Space did not rise in free movement"
    pg.evaluate("() => window.__nav.ctl.setSettings({ gravity: true, freeMove: false })")
    hold_key(pg, "s", 300)
    pg.wait_for_timeout(1500)
    back = state(pg)["position"][1] - floor
    assert abs(back - 1.7) < 0.12, f"gravity did not land at eye height ({back:.2f} m)"
    hud = pg.locator(".nav-hud").inner_text()
    assert "Exit to Orbit" in hud and "5′ 7″" in hud, hud
    return f"eye {eye:.2f} m (5′ 7″), walked {moved:.2f} m level, free movement rose {up:.2f} m, fell back to the floor"


@check("Walk collision: walls block the walker; turning collision off lets it through")
def t_walk_collision(pg):
    # stand 1.5 m west of the east wall (x = 40), facing it, clear of the column at x 36.5-37.5
    pose(pg, (38.5, 1.7, -12.5), (45, 1.7, -12.5))
    set_tool(pg, "7")
    settle(pg)
    free = pg.evaluate("(p) => window.__nav.ctl.bodyFree(new window.__nav.ctl.pivot.constructor(...p))", state(pg)["position"])
    assert free, "test start position is inside geometry"
    hold_key(pg, "w", 5000)
    x = state(pg)["position"][0]
    wall = pg.evaluate("() => window.__nav.ctl.bounds.max.x")
    assert x < wall - 0.25, f"walked through the wall (x {x:.2f}, wall {wall:.2f})"
    blocked_at = x
    pg.evaluate("() => window.__nav.ctl.setSettings({ collision: false })")
    hold_key(pg, "w", 5000)
    x2 = state(pg)["position"][0]
    pg.evaluate("() => window.__nav.ctl.setSettings({ collision: true })")
    assert x2 > wall, f"collision off should pass the wall (x {x2:.2f})"
    # dropped inside a column, gravity must not lift the walker up through it
    pose(pg, (37.0, 1.7, -12.5), (45, 1.7, -12.5))
    pg.wait_for_timeout(1500)
    y = state(pg)["position"][1]
    assert abs(y - 1.7) < 0.05, f"rode up inside the column to {y:.2f} m"
    return f"stopped at x {blocked_at:.2f} m ({wall - blocked_at:.2f} m from the wall face); collision off reached x {x2:.2f}; no climbing inside a column"


@check("Walk collision: columns and racks block too, the walker slides along them")
def t_walk_rack(pg):
    open_panel(pg, "objects")
    racks = pg.evaluate("""() => {
        const out = []
        document.querySelectorAll('[data-object-id^="R"]').forEach(e => out.push(e.dataset.objectId))
        return out }""")
    assert racks, "no racks in the list"
    # stand south of the first rack (from its world box) and walk north into it
    pg.locator(f'[data-object-id="{racks[0]}"]').click()
    close_panels(pg)
    rb = pg.evaluate("() => { const b = window.__nav.ctl.hooks.selectionBounds(); return [b.min.toArray(), b.max.toArray()] }")
    pg.evaluate("() => window.__nav.ctl.hooks.onSelect(null, {shift:false, ctrl:false})")
    x = (rb[0][0] + rb[1][0]) / 2
    z0 = rb[1][2] + 1.5  # south face + 1.5 m
    pose(pg, (x, 1.7, z0), (x, 1.7, z0 - 10))
    set_tool(pg, "7")
    settle(pg)
    hold_key(pg, "w", 4000)
    z = state(pg)["position"][2]
    assert z > rb[1][2], f"walked into the rack (z {z:.2f}, rack face {rb[1][2]:.2f})"
    return f"stopped {z - rb[1][2]:.2f} m short of {racks[0]}"


@check("Fly: free 3-D movement (Q/E vertical, Shift boost), no collision by default")
def t_fly(pg):
    pose(pg, *INSIDE)
    set_tool(pg, "8")
    p0 = state(pg)["position"]
    hold_key(pg, "e", 800)
    p1 = state(pg)["position"]
    assert p1[1] > p0[1] + 0.3, "E did not climb"
    hold_key(pg, "q", 400)
    p2 = state(pg)["position"]
    assert p2[1] < p1[1], "Q did not descend"
    pose(pg, (38.5, 3, -12.5), (45, 3, -12.5))
    pg.keyboard.down("Shift")
    hold_key(pg, "w", 1500)
    pg.keyboard.up("Shift")
    x = state(pg)["position"][0]
    assert x > 40.5, f"fly should pass through the wall (x {x:.2f})"
    return f"climbed {p1[1]-p0[1]:.2f} m, flew through the east wall to x {x:.1f}"


@check("Look Around turns the view without moving and returns to the start view")
def t_look_around(pg):
    pose(pg, *INSIDE)
    set_tool(pg, "9")
    s0 = state(pg)
    cx, cy = centre(pg)
    drag(pg, cx, cy, cx + 200, cy - 80)
    s1 = state(pg)
    assert dist(s0["position"], s1["position"]) < 1e-9, "camera moved"
    assert angle_deg(s0["forward"], s1["forward"]) > 15, "did not turn"
    assert s1["up"] == [0, 1, 0]
    assert turn_sign(s0["forward"], s1["forward"]) > 0, "dragging right turned left"
    pg.keyboard.press("Backspace")
    settle(pg)
    s2 = state(pg)
    assert angle_deg(s0["forward"], s2["forward"]) < 0.5, "did not return"
    return f"turned {angle_deg(s0['forward'], s1['forward']):.0f}° in place, Backspace returned"


@check("Look At turns to face the clicked point and makes it the pivot")
def t_look_at(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "0")
    cx, cy = centre(pg)
    x, y = cx + 250, cy + 150
    hit = pick(pg, x, y)
    p0 = state(pg)["position"]
    pg.mouse.click(x, y)
    settle(pg)
    s = state(pg)
    to = [hit["p"][i] - s["position"][i] for i in range(3)]
    assert dist(p0, s["position"]) < 1e-6, "camera moved"
    assert angle_deg(s["forward"], to) < 0.5, f"not facing the point ({angle_deg(s['forward'], to):.2f}°)"
    assert dist(s["pivot"], hit["p"]) < 1e-6
    return "faces the point exactly; pivot set"


@check("ViewCube faces, edges and corners give exact views; Home returns")
def t_viewcube(pg):
    pose(pg, *OVERVIEW)
    pg.evaluate("() => window.__nav.ctl.setTool('orbit')")
    home0 = state(pg)
    cv = pg.locator(".viewcube canvas").bounding_box()

    def find(region):
        # sample the cube canvas for a pixel in the wanted region (the cube turns as views change)
        return pg.evaluate("""([r, x0, y0, w, h]) => {
            for (let y = 4; y < h; y += 3) for (let x = 4; x < w; x += 3) {
              const q = window.__viewcube.regionAt(x0 + x, y0 + y)
              if (q && q[0] === r[0] && q[1] === r[1] && q[2] === r[2]) return [x0 + x, y0 + y]
            }
            return null }""", [region, cv["x"], cv["y"], cv["width"], cv["height"]])

    out = []
    for region, want in [([0, 0, 1], [0, 0, -1]), ([0, 1, 0], [0, -1, 0]), ([1, 1, 1], [-1, -1, -1]), ([1, 0, 1], [-1, 0, -1]), ([1, 0, 0], [-1, 0, 0])]:
        at = find(region)
        if at is None:  # the region faces away: look from its side first
            pg.evaluate("(r) => window.__nav.ctl.viewFrom(new window.__nav.ctl.pivot.constructor(r[0] || 0.4, (r[1] || 0) + 0.5, r[2] || 0.4))", region)
            settle(pg)
            at = find(region)
        assert at, f"region {region} not visible on the cube"
        pg.mouse.click(*at)
        assert state(pg)["animating"], "view change is not animated"
        settle(pg)
        f = state(pg)["forward"]
        err = angle_deg(f, want)
        assert err < 0.5, f"region {region}: view {f} vs {want} ({err:.2f}°)"
        out.append(f"{region}:{err:.2f}°")
    top = state(pg)
    pg.locator(".viewcube-home").click()
    settle(pg)
    s = state(pg)
    home = pg.evaluate("() => window.__nav.ctl.home ? window.__nav.ctl.home.pos.toArray() : null")
    assert dist(s["position"], home) < 1e-3, "Home did not return to the home view"
    return "; ".join(out) + f"; up after top view {[round(v, 2) for v in top['up']]}"


@check("Switching tools keeps the camera; Esc cancels a drag and leaves walk / fly")
def t_switch(pg):
    pose(pg, *OVERVIEW)
    pg.evaluate("() => window.__nav.ctl.setTool('select')")
    s0 = state(pg)
    for key in ["2", "3", "4", "5", "6", "9", "0", "8", "1"]:
        set_tool(pg, key)
        settle(pg)
        s = state(pg)
        assert dist(s["position"], s0["position"]) < 1e-6 and angle_deg(s["forward"], s0["forward"]) < 0.05, f"tool {s['tool']} moved the camera"
    set_tool(pg, "2")
    cx, cy = centre(pg)
    s1 = state(pg)

    def esc():
        pg.keyboard.press("Escape")
    drag(pg, cx, cy, cx + 260, cy + 40, hold=esc)
    s2 = state(pg)
    assert dist(s1["position"], s2["position"]) < 1e-6 and angle_deg(s1["forward"], s2["forward"]) < 0.01, "Esc did not cancel the orbit"
    set_tool(pg, "8")
    pg.keyboard.press("Escape")
    assert state(pg)["tool"] == "orbit", "Esc did not exit fly"
    pose(pg, *INSIDE)
    set_tool(pg, "7")
    settle(pg)
    sw = state(pg)
    pg.locator(".nav-hud-exit").click()
    sx = state(pg)
    assert sx["tool"] == "orbit" and dist(sw["position"], sx["position"]) < 1e-6, "Exit to Orbit moved the camera"
    return "9 tool switches, Esc mid-drag, Esc from fly, Exit-to-Orbit button: camera unchanged"


@check("Double-click zooms to the object and selects it")
def t_dblclick(pg):
    pose(pg, *OVERVIEW)
    set_tool(pg, "1")
    pg.evaluate("() => window.__nav.ctl.hooks.onSelect(null, {shift:false, ctrl:false})")
    cx, cy = centre(pg)
    target = None
    for dx in range(-300, 301, 30):
        for dy in range(-150, 151, 30):
            h = pick(pg, cx + dx, cy + dy)
            if h and h["payload"] >= (1 << 24):  # a scene-graph object (not floor / wall)
                target = (cx + dx, cy + dy, h)
                break
        if target:
            break
    assert target, "no object under the sampled pixels"
    x, y, h = target
    d0 = h["d"]
    pg.mouse.dblclick(x, y)
    settle(pg)
    sel = pg.evaluate("() => { const b = window.__nav.ctl.hooks.selectionBounds(); return b ? [b.min.toArray(), b.max.toArray()] : null }")
    assert sel, "nothing selected"
    c = [(sel[0][i] + sel[1][i]) / 2 for i in range(3)]
    d1 = dist(state(pg)["position"], c)
    p = project(pg, c)
    box = canvas_box(pg)
    assert abs(p[0] - (box["x"] + box["width"] / 2)) < 30 and abs(p[1] - (box["y"] + box["height"] / 2)) < 30, "object not centred"
    assert d1 < d0, f"did not zoom in ({d0:.1f} -> {d1:.1f})"
    return f"object centred, {d0:.1f} m -> {d1:.1f} m"


@check("Toolbar: 11 tools with icons, tooltips, shortcuts and active state")
def t_toolbar(pg):
    btns = pg.locator(".nav-toolbar .nav-tool")
    names = pg.eval_on_selector_all(".nav-toolbar .nav-tool", "els => els.map(e => e.getAttribute('aria-label'))")
    assert len([n for n in names if n and not n.startswith("Navigation settings")]) == 13, names
    assert all(pg.eval_on_selector_all(".nav-toolbar .nav-tool", "els => els.map(e => !!e.querySelector('svg path, svg g'))"))
    pg.locator('[data-tool="pan"]').hover()
    tip = pg.locator(".nav-tip").inner_text()
    assert "Pan" in tip and "4" in tip, tip
    pg.locator('[data-tool="pan"]').click()
    assert pg.locator('[data-tool="pan"]').get_attribute("aria-pressed") == "true"
    assert state(pg)["tool"] == "pan"
    pg.locator('[data-tool="settings"]').click()
    assert pg.locator(".nav-settings").is_visible()
    pg.locator('[data-tool="settings"]').click()
    return ", ".join(n.split(" (")[0] for n in names)


@check("Navisworks walk mouse: left drag pushes forward to walk and sideways to turn; middle drag rises; wheel tilts")
def t_walk_drive(pg):
    pg.evaluate("() => window.__nav.ctl.setScheme('navisworks')")
    pose(pg, *INSIDE)
    set_tool(pg, "7")
    settle(pg)
    cx, cy = centre(pg)
    s0 = state(pg)
    # hold the left button and push the mouse forward: keep walking while held
    pg.mouse.move(cx, cy)
    pg.mouse.down()
    pg.mouse.move(cx, cy - 120, steps=6)
    pg.wait_for_timeout(1500)
    pg.mouse.up()
    pg.wait_for_timeout(150)
    s1 = state(pg)
    moved = dist(s0["position"], s1["position"])
    assert moved > 0.4 and s1["position"][0] > s0["position"][0] + 0.3, f"drive moved {moved:.2f} m"
    assert angle_deg(s0["forward"], s1["forward"]) < 2, "pushing straight forward should not turn"
    assert abs(s1["position"][1] - s0["position"][1]) < 0.05, "walking stays at eye height"
    # sideways: turn in place
    pg.mouse.move(cx, cy)
    pg.mouse.down()
    pg.mouse.move(cx + 160, cy, steps=6)
    pg.wait_for_timeout(1000)
    pg.mouse.up()
    pg.wait_for_timeout(150)
    s2 = state(pg)
    turned = angle_deg(s1["forward"], s2["forward"])
    assert turned > 10 and dist(s1["position"], s2["position"]) < 0.2, f"turned {turned:.0f}°"
    assert turn_sign(s1["forward"], s2["forward"]) > 0, "mouse to the right turned left"
    # the right arrow turns right, the left arrow turns left; A / D step sideways without turning
    def hold(key, ms=700):
        pg.keyboard.down(key); pg.wait_for_timeout(ms); pg.keyboard.up(key); pg.wait_for_timeout(120)
        return state(pg)
    a = state(pg); b = hold("ArrowRight")
    assert turn_sign(a["forward"], b["forward"]) > 0 and dist(a["position"], b["position"]) < 0.05, "→ did not turn right"
    c = hold("ArrowLeft")
    assert turn_sign(b["forward"], c["forward"]) < 0, "← did not turn left"
    d = hold("KeyD", 500)
    assert angle_deg(c["forward"], d["forward"]) < 1 and dist(c["position"], d["position"]) > 0.2, "D did not step sideways"
    # Reverse turning flips it
    pg.evaluate("() => window.__nav.ctl.setSettings({ invertTurn: true })")
    e = hold("ArrowRight")
    pg.evaluate("() => window.__nav.ctl.setSettings({ invertTurn: false })")
    assert turn_sign(d["forward"], e["forward"]) < 0, "Reverse turning had no effect"
    # middle drag forward: rise (gravity turns off so you stay up)
    y0 = s2["position"][1]
    drag(pg, cx, cy, cx, cy - 120, button="middle")
    s3 = state(pg)
    assert s3["position"][1] > y0 + 0.5 and s3["settings"]["gravity"] is False, f"rose {s3['position'][1] - y0:.2f} m"
    # wheel up: look up a little, no movement
    pg.mouse.move(cx, cy)
    pg.mouse.wheel(0, -300)
    pg.wait_for_timeout(300)
    s4 = state(pg)
    assert s4["forward"][1] > s3["forward"][1] + 0.05 and dist(s3["position"], s4["position"]) < 1e-6, "wheel did not tilt"
    hud = pg.locator(".nav-hud").inner_text()
    assert "push to walk" in hud, hud
    pg.evaluate("() => window.__nav.ctl.setSettings({ gravity: true, freeMove: false })")
    pg.evaluate("() => window.__nav.ctl.setTool('orbit')")
    return f"push forward walked {moved:.2f} m, sideways turned {turned:.0f}°, middle drag rose {s3['position'][1] - y0:.2f} m, wheel tilted"


@check("Revizto: click selects, left drag orbits the pressed point (white dot), right drag pans, wheel zooms")
def t_revizto(pg):
    pg.evaluate("() => window.__nav.ctl.setTool('orbit')")
    pg.locator('[data-tool="settings"]').click()
    pg.locator('.nav-seg [data-value="revizto"]').click()
    help_text = pg.locator(".nav-scheme-help").inner_text()
    pg.locator('[data-tool="settings"]').click()
    assert "white dot" in help_text, help_text
    assert state(pg)["settings"]["mouseScheme"] == "revizto" and state(pg)["settings"]["walkMouse"] == "look"
    pose(pg, *OVERVIEW)
    cx, cy = centre(pg)
    x, y = cx - 90, cy + 50
    hit = pick(pg, x, y)
    # left drag from that point: it becomes the pivot, shown as a dot, and stays put on screen
    pg.mouse.move(x, y)
    pg.mouse.down()
    for k in range(1, 13):
        pg.mouse.move(x + 15 * k, y + 3 * k)
    dot_visible = pg.locator(".pivot-dot").is_visible()
    box = pg.locator(".pivot-dot").bounding_box()
    pg.mouse.up()
    pg.wait_for_timeout(100)
    piv = state(pg)["pivot"]
    assert dist(piv, hit["p"]) < 0.05, "pivot is not the pressed point"
    assert dot_visible, "no pivot dot while orbiting"
    p = project(pg, piv)
    assert math.hypot(p[0] - x, p[1] - y) < 3, f"pressed point moved on screen {p[:2]} vs {(x, y)}"
    assert math.hypot(box["x"] + box["width"] / 2 - x, box["y"] + box["height"] / 2 - y) < 4, "dot is not on the pivot"
    # a click on an object selects it
    pg.evaluate("() => window.__nav.ctl.hooks.onSelect(null, {shift:false, ctrl:false})")
    pg.wait_for_timeout(150)
    target = next(((cx + dx, cy + dy) for dy in range(-150, 151, 25) for dx in range(-300, 301, 25)
                   if (h := pick(pg, cx + dx, cy + dy)) and h["payload"] >= (1 << 24)), None)
    assert target, "no object under the sampled pixels"
    pg.mouse.click(*target)
    pg.wait_for_timeout(200)
    sel = pg.evaluate("() => !!window.__nav.ctl.hooks.selectionBounds()")
    assert sel, "click did not select"
    # right drag pans: orientation unchanged
    s0 = state(pg)
    drag(pg, cx, cy, cx + 150, cy + 60, button="right")
    s1 = state(pg)
    assert max(abs(a - b) for a, b in zip(s0["quaternion"], s1["quaternion"])) < 1e-9 and dist(s0["position"], s1["position"]) > 1, "right drag did not pan"
    # wheel zooms toward the cursor
    d0 = dist(s1["position"], hit["p"])
    pg.mouse.move(x, y)
    for _ in range(3):
        pg.mouse.wheel(0, -100)
    pg.wait_for_timeout(700)
    assert dist(state(pg)["position"], hit["p"]) < d0, "wheel did not zoom in"
    # the choice is remembered in this browser
    saved = pg.evaluate("() => JSON.parse(localStorage.getItem('ort.navigation.v1') || '{}').mouseScheme")
    assert saved == "revizto", saved
    pg.evaluate("() => window.__nav.ctl.setScheme('navisworks')")
    return f"pivot = pressed point, dot shown, drift {math.hypot(p[0] - x, p[1] - y):.1f}px; click selected: {sel}; right drag panned; saved"


@check("Ray-marched mode draws the same model from one box, and navigation still works on it")
def t_raymarch(pg):
    pose(pg, *OVERVIEW)
    pg.evaluate("() => window.__nav.setDrawn(true)")
    box = canvas_box(pg)
    # sample model pixels in both modes and compare colours
    pts = []
    for dx in range(-240, 241, 60):
        for dy in range(-90, 91, 45):
            h = pick(pg, box["x"] + box["width"] / 2 + dx, box["y"] + box["height"] / 2 + dy)
            if h:
                pts.append((box["width"] / 2 + dx, box["height"] / 2 + dy))
    assert len(pts) >= 10, "too few model pixels"
    raster = [pg.evaluate("([x, y]) => window.__nav.pixel(x, y)", list(p)) for p in pts]
    open_panel(pg, "display")
    pg.locator(".chip", has_text="Ray-marched").click()
    close_panels(pg)
    pg.wait_for_timeout(500)
    tris = pg.evaluate("() => window.__nav.bench(1).triangles")
    ray = [pg.evaluate("([x, y]) => window.__nav.pixel(x, y)", list(p)) for p in pts]
    diffs = [max(abs(a[i] - b[i]) for i in range(3)) for a, b in zip(raster, ray)]
    close = sum(d < 40 for d in diffs) / len(diffs)
    assert tris < 1000, f"{tris} triangles in ray-marched mode"
    assert close >= 0.8, f"only {close:.0%} of sampled pixels match the raster image ({diffs})"
    # navigation reads the spatial index, so walking and picking are unchanged
    pg.evaluate("() => window.__nav.setDrawn(false)")
    pose(pg, *INSIDE)
    set_tool(pg, "7")
    settle(pg)
    p0 = state(pg)["position"]
    hold_key(pg, "w", 800)
    assert dist(p0, state(pg)["position"]) > 0.3, "walk did not move in ray-marched mode"
    pg.evaluate("() => window.__nav.setDrawn(true)")
    open_panel(pg, "display")
    pg.locator(".chip", has_text="Ray-marched").click()
    close_panels(pg)
    pg.evaluate("() => { window.__nav.ctl.setTool('orbit'); window.__nav.setDrawn(false) }")
    return f"{tris} triangles; {close:.0%} of {len(pts)} model pixels match the raster colours (median diff {sorted(diffs)[len(diffs) // 2]})"


@check("Prompt bar: search finds and flies to objects; questions are answered and highlight what they name")
def t_ask(pg):
    pose(pg, *INSIDE)  # FP1 spans the building: from the overview, framing it barely moves the camera
    bar = pg.locator("#ask-input")
    bar.click()
    pg.keyboard.type("FP1")
    pg.wait_for_timeout(200)
    first = pg.locator(".hits li button").first.inner_text()
    assert "sprinkler" in first.lower(), first
    p0 = state(pg)["position"]
    pg.locator(".hits li button").first.dispatch_event("mousedown")
    settle(pg)
    sel = pg.evaluate("() => { const b = window.__nav.ctl.hooks.selectionBounds(); return b ? b.getSize(new b.min.constructor()).toArray() : null }")
    assert sel and dist(p0, state(pg)["position"]) > 1, "search result was not selected and framed"
    bar.click()
    pg.keyboard.type("What is the lowest thing hanging over A2?")
    pg.keyboard.press("Enter")
    pg.wait_for_function("() => document.querySelector('.thread .t-actions')", timeout=20000)
    li = pg.locator(".thread li").last
    lead = li.locator(".t-lead").inner_text()
    answer, smalls = read_answer(li)
    meta = smalls[-1]
    assert "M144" in answer and "24′ 11″" in answer, answer
    assert len(lead) < 160, f"lead is not short: {lead}"
    # the object it names is numbered in the text and in the model
    assert li.locator(".ref").count() >= 1, "no numbered chip in the answer"
    assert pg.locator(".callout").count() >= 1, "no callout in the model"
    assert "Built-in tools" in meta, meta
    chip = pg.locator(".sel-chip").inner_text()
    assert "M144" in chip, chip
    pg.locator('.sel-chip button[aria-label="Clear selection"]').click()
    pg.locator('.ask-icon[aria-label="Hide answers"]').click()  # fold the answers away for the next tests
    return f"search 'FP1' -> {first.splitlines()[0]}; answer: {answer[:80]} ({meta})"


@check("Large scene: index build, picking and collision stay fast")
def t_large(pg):
    r = pg.evaluate("""() => {
        const V = window.__nav.ctl.pivot.constructor
        const n = 3_000_000, pos = new Float32Array(n * 3)
        // a 200 x 120 x 30 m hall: floor, walls, roof and 400 columns, scanned at ~2 cm
        let k = 0, s = 12345
        const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296
        for (let i = 0; i < n; i++) {
          const u = rnd(), x = rnd() * 200, z = -rnd() * 120, y = rnd() * 30
          if (u < 0.4) { pos[k++] = x; pos[k++] = 0; pos[k++] = z }
          else if (u < 0.55) { pos[k++] = x; pos[k++] = 30; pos[k++] = z }
          else if (u < 0.8) { const w = rnd() < 0.5; pos[k++] = w ? (rnd() < 0.5 ? 0 : 200) : x; pos[k++] = y; pos[k++] = w ? z : (rnd() < 0.5 ? 0 : -120) }
          else { const cx = 10 + 20 * Math.floor(rnd() * 10), cz = -10 - 10 * Math.floor(rnd() * 11), a = rnd() * 6.283
                 pos[k++] = cx + 0.3 * Math.cos(a); pos[k++] = y; pos[k++] = cz + 0.3 * Math.sin(a) }
        }
        const SI = window.__nav.ctl.index.constructor
        let t = performance.now()
        const ix = SI.fromPositions(pos, n, {})
        const build = performance.now() - t
        t = performance.now()
        let hits = 0
        for (let i = 0; i < 2000; i++) {
          const o = new V(100, 15, -60), d = new V(Math.sin(i), Math.cos(i * 0.37) * 0.8, Math.cos(i)).normalize()
          if (ix.raycast(o, d, 1e4)) hits++
        }
        const ray = (performance.now() - t) / 2000
        t = performance.now()
        for (let i = 0; i < 20000; i++) ix.boxOccupied(new V(50 + i * 0.001, 0.5, -50), new V(50.6 + i * 0.001, 1.8, -49.4))
        const box = (performance.now() - t) / 20000
        return { points: n, cell: ix.cell, cells: ix.size, build_ms: build, ray_ms: ray, hits, box_us: box * 1000 }
    }""")
    assert r["build_ms"] < 15000 and r["ray_ms"] < 2 and r["box_us"] < 200, r
    return json.dumps({k: (round(v, 3) if isinstance(v, float) else v) for k, v in r.items()})


def read_answer(li):
    """Open an answer's details; returns (lead and details as text, footer lines)."""
    btn = li.locator(".t-btn[aria-expanded]")
    if btn.get_attribute("aria-expanded") != "true":
        btn.click()
    li.locator(".t-more").wait_for(timeout=3000)
    # the text without the callout numbers on the chips
    text = li.evaluate("""el => [el.querySelector('.t-lead'), ...el.querySelectorAll('.t-more p')].map((p) => {
        const c = p.cloneNode(true); c.querySelectorAll('.ref b, .t-mark').forEach((b) => b.remove()); return c.textContent.trim()
    }).join(' ')""")
    return text, li.locator(".t-more small").all_inner_texts()


def ask(pg, q, timeout=20000):
    """Ask in the prompt bar; returns (answer, footer lines)."""
    if pg.locator('.ask-icon[aria-label="Show answers"]').count():
        pg.locator('.ask-icon[aria-label="Show answers"]').click()
    n = pg.locator(".thread li").count()
    bar = pg.locator("#ask-input")
    bar.click()
    bar.fill(q)
    pg.keyboard.press("Enter")
    pg.wait_for_function("(n) => document.querySelectorAll('.thread li').length > n && document.querySelectorAll('.thread li')[n].querySelector('.t-actions')", arg=n, timeout=timeout)
    return read_answer(pg.locator(".thread li").nth(n))


@check("Measure: two clicks give a distance in feet and inches, with its horizontal and vertical parts")
def t_measure(pg):
    pose(pg, *INSIDE)
    set_tool(pg, "m")
    assert state(pg)["tool"] == "measure"
    x, y = centre(pg)
    b = canvas_box(pg)
    pg.mouse.click(x - b["width"] * 0.2, y + b["height"] * 0.3)
    pg.mouse.click(x + b["width"] * 0.15, y - b["height"] * 0.1)
    pg.wait_for_timeout(300)
    labels = pg.locator(".measure-label:not(.pin-label)").all_inner_texts()
    assert len(labels) == 1 and "′" in labels[0], labels
    pg.locator(".nav-hud .chip").click()  # Clear
    assert pg.locator(".measure-label:not(.pin-label)").count() == 0
    pg.keyboard.press("Escape")
    return labels[0].replace("\n", " ")


@check("Point tool and Points panel: exact voxel (X, Y, Z ft, cell, layer); typed coordinates; asked about by name")
def t_points(pg):
    pose(pg, *INSIDE)
    x, y = centre(pg)
    pg.mouse.move(x, y + 40)
    pg.wait_for_timeout(400)
    probe = pg.locator(".probe-hud").inner_text()
    assert "X " in probe and "layer" in probe, probe
    set_tool(pg, "p")
    pg.mouse.click(x, y + 40)
    pg.wait_for_timeout(300)
    open_panel(pg, "points")
    pins = pg.locator(".pins-list li").all_inner_texts()
    assert len(pins) == 1 and "layer" in pins[0] and "P1" in pins[0], pins
    pg.locator('input[aria-label="X in feet"]').fill("40")
    pg.locator('input[aria-label="Y in feet"]').fill("40")
    pg.locator('input[aria-label="Z in feet"]').fill("10")
    pg.locator(".pop button[type=submit]").click()
    pg.wait_for_timeout(300)
    assert pg.locator(".pins-list li").count() == 2
    pg.keyboard.press("Escape")
    close_panels(pg)
    answer, _ = ask(pg, "What is at P2?")
    assert "P2" in answer and "layer" in answer and "clear above" in answer.lower() or "Nothing above" in answer, answer
    a3, _ = ask(pg, "what is at point 20, 30, 0.5")
    assert "x 20" in a3, a3
    open_panel(pg, "points")
    for _ in range(3):
        pg.locator(".pins-list .view-del").first.click()
    close_panels(pg)
    return f"{probe.splitlines()[0]} | {pins[0].splitlines()[0]} | {answer[:110]}"


@check("Layer slider steps through the voxel layers (section by layer, number and height shown)")
def t_layers(pg):
    hi = pg.locator('.layer-handle.hi')
    n0 = int(hi.get_attribute("aria-valuenow"))
    hi.focus()
    for _ in range(4):
        pg.keyboard.press("Shift+ArrowDown")
    pg.keyboard.press("ArrowDown")
    n1 = int(hi.get_attribute("aria-valuenow"))
    clip = pg.evaluate("() => window.__nav.ctl.index.clipY")
    assert n1 == n0 - 41 and clip, (n0, n1, clip)
    tag = hi.get_attribute("aria-valuetext")
    pg.locator(".layer-all").click()
    assert pg.evaluate("() => window.__nav.ctl.index.clipY") is None
    return f"{n0} layers; top handle -> {tag}"


@check("Guided route: 'take me to the nearest exit' draws a floor route; Walk it follows it in first person")
def t_route(pg):
    pose(pg, *INSIDE)
    answer, _ = ask(pg, "Take me to the nearest exit")
    assert answer.startswith("Route to door"), answer
    chip = pg.locator(".route-chip").inner_text()
    settle(pg)
    p0 = state(pg)["position"]
    pg.locator(".route-chip button", has_text="Walk it").click()
    pg.wait_for_function("() => window.__nav.state().following", timeout=5000)
    pg.wait_for_timeout(2500)
    moved = dist(p0, state(pg)["position"])
    assert moved > 1, moved
    pg.keyboard.press("Escape")
    pg.wait_for_function("() => !window.__nav.state().following", timeout=3000)
    pg.locator('.route-chip button[aria-label="Clear route"]').click()
    set_tool(pg, "2")
    return f"{answer[:90]} | moved {moved:.1f} m"


@check("Layout check: a what-if box on open floor, checked for clashes and headroom")
def t_fitcheck(pg):
    answer, _ = ask(pg, "Will a 10 x 8 x 12 ft crate fit on open floor?")
    assert "fits" in answer and ("headroom" in answer or "nothing above" in answer), answer
    open_panel(pg, "layout")
    res = pg.locator(".fit-result").inner_text()
    assert "Fits" in res, res
    pg.locator('input[aria-label="Height in feet"]').fill("40")
    pg.wait_for_timeout(200)
    res2 = pg.locator(".fit-result").inner_text()
    assert "clash" in res2, res2
    pg.locator(".pop button", has_text="Clear").click()
    close_panels(pg)
    return f"{answer[:100]} | 40 ft tall: {res2.splitlines()[0]}"


@check("View grounding: 'what am I looking at' names the objects in view, without moving the camera")
def t_view(pg):
    pose(pg, *INSIDE)
    p0 = state(pg)["position"]
    answer, meta = ask(pg, "What am I looking at?")
    assert answer.startswith("You're looking at") and "In view" in answer and "%" in answer, answer
    # the objects it names are numbered in the text and in the model; a chip flies to its object
    li = pg.locator(".thread li").last
    chips = li.locator(".t-lead .ref")
    assert chips.count() >= 2, "no numbered chips"
    callouts = pg.locator(".callout")
    assert callouts.count() >= chips.count(), (callouts.count(), chips.count())
    assert dist(p0, state(pg)["position"]) < 0.01, "the camera moved"
    chips.nth(1).click()
    settle(pg)
    assert dist(p0, state(pg)["position"]) > 0.5, "the chip did not fly to its object"
    assert "on" in (pg.locator(".callout.on").get_attribute("class") or ""), "the chip's callout is not marked"
    pg.evaluate("(p) => window.__nav.ctl.camera.position.set(...p)", p0)
    assert dist(p0, state(pg)["position"]) < 0.01
    return answer[:120]


@check("Saved views: save, move away, go back; a flythrough plays them in order")
def t_views(pg):
    pose(pg, *INSIDE)
    open_panel(pg, "views")
    pg.locator(".pop button", has_text="Save this view").click()
    p0 = state(pg)["position"]
    pose(pg, *OVERVIEW)
    pg.locator(".pop button", has_text="Save this view").click()
    pg.locator(".views-list .view-go").first.click()
    settle(pg)
    back = dist(p0, state(pg)["position"])
    assert back < 0.05, back
    pg.locator(".pop button", has_text="Play tour").click()
    pg.wait_for_timeout(500)
    assert pg.locator(".pop button", has_text="Stop tour").count() == 1
    pg.locator(".pop button", has_text="Stop tour").click()
    for _ in range(2):
        pg.locator(".views-list .view-del").first.click()
    close_panels(pg)
    return f"returned within {back * 100:.1f} cm"


@check("Clash tests: run on their own, report closest calls, find clashes when a limit tightens, show one, track status, export")
def t_clash(pg):
    pose(pg, *OVERVIEW)
    open_panel(pg, "clash")
    pg.wait_for_function("() => document.querySelectorAll('.clash-tests li').length === 6 && document.querySelector('.clash-tests .ct-count.ok')", timeout=8000)
    counts = pg.locator(".clash-tests .ct-count").all_inner_texts()
    assert counts == ["✓"] * 6, counts  # the sample is clean
    closest = pg.locator(".clash-tests li").nth(3).locator("small").inner_text()
    assert closest.startswith("Closest:") and "R2" in closest, closest
    # ask: answered locally from the clash engine
    close_panels(pg)
    lead_text, _ = ask(pg, "Are there any clashes?")
    assert lead_text.startswith("No clashes in 6 tests") and "closest call" in lead_text, lead_text
    # tighten the clearance over racks to 24 in: the lights and trays 20 in over R2 now fail
    open_panel(pg, "clash")
    box = pg.locator('.clash-tests input[type=number]').nth(3)
    box.fill("24")
    pg.wait_for_function("() => document.querySelectorAll('.clash-list li').length > 0", timeout=8000)
    n = pg.locator(".clash-list li").count()
    first = pg.locator(".clash-list li").first
    label = first.locator("button span").inner_text()
    p0 = state(pg)["position"]
    first.locator("button").click()
    settle(pg)
    assert dist(p0, state(pg)["position"]) > 1, "did not fly to the clash"
    assert pg.locator(".callout").count() >= 1, "the clash objects are not numbered in the model"
    # status: approve the first; the open count drops
    first.locator("select").select_option("approved")
    pg.wait_for_timeout(200)
    open_after = pg.locator(".clash-list li").count()
    assert open_after == n - 1, (n, open_after)
    with pg.expect_download() as dl:
        pg.locator(".pop button", has_text="Export CSV").click()
    csv = open(dl.value.path(), encoding="utf-8").read()
    assert csv.startswith('"Clash","Test","Status"') and "approved" in csv, csv[:200]
    # put it back
    if not pg.evaluate("() => document.querySelector('.clash-setup').open"):
        pg.locator(".clash-setup summary").click()
    pg.locator('.clash-tests input[type=number]').nth(3).fill("12")
    pg.wait_for_timeout(500)
    close_panels(pg)
    return f"clean sample: 6 tests pass ({closest}); at 24 in: {n} clashes, first {label}; approved one; CSV {len(csv.splitlines()) - 1} rows"


@check("Built-in model: answers plain questions about systems, counts and extremes without Claude")
def t_local(pg):
    out = []
    for q, want in [("where are all the FP pipes?", "10 pipes of FP1"),
                    ("Show me the lowest and highest system in the model.", "Lowest: LT1"),
                    ("how many rack are here", "There are 4 racks"),
                    ("what is the longest duct", "The longest duct is M140")]:
        text, foot = ask(pg, q)
        assert want in text, (q, text)
        out.append(text.split(".")[0])
    return " | ".join(out)


@check("Knowledge graph: crates are counted, filtered and found by synonym; SPARQL console; rule findings")
def t_knowledge(pg):
    text, _ = ask(pg, "How many crates are there?")
    assert text.startswith("There are 337 loads (crates)"), text
    assert "330 in rack slots, 7 on floor pallets" in text, text
    text2, _ = ask(pg, "how many boxes in R2 on level 3")
    assert "28 loads (crates) in R2, level 3" in text2, text2
    text3, _ = ask(pg, "how many goods are there")
    assert "337" in text3, text3
    # search understands the synonym
    bar = pg.locator("#ask-input")
    bar.click()
    bar.fill("crates")
    pg.wait_for_timeout(250)
    hit = pg.locator(".hits li button").first.inner_text()
    assert "load" in hit.lower() and "337" in hit, hit
    bar.fill("")
    pg.keyboard.press("Escape")
    # the panel: findings and a query
    open_panel(pg, "kg")
    findings = pg.locator(".kg-findings li").count()
    assert findings == 4, findings
    pg.locator(".kg-examples").select_option(index=2)  # empty slots on level 3 of R2
    pg.locator(".pop button", has_text="Run").first.click()
    pg.wait_for_selector(".kg-table tbody tr", timeout=5000)
    rows = pg.locator(".kg-table tbody tr").count()
    assert rows == 12, rows
    pg.locator(".kg-query").fill("SELECT (COUNT(?x) AS ?n) WHERE { ?x a ort:OccupiedSlot }")
    pg.locator(".pop button", has_text="Run").first.click()
    pg.wait_for_timeout(200)
    occ = pg.locator(".kg-table tbody td").first.inner_text()
    assert occ == "330", occ
    pg.locator(".kg-query").fill("SELECT ?x WHERE { ?x a }")
    pg.locator(".pop button", has_text="Run").first.click()
    err = pg.locator(".pop .status.error").inner_text()
    assert err.startswith("SPARQL:"), err
    close_panels(pg)
    return f"{text.splitlines()[0]} | {text2} | {findings} findings; empty slots R2 L3: {rows}; occupied slots: {occ}"


@check("Labels: filter query, relabel with review, crop to selection, exports (JSON and a MuJoCo scene)")
def t_labels(pg):
    bar = pg.locator("#ask-input")
    bar.click()
    bar.fill("class:rack AND conf<95")
    pg.wait_for_timeout(200)
    first = pg.locator(".hits li button").first.inner_text()
    assert first.startswith("4 matches"), first
    bar.fill("R2")
    pg.wait_for_timeout(150)
    pg.locator(".hits li button").first.dispatch_event("mousedown")
    settle(pg)
    open_panel(pg, "info")
    pg.locator(".label-edit select").first.select_option("equipment")
    pg.wait_for_timeout(300)
    cls = pg.evaluate("() => window.__nav.ctl.hooks.selectionBounds() && document.querySelector('.label-edit select').value")
    assert cls == "equipment", cls
    pg.locator(".pop button", has_text="Crop to selection").click()
    assert pg.evaluate("() => !!window.__nav.ctl.index.clipBox")
    pg.locator(".pop button", has_text="Clear crop").click()
    assert not pg.evaluate("() => !!window.__nav.ctl.index.clipBox")
    open_panel(pg, "objects")
    foot = pg.locator(".label-foot span").inner_text()
    assert foot.startswith("1 corrected"), foot
    with pg.expect_download() as dl:
        pg.locator(".label-foot button", has_text="MuJoCo scene").click()
    import xml.etree.ElementTree as ET
    root = ET.parse(dl.value.path()).getroot()
    bodies = root.findall(".//body")
    geoms = root.findall(".//geom")
    assert root.tag == "mujoco" and len(bodies) >= 10 and all(b.find("freejoint") is not None for b in bodies), len(bodies)
    with pg.expect_download() as dl2:
        pg.locator(".label-foot button", has_text="Labels JSON").click()
    data = json.load(open(dl2.value.path()))
    r2 = next(o for o in data["objects"] if o["id"] == "R2")
    assert r2["class"] == "equipment" and r2["corrected_from"] == "rack", r2
    # put it back
    open_panel(pg, "info")
    pg.locator(".label-edit select").first.select_option("rack")
    pg.locator(".pop button", has_text="Reviewed").click()
    open_panel(pg, "objects")
    assert pg.locator(".label-foot span").inner_text().startswith("0 corrected")
    close_panels(pg)
    pg.locator('.sel-chip button[aria-label="Clear selection"]').click()
    return f"filter -> {first.splitlines()[0]}; MJCF {len(geoms)} geoms, {len(bodies)} free bodies; R2 exported as {r2['class']} (was {r2['corrected_from']})"


def main() -> int:
    with sync_playwright() as pw:
        b = pw.chromium.launch(args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
        pg = b.new_page(viewport={"width": 1180, "height": 720}, accept_downloads=True)
        errors: list[str] = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        t0 = time.time()
        pg.goto(f"{URL}/?sample=warehouse&quality=low")  # software WebGL: no shadows, 1x pixels
        pg.wait_for_function("() => window.__nav && window.__nav.index() && window.__nav.index().cells > 1000", timeout=180_000)
        pg.wait_for_timeout(1000)
        load = time.time() - t0
        # Software WebGL draws the 600k-voxel model at about 1 frame/s, and walking integrates real time
        # per frame. Navigation reads the spatial index, not the drawn mesh, so the tests hide the mesh
        # (screenshots show it again) to keep frames fast.
        pg.evaluate("() => window.__nav.setDrawn(false)")
        for t in [t_toolbar, t_orbit, t_orbit_axes, t_pivot_click, t_pan, t_zoom_cursor, t_zoom_window, t_fit, t_walk,
                  t_walk_collision, t_walk_rack, t_fly, t_look_around, t_look_at, t_viewcube, t_switch, t_dblclick,
                  t_walk_drive, t_revizto, t_raymarch, t_ask, t_measure, t_points, t_layers, t_route, t_fitcheck, t_view,
                  t_views, t_labels, t_clash, t_local, t_knowledge, t_large]:
            if ONLY and t.__name__ not in ONLY:
                continue
            t(pg)
        b.close()
    width = max(len(n) for n, _, _ in results)
    print(f"sample warehouse loaded in {load:.1f}s; page errors: {errors or 'none'}")
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name.ljust(width)}  {detail.splitlines()[0] if ok else detail}")
    fails = sum(not ok for _, ok, _ in results) + len(errors)
    print(f"\n{len(results) - sum(not ok for _, ok, _ in results)}/{len(results)} passed")
    return fails


if __name__ == "__main__":
    sys.exit(main())
