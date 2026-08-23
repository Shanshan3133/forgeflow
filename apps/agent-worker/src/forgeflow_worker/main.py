import os

from fastapi import FastAPI, HTTPException

from .models import ExecuteRequest, ExecuteResponse
from .provider import create_provider
from .sandbox import HttpSandbox, SubprocessSandbox
from .service import ExecutionService

app = FastAPI(title="ForgeFlow Agent Worker", version="0.1.0")
sandbox_url = os.environ.get("SANDBOX_URL")
sandbox = HttpSandbox(sandbox_url) if sandbox_url else SubprocessSandbox()
service = ExecutionService(create_provider(), sandbox)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "forgeflow-agent-worker"}


@app.post("/v1/execute", response_model=ExecuteResponse)
async def execute(request: ExecuteRequest) -> ExecuteResponse:
    try:
        return await service.execute(request)
    except (ValueError, RuntimeError) as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
