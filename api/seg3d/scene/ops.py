"""Warehouse operations planning on the scanned building: forklift routing, put-away slotting, dispatch,
fleet sizing and bottlenecks. The CPU counterpart of what NVIDIA cuOpt does on a GPU (vehicle routing with
time windows), sized for one building's day.

    site = build_site(scene)                     # floor graph, dock points, rack slots
    day = plan_day(site, forklifts=4)            # optimized; strategy="baseline" for the simple rules
    fleet = fleet_size(site)                     # forklifts needed so no trailer leaves with pallets left
    report = bottlenecks(site, day)

- routes: shortest paths on the scene's floor grid for a forklift (1.2 m wide, 0.15 m margin), around racks,
  columns, pallets on the floor and anything else the scan found, whichever way the aisles run
- trucks: the web app's dock schedule (web/src/viewer/OpsSim.ts, same seeded hash): trailers at the dock doors,
  unloaded in the morning (put-away), loaded in the afternoon (picks of pallets put away that day)
- baseline: the web app's rules (any free forklift takes a random docked trailer's next pallet; random empty
  slot); optimized: the most urgent trailer first (least slack to its departure), the open slot nearest its
  door (travel + lift time), the pallet to pick nearest the outbound door
- missed pallets: pallets still to move when their trailer leaves (39 min after arrival), split into late (the
  fleet could not get to them), no stock (an outbound trailer ships pallets put away that day, as in the web
  app, and there were none left) and no space (no open slot for an inbound pallet)

Times are seconds from midnight inside, milliseconds in plan_day's output (the web app's units).
"""
from __future__ import annotations

import math
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

import numpy as np

SPEED = 2.2          # m/s, about 5 mph
LIFT = 0.45          # m/s
HANDLE = 12.0        # s to pick or set down a pallet
TURN = 1.5           # s per corner
FORKLIFT_W = 1.2     # m
MARGIN = 0.1         # m each side
CELL = 0.5           # m, planning grid
DOCK_MIN_W = 2.4     # m, narrower openings are personnel doors
AISLE_MIN_W = 3.3    # m, right-angle stacking aisle for a counterbalance forklift
# a trailer's visit, minutes from arrival (OpsSim.ts TRUCK)
TRUCK = {"road": 2, "pivot": 0.6, "back": 2.4, "dockOut": 38, "pull": 2, "pivot2": 0.6, "leave": 2.5}
DOCK_START = (TRUCK["road"] + TRUCK["pivot"] + TRUCK["back"]) * 60
DOCK_END = DOCK_START + TRUCK["dockOut"] * 60
CUTOFF = DOCK_END - 4 * 60  # last moment to start a pallet for this trailer
DAY = (6 * 3600, 20 * 3600)


def jshash(n: float) -> float:
    """OpsSim.ts hash(): the same seeded numbers as the web app."""
    M = 0xFFFFFFFF
    x = ((int(math.trunc(n)) & M) * 0x9E3779B1) & M
    x ^= 0x7F4A7C15
    x = ((x ^ (x >> 15)) * 0x2C1B3C6D) & M
    x = ((x ^ (x >> 12)) * 0x297A2D39) & M
    return ((x ^ (x >> 15)) & M) / 4294967296


