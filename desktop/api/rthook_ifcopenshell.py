# PyInstaller runtime hook (runs at the start of every process of the frozen engine, job workers included).
# IfcOpenShell finds its geometry plugins (ifcopenshell_geometry_mapping_ifc4 ...) next to the library that loads
# them; in the frozen folder that library also sits one level up, beside no plugins, and IFC fails with
# "No geometry mapping registered for ifc4". Point it at the package folder, where the plugins are.
import os
import sys

_plugins = os.path.join(getattr(sys, "_MEIPASS", ""), "ifcopenshell")
if os.path.isdir(_plugins):
    try:
        import ifcopenshell

        ifcopenshell.set_plugin_search_paths([_plugins])
    except Exception as exc:  # noqa: BLE001 — IFC then fails with its own message; everything else still works
        print(f"[voxelmind] IfcOpenShell plugins not set up: {exc}", file=sys.stderr)
