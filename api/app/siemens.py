"""Siemens product data for the digital twin, from the public Siemens MCP Server (https://mcp.siemens.com/mcp).

No account or key: the server is public. The twin links each piece of equipment to its Siemens article number
(MLFB); this module fetches that article's technical datasheet (ratings, supply voltage, dimensions, ...) and
searches the catalog, so the dashboard shows the real device data next to the live readings.

  ORT_SIEMENS_MCP   MCP endpoint (default https://mcp.siemens.com/mcp); "off" disables lookups
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Any

URL = os.environ.get("ORT_SIEMENS_MCP", "https://mcp.siemens.com/mcp")
PROTOCOL = "2025-06-18"
_cache: dict[str, tuple[float, Any]] = {}
_lock = threading.Lock()
TTL = 24 * 3600


def enabled() -> bool:
    return URL.lower() != "off"


def _post(body: dict, session: str | None = None) -> tuple[dict, str | None]:
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "MCP-Protocol-Version": PROTOCOL, "User-Agent": "open-reality-twin"}
    if session:
        headers["Mcp-Session-Id"] = session
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=45) as r:
            raw = r.read().decode("utf-8", "replace")
            sid = r.headers.get("Mcp-Session-Id")
            ctype = r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Siemens MCP {e.code}: {e.read()[:200].decode('utf-8', 'replace')}") from e
    if not raw.strip():
        return {}, sid
    if "text/event-stream" in ctype or raw.lstrip().startswith(("event:", "data:")):
        msgs = [json.loads(line[5:]) for line in raw.splitlines() if line.startswith("data:") and line[5:].strip()]
        msg = next((m for m in reversed(msgs) if "result" in m or "error" in m), msgs[-1] if msgs else {})
    else:
        msg = json.loads(raw)
    if "error" in msg:
        raise RuntimeError(f"Siemens MCP: {msg['error'].get('message', msg['error'])}")
    return msg.get("result", {}), sid


def call(tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
    """tools/call on the Siemens MCP server (initialising a session first; the server also accepts stateless calls)."""
    key = json.dumps([tool, arguments], sort_keys=True)
    with _lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < TTL:
            return hit[1]
    _, sid = _post({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {"protocolVersion": PROTOCOL, "capabilities": {},
                               "clientInfo": {"name": "open-reality-twin", "version": "1"}}})
    if sid:
        try:
            _post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
        except Exception:  # noqa: BLE001 — notifications return 202 / nothing
            pass
    res, _ = _post({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}, sid)
    out = {"structured": res.get("structuredContent"),
           "text": "\n".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text"),
           "isError": bool(res.get("isError"))}
    with _lock:
        if len(_cache) > 500:
            _cache.clear()
        _cache[key] = (time.time(), out)
    return out


def imperial(text: str) -> str:
    """Add US units to metric values: "96 mm" -> "96 mm (3.78 in)", "55 °C" -> "55 °C (131 °F)"."""
    m = re.fullmatch(r"(-?[\d .,]+?)\s*(mm|m|°C|kg)", text.strip())
    if not m:
        return text
    try:
        v = float(m.group(1).replace(" ", "").replace(",", "."))
    except ValueError:
        return text
    u = m.group(2)
    if u == "mm":
        return f"{text} ({v / 25.4:.2f} in)"
    if u == "m":
        return f"{text} ({v * 3.28084:,.0f} ft)"
    if u == "kg":
        return f"{text} ({v * 2.20462:.1f} lb)"
    return f"{text} ({v * 9 / 5 + 32:.0f} °F)"


ARTICLE = re.compile(r"^[A-Z0-9][A-Z0-9 .:/_-]{3,60}$", re.I)


def datasheet(article: str) -> dict[str, Any]:
    """A compact datasheet: title, product page, and the properties as [section, name, value] rows."""
    if not ARTICLE.match(article):
        raise ValueError("Not an article number")
    res = call("siemens_product_datasheet", {"articleNumber": article.strip().upper()})
    s = res.get("structured") or {}
    rows: list[list[str]] = []
    for sec in s.get("sections", []) or []:
        for p in sec.get("properties", []) or []:
            val = p.get("value")
            if isinstance(val, list):
                val = ", ".join(str(v) for v in val)
            unit = str(p.get("unit") or "")
            text = str(val).strip()
            if unit and not text.endswith(unit):  # values often carry their unit already ("45 Hz")
                text = f"{text} {unit}"
            name = str(p.get("name", ""))
            if name.lower() in ("minimum", "maximum", "initial value", "full-scale value"):
                name = f"{sec.get('name', '')}: {name}"  # bare names read better with their section
            rows.append([str(sec.get("name", "")), name, imperial(text)])
    title = s.get("description") or s.get("title") or ""
    if not title and res.get("text"):
        lines = [l.strip() for l in res["text"].splitlines() if l.strip()]
        title = next((l for l in lines[1:4] if not l.startswith(("#", "---"))), "")
    if not rows and res.get("text"):  # markdown fallback: "name: value" lines
        for line in res["text"].splitlines():
            m = re.match(r"^\s*[-*]?\s*\**([^:*|]{2,80})\**\s*[:|]\s*(.+?)\s*\|?$", line)
            if m and not line.lstrip().startswith("#"):
                rows.append(["", m.group(1).strip(), m.group(2).strip()])
        if not title:
            title = next((l.strip() for l in res["text"].splitlines()[1:4] if l.strip() and not l.startswith("#")), "")
    url = s.get("productPageUrl") or s.get("url") or f"https://sieportal.siemens.com/en-ww/products-services/detail/{article.lower()}"
    return {"article": article.upper(), "title": title, "url": url, "pdf": s.get("datasheetPdfUrl"),
            "rows": rows[:400], "source": "Siemens MCP Server (mcp.siemens.com)"}


def search_articles(query: str, n: int = 8) -> list[dict[str, str]]:
    res = call("siemens_search", {"query": query[:300], "scope": "articles", "maxResults": max(1, min(n, 20))})
    s = res.get("structured") or {}
    return [{"article": a.get("article_number", ""), "description": a.get("description", ""), "url": a.get("url", "")}
            for a in s.get("articles", []) or []]
