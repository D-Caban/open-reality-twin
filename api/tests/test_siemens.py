"""Siemens product data through the Siemens MCP Server (the remote server is mocked)."""

import json

from fastapi.testclient import TestClient


class FakeResp:
    def __init__(self, body: str, ctype="application/json", sid=None):
        self._b, self.headers = body.encode(), {"Content-Type": ctype, **({"Mcp-Session-Id": sid} if sid else {})}

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_datasheet_rows_from_sse(monkeypatch):
    from app import siemens

    sent = []

    def urlopen(req, timeout=0):
        body = json.loads(req.data)
        sent.append(body.get("method"))
        if body.get("method") == "initialize":
            return FakeResp(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "x"}}), sid="s1")
        if body.get("method") == "tools/call":
            result = {"structuredContent": {"description": "SENTRON PAC3220", "sections": [
                {"name": "Supply voltage", "properties": [{"name": "Supply voltage at AC", "value": "100 ... 250", "unit": "V"}]}]},
                "content": [{"type": "text", "text": "# Datasheet"}]}
            return FakeResp("event: message\ndata: " + json.dumps({"jsonrpc": "2.0", "id": 2, "result": result}) + "\n\n",
                            ctype="text/event-stream")
        return FakeResp("")

    monkeypatch.setattr(siemens.urllib.request, "urlopen", urlopen)
    siemens._cache.clear()
    from app.main import app

    r = TestClient(app).get("/siemens/datasheet/7KM3220-0BA01-1DA0")
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["title"] == "SENTRON PAC3220" and d["rows"][0] == ["Supply voltage", "Supply voltage at AC", "100 ... 250 V"]
    assert sent[0] == "initialize" and "tools/call" in sent
    TestClient(app).get("/siemens/datasheet/7KM3220-0BA01-1DA0")
    assert sent.count("tools/call") == 1  # cached


def test_bad_article_number():
    from app.main import app

    assert TestClient(app).get("/siemens/datasheet/%3Cscript%3E").status_code == 400
