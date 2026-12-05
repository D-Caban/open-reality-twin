"""Shared job storage: every job's files also live in Vercel Blob, so any API instance can serve any job.

The API keeps working on local disk (`ORT_DATA_DIR`); this module mirrors job files to the Blob store under
`jobs/<id>/<file>` and pulls them back on an instance that does not have them. Hosts that run several
instances (Vercel's container runtime) need this; a single server does not, and without
`BLOB_READ_WRITE_TOKEN` every function here is a no-op.
"""

from __future__ import annotations

import os
from pathlib import Path

PREFIX = "jobs"
BIG = 32 * 1024 * 1024  # files above this go up in multipart pieces
PART = 16 * 1024 * 1024

# errors that mean the store cannot be used at all (suspended for its plan's limits, deleted, a bad token): the API
# then keeps working on this instance's disk instead of failing every request
DEAD = ("BlobStoreSuspendedError", "BlobStoreNotFoundError", "BlobAccessError")
_off: str | None = None


class Unavailable(RuntimeError):
    """The shared store cannot be used; the caller keeps the data on this instance."""


def enabled() -> bool:
    return bool(os.environ.get("BLOB_READ_WRITE_TOKEN")) and _off is None


def status() -> str:
    """'shared', 'local' (no store configured) or why the store was switched off."""
    if not os.environ.get("BLOB_READ_WRITE_TOKEN"):
        return "local"
    return f"off: {_off}" if _off else "shared"


def _dead(exc: Exception) -> bool:
    """True (and the store switched off for this instance) when `exc` says the store cannot be used."""
    global _off
    if type(exc).__name__ in DEAD or "suspended" in str(exc).lower():
        _off = f"{type(exc).__name__}: {str(exc)[:160]}"
        print(f"[store] Vercel Blob is unavailable ({_off}); jobs stay on this instance's disk", flush=True)
        return True
    return False


def _key(job_id: str, rel: str) -> str:
    return f"{PREFIX}/{job_id}/{rel}"


def put_bytes(job_id: str, rel: str, data: bytes) -> None:
    """Raises Unavailable when the store cannot be used (the caller keeps the data itself)."""
    if not enabled():
        return
    from vercel.blob import sync as blob

    try:
        blob.put_blob(_key(job_id, rel), data, access="private", allow_overwrite=True)
    except Exception as exc:  # noqa: BLE001
        if _dead(exc):
            raise Unavailable(_off) from exc
        raise


def put_file(job: Path, rel: str) -> None:
    """Mirror job/rel to Blob (large files in multipart pieces)."""
    if not enabled():
        return
    from vercel.blob import sync as blob

    path = job / rel
    if not path.is_file():
        return
    try:
        if path.stat().st_size <= BIG:
            blob.put_blob(_key(job.name, rel), path.read_bytes(), access="private", allow_overwrite=True)
            return
        with blob.multipart_upload_blob(_key(job.name, rel), access="private", allow_overwrite=True) as up, \
                path.open("rb") as fh:
            while piece := fh.read(PART):
                up.upload_part(piece)
    except Exception as exc:  # noqa: BLE001
        if not _dead(exc):
            raise


def put_tree(job: Path, skip: tuple[str, ...] = ()) -> None:
    """Mirror every file of a job (except names in `skip` and temporary files)."""
    if not enabled():
        return
    for path in sorted(job.rglob("*")):
        rel = path.relative_to(job).as_posix()
        if path.is_file() and not rel.endswith((".tmp", ".part")) and rel not in skip:
            put_file(job, rel)


def get_file(job: Path, rel: str) -> bool:
    """Fetch job/rel from Blob when this instance lacks it (or `fresh` copies). True if it now exists."""
    if not enabled():
        return (job / rel).is_file()
    from vercel.blob import sync as blob

    dest = job / rel
    try:
        with blob.stream_blob(_key(job.name, rel), access="private") as download:
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(dest.name + ".dl")
            with tmp.open("wb") as fh:
                for chunk in download:
                    fh.write(chunk)
            tmp.replace(dest)
        return True
    except blob.BlobNotFoundError:
        return dest.is_file()
    except Exception as exc:  # noqa: BLE001
        if _dead(exc):
            return dest.is_file()
        raise


def get_bytes(job_id: str, rel: str) -> bytes | None:
    if not enabled():
        return None
    from vercel.blob import sync as blob

    try:
        return blob.get_blob(_key(job_id, rel), access="private").body
    except blob.BlobNotFoundError:
        return None
    except Exception as exc:  # noqa: BLE001
        if _dead(exc):
            return None
        raise


def names(job_id: str, sub: str = "") -> list[str]:
    """File names stored for a job (relative paths), optionally under a sub-folder."""
    if not enabled():
        return []
    from vercel.blob import sync as blob

    prefix = _key(job_id, sub)
    start = len(_key(job_id, ""))
    try:
        return [b.pathname[start:] for b in blob.query_blobs(prefix=prefix)]
    except Exception as exc:  # noqa: BLE001
        if _dead(exc):
            return []
        raise


def pull_job(job: Path) -> bool:
    """Bring a job this instance has never seen onto local disk. True if the job exists anywhere."""
    if job.exists() and (job / "meta.json").exists():
        return True
    if not enabled():
        return False
    rels = [r for r in names(job.name) if not r.startswith("chunks/")]
    if "meta.json" not in rels:
        return False
    job.mkdir(parents=True, exist_ok=True)
    for rel in rels:
        get_file(job, rel)
    return True


def delete(job_id: str, rels: list[str]) -> None:
    if not enabled() or not rels:
        return
    from vercel.blob import sync as blob

    try:
        blob.delete_blob([_key(job_id, r) for r in rels])
    except Exception as exc:  # noqa: BLE001
        if not _dead(exc):
            raise