@dataclass
class Site:
    cell: float
    ox: float
    oy: float
    T: np.ndarray                 # traversable [j, i]
    idx: np.ndarray               # node index per cell, -1 blocked
    G: Any                        # scipy csr graph
    xy: np.ndarray                # node centres (n, 2)
    docks: list[dict[str, Any]]   # {id, index (in scene doors), xy, node}
    slots: list[dict[str, Any]]   # {id, rack, level, xyz, node (or -1), occupied, index (OpsSim slot order)}
    aisles: list[dict[str, Any]]
    unreachable: list[str] = field(default_factory=list)
    _trees: OrderedDict = field(default_factory=OrderedDict)

    # ------------------------------------------------------------------ shortest paths
    def tree(self, src: int) -> tuple[np.ndarray, np.ndarray]:
        """(distance m, predecessor) from node src, cached (the docks' trees are kept, slots' are LRU)."""
        if src in self._trees:
            self._trees.move_to_end(src)
            return self._trees[src]
        from scipy.sparse.csgraph import dijkstra

        d, p = dijkstra(self.G, directed=False, indices=src, return_predecessors=True)
        self._trees[src] = (d.astype(np.float32), p.astype(np.int32))
        keep = {k["node"] for k in self.docks}
        while len(self._trees) > 320:
            for k in self._trees:
                if k not in keep:
                    del self._trees[k]
                    break
            else:
                break
        return self._trees[src]

    def dist(self, a: int, b: int) -> float:
        if a == b:
            return 0.0
        if b in self._trees and a not in self._trees:  # undirected: use whichever end has a tree
            a, b = b, a
        return float(self.tree(a)[0][b])

    def path(self, a: int, b: int) -> list[tuple[float, float]]:
        """Polyline a -> b (metres), corners only."""
        if a == b:
            return [tuple(self.xy[a])]
        flip = b in self._trees and a not in self._trees
        root, leaf = (b, a) if flip else (a, b)
        _, pred = self.tree(root)
        nodes = [leaf]
        while nodes[-1] != root:
            nxt = int(pred[nodes[-1]])
            if nxt < 0:
                return [tuple(self.xy[a]), tuple(self.xy[b])]
            nodes.append(nxt)
        pts = self.xy[nodes if flip else nodes[::-1]]
        return [tuple(p) for p in _simplify(pts, self)]

    def node_at(self, x: float, y: float) -> int:
        """The nearest traversable node to a floor point."""
        d = np.hypot(self.xy[:, 0] - x, self.xy[:, 1] - y)
        return int(np.argmin(d))


