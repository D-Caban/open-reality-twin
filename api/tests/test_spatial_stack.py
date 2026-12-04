"""The optional spatial stack (requirements-spatial.txt) works on the bundled warehouse. Each test skips when its
package is not installed.

    cd api && pip install -r requirements-spatial.txt && python -m pytest tests/test_spatial_stack.py -q
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.knowledge import ONTOLOGY, build_knowledge, turtle  # noqa: E402

SAMPLE = Path(__file__).resolve().parents[2] / "web/public/samples/warehouse"


@pytest.fixture(scope="module")
def scene():
    return json.loads((SAMPLE / "scene_ft.json").read_text())


@pytest.fixture(scope="module")
def K(scene):
    return build_knowledge(scene)


@pytest.fixture(scope="module")
def ttl(K, tmp_path_factory):
    p = tmp_path_factory.mktemp("kg") / "knowledge.ttl"
    p.write_text(turtle(K, "warehouse"))
    return p


def warehouse_points() -> np.ndarray:
    plyfile = pytest.importorskip("plyfile")
    v = plyfile.PlyData.read(str(SAMPLE / "warehouse.ply"))["vertex"]
    return np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float64)


def test_gsply_splat_round_trip_and_voxelize(tmp_path):
    gsply = pytest.importorskip("gsply")
    rng = np.random.default_rng(0)
    n = 50_000
    means = rng.uniform([0, 0, 0], [100, 60, 30], (n, 3)).astype(np.float32)
    data = gsply.GSData(means=means, scales=np.full((n, 3), -3, np.float32), quats=np.tile([1, 0, 0, 0], (n, 1)).astype(np.float32),
                        opacities=np.zeros(n, np.float32), sh0=rng.normal(size=(n, 3)).astype(np.float32), shN=None)
    gsply.plywrite(str(tmp_path / "s.ply"), data)
    back = gsply.plyread(str(tmp_path / "s.ply"))
    assert np.allclose(back.means, means)
    occupied = np.unique(np.floor(back.means).astype(np.int32), axis=0)  # 1 ft voxels
    assert 0 < len(occupied) <= n


def test_point_cloud_utils_voxel_downsample_and_normals():
    pcu = pytest.importorskip("point_cloud_utils")
    P = warehouse_points()
    ds = pcu.downsample_point_cloud_on_voxel_grid(0.25, P)
    _, nrm = pcu.estimate_point_cloud_normals_knn(ds, 16)
    assert 0 < len(ds) < len(P) and nrm.shape == (len(ds), 3)


def test_pyoxigraph_sparql(ttl):
    ox = pytest.importorskip("pyoxigraph")
    st = ox.Store()
    st.load(ONTOLOGY.read_bytes(), ox.RdfFormat.TURTLE)
    st.load(ttl.read_bytes(), ox.RdfFormat.TURTLE)
    q = "PREFIX ort:<https://d-caban.github.io/open-reality-twin/ontology#> SELECT (COUNT(?x) AS ?n) WHERE { ?x a ort:Load }"
    assert int(next(iter(st.query(q)))["n"].value) == 337


def test_oxrdflib_store(ttl):
    pytest.importorskip("oxrdflib")
    import rdflib

    g = rdflib.Graph(store="Oxigraph")
    g.parse(ttl, format="turtle")
    assert len(g) > 10_000


def test_reasonable_matches_builtin_site_facts(K):
    reasonable = pytest.importorskip("reasonable")
    import rdflib

    from app.knowledge.rdf import from_rdflib, to_rdflib

    r = reasonable.PyReasoner()
    r.from_graph(to_rdflib(K["asserted"]))
    g = rdflib.Graph()
    for t in r.reason():
        g.add(t)
    closure = from_rdflib(g) | K["asserted"]
    site = {t for t in K["closure"] if str(t[0]).startswith("site:")}
    assert site <= closure


def test_pyshacl_validates_loads(ttl):
    pyshacl = pytest.importorskip("pyshacl")
    shapes = """@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix ort: <https://d-caban.github.io/open-reality-twin/ontology#> .
    ort:LoadShape a sh:NodeShape ; sh:targetClass ort:Load ; sh:property [ sh:path ort:heightFt ; sh:minCount 1 ; sh:maxInclusive 12.0 ] ."""
    conforms, _, report = pyshacl.validate(str(ttl), shacl_graph=shapes, data_graph_format="turtle", shacl_graph_format="turtle")
    assert conforms, report


def test_brick_ontology_loads():
    brickschema = pytest.importorskip("brickschema")
    g = brickschema.Graph(load_brick=True)
    rows = list(g.query("PREFIX brick:<https://brickschema.org/schema/Brick#> SELECT ?c WHERE { ?c rdfs:subClassOf+ brick:HVAC_Equipment }"))
    assert len(rows) > 50


def test_ifcopenshell_writes_storey_with_racks(scene, tmp_path):
    pytest.importorskip("ifcopenshell")
    import ifcopenshell
    import ifcopenshell.api as api

    f = api.run("project.create_file", version="IFC4")
    proj = api.run("root.create_entity", f, ifc_class="IfcProject", name="Open Reality Twin")
    api.run("unit.assign_unit", f, units=[api.run("unit.add_conversion_based_unit", f, name="foot")])
    site = api.run("root.create_entity", f, ifc_class="IfcSite", name="Site")
    bldg = api.run("root.create_entity", f, ifc_class="IfcBuilding", name="Warehouse")
    storey = api.run("root.create_entity", f, ifc_class="IfcBuildingStorey", name="Level 1")
    api.run("aggregate.assign_object", f, relating_object=proj, products=[site])
    api.run("aggregate.assign_object", f, relating_object=site, products=[bldg])
    api.run("aggregate.assign_object", f, relating_object=bldg, products=[storey])
    racks = [o for o in scene["objects"] if o["class"] == "rack"]
    for r in racks:
        e = api.run("root.create_entity", f, ifc_class="IfcFurniture", name=r["id"])
        api.run("spatial.assign_container", f, relating_structure=storey, products=[e])
    f.write(str(tmp_path / "w.ifc"))
    g = ifcopenshell.open(str(tmp_path / "w.ifc"))
    assert g.schema == "IFC4" and len(g.by_type("IfcFurniture")) == len(racks) == 4


def test_mcp_server_exposes_spatial_tool(K):
    pytest.importorskip("mcp")
    from mcp.server.mcpserver import MCPServer

    m = MCPServer("voxelmind")
    T = K["closure"]

    @m.tool()
    def count_loads(rack: str) -> int:
        """Loads stored in a rack."""
        return sum(1 for s, p, o in T if p == "ort:locatedIn" and o == f"site:{rack}" and (s, "rdf:type", "ort:Load") in T)

    assert [t.name for t in asyncio.run(m.list_tools())] == ["count_loads"]
    out = asyncio.run(m.call_tool("count_loads", {"rack": "R2"}))
    assert out.structured_content == {"result": 104}


def test_geometry_toolkit():
    trimesh = pytest.importorskip("trimesh")
    pv = pytest.importorskip("pyvista")
    shapely = pytest.importorskip("shapely.geometry")
    rtree = pytest.importorskip("rtree")
    pytest.importorskip("pxr")
    from pxr import Usd, UsdGeom

    assert trimesh.creation.box((10, 10, 10)).voxelized(1.0).filled_count > 0
    assert pv.Cube(x_length=10, y_length=10, z_length=10).triangulate().voxelize(spacing=1.0).n_cells == 1000
    assert shapely.box(0, 0, 4, 5).area == 20
    idx = rtree.index.Index()
    for i in range(10):
        idx.insert(i, (i, 0, i + 1, 1))
    assert len(list(idx.intersection((3, 0, 5, 1)))) == 4
    stage = Usd.Stage.CreateInMemory()
    UsdGeom.Cube.Define(stage, "/r1")
    assert len(list(stage.Traverse())) == 1
