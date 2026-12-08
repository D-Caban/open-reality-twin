# Deploying Open Reality Twin

```
Browser ── web app (Vercel, static) ──► API (Railway: one container + a volume)
                                          seg3d, IfcOpenShell, Open3D … jobs on /data
```

* **Web** stays on Vercel: free, a preview per pull request.
* **API** runs as **one** long-running container with its own disk. Jobs (uploads, conversions, scene graphs)
  live on that disk, so every request finds them. No Vercel Blob needed.

Why not the API on Vercel: Vercel starts several API containers and pauses idle ones. Without shared
storage a request can reach a container that never saw the job (`404 Unknown job_id`), and with Vercel Blob
the Hobby plan's 1 GB fills up and the store is suspended.

The API is the same Docker image either way (`api/Dockerfile`); any host that runs one container with a
volume works (Railway, Fly.io, a VPS with `docker run`).

## 1. API on Railway

1. Sign up at railway.com (Hobby plan) and create **New Project → Deploy from GitHub repo →
   `D-Caban/open-reality-twin`**.
2. Service **Settings**:
   * **Root Directory**: `api` (Railway then finds `api/Dockerfile` itself; do not also set a Dockerfile path
     of `api/Dockerfile`)
   * **Healthcheck Path**: `/health`
   * **Replicas**: 1 (jobs are on this container's disk: more replicas bring the 404s back)
   * **Networking → Generate Domain**: gives `https://<something>.up.railway.app`
3. **Volume**: add a volume to the service with mount path **`/data`**.
4. **Variables**:

   | Variable | Value |
   |---|---|
   | `ORT_DATA_DIR` | `/data` |
   | `ORT_ALLOWED_ORIGINS` | `https://open-reality-twin.vercel.app` (plus any custom domain, comma-separated) |
   | `ORT_ALLOWED_ORIGIN_REGEX` | `^https://open-reality-twin(-[a-z0-9]+)*-d-cabans-projects\.vercel\.app$` (Vercel previews) |
   | `ORT_JOB_TTL_HOURS` | `72` (lower it, e.g. `24`, if the volume is small) |
   | `ANTHROPIC_API_KEY` | your key (Claude answers questions; without it an offline rule router answers) |

   Optional, only if you use them on Vercel today: `FAL_KEY` or `HF_TOKEN` (generate a model from a prompt or
   photo), `APS_CLIENT_ID` / `APS_CLIENT_SECRET` (Revit, Navisworks, DWG through Autodesk).
   Do **not** set `BLOB_READ_WRITE_TOKEN`: one server keeps everything on its volume.
   Railway sets `PORT`; the image listens on it.
5. Deploy, then open `https://<railway-domain>/health`. Expect `"ok": true`, `"storage": "local"` and
   `"ifc": true` under `models`.

Sizing: the image is large (Open3D, OpenCASCADE, IfcOpenShell). Large scans need several GB of RAM while
segmenting; if a job dies without an error, give the service more memory. Uploads that would leave less than
`ORT_MIN_FREE_MB` (200 MB) free on the volume are refused with a message (HTTP 507) before any data is sent.

## 2. Point the web app at it (Vercel)

1. Vercel → project **open-reality-twin** → Settings → Environment Variables:
   `VITE_API_URL` = `https://<railway-domain>` (no trailing slash) for **Production** and **Preview**.
2. Redeploy production (Deployments → latest → Redeploy). `VITE_API_URL` is read at build time.
3. Check: open the site, open a model (e.g. `samples/warehouse-dc.ifc`); in the browser's network tab its
   requests go to the Railway domain.

Rollback: delete `VITE_API_URL` and redeploy; the web uses the Vercel API service again.

## 3. Afterwards (once Railway has run well for a while)

* Remove the `api` service and the API rewrites from `vercel.json`, so Vercel only builds the web app.
* Disconnect or delete the Blob store `open-reality-twin-jobs` in Vercel → Storage (it deletes its files).

## Local development (unchanged)

```bash
./run.sh            # builds web/dist if needed, serves web + API on http://127.0.0.1:8787
cd web && npm run dev   # Vite on :5173 against the API on :8787
```

Run the image as Railway does:

```bash
cd api && docker build -t ort-api .
docker run -p 8080:8080 -e PORT=8080 -e ORT_DATA_DIR=/data -v ort-data:/data \
  -e ORT_ALLOWED_ORIGINS=http://localhost:5173 ort-api
```
