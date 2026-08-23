import pytest

from forgeflow_worker.models import ExecuteRequest
from forgeflow_worker.provider import MockProvider
from forgeflow_worker.service import ExecutionService


@pytest.mark.asyncio
async def test_mock_agent_returns_usage() -> None:
    service = ExecutionService(MockProvider())
    result = await service.execute(
        ExecuteRequest(
            run_id="run-1",
            node_id="research",
            node_type="agent",
            config={"instructions": "Research", "model": "mock-1", "promptVersion": "v1"},
            input={"topic": "durable workflows"},
        )
    )
    assert result.output["model"] == "mock-1"
    assert result.output["prompt_version"] == "v1"
    assert result.usage is not None
    assert result.usage.total_tokens > 0


@pytest.mark.asyncio
async def test_python_tool_executes_in_isolated_mode() -> None:
    service = ExecutionService(MockProvider())
    result = await service.execute(
        ExecuteRequest(
            run_id="run-1",
            node_id="calculate",
            node_type="tool",
            config={"tool": "python", "source": "print(6 * 7)"},
            input={},
        )
    )
    assert result.output["stdout"].strip() == "42"

