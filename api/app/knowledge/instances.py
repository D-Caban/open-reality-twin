"""Instance segmentation of stored goods ("loads": crates, boxes, cartons) from the labelled voxel model.

The semantic segmentation labels voxels by class but leaves the goods merged into whatever holds them:
load voxels in a rack belong to the rack object, and a loaded floor pallet is one "pallet" blob from the
floor to the top of its load. This step turns them into objects you can count, select and query:

* rack loads: every load voxel goes to the nearest occupied pallet slot of its rack (distance scaled by
  bay width, level height and rack depth, so neighbouring slots do not bleed into each other); each slot
  with voxels becomes one load, tied to rack, bay, level, side and position.
* floor loads: a pallet's voxels above its deck are its load; a load whose footprint pinches in part way
  up (one unit stacked on another) is split there.

The voxels are relabelled in place (class "load", object = the new load), so the viewer highlights,
selects and numbers each one, and the scene graphs (metric and feet) gain one object per load.
Running it twice gives the same result: earlier loads are folded back first.
"""
from __future__ import annotations

import base64
from typing import Any

import numpy as np

M_PER_FT = 0.3048
LOAD_PREFIX = "L"


def _decode(vox: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = int(vox["n"])
    ijk = np.frombuffer(base64.b64decode(vox["ijk"]), "<u2").reshape(n, 3).astype(np.int64)
    cls = np.frombuffer(base64.b64decode(vox["cls"]), np.uint8).copy()
    raw = base64.b64decode(vox["obj"])
    obj = np.frombuffer(raw, "<i2" if len(raw) == 2 * n else "<i4").astype(np.int64)
    return ijk, cls, obj


def _encode_obj(obj: np.ndarray, vox: dict) -> None:
    dt = "<i2" if obj.max(initial=0) < 32767 else "<i4"
    vox["obj"] = base64.b64encode(obj.astype(dt).tobytes()).decode()


def _bbox(c: np.ndarray, half: float) -> tuple[list[float], list[float]]:
    return (c.min(0) - half).round(2).tolist(), (c.max(0) + half).round(2).tolist()


def _fold_back(scene_m: dict, scene_ft: dict, cls: np.ndarray, obj: np.ndarray, names: dict[str, int]) -> None:
    """Undo an earlier run: give load voxels back to their holder and drop the load objects."""
    objs = scene_ft["objects"]
    first = next((k for k, o in enumerate(objs) if o.get("class") == "load" and str(o.get("id", "")).startswith(LOAD_PREFIX) and "storage" in o), None)
    if first is None:
        return
    index = {o["id"]: k for k, o in enumerate(objs)}
    for k in range(first, len(objs)):
        st = objs[k].get("storage", {})
        host = index.get(st.get("host"))
        m = obj == k
        if host is not None:
            obj[m] = host
            if st.get("kind") == "pallet":
                cls[m] = names["pallet"]
    for sc in (scene_ft, scene_m):
        loaded = {o["id"]: o for o in sc["objects"][first:]}
        sc["objects"] = sc["objects"][:first]
        for o in sc["objects"]:
            if o.get("class") == "pallet" and "bbox_with_load" in o:
                o["bbox_min"], o["bbox_max"] = o["bbox_with_load"]
                del o["bbox_with_load"]
            for s in (o.get("rack") or {}).get("slots", []):
                s.pop("load", None)
        sc["relations"] = [r for r in sc.get("relations", []) if r.get("s") not in loaded]
        (sc.get("counts") or {}).pop("load", None)


def add_loads(scene_m: dict, scene_ft: dict, vox: dict) -> dict[str, Any]:
    """Segment loads into objects; edits the three dicts in place and returns a summary."""
    names = {k: int(v) for k, v in vox["classes"].items()}
    ijk, cls, obj = _decode(vox)
    _fold_back(scene_m, scene_ft, cls, obj, names)
    vs = float(vox["voxel_size_ft"])
    origin = np.asarray(vox["origin_ft"], float)
    centre = origin + (ijk + 0.5) * vs  # feet, z above the floor
    half = vs / 2
    L, P = names["load"], names["pallet"]
    objs = scene_ft["objects"]
    floor_z_m = float(scene_m.get("envelope", {}).get("floor_z", 0.0))
    new: list[dict] = []          # load objects (feet)
    owner: list[np.ndarray] = []  # voxel indices of each

    # -- rack loads, slot by slot
    from scipy.spatial import cKDTree
    for k, o in enumerate(objs):
        rk = o.get("rack")
        if o.get("class") != "rack" or not rk:
            continue
        sel = np.nonzero((obj == k) & (cls == L))[0]
        # every slot claims the voxels nearest to it, so an empty slot does not lend its space to a neighbour;
        # the voxels then decide which slots hold a load (the scan's own evidence, not only the occupancy guess)
        slots = list(rk.get("slots", []))
        if not len(sel) or not slots:
            continue
        beams = [0.0, *rk.get("beam_heights", [])]
        lv_h = float(np.median(np.diff(beams))) if len(beams) > 1 else 5.0
        depth = max(0.5, (o["bbox_max"][1] - o["bbox_min"][1]) / max(1, int(rk.get("sides", 1))))
        pos_w = float(rk.get("bay_width", 8.0)) / 2  # two pallet positions per bay
        scale = np.array([1 / pos_w, 1 / depth, 1 / lv_h])
        sc = np.array([s["center"] for s in slots], float)
        _, near = cKDTree(sc * scale).query(centre[sel] * scale)
        per = np.bincount(near, minlength=len(slots))
        typical = float(np.median(per[per > 0])) if (per > 0).any() else 0.0
        for j, s in enumerate(slots):
            idx = sel[near == j]
            if len(idx) < max(8, 0.3 * typical):
                continue
            new.append({"storage": {"kind": "rack", "host": o["id"], "bay": s["bay"], "level": s["level"], "side": s["side"], "pos": s["pos"]},
                        "space": o.get("space"), "confidence": 0.8, "_slot": s})
            owner.append(idx)

    # -- floor loads: what stands on a pallet's deck
    for k, o in enumerate(objs):
        if o.get("class") != "pallet":
            continue
        idx = np.nonzero(obj == k)[0]
        if not len(idx):
            continue
        z = centre[idx, 2]
        deck_top = o["bbox_min"][2] + 0.62  # a pallet is ~5-6 in tall
        top = idx[z > deck_top]
        if len(top) < 8:
            continue
        # one unit on another: split where the footprint pinches in
        layers = np.round((centre[top, 2] - deck_top) / vs).astype(int)
        counts = np.bincount(layers)
        cuts = [i for i in range(2, len(counts) - 2) if counts[i] < 0.4 * min(counts[:i].max(), counts[i + 1:].max())]
        bounds = [0, *cuts, len(counts)]
        for a, b in zip(bounds[:-1], bounds[1:]):
            part = top[(layers >= a) & (layers < b)]
            if len(part) < 8:
                continue
            new.append({"storage": {"kind": "pallet", "host": o["id"]}, "space": o.get("space"), "confidence": 0.75})
            owner.append(part)
        # the pallet keeps its deck
        deck = idx[z <= deck_top]
        if len(deck):
            o["bbox_with_load"] = [o["bbox_min"], o["bbox_max"]]
            o["bbox_min"], o["bbox_max"] = _bbox(centre[deck], half)

    # -- the new objects, numbered rack by rack, bay, level, then the floor loads
    order = sorted(range(len(new)), key=lambda i: (new[i]["storage"]["kind"] != "rack", new[i]["storage"]["host"],
                                                   new[i]["storage"].get("bay", 0), new[i]["storage"].get("level", 0),
                                                   new[i]["storage"].get("side", ""), new[i]["storage"].get("pos", 0)))
    base = len(objs)
    index_m = {o["id"]: o for o in scene_m["objects"]}
    for n, i in enumerate(order):
        rec, idx = new[i], owner[i]
        lo, hi = _bbox(centre[idx], half)
        dims = {"length": round(hi[0] - lo[0], 2), "depth": round(hi[1] - lo[1], 2), "height": round(hi[2] - lo[2], 2)}
        lid = f"{LOAD_PREFIX}{n + 1}"
        slot = rec.pop("_slot", None)
        if slot is not None:
            slot["load"] = lid
        o_ft = {"id": lid, "class": "load", "label": "crate", "confidence": rec["confidence"], "points": int(len(idx)), "voxels": int(len(idx)),
                "bbox_min": lo, "bbox_max": hi, "dims": dims, "centroid": centre[idx].mean(0).round(2).tolist(), "parts": [],
                "space": rec["space"], "storage": rec["storage"], "volume_cuft": round(len(idx) * vs ** 3, 1)}
        objs.append(o_ft)
        obj[idx] = base + n
        cls[idx] = L
        # the metric twin
        to_m = lambda p: [round(p[0] * M_PER_FT, 3), round(p[1] * M_PER_FT, 3), round(p[2] * M_PER_FT + floor_z_m, 3)]
        o_m = {**o_ft, "bbox_min": to_m(lo), "bbox_max": to_m(hi), "centroid": to_m(o_ft["centroid"]),
               "dims": {k: round(v * M_PER_FT, 3) for k, v in dims.items()}, "volume_m3": round(len(idx) * (vs * M_PER_FT) ** 3, 3)}
        o_m.pop("volume_cuft", None)
        scene_m["objects"].append(o_m)
        for sc in (scene_ft, scene_m):
            rel = sc.setdefault("relations", [])
            if rec["space"]:
                rel.append({"s": lid, "p": "in", "o": rec["space"]})
            rel.append({"s": lid, "p": "stored_in" if rec["storage"]["kind"] == "rack" else "on", "o": rec["storage"]["host"]})
    # the metric scene's slots and pallets follow the feet ones
    for o in objs:
        om = index_m.get(o["id"])
        if not om:
            continue
        if o.get("class") == "pallet" and "bbox_with_load" in o and "bbox_with_load" not in om:
            om["bbox_with_load"] = [om["bbox_min"], om["bbox_max"]]
            om["bbox_min"] = [round(o["bbox_min"][0] * M_PER_FT, 3), round(o["bbox_min"][1] * M_PER_FT, 3), round(o["bbox_min"][2] * M_PER_FT + floor_z_m, 3)]
            om["bbox_max"] = [round(o["bbox_max"][0] * M_PER_FT, 3), round(o["bbox_max"][1] * M_PER_FT, 3), round(o["bbox_max"][2] * M_PER_FT + floor_z_m, 3)]
        if o.get("rack") and om.get("rack"):
            for s_ft, s_m in zip(o["rack"]["slots"], om["rack"]["slots"]):
                if "load" in s_ft:
                    s_m["load"] = s_ft["load"]
    for sc in (scene_ft, scene_m):
        sc.setdefault("counts", {})["load"] = len(order)
    vox["cls"] = base64.b64encode(cls.astype(np.uint8).tobytes()).decode()
    _encode_obj(obj, vox)
    in_racks = sum(1 for r in new if r["storage"]["kind"] == "rack")
    return {"loads": len(order), "in_racks": in_racks, "on_floor_pallets": len(order) - in_racks}
