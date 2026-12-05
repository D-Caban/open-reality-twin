"""Free generative 3-D through public Hugging Face Spaces (no fal account needed).

  photo -> 3-D   microsoft/TRELLIS (MIT): image -> structured latents -> textured GLB
  text  -> 3-D   a free text-to-image Space (FLUX.1 [schnell]) makes a picture first, then TRELLIS

Spaces run on Hugging Face's shared ZeroGPU: free, but with a daily GPU quota per account (anonymous calls get the
least) and a queue. Set HF_TOKEN (a free read token from huggingface.co/settings/tokens) for a bigger quota; a Pro
account raises it further. Spaces are demos their owners can change or pause, so errors say so plainly.

  HF_TOKEN                     Hugging Face access token (optional, recommended)
  ORT_HF_IMAGE_3D_SPACE        default microsoft/TRELLIS
  ORT_HF_TEXT_IMAGE_SPACE      default black-forest-labs/FLUX.1-schnell
"""

from __future__ import annotations

import base64
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any, Callable

IMAGE_3D_SPACE = os.environ.get("ORT_HF_IMAGE_3D_SPACE", "microsoft/TRELLIS")
TEXT_IMAGE_SPACE = os.environ.get("ORT_HF_TEXT_IMAGE_SPACE", "black-forest-labs/FLUX.1-schnell")


def enabled() -> bool:
    try:
        import gradio_client  # noqa: F401
    except ImportError:
        return False
    return os.environ.get("ORT_HF_SPACES", "1") != "0"


def _client(space: str):
    from gradio_client import Client

    return Client(space, token=os.environ.get("HF_TOKEN") or None, verbose=False)


def _friendly(exc: Exception, space: str) -> RuntimeError:
    msg = str(exc)
    low = msg.lower()
    if "quota" in low or "zerogpu" in low or "gpu duration" in low:
        return RuntimeError(f"The free Hugging Face GPU quota is used up for now ({space}). Try again later, set "
                            "HF_TOKEN on the server for a bigger daily quota, or add FAL_KEY for the paid route.")
    if "paused" in low or "sleeping" in low or "runtime error" in low or "404" in low:
        return RuntimeError(f"The free Space {space} is not running right now. Try again later, or add FAL_KEY.")
    return RuntimeError(f"{space}: {msg[:300]}")


def _path(out: Any) -> str:
    """Gradio returns a path, a (path, ...) tuple, or a {'path'|'value'|'url': ...} dict."""
    if isinstance(out, (list, tuple)):
        out = out[0]
    if isinstance(out, dict):
        out = out.get("path") or out.get("value") or out.get("url") or out.get("name")
    if not out:
        raise RuntimeError("The Space returned no file")
    return str(out)


def text_to_image(prompt: str, dest: Path, progress: Callable[[str], None]) -> Path:
    progress("drawing a picture of it (free text-to-image Space)")
    try:
        c = _client(TEXT_IMAGE_SPACE)
        out = c.predict(prompt=f"{prompt}, a single object, centred, plain white background, studio lighting, full view",
                        seed=0, randomize_seed=True, width=1024, height=1024, num_inference_steps=4,
                        api_name="/infer")
    except Exception as exc:  # noqa: BLE001
        raise _friendly(exc, TEXT_IMAGE_SPACE) from exc
    shutil.copyfile(_path(out), dest)
    return dest


def image_to_glb(image: Path, dest: Path, progress: Callable[[str], None], quality: str = "fast") -> Path:
    from gradio_client import handle_file

    try:
        c = _client(IMAGE_3D_SPACE)
        try:  # the Space makes a per-session folder on page load; an API client has to ask for it
            c.predict(api_name="/start_session")
        except Exception:  # noqa: BLE001 — older versions have no such endpoint
            pass
        progress("removing the background")
        pre = _path(c.predict(image=handle_file(str(image)), api_name="/preprocess_image"))
        progress("generating the 3-D model (free Space; this can queue)")
        c.predict(image=handle_file(pre), multiimages=[], seed=0, ss_guidance_strength=7.5, ss_sampling_steps=12,
                  slat_guidance_strength=3.0, slat_sampling_steps=12, multiimage_algo="stochastic",
                  api_name="/image_to_3d")
        progress("extracting a textured mesh")
        glb = _path(c.predict(mesh_simplify=0.95 if quality == "fast" else 0.9,
                              texture_size=1024 if quality == "fast" else 2048, api_name="/extract_glb"))
    except Exception as exc:  # noqa: BLE001
        raise _friendly(exc, IMAGE_3D_SPACE) from exc
    shutil.copyfile(glb, dest)
    return dest


def generate(out_dir: Path, progress: Callable[[str], None], *, prompt: str | None = None,
             image_data_url: str | None = None, quality: str = "fast", height_m: float | None = None,
             name: str = "Generated model") -> dict[str, Any]:
    from .fal import finish

    with tempfile.TemporaryDirectory() as tmp:
        tmpd = Path(tmp)
        if image_data_url:
            head, _, b64 = image_data_url.partition(",")
            ext = ".png" if "png" in head else ".webp" if "webp" in head else ".jpg"
            img = tmpd / f"photo{ext}"
            img.write_bytes(base64.b64decode(b64))
        elif prompt:
            img = text_to_image(prompt, tmpd / "prompt.webp", progress)
        else:
            raise ValueError("Give a prompt or a photo")
        raw = image_to_glb(img, out_dir / "generated.glb", progress, quality)
    info = finish(raw, out_dir, height_m=height_m, name=name, source=IMAGE_3D_SPACE, prompt=prompt)
    info["format"] = "Generated (Hugging Face, free)"
    import json

    (out_dir / "model.json").write_text(json.dumps(info), encoding="utf-8")
    return info
