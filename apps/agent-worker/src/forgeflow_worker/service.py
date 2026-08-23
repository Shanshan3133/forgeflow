import os
from typing import Any

from .mcp import MCPStreamableHttpClient
from .models import ExecuteRequest, ExecuteResponse
from .provider import ModelProvider, serialize_input
from .sandbox import Sandbox, SubprocessSandbox


class ExecutionService:
    def __init__(self, provider: ModelProvider, sandbox: Sandbox | None = None) -> None:
        self.provider = provider
        self.sandbox = sandbox or SubprocessSandbox()

    async def execute(self, request: ExecuteRequest) -> ExecuteResponse:
        if request.node_type == "agent":
            return await self._execute_agent(request)
        return await self._execute_tool(request)

    async def _execute_agent(self, request: ExecuteRequest) -> ExecuteResponse:
        instructions = str(
            request.config.get(
                "instructions",
                "Complete the assigned step. Return a concise, verifiable result.",
            )
        )
        model = str(request.config.get("model", "gpt-5"))
        prompt = serialize_input(request.input)
        result = await self.provider.generate(instructions, prompt, model)
        return ExecuteResponse(
            output={
                "text": result.text,
                "model": model,
                "prompt_version": request.config.get("promptVersion", "unversioned"),
            },
            usage=result.usage,
        )

    async def _execute_tool(self, request: ExecuteRequest) -> ExecuteResponse:
        tool = str(request.config.get("tool", ""))
        if tool == "mcp":
            return await self._execute_mcp(request)
        if tool != "python":
            raise ValueError(f"Unsupported tool: {tool}. Allowed tools: python, mcp")
        source = str(request.config.get("source", ""))
        if not source:
            raise ValueError("Python tool requires config.source")
        result = await self.sandbox.run_python(source, serialize_input(request.input))
        if result.exit_code != 0:
            raise RuntimeError(f"Sandbox exited with {result.exit_code}: {result.stderr}")
        return ExecuteResponse(
            output={"stdout": result.stdout, "stderr": result.stderr, "exit_code": result.exit_code}
        )

    async def _execute_mcp(self, request: ExecuteRequest) -> ExecuteResponse:
        endpoint = str(request.config.get("endpoint", ""))
        name = str(request.config.get("name", ""))
        if not endpoint or not name:
            raise ValueError("MCP tool requires config.endpoint and config.name")
        idempotency_key = str(request.config.get("idempotencyKey", ""))
        if not idempotency_key:
            raise ValueError("MCP calls require a durable idempotency key")
        auth_env = request.config.get("authorizationEnv")
        authorization = os.environ.get(str(auth_env)) if auth_env else None
        arguments = request.config.get("arguments", request.input)
        if not isinstance(arguments, dict):
            arguments = {"input": arguments}
        client = MCPStreamableHttpClient(
            endpoint,
            protocol_version=str(request.config.get("protocolVersion", "2025-11-25")),
            authorization=authorization,
        )
        result = await client.call_tool(
            name,
            arguments,
            idempotency_key=idempotency_key,
            idempotency_argument=(
                str(request.config["idempotencyArgument"])
                if request.config.get("idempotencyArgument")
                else None
            ),
        )
        return ExecuteResponse(
            output={
                "transport": "mcp-streamable-http",
                "endpoint": endpoint,
                "tool": name,
                "result": result,
                "idempotency_key": idempotency_key,
            }
        )
