from typing import Any, Literal

from pydantic import BaseModel, Field


class ExecuteRequest(BaseModel):
    run_id: str
    node_id: str
    node_type: Literal["agent", "tool"]
    config: dict[str, Any] = Field(default_factory=dict)
    input: Any = None


class Usage(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    estimated_cost_usd: float = 0


class ExecuteResponse(BaseModel):
    output: Any
    usage: Usage | None = None

