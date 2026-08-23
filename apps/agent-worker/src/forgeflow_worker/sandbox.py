import asyncio
import os
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import httpx


@dataclass
class SandboxResult:
    stdout: str
    stderr: str
    exit_code: int


class Sandbox(Protocol):
    async def run_python(self, source: str, stdin: str = "") -> SandboxResult: ...


class HttpSandbox:
    """Calls the network-isolated sandbox-runner container."""

    def __init__(self, url: str, timeout_seconds: float = 10) -> None:
        self.url = url.rstrip("/")
        self.timeout_seconds = timeout_seconds

    async def run_python(self, source: str, stdin: str = "") -> SandboxResult:
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await client.post(
                f"{self.url}/v1/python", json={"source": source, "stdin": stdin}
            )
            response.raise_for_status()
            return SandboxResult(**response.json())


class SubprocessSandbox:
    """Defense-in-depth runner. Production deployments must also use container isolation."""

    def __init__(self, timeout_seconds: float = 5, max_output_bytes: int = 64_000) -> None:
        self.timeout_seconds = timeout_seconds
        self.max_output_bytes = max_output_bytes

    async def run_python(self, source: str, stdin: str = "") -> SandboxResult:
        with tempfile.TemporaryDirectory(prefix="forgeflow-") as directory:
            script = Path(directory) / "main.py"
            script.write_text(source, encoding="utf-8")
            process = await asyncio.create_subprocess_exec(
                sys.executable,
                "-I",
                str(script),
                cwd=directory,
                env={"PATH": os.environ.get("PATH", ""), "PYTHONIOENCODING": "utf-8"},
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout, stderr = await asyncio.wait_for(
                    process.communicate(stdin.encode()), timeout=self.timeout_seconds
                )
            except TimeoutError:
                process.kill()
                await process.wait()
                raise RuntimeError(f"Sandbox timed out after {self.timeout_seconds}s") from None
            return SandboxResult(
                stdout=stdout[: self.max_output_bytes].decode(errors="replace"),
                stderr=stderr[: self.max_output_bytes].decode(errors="replace"),
                exit_code=process.returncode or 0,
            )
