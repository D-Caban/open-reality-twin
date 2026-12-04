# Open Reality Twin API: the full seg3d engine (Open3D, OpenUSD, laspy / pye57, rdflib ...) behind FastAPI.
# Built and run by Vercel as the `api` service (vercel.json at the repo root); works with plain Docker too.
FROM python:3.12-slim

# Open3D needs libGL / libgomp even headless
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libegl1 libglx0 libglib2.0-0 libgomp1 libusb-1.0-0 libudev1 libx11-6 libxcb1 libxau6 libxdmcp6 libbsd0 libmd0 libcap2 libidn2-0 libunistring5 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv/api
COPY pyproject.toml constraints.txt ./
COPY seg3d ./seg3d
COPY app ./app
RUN pip install --no-cache-dir -c constraints.txt ".[formats,interop,llm,knowledge,vercel]"

ENV ORT_DATA_DIR=/tmp/ort-data \
    ORT_ALLOWED_ORIGINS=* \
    PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --proxy-headers --forwarded-allow-ips='*'"]