def _clear(site: Site, a: np.ndarray, b: np.ndarray) -> bool:
    """True when the straight run a -> b stays on drivable cells (sampled every quarter cell)."""
    n = max(2, int(math.hypot(b[0] - a[0], b[1] - a[1]) / (site.cell / 4)) + 2)
    u = np.arange(n) / (n - 1)
    i = ((a[0] + (b[0] - a[0]) * u - site.ox) // site.cell).astype(np.int64)
    j = ((a[1] + (b[1] - a[1]) * u - site.oy) // site.cell).astype(np.int64)
    H, W = site.T.shape
    if i.min() < 0 or j.min() < 0 or i.max() >= W or j.max() >= H:
        return False
    return bool(site.T[j, i].all())


def _simplify(pts: np.ndarray, site: Site) -> np.ndarray:
    """Grid staircase -> straight runs. The grid path's corners first (where its step changes), then string
    pulling over them: from each kept point, jump to the furthest corner in line of sight."""
    if len(pts) <= 2:
        return pts
    step = np.round(np.diff(pts, axis=0) / site.cell).astype(np.int64)
    turn = np.flatnonzero((step[1:] != step[:-1]).any(axis=1)) + 1
    c = pts[np.r_[0, turn, len(pts) - 1]]
    out = [c[0]]
    k = 0
    while k < len(c) - 1:
        nxt = k + 1
        for m in range(len(c) - 1, k + 1, -1):
            if _clear(site, c[k], c[m]):
                nxt = m
                break
        out.append(c[nxt])
        k = nxt
    return np.array(out)


def build_site(scene: dict[str, Any], forklift_width: float = FORKLIFT_W, margin: float = MARGIN) -> Site:
    """Floor graph for a forklift, dock points at the loading doors, every rack slot and the floor node it is
    served from. scene: the metric scene graph (scene frame, Z up)."""
    from ..accel import ndimage  # SciPy, or CuPy on an NVIDIA GPU
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    from .tools import SceneTools

    st = SceneTools(scene)
    clear = forklift_width / 2 + margin
    _, _, _, edt, _ = st._graph(clear)  # distance to the nearest obstacle, door openings measured
    # _graph puts an obstacle's surface at the near edge of its cell (conservative by a cell per side, right for
    # a doorway check); for driving, take it at the cell centre, the unbiased estimate
    edt = np.where(edt > 0, edt + st.cell / 2, 0.0)
    k = max(1, int(round(CELL / st.cell)))
    ny, nx = edt.shape[0] // k, edt.shape[1] // k
    c0, c1 = (k - 1) // 2, k // 2 + 1  # the fine cell(s) at each planning cell's centre
    e = edt[: ny * k, : nx * k].reshape(ny, k, nx, k)[:, c0:c1, :, c0:c1].min(axis=(1, 3))
    T = e >= clear - 1e-6
    cell = st.cell * k
    ox, oy = st.ox, st.oy
    # inside the building only (never round the outside through the doors)
    ext = [w for w in scene.get("walls", []) if w.get("kind", "exterior") == "exterior"]
    if ext:
        P = np.array([w[s] for w in ext for s in ("start", "end")], float)
        lo, hi = P.min(0), P.max(0)
        ii, jj = np.meshgrid(np.arange(nx), np.arange(ny))
        cx, cy = ox + (ii + 0.5) * cell, oy + (jj + 0.5) * cell
        T &= (cx > lo[0]) & (cx < hi[0]) & (cy > lo[1]) & (cy < hi[1])
    idx = -np.ones(T.shape, np.int64)
    idx[T] = np.arange(int(T.sum()))
    rows, cols, w = [], [], []
    for dj, di, cost in ((0, 1, 1.0), (1, 0, 1.0), (1, 1, math.sqrt(2)), (1, -1, math.sqrt(2))):
        a, b = (idx[: ny - dj, : nx - di], idx[dj:, di:]) if di >= 0 else (idx[: ny - dj, 1:], idx[dj:, : nx - 1])
        m = (a >= 0) & (b >= 0)
        rows.append(a[m]); cols.append(b[m]); w.append(np.full(int(m.sum()), cost * cell))
    r, c, ww = np.concatenate(rows), np.concatenate(cols), np.concatenate(w)
    n = int(T.sum())
    G = coo_matrix((np.r_[ww, ww], (np.r_[r, c], np.r_[c, r])), shape=(n, n)).tocsr()
    # keep the largest connected floor (the hall); islands behind racks are not drivable
    comp = connected_components(G, directed=False)[1]
    main = np.bincount(comp).argmax() if n else 0
    keep = comp == main
    if n and not keep.all():
        T[T] = keep
        idx = -np.ones(T.shape, np.int64)
        idx[T] = np.arange(int(T.sum()))
        G = G[keep][:, keep]
    cells = np.argwhere(T)
    xy = np.c_[ox + (cells[:, 1] + 0.5) * cell, oy + (cells[:, 0] + 0.5) * cell]
    site = Site(cell, ox, oy, T, idx, G, xy, [], [], scene.get("aisles", []))
    if not len(xy):
        return site
    # nearest drivable node for any cell: one distance transform
    _, (nj, ni) = ndimage.distance_transform_edt(~T, return_indices=True)

    def nearest(x: float, y: float, reach: float) -> int:
        i = min(max(int((x - ox) // cell), 0), nx - 1)
        j = min(max(int((y - oy) // cell), 0), ny - 1)
        jj_, ii_ = nj[j, i], ni[j, i]
        if math.hypot((ii_ - i) * cell, (jj_ - j) * cell) > reach:
            return -1
        return int(idx[jj_, ii_])

    centre = xy.mean(0)
    walls = {w_["id"]: w_ for w_ in scene.get("walls", [])}
    doors = scene.get("doors", [])
    wide = [d for d in doors if float(d.get("width", 0)) >= DOCK_MIN_W] or doors
    for d in wide:
        c = np.asarray(d["center"][:2], float)
        wl = walls.get(d.get("wall"))
        if wl is not None:
            t = np.asarray(wl["end"], float) - np.asarray(wl["start"], float)
            nrm = np.array([-t[1], t[0]]) / max(np.linalg.norm(t), 1e-9)
            if np.dot(centre - c, nrm) < 0:
                nrm = -nrm
        else:
            nrm = (centre - c) / max(np.linalg.norm(centre - c), 1e-9)
        p = c + nrm * 1.5
        node = nearest(p[0], p[1], 4.0)
        if node >= 0:
            site.docks.append({"id": d["id"], "index": doors.index(d), "xy": site.xy[node].tolist(), "node": node,
                               "h_out": math.atan2(-nrm[1], -nrm[0])})  # heading that faces the door
    unreachable = set()
    for o in scene.get("objects", []):
        if o["class"] != "rack" or not (o.get("rack") or {}).get("slots"):
            continue
        for s in o["rack"]["slots"]:
            sid = f"{o['id']}-{s['bay']}-{s['level']}-{s['side']}"  # OpsSim.ts slot ids
            node = nearest(s["center"][0], s["center"][1], 3.0)
            if node < 0:
                unreachable.add(o["id"])
            site.slots.append({"id": sid, "rack": o["id"], "level": s["level"], "xyz": list(s["center"]), "node": node,
                               "occupied": bool(s.get("occupied")), "index": len(site.slots)})
    site.unreachable = sorted(unreachable)
    return site


# ---------------------------------------------------------------------------------------------- the day


def trucks(site: Site) -> list[dict[str, Any]]:
    """OpsSim.ts planDay's trailers: one stream per dock door, inbound before 1 pm, outbound after."""
    out = []
    for d, _ in enumerate(site.docks):
        a = 6 * 60 + d * 17
        while a < 19 * 60:
            out.append({"door": d, "arrive": a * 60.0, "kind": "inbound" if a < 13 * 60 else "outbound",
                        "pallets": 6 + int(jshash(a + d) * 8), "colour": int(jshash(a * 3 + d) * 6)})
            a += 50 + int(jshash(d * 97 + a) * 14)
    return out


def _lift(z: float) -> float:
    return max(0.0, z - 0.55) / LIFT


def _drive_time(d: float) -> float:
    """Seconds for a leg of d metres: travel plus a fixed allowance for turning in and out."""
    return 0.0 if d < 1e-3 else d / SPEED + 2 * TURN


def plan_day(site: Site, forklifts: int | None = None, strategy: str = "optimized", keys: bool = True) -> dict[str, Any]:
    """Simulate the day. Returns trucks, tasks (with OpsSim keyframes when keys), the slots filled, and KPIs."""
    if strategy not in ("optimized", "baseline"):
        raise ValueError("strategy must be optimized or baseline")
    nd = len(site.docks)
    n = forklifts or max(2, min(4, nd + 1))
    trs = trucks(site)
    reach = [s for s in site.slots if s["node"] >= 0]
    empty = [s for s in reach if not s["occupied"]]
    if strategy == "baseline":
        empty.sort(key=lambda s: jshash(s["index"]))
    taken: set[int] = set()
    filled_today: list[dict] = []
    filled: list[dict] = []
    tasks: list[dict] = []
    served = [0] * len(trs)
    short = [0] * len(trs)  # pallets a trailer could not have: no stock to ship / no open slot
    cursor = [DAY[0] + f * 75.0 for f in range(n)]
    pos = [site.docks[f % nd]["node"] if nd else 0 for f in range(n)]
    busy = [0.0] * n
    km_empty = km_loaded = 0.0
    dock_d = [site.tree(dk["node"])[0] for dk in site.docks]  # distance from each dock to every node
    # optimized put-away: each door's open slots, cheapest first (drive + lift)
    by_cost = [sorted(empty, key=lambda s: float(dd[s["node"]]) / SPEED + _lift(s["xyz"][2])) for dd in dock_d]
    ptr = [0] * nd

    def leg(a: int, b: int) -> tuple[float, float, list]:
        d = site.dist(a, b)
        return d, _drive_time(d), (site.path(a, b) if keys else [])

    guard = 0
    while guard < 20000 and nd and reach:
        guard += 1
        f = int(np.argmin(cursor))
        t = cursor[f]
        if t >= DAY[1]:
            break
        avail = [k for k, tr in enumerate(trs) if tr["arrive"] + DOCK_START <= t < tr["arrive"] + CUTOFF
                 and served[k] < tr["pallets"]]
        if not avail:
            later = [tr["arrive"] + DOCK_START for k, tr in enumerate(trs)
                     if tr["arrive"] + DOCK_START > t and served[k] < tr["pallets"]]
            cursor[f] = min(later) if later and strategy == "optimized" else t + 60
            continue
        if strategy == "baseline":
            k = avail[int(jshash(t + f) * len(avail))]
            tr = trs[k]
            if tr["kind"] == "inbound":
                while empty and empty[0]["index"] in taken:
                    empty.pop(0)
                slot = empty.pop(0) if empty else None
            else:
                slot = filled_today.pop(int(jshash(t + 7) * len(filled_today))) if filled_today else None
        else:
            # most urgent trailer: least slack once its remaining pallets are shared out over the fleet
            def slack(k: int) -> float:
                tr = trs[k]
                left = tr["pallets"] - served[k]
                return tr["arrive"] + CUTOFF - t - left * 150.0 / n
            k = min(avail, key=lambda k: (slack(k), site.dist(pos[f], site.docks[trs[k]["door"]]["node"])))
            tr = trs[k]
            dd = dock_d[tr["door"]]
            slot = None
            if tr["kind"] == "inbound":
                cand = by_cost[tr["door"]]
                while ptr[tr["door"]] < len(cand) and cand[ptr[tr["door"]]]["index"] in taken:
                    ptr[tr["door"]] += 1
                if ptr[tr["door"]] < len(cand):
                    slot = cand[ptr[tr["door"]]]
            elif filled_today:
                j = min(range(len(filled_today)),
                        key=lambda j: float(dd[filled_today[j]["node"]]) / SPEED + _lift(filled_today[j]["xyz"][2]))
                slot = filled_today.pop(j)
        if slot is None:
            short[k] = tr["pallets"] - served[k]
            served[k] = tr["pallets"]
            continue
        served[k] += 1
        taken.add(slot["index"])
        dock = site.docks[tr["door"]]
        inbound = tr["kind"] == "inbound"
        a, b = (dock["node"], slot["node"]) if inbound else (slot["node"], dock["node"])
        d0, t0, p0 = leg(pos[f], a)
        d1, t1, p1 = leg(a, b)
        lift = _lift(slot["xyz"][2])
        dur = t0 + HANDLE + t1 + 2 * lift + HANDLE
        km_empty += d0 / 1000
        km_loaded += d1 / 1000
        task = {"forklift": f, "kind": "putaway" if inbound else "pick", "slot": slot["index"], "slot_id": slot["id"],
                "door": dock["index"], "door_id": dock["id"], "truck": k, "t0": t, "t1": t + dur,
                "empty_m": round(d0, 1), "loaded_m": round(d1, 1)}
        if keys:
            task["keys"] = _keyframes(t, (p0, t0), (p1, t1), slot, dock, inbound, lift)
        tasks.append(task)
        set_down = t + t0 + HANDLE + t1 + lift + HANDLE if inbound else None
        if inbound:
            filled.append({"slot": slot["index"], "from": set_down, "to": None})
            filled_today.append(slot)
        else:
            f0 = next((x for x in filled if x["slot"] == slot["index"] and x["to"] is None), None)
            if f0:
                f0["to"] = t + t0 + lift + HANDLE
        pos[f] = b
        busy[f] += dur
        cursor[f] = t + dur + 8.0

    planned = sum(tr["pallets"] for tr in trs)
    moved = len(tasks)
    per_truck = np.bincount([x["truck"] for x in tasks], minlength=len(trs)) if tasks else np.zeros(len(trs), int)
    missed_by_truck = [max(0, tr["pallets"] - int(per_truck[k])) for k, tr in enumerate(trs)]
    no_stock = sum(short[k] for k, tr in enumerate(trs) if tr["kind"] == "outbound")
    no_space = sum(short[k] for k, tr in enumerate(trs) if tr["kind"] == "inbound")
    shift = DAY[1] - DAY[0]
    kpis = {"strategy": strategy, "forklifts": n, "dock_doors": nd, "trucks": len(trs), "pallets_planned": planned,
            "pallets_moved": moved, "pallets_missed": int(sum(missed_by_truck)),
            "missed_late": int(sum(missed_by_truck)) - no_stock - no_space, "missed_no_stock": no_stock,
            "missed_no_space": no_space,
            "trucks_fully_served": sum(1 for m in missed_by_truck if m == 0),
            "travel_km_empty": round(km_empty, 2), "travel_km_loaded": round(km_loaded, 2),
            "travel_m_per_pallet": round((km_empty + km_loaded) * 1000 / max(moved, 1), 1),
            "mean_task_min": round(float(np.mean([x["t1"] - x["t0"] for x in tasks])) / 60, 2) if tasks else 0,
            "utilization": round(float(np.mean(busy)) / shift, 3),
            "unreachable_racks": site.unreachable}
    ms = lambda v: None if v is None else int(round(v * 1000))  # noqa: E731
    out_trucks = [{**tr, "arrive": ms(tr["arrive"]), "door": site.docks[tr["door"]]["index"],
                   "door_id": site.docks[tr["door"]]["id"], "missed": missed_by_truck[k]} for k, tr in enumerate(trs)]
    for x in tasks:
        x["t0"], x["t1"] = ms(x["t0"]), ms(x["t1"])
        for kf in x.get("keys", []):  # millimetres and milliradians are plenty for playback
            kf.update(t=ms(kf["t"]), x=round(kf["x"], 3), y=round(kf["y"], 3), h=round(kf["h"], 3), z=round(kf["z"], 3))
    for x in filled:
        x["from"], x["to"] = ms(x["from"]), ms(x["to"])
    return {"trucks": out_trucks, "tasks": tasks, "filled": filled, "kpis": kpis,
            "docks": [{"id": dk["id"], "index": dk["index"], "xy": dk["xy"]} for dk in site.docks]}


def _keyframes(t: float, leg0: tuple, leg1: tuple, slot: dict, dock: dict, inbound: bool, lift: float) -> list[dict]:
    """OpsSim.ts Task keys: time (s here), x, y, heading, fork height, carrying. leg0/leg1: (polyline, seconds)
    for the empty and the loaded drive; the keys end at the task's planned end."""
    keys: list[dict] = []
    p0, p1 = leg0[0], leg1[0]

    def drive(leg: tuple, t: float, z: float, load: bool) -> float:
        pts, dur = leg
        segs = [((ax, ay), (bx, by)) for (ax, ay), (bx, by) in zip(pts[:-1], pts[1:]) if math.hypot(bx - ax, by - ay) >= 1e-3]
        total = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in segs)
        if total < 1e-3:
            return t + dur
        for (ax, ay), (bx, by) in segs:  # the planned drive time shared out by length
            h = math.atan2(by - ay, bx - ax)
            keys.append({"t": t, "x": ax, "y": ay, "h": h, "z": z, "load": load})
            t += dur * math.hypot(bx - ax, by - ay) / total
            keys.append({"t": t, "x": bx, "y": by, "h": h, "z": z, "load": load})
        return t

    sx, sy, sz = slot["xyz"]
    end_xy = p1[-1] if p1 else (sx, sy)
    face = math.atan2(sy - end_xy[1], sx - end_xy[0]) if inbound else 0.0
    start_xy = p1[0] if p1 else (sx, sy)
    pick_face = math.atan2(sy - start_xy[1], sx - start_xy[0])
    dock_h = dock["h_out"]
    t = drive(leg0, t, 0.1, False)
    x, y = (p1[0] if p1 else (sx, sy))
    h = dock_h if inbound else pick_face
    keys.append({"t": t, "x": x, "y": y, "h": h, "z": 0.1, "load": False})
    if not inbound:  # raise to the slot, take the pallet, lower
        t += lift
        keys.append({"t": t, "x": x, "y": y, "h": h, "z": max(0.1, sz - 0.45), "load": False})
    t += HANDLE
    keys.append({"t": t, "x": x, "y": y, "h": h, "z": max(0.1, sz - 0.45) if not inbound else 0.1, "load": True})
    if not inbound:
        t += lift
        keys.append({"t": t, "x": x, "y": y, "h": h, "z": 0.25, "load": True})
    t = drive(leg1, t, 0.25, True)
    x, y = end_xy
    h = face if inbound else dock_h
    keys.append({"t": t, "x": x, "y": y, "h": h, "z": 0.25, "load": True})
    if inbound:
        t += lift
        keys.append({"t": t, "x": x, "y": y, "h": h, "z": max(0.1, sz - 0.45), "load": True})
    t += HANDLE
    keys.append({"t": t, "x": x, "y": y, "h": h, "z": max(0.1, sz - 0.45) if inbound else 0.1, "load": False})
    if inbound:
        t += lift
        keys.append({"t": t, "x": x, "y": y, "h": h, "z": 0.1, "load": False})
    return keys


# ------------------------------------------------------------------------------------------- fleet, report


def fleet_size(site: Site, max_forklifts: int = 30) -> dict[str, Any]:
    """Optimized plans for growing fleets: the smallest fleet with no late pallets (every pallet that could be
    moved is moved before its trailer leaves), with what each size achieves."""
    rows, best = [], None
    for n in range(1, max_forklifts + 1):
        k = plan_day(site, n, "optimized", keys=False)["kpis"]
        rows.append({key: k[key] for key in ("forklifts", "pallets_moved", "pallets_missed", "missed_late",
                                             "missed_no_stock", "missed_no_space", "utilization",
                                             "travel_km_empty", "travel_km_loaded")})
        if k["missed_late"] == 0:
            best = n
            break
    last = rows[-1] if rows else {}
    note = ("smallest fleet that moves every pallet before its trailer leaves" if best else
            f"no fleet up to {max_forklifts} forklifts moves every pallet in time")
    if last.get("missed_no_stock"):
        note += (f"; {last['missed_no_stock']} outbound pallets have no stock to ship (outbound trailers take "
                 "pallets put away that day), which more forklifts cannot fix")
    if last.get("missed_no_space"):
        note += f"; {last['missed_no_space']} inbound pallets have no open rack slot"
    return {"recommended": best, "fleet": rows, "note": note}


def bottlenecks(site: Site, day: dict[str, Any], scene: dict[str, Any] | None = None) -> dict[str, Any]:
    """Where the day loses time: aisles where forklifts meet, the busiest aisles, dock doors whose trailers leave
    with pallets left, aisles too narrow for the forklift, racks no forklift can reach."""
    tasks = [x for x in day["tasks"] if x.get("keys")]
    aisles = site.aisles

    def aisle_of(x: float, y: float) -> str | None:
        for a in aisles:
            (x0, x1), (y0, y1) = a["x_range"], a["y_range"]
            if x0 - 0.3 <= x <= x1 + 0.3 and y0 - 0.3 <= y <= y1 + 0.3:
                return a["id"]
        return None

    # positions every 2 s of each forklift's day
    by_f: dict[int, list] = {}
    for x in tasks:
        by_f.setdefault(x["forklift"], []).append(x)
    step = 2000
    times = None
    track = {}
    for f, ts in by_f.items():
        ks = [k for x in ts for k in x["keys"]]
        if len(ks) < 2:
            continue
        t = np.array([k["t"] for k in ks], float)
        xs, ys = np.array([k["x"] for k in ks]), np.array([k["y"] for k in ks])
        if times is None:
            lo = min(min(k["keys"][0]["t"] for k in x_) for x_ in by_f.values() if x_)
            hi = max(max(k["keys"][-1]["t"] for k in x_) for x_ in by_f.values() if x_)
            times = np.arange(lo, hi, step, dtype=float)
        active = np.zeros(len(times), bool)
        for x in ts:
            active |= (times >= x["t0"]) & (times <= x["t1"])
        track[f] = (np.interp(times, t, xs), np.interp(times, t, ys), active)
    meets: dict[str, float] = {}
    traffic: dict[str, float] = {}
    fl = list(track)
    for f in fl:
        xs, ys, act = track[f]
        for i in np.flatnonzero(act):
            a = aisle_of(xs[i], ys[i])
            if a:
                traffic[a] = traffic.get(a, 0) + step / 1000
    for ia in range(len(fl)):
        for ib in range(ia + 1, len(fl)):
            xa, ya, aa = track[fl[ia]]
            xb, yb, ab = track[fl[ib]]
            close = aa & ab & (np.hypot(xa - xb, ya - yb) < 3.0)
            for i in np.flatnonzero(close):
                key = aisle_of((xa[i] + xb[i]) / 2, (ya[i] + yb[i]) / 2) or "dock area / cross aisles"
                meets[key] = meets.get(key, 0) + step / 1000
    door_missed: dict[str, dict] = {}
    for tr in day["trucks"]:
        if tr["missed"]:
            d = door_missed.setdefault(tr["door_id"], {"door": tr["door_id"], "pallets_missed": 0, "trailers": 0, "kinds": set()})
            d["pallets_missed"] += tr["missed"]
            d["trailers"] += 1
            d["kinds"].add(tr["kind"])
    narrow = [{"aisle": a["id"], "effective_width_m": a.get("effective_width", a.get("width")),
               "obstructions": a.get("obstructions", [])}
              for a in aisles if float(a.get("effective_width", a.get("width", 99))) < AISLE_MIN_W]
    return {
        "aisle_meetings_s": [{"where": k, "seconds": round(v)} for k, v in sorted(meets.items(), key=lambda kv: -kv[1])][:8],
        "busiest_aisles_s": [{"aisle": k, "seconds": round(v)} for k, v in sorted(traffic.items(), key=lambda kv: -kv[1])][:8],
        "doors_with_missed_pallets": sorted(({**d, "kinds": sorted(d["kinds"])} for d in door_missed.values()),
                                            key=lambda d: -d["pallets_missed"])[:10],
        "narrow_aisles": narrow, "unreachable_racks": site.unreachable,
        "note": f"meetings: two forklifts within 3 m while working; narrow: effective width under {AISLE_MIN_W} m "
                f"(right-angle stacking for a counterbalance forklift)"}


def report(scene: dict[str, Any], forklifts: int | None = None, site: Site | None = None) -> dict[str, Any]:
    """Optimized vs baseline for one fleet, the bottlenecks of the optimized day (for the Q&A tools)."""
    site = site or build_site(scene)
    if not site.docks or not site.slots:
        return {"error": "operations need loading doors (at least 2.4 m wide) and racks with pallet slots"}
    opt = plan_day(site, forklifts, "optimized")
    base = plan_day(site, forklifts, "baseline", keys=False)
    return {"optimized": opt["kpis"], "baseline": base["kpis"], "bottlenecks": bottlenecks(site, opt, scene)}
