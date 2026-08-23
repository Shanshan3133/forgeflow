import json

import httpx
import pytest

from forgeflow_worker.mcp import MCPStreamableHttpClient


@pytest.mark.asyncio
async def test_mcp_initializes_session_and_passes_idempotency(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MCP_ALLOW_INSECURE_HTTP", "true")
    monkeypatch.setenv("MCP_ALLOWED_HOSTS", "mcp.test")
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        body = json.loads(request.content)
        if body["method"] == "initialize":
            return httpx.Response(
                200,
                headers={"content-type": "application/json", "MCP-Session-Id": "session-1"},
                json={
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "test", "version": "1"},
                    },
                },
            )
        if body["method"] == "notifications/initialized":
            return httpx.Response(202)
        return httpx.Response(
            200,
            headers={"content-type": "application/json"},
            json={"jsonrpc": "2.0", "id": body["id"], "result": {"content": []}},
        )

    client = MCPStreamableHttpClient(
        "http://mcp.test/mcp", transport=httpx.MockTransport(handler)
    )
    await client.call_tool(
        "send_email",
        {"to": "a@example.com"},
        idempotency_key="run:node:call",
        idempotency_argument="request_id",
    )

    tool_request = requests[-1]
    tool_body = json.loads(tool_request.content)
    assert tool_request.headers["mcp-session-id"] == "session-1"
    assert tool_request.headers["idempotency-key"] == "run:node:call"
    assert tool_request.headers["mcp-method"] == "tools/call"
    assert tool_request.headers["mcp-name"] == "send_email"
    assert tool_body["params"]["arguments"]["request_id"] == "run:node:call"
