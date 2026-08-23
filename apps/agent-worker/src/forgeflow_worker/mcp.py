import ipaddress
import os
from typing import Any
from urllib.parse import urlparse

import httpx


class MCPStreamableHttpClient:
    """Minimal JSON-response MCP client with explicit SSRF and session controls."""

    def __init__(
        self,
        endpoint: str,
        *,
        protocol_version: str = "2025-11-25",
        authorization: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.endpoint = endpoint
        self.protocol_version = protocol_version
        self.authorization = authorization
        self.transport = transport
        self.session_id: str | None = None
        self._request_id = 0
        self._validate_endpoint()

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any],
        *,
        idempotency_key: str,
        idempotency_argument: str | None = None,
    ) -> dict[str, Any]:
        await self._initialize()
        call_arguments = dict(arguments)
        if idempotency_argument:
            call_arguments[idempotency_argument] = idempotency_key
        response = await self._rpc(
            "tools/call",
            {"name": name, "arguments": call_arguments},
            name=name,
            extra_headers={"Idempotency-Key": idempotency_key},
        )
        result = response.get("result")
        if not isinstance(result, dict):
            raise RuntimeError("MCP tools/call returned no result object")
        if result.get("isError"):
            raise RuntimeError(f"MCP tool reported an error: {result.get('content')}")
        return result

    async def _initialize(self) -> None:
        if self.session_id is not None:
            return
        response, headers = await self._post(
            {
                "jsonrpc": "2.0",
                "id": self._next_id(),
                "method": "initialize",
                "params": {
                    "protocolVersion": self.protocol_version,
                    "capabilities": {},
                    "clientInfo": {"name": "forgeflow", "version": "0.2.0"},
                },
            },
            method="initialize",
        )
        result = response.get("result")
        if not isinstance(result, dict) or not isinstance(result.get("protocolVersion"), str):
            raise RuntimeError("Invalid MCP initialize response")
        self.protocol_version = result["protocolVersion"]
        self.session_id = headers.get("mcp-session-id", "")
        await self._post(
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            method="notifications/initialized",
        )

    async def _rpc(
        self,
        method: str,
        params: dict[str, Any],
        *,
        name: str | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        response, _headers = await self._post(
            {
                "jsonrpc": "2.0",
                "id": self._next_id(),
                "method": method,
                "params": params,
            },
            method=method,
            name=name,
            extra_headers=extra_headers,
        )
        if "error" in response:
            raise RuntimeError(f"MCP protocol error: {response['error']}")
        return response

    async def _post(
        self,
        body: dict[str, Any],
        *,
        method: str,
        name: str | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[dict[str, Any], httpx.Headers]:
        headers = {
            "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json",
            "MCP-Protocol-Version": self.protocol_version,
            "Mcp-Method": method,
            **(extra_headers or {}),
        }
        if name:
            headers["Mcp-Name"] = name
        if self.session_id:
            headers["MCP-Session-Id"] = self.session_id
        if self.authorization:
            headers["Authorization"] = self.authorization
        async with httpx.AsyncClient(timeout=30, transport=self.transport) as client:
            response = await client.post(self.endpoint, json=body, headers=headers)
            response.raise_for_status()
            if response.status_code == 202 and not response.content:
                return {}, response.headers
            if "application/json" not in response.headers.get("content-type", ""):
                raise RuntimeError("Streaming MCP responses are not supported by this adapter yet")
            payload = response.json()
            if not isinstance(payload, dict):
                raise RuntimeError("MCP response must be a JSON object")
            return payload, response.headers

    def _next_id(self) -> int:
        self._request_id += 1
        return self._request_id

    def _validate_endpoint(self) -> None:
        parsed = urlparse(self.endpoint)
        allow_insecure = os.environ.get("MCP_ALLOW_INSECURE_HTTP", "").lower() == "true"
        if parsed.scheme != "https" and not (allow_insecure and parsed.scheme == "http"):
            raise ValueError("MCP endpoint must use HTTPS")
        if not parsed.hostname:
            raise ValueError("MCP endpoint must include a hostname")
        allowed_hosts = {
            host.strip().lower()
            for host in os.environ.get("MCP_ALLOWED_HOSTS", "").split(",")
            if host.strip()
        }
        if allowed_hosts and parsed.hostname.lower() not in allowed_hosts:
            raise ValueError(f"MCP host is not allowlisted: {parsed.hostname}")
        try:
            address = ipaddress.ip_address(parsed.hostname)
        except ValueError:
            return
        if (address.is_private or address.is_loopback or address.is_link_local) and (
            parsed.hostname.lower() not in allowed_hosts
        ):
            raise ValueError("Private and loopback MCP addresses require MCP_ALLOWED_HOSTS")
