"""Warehouse operations planning (seg3d.scene.ops) on the bundled sample warehouse."""
import json
import sys
import uuid
from collections import defaultdict
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from seg3d.scene import ops  # noqa: E402

SCENE = Path(__file__).resolve().parents[2] / "web/public/samples/warehouse/scene.json"


@pytest.fixture(scope="module")
def scene():
    return json.loads(SCENE.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def site(scene):
    return ops.build_site(scene)


def test_hash_matches_the_web_app():
    # OpsSim.ts hash() for the same inputs (node)
    js = [0.973524036584422, 0.6274351004976779, 0.585355025017634, 0.49728905386291444, 0.009122889256104827]
    assert [ops.jshash(n) for n in (0, 1, 360, 1234567, -5)] == js


def test_site(site, scene):
    wide = [d["id"] for d in scene["doors"] if d["width"] >= ops.DOCK_MIN_W]
    assert [d["id"] for d in site.docks] == wide and wide  # personnel doors are not docks
    assert len(site.slots) == sum(len(o["rack"]["slots"]) for o in scene["objects"] if o.get("rack"))
    assert all(s["node"] >= 0 for s in site.slots) and not site.unreachable
    # slot ids as the web app names them, in its order
    r = next(o for o in scene["objects"] if o.get("rack"))
    s0 = r["rack"]["slots"][0]
    assert site.slots[0]["id"] == f"{r['id']}-{s0['bay']}-{s0['level']}-{s0['side']}"
    # routes keep the forklift off racks and parked equipment: every straight run is on drivable floor
    for s in site.slots[::37]:
        pts = np.array(site.path(site.docks[0]["node"], s["node"]))
        assert len(pts) >= 2
        assert all(ops._clear(site, a, b) for a, b in zip(pts[:-1], pts[1:]))
        d = site.dist(site.docks[0]["node"], s["node"])
        assert np.linalg.norm(np.diff(pts, axis=0), axis=1).sum() <= d + 1e-6  # string pulling only shortens


def test_trucks_follow_the_web_schedule(site):
    trs = ops.trucks(site)
    assert trs[0]["arrive"] == 6 * 3600 and trs[0]["door"] == 0
    assert all(6 <= t["pallets"] <= 13 for t in trs)
    assert {t["kind"] for t in trs if t["arrive"] < 13 * 3600} == {"inbound"}
    assert {t["kind"] for t in trs if t["arrive"] >= 13 * 3600} == {"outbound"}


@pytest.mark.parametrize("strategy", ["optimized", "baseline"])
def test_plan_day_is_consistent(site, strategy):
    day = ops.plan_day(site, 3, strategy)
    k = day["kpis"]
    assert k["pallets_moved"] + k["pallets_missed"] == k["pallets_planned"] == sum(t["pallets"] for t in day["trucks"])
    assert k["missed_late"] + k["missed_no_stock"] + k["missed_no_space"] == k["pallets_missed"]
    by_f = defaultdict(list)
    for x in day["tasks"]:
        by_f[x["forklift"]].append(x)
        ts = [kf["t"] for kf in x["keys"]]
        assert ts == sorted(ts) and ts[0] == x["t0"] and abs(ts[-1] - x["t1"]) <= 1
        assert x["keys"][0]["load"] is False and any(kf["load"] for kf in x["keys"])
    for ts in by_f.values():
        for a, b in zip(ts, ts[1:]):
            assert b["t0"] >= a["t1"]  # one job at a time
            ea, sb = a["keys"][-1], b["keys"][0]
            assert abs(ea["x"] - sb["x"]) < 1e-6 and abs(ea["y"] - sb["y"]) < 1e-6  # starts where it stopped
    puts = [x["slot"] for x in day["tasks"] if x["kind"] == "putaway"]
    assert len(puts) == len(set(puts))  # a slot is filled once
    assert not any(site.slots[s]["occupied"] for s in puts)  # only slots the scan saw empty
    picks = [x["slot"] for x in day["tasks"] if x["kind"] == "pick"]
    assert set(picks) <= set(puts)  # outbound ships what was put away that day
    for f in day["filled"]:
        assert f["to"] is None or f["to"] > f["from"]


def test_optimized_beats_the_simple_rules(site):
    opt = ops.plan_day(site, 2, "optimized", keys=False)["kpis"]
    base = ops.plan_day(site, 2, "baseline", keys=False)["kpis"]
    assert opt["pallets_missed"] <= base["pallets_missed"]
    assert opt["travel_m_per_pallet"] < base["travel_m_per_pallet"]
    assert opt["mean_task_min"] < base["mean_task_min"]


def test_fleet_and_bottlenecks(site, scene):
    fs = ops.fleet_size(site, 10)
    assert fs["recommended"] and fs["fleet"][-1]["missed_late"] == 0
    assert all(r["missed_late"] > 0 for r in fs["fleet"][:-1])
    day = ops.plan_day(site, 4, "optimized")
    bn = ops.bottlenecks(site, day, scene)
    narrow = {a["aisle"] for a in bn["narrow_aisles"]}
    assert narrow == {a["id"] for a in scene["aisles"] if a["effective_width"] < ops.AISLE_MIN_W}
    assert bn["busiest_aisles_s"] and bn["aisle_meetings_s"]


def test_no_docks():
    s = json.loads(SCENE.read_text(encoding="utf-8"))
    s["doors"] = []
    assert "error" in ops.report(s)


def test_ask_rules_use_the_planner(scene):
    from seg3d.scene import ask
    from seg3d.scene.ask import ask_rules
    from seg3d.scene.tools import SceneTools

    r = ask("How many forklifts do we need?", scene, mode="rules")
    assert r["tools"] == ["fleet_size"] and "forklift" in r["answer"]
    r = ask_rules("Where are the bottlenecks with 3 forklifts?", SceneTools(scene))
    assert r["tools"] == ["ops_report"] and r["results"][0]["optimized"]["forklifts"] == 3
    assert "m per pallet" in r["answer"]


def test_api():
    from fastapi.testclient import TestClient

    from app.main import DATA_ROOT, app

    job_id = uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    job.mkdir(parents=True)
    (job / "meta.json").write_text(json.dumps({"status": "segmented", "created_at": 0}))
    (job / "scene.json").write_text(SCENE.read_text(encoding="utf-8"))
    c = TestClient(app)
    r = c.get(f"/jobs/{job_id}/ops/plan", params={"forklifts": 2})
    assert r.status_code == 200
    j = r.json()
    assert j["kpis"]["strategy"] == "optimized" and j["compare"]["strategy"] == "baseline"
    assert j["tasks"] and j["tasks"][0]["keys"] and j["bottlenecks"]["busiest_aisles_s"]
    assert j["trucks"][0]["arrive"] == 6 * 3600 * 1000  # ms from midnight, like the web app
    assert c.get(f"/jobs/{job_id}/ops/plan", params={"strategy": "magic"}).status_code == 400
    assert c.get(f"/jobs/{job_id}/ops/plan", params={"forklifts": 0}).status_code == 400
    f = c.get(f"/jobs/{job_id}/ops/fleet", params={"max_forklifts": 6}).json()
    assert f["recommended"] >= 1
