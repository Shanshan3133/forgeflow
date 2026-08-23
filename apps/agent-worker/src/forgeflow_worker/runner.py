from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .sandbox import SubprocessSandbox

app = FastAPI(title="ForgeFlow Isolated Sandbox Runner", version="0.1.0")
sandbox = SubprocessSandbox(timeout_seconds=5, max_output_bytes=64_000)


class PythonRunRequest(BaseModel):
    source: str = Field(min_length=1, max_length=100_000)
    stdin: str = Field(default="", max_length=1_000_000)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "forgeflow-sandbox-runner"}


@app.post("/v1/python")
async def run_python(request: PythonRunRequest) -> dict[str, str | int]:
    try:
        result = await sandbox.run_python(request.source, request.stdin)
        return {
            "stdout": result.stdout,
            "stderr": result.stderr,
            "exit_code": result.exit_code,
        }
    except RuntimeError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

