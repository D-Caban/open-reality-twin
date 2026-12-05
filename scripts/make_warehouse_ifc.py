"""A warehouse distribution center as IFC4 (open BIM): the sample for BIM segmentation, and a starting model
that Revit opens directly (File > Open > IFC) and saves as .rvt.

About 100,000 sq ft (400 x 250 ft), 32 ft clear under the roof structure, tilt-up concrete walls, a steel
column grid in the rack flues, a low-pitch gable roof on steel girders, 20 dock doors with levellers and a
canopy, 2 drive-in doors, a two-storey office with a mezzanine, 30 rows of selective pallet racking (6
levels, bays of two pallets, about three quarters full), an ESFR sprinkler system, LED high-bay lights over
the aisles, supply ducts over the dock staging area, cable trays along the walls, reach trucks and
forklifts, a battery charging station and the yard paving outside.

    python scripts/make_warehouse_ifc.py samples/warehouse-dc.ifc
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np
import ifcopenshell
import ifcopenshell.api.aggregate as aggregate
import ifcopenshell.api.context as context
import ifcopenshell.api.geometry as geometry
import ifcopenshell.api.pset as pset
import ifcopenshell.api.root as root
import ifcopenshell.api.spatial as spatial
import ifcopenshell.api.style as style
import ifcopenshell.api.unit as unit

FT = 0.3048
L, W = 400 * FT, 250 * FT          # 121.92 x 76.2 m
EAVE, RIDGE = 11.0, 11.9           # top of wall / ridge (m)
GIRDER_BOTTOM = 10.2               # underside of the roof structure: 33.5 ft
WALL_T = 0.25
RACK_DEPTH, FLUE, AISLE = 1.07, 0.45, 3.35
BAY, LEVELS, RACK_H = 2.74, [1.65, 3.3, 4.95, 6.6, 8.25], 8.6


def box(x0: float, y0: float, z0: float, x1: float, y1: float, z1: float):
    v = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
    f = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
    return v, f


def prism(p0, p1, r: float, sides: int = 8):
    """A pipe or round duct: an n-sided prism from p0 to p1."""
    a, b = np.asarray(p0, float), np.asarray(p1, float)
    d = (b - a) / np.linalg.norm(b - a)
    u = np.cross(d, [0, 0, 1.0] if abs(d[2]) < 0.9 else [1.0, 0, 0])
    u /= np.linalg.norm(u)
    w = np.cross(d, u)
    ring = [r * (math.cos(2 * math.pi * k / sides) * u + math.sin(2 * math.pi * k / sides) * w) for k in range(sides)]
    v = [tuple(a + q) for q in ring] + [tuple(b + q) for q in ring]
    f = [[k, (k + 1) % sides, sides + (k + 1) % sides, sides + k] for k in range(sides)]
    f += [list(range(sides - 1, -1, -1)), list(range(sides, 2 * sides))]
    return v, f


class Model:
    def __init__(self) -> None:
        self.f = ifcopenshell.file(schema="IFC4")
        f = self.f
        project = root.create_entity(f, ifc_class="IfcProject", name="Distribution Center DC-1")
        metre = unit.add_si_unit(f, unit_type="LENGTHUNIT")
        unit.assign_unit(f, units=[metre, unit.add_si_unit(f, unit_type="AREAUNIT"), unit.add_si_unit(f, unit_type="VOLUMEUNIT")])
        model = context.add_context(f, context_type="Model")
        self.body = context.add_context(f, context_type="Model", context_identifier="Body", target_view="MODEL_VIEW", parent=model)
        site = root.create_entity(f, ifc_class="IfcSite", name="DC-1 site")
        building = root.create_entity(f, ifc_class="IfcBuilding", name="Warehouse distribution center")
        self.ground = root.create_entity(f, ifc_class="IfcBuildingStorey", name="Ground floor")
        self.level2 = root.create_entity(f, ifc_class="IfcBuildingStorey", name="Office level 2")
        aggregate.assign_object(f, products=[site], relating_object=project)
        aggregate.assign_object(f, products=[building], relating_object=site)
        aggregate.assign_object(f, products=[self.ground, self.level2], relating_object=building)
        self.styles: dict[str, object] = {}

    def colour(self, name: str, rgb: tuple[float, float, float]):
        if name not in self.styles:
            s = style.add_style(self.f, name=name)
            style.add_surface_style(self.f, style=s, ifc_class="IfcSurfaceStyleShading",
                                    attributes={"SurfaceColour": {"Name": None, "Red": rgb[0], "Green": rgb[1], "Blue": rgb[2]}})
            self.styles[name] = s
        return self.styles[name]

    def add(self, ifc_class: str, name: str, shapes: list, rgb=(0.75, 0.75, 0.75), storey=None, psets: dict | None = None,
            predefined: str | None = None):
        f = self.f
        el = root.create_entity(f, ifc_class=ifc_class, name=name, predefined_type=predefined)
        if shapes:
            rep = geometry.add_mesh_representation(f, context=self.body, vertices=[s[0] for s in shapes], faces=[s[1] for s in shapes])
            geometry.assign_representation(f, product=el, representation=rep)
            style.assign_representation_styles(f, shape_representation=rep, styles=[self.colour(f"{ifc_class}:{rgb}", rgb)])
        geometry.edit_object_placement(f, product=el, matrix=np.eye(4))
        if ifc_class != "IfcSpace":
            spatial.assign_container(f, products=[el], relating_structure=storey or self.ground)
        else:
            aggregate.assign_object(f, products=[el], relating_object=storey or self.ground)
        for pname, props in (psets or {}).items():
            pset.edit_pset(f, pset=pset.add_pset(f, product=el, name=pname), properties=props)
        return el


def build(out: Path) -> None:
    m = Model()
    concrete, steel, yellow = (0.78, 0.77, 0.74), (0.45, 0.5, 0.56), (0.95, 0.75, 0.1)

    # ---- slab, yard, roof
    m.add("IfcSlab", "Ground floor slab", [box(0, 0, -0.2, L, W, 0)], concrete, predefined="FLOOR",
          psets={"Pset_SlabCommon": {"IsExternal": False, "LoadBearing": True}})
    m.add("IfcSlab", "Yard paving", [box(-6, -40, -0.25, L + 6, 0, -0.05)], (0.35, 0.35, 0.36), predefined="BASESLAB")
    roof = []
    for y0, y1, z0, z1 in ((0, W / 2, EAVE, RIDGE), (W / 2, W, RIDGE, EAVE)):
        v = [(0, y0, z0), (L, y0, z0), (L, y1, z1), (0, y1, z1)]
        v += [(x, y, z + 0.15) for x, y, z in v]
        roof.append((v, [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]))
    m.add("IfcRoof", "Gable roof (insulated metal deck)", roof, (0.82, 0.84, 0.86))

    # ---- walls with door openings (the doors sit in the gaps)
    docks = [20 + 3.66 * k for k in range(20)]           # 20 dock doors, 12 ft centres, on the south wall
    drive_in = [L - 14]
    gaps_south = [(x - 1.37, x + 1.37, 3.05) for x in docks] + [(x - 1.83, x + 1.83, 4.27) for x in drive_in] + [(9.0, 10.0, 2.13)]

    def wall_with_gaps(name: str, horizontal: bool, fixed: float, length: float, gaps):
        shapes, at = [], 0.0
        t0, t1 = (fixed, fixed + WALL_T) if fixed < 1 else (fixed - WALL_T, fixed)
        for g0, g1, gh in sorted(gaps):
            if g0 > at:
                shapes.append(box(at, t0, 0, g0, t1, EAVE) if horizontal else box(t0, at, 0, t1, g0, EAVE))
            shapes.append(box(g0, t0, gh, g1, t1, EAVE) if horizontal else box(t0, g0, gh, t1, g1, EAVE))  # header
            at = g1
        shapes.append(box(at, t0, 0, length, t1, EAVE) if horizontal else box(t0, at, 0, t1, length, EAVE))
        return m.add("IfcWall", name, shapes, concrete, psets={"Pset_WallCommon": {"IsExternal": True, "LoadBearing": True, "FireRating": "2HR"}})

    wall_with_gaps("Exterior wall south (docks)", True, 0.0, L, gaps_south)
    wall_with_gaps("Exterior wall north", True, W, L, [(60.0, 61.0, 2.13)])
    wall_with_gaps("Exterior wall west", False, 0.0, W, [(30.0, 31.0, 2.13)])
    wall_with_gaps("Exterior wall east", False, L, W, [(38.1 - 1.83, 38.1 + 1.83, 4.27)])

    for k, x in enumerate(docks):
        m.add("IfcDoor", f"Dock door {k + 1} (9 x 10 ft)", [box(x - 1.37, 0.05, 0, x + 1.37, 0.12, 3.05)], (0.3, 0.42, 0.62))
        m.add("IfcBuildingElementProxy", f"Dock leveller {k + 1}", [box(x - 1.0, WALL_T, -0.05, x + 1.0, WALL_T + 2.44, 0.02)], (0.2, 0.2, 0.22))
    m.add("IfcDoor", "Drive-in door (12 x 14 ft)", [box(drive_in[0] - 1.83, 0.05, 0, drive_in[0] + 1.83, 0.12, 4.27)], (0.3, 0.42, 0.62))
    m.add("IfcSlab", "Dock canopy", [box(16, -3.0, 4.6, 96, 0, 4.8)], (0.6, 0.62, 0.65), predefined="ROOF")

    # ---- office: two storeys in the south-west corner, with a mezzanine floor
    ox, oy, oh = 18.0, 13.0, 7.6
    for name, s in (("Office wall east", box(ox - 0.15, 0, 0, ox, oy, oh)), ("Office wall north", box(0, oy - 0.15, 0, ox, oy, oh)),
                    ("Office partition 1", box(6.0, 0.25, 0, 6.12, oy - 0.15, 3.6)), ("Office partition 2", box(12.0, 0.25, 0, 12.12, oy - 0.15, 3.6))):
        m.add("IfcWall", name, [s], (0.9, 0.89, 0.86), psets={"Pset_WallCommon": {"IsExternal": False, "LoadBearing": False}})
    m.add("IfcSlab", "Office mezzanine floor", [box(0.25, 0.25, 3.8, ox - 0.15, oy - 0.15, 4.0)], concrete, storey=m.level2)
    m.add("IfcStair", "Office stair", [box(ox - 3.2, oy - 4.0, 0, ox - 0.2, oy - 0.2, 3.8)], (0.55, 0.55, 0.58))
    for name, x0, y0, x1, y1, st in (("Offices", 0.25, 0.25, ox, oy, m.ground), ("Offices level 2", 0.25, 0.25, ox, oy, m.level2),
                                     ("Dock staging", 18, 0.25, L, 14, m.ground), ("Storage hall", 18, 14, L, W, m.ground)):
        m.add("IfcSpace", name, [box(x0, y0, 0, x1, y1, 3.8)], (0.5, 0.8, 0.5), storey=st)

    # ---- selective pallet racking: 15 double rows across the hall (aisles run north-south)
    rng = np.random.default_rng(7)
    y0, nbays = 18.0, 20
    y1 = y0 + nbays * BAY
    x = 22.0
    rack_x: list[float] = []
    rows = 0
    flue_centres = []
    for d in range(15):
        for side, (a, b) in enumerate(((x, x + RACK_DEPTH), (x + RACK_DEPTH + FLUE, x + 2 * RACK_DEPTH + FLUE))):
            shapes = []
            for k in range(nbays + 1):  # upright frames
                yy = y0 + k * BAY
                for xx in (a, b - 0.08):
                    shapes.append(box(xx, yy - 0.04, 0, xx + 0.08, yy + 0.04, RACK_H))
            for k in range(nbays):  # beams and loads
                ya, yb = y0 + k * BAY + 0.05, y0 + (k + 1) * BAY - 0.05
                for z in LEVELS:
                    for xx in (a, b - 0.05):
                        shapes.append(box(xx, ya, z - 0.12, xx + 0.05, yb, z))
                for z in [0.0] + LEVELS:
                    for slot in range(2):
                        if rng.random() < 0.76:
                            py = ya + 0.1 + slot * 1.32
                            top = z + 1.15 + 0.25 * rng.random()
                            shapes.append(box(a + 0.03, py, z + 0.01, b - 0.03, py + 1.12, min(top, z + 1.5)))
            rows += 1
            m.add("IfcFurniture", f"Pallet racking row {d + 1}{'AB'[side]}", shapes, (0.95, 0.45, 0.12),
                  psets={"Pset_FurnitureTypeCommon": {"Style": "Selective pallet racking", "NominalHeight": RACK_H}})
        flue_centres.append(x + RACK_DEPTH + FLUE / 2)
        rack_x.append(x)
        x += 2 * RACK_DEPTH + FLUE + AISLE

    # ---- steel columns in the rack flues, girders on the column lines
    col_lines_x = flue_centres[::3] + [L - 2.0]
    col_lines_y = [19.05, 38.1, 57.15]
    for i, cx in enumerate(col_lines_x):
        for j, cy in enumerate(col_lines_y):
            m.add("IfcColumn", f"Column {chr(65 + j)}{i + 1} (W14)", [box(cx - 0.18, cy - 0.18, 0, cx + 0.18, cy + 0.18, GIRDER_BOTTOM)], steel)
    for j, cy in enumerate(col_lines_y):
        m.add("IfcBeam", f"Girder line {chr(65 + j)}", [box(0, cy - 0.2, GIRDER_BOTTOM, L, cy + 0.2, GIRDER_BOTTOM + 0.8)], steel)

    # ---- fire protection: ESFR cross mains and branch lines under the roof structure
    zs = GIRDER_BOTTOM - 0.25
    m.add("IfcPipeSegment", "Sprinkler cross main DN150 north", [prism((3, 60.0, zs), (L - 3, 60.0, zs), 0.084)], (0.85, 0.12, 0.15))
    m.add("IfcPipeSegment", "Sprinkler cross main DN150 south", [prism((3, 16.0, zs), (L - 3, 16.0, zs), 0.084)], (0.85, 0.12, 0.15))
    for k, bx in enumerate(np.arange(6.0, L - 3, 3.05)):
        m.add("IfcPipeSegment", f"Sprinkler branch line DN50 {k + 1}", [prism((bx, 3.0, zs - 0.15), (bx, W - 3.0, zs - 0.15), 0.03, 6)], (0.85, 0.12, 0.15))
    m.add("IfcPipeSegment", "Sprinkler riser DN200", [prism((L - 1.0, 2.0, 0), (L - 1.0, 2.0, zs), 0.11)], (0.85, 0.12, 0.15))

    # ---- lights over the aisles, ducts over the staging area, cable trays along the walls
    for d, rx in enumerate(rack_x[:-1]):
        ax = rx + 2 * RACK_DEPTH + FLUE + AISLE / 2
        for k, ly in enumerate(np.arange(y0 + 3, y1, 6.0)):
            m.add("IfcLightFixture", f"LED high-bay aisle {d + 1}-{k + 1}", [box(ax - 0.3, ly - 0.2, 9.6, ax + 0.3, ly + 0.2, 9.75)], (0.95, 0.95, 0.85))
    for k, ly in enumerate((5.0, 10.0)):
        m.add("IfcDuctSegment", f"Supply air duct {k + 1} (48 x 24 in)", [box(20, ly - 0.61, 8.4, L - 6, ly + 0.61, 9.0)], (0.62, 0.68, 0.74))
    m.add("IfcUnitaryEquipment", "Rooftop air handler RTU-1 (curb)", [box(50, 6, EAVE, 54, 9, EAVE + 1.8)], (0.7, 0.72, 0.75))
    for name, s in (("Cable tray north wall", box(2, W - 0.9, 8.0, L - 2, W - 0.45, 8.1)),
                    ("Cable tray west wall", box(0.45, 15, 8.0, 0.9, W - 2, 8.1))):
        m.add("IfcCableCarrierSegment", name, [s], (0.85, 0.6, 0.15))

    # ---- mobile equipment and charging
    for k in range(4):
        px = 30 + 9 * k
        m.add("IfcBuildingElementProxy", f"Reach truck {k + 1}", [box(px, 6.0, 0, px + 1.3, 8.6, 2.3), box(px + 0.1, 8.6, 0, px + 1.2, 9.8, 0.15)], yellow)
    for k in range(2):
        px = 72 + 7 * k
        m.add("IfcBuildingElementProxy", f"Counterbalance forklift {k + 1}", [box(px, 4.0, 0, px + 1.2, 7.2, 2.2)], yellow)
    m.add("IfcBuildingElementProxy", "Battery charging station", [box(L - 12, 2.0, 0, L - 4, 3.0, 1.8)], (0.25, 0.55, 0.3))

    out.parent.mkdir(parents=True, exist_ok=True)
    m.f.write(str(out))
    print(f"{out}: {len(m.f.by_type('IfcProduct'))} products, {rows} rack rows, {out.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    build(Path(sys.argv[1] if len(sys.argv) > 1 else "samples/warehouse-dc.ifc"))
