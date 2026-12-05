# Open Reality Twin API: the full seg3d engine (Open3D, OpenUSD, laspy / pye57, rdflib ...) behind FastAPI, plus the
# model readers for appended BIM / CAD files (IfcOpenShell, ezdxf, gmsh / OpenCASCADE, rhino3dm, assimp, svf-utils).
# Built and run by Vercel as the `api` service (vercel.json at the repo root); works with plain Docker too.

# svf-utils (Autodesk SVF -> glTF) for Revit / Navisworks / DWG through Autodesk Platform Services
FROM node:22-slim AS svf
WORKDIR /svf
COPY app/svf/package.json app/svf/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM python:3.12-slim

# Open3D needs libGL / libgomp even headless; gmsh needs GLU and a few X libraries (never opens a window);
# assimp reads FBX, Collada, 3DS, Blender and other mesh formats
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libegl1 libglx0 libglib2.0-0 libgomp1 libusb-1.0-0 libudev1 libx11-6 libxcb1 libxau6 libxdmcp6 \
        libbsd0 libmd0 libcap2 libidn2-0 libunistring5 \
        libglu1-mesa libopengl0 libxrender1 libxcursor1 libxfixes3 libxext6 libxft2 libfontconfig1 libxinerama1 \
        assimp-utils libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=svf /usr/local/bin/node /usr/local/bin/node

WORKDIR /srv/api
COPY pyproject.toml constraints.txt ./
COPY seg3d ./seg3d
COPY app ./app
COPY --from=svf /svf/node_modules ./app/svf/node_modules
RUN pip install --no-cache-dir -c constraints.txt ".[formats,interop,llm,knowledge,vercel,models]"

ENV ORT_DATA_DIR=/tmp/ort-data \
    ORT_ALLOWED_ORIGINS=* \
    PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --proxy-headers --forwarded-allow-ips='*'"]
