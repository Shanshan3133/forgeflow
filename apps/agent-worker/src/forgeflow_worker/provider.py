import json
import os
from dataclasses import dataclass
from typing import Any, Protocol

from openai import AsyncOpenAI

from .models import Usage


@dataclass
class ModelResult:
    text: str
    usage: Usage


class ModelProvider(Protocol):
    async def generate(self, instructions: str, prompt: str, model: str) -> ModelResult: ...


class MockProvider:
    """Deterministic provider used by local demos and tests."""

    async def generate(self, instructions: str, prompt: str, model: str) -> ModelResult:
        text = f"[{model}] {instructions.strip()}\n\nInput received: {prompt[:500]}"
        input_tokens = max(1, (len(instructions) + len(prompt)) // 4)
        output_tokens = max(1, len(text) // 4)
        return ModelResult(
            text=text,
            usage=Usage(
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                total_tokens=input_tokens + output_tokens,
                estimated_cost_usd=0,
            ),
        )


class OpenAIResponsesProvider:
    def __init__(self) -> None:
        self.client = AsyncOpenAI(api_key=os.environ.get("OPENAI_API_KEY"))

    async def generate(self, instructions: str, prompt: str, model: str) -> ModelResult:
        response = await self.client.responses.create(
            model=model,
            instructions=instructions,
            input=prompt,
            store=False,
        )
        usage = response.usage
        input_tokens = int(usage.input_tokens if usage else 0)
        output_tokens = int(usage.output_tokens if usage else 0)
        return ModelResult(
            text=response.output_text,
            usage=Usage(
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                total_tokens=int(usage.total_tokens if usage else input_tokens + output_tokens),
                # Pricing is deliberately not hard-coded; rates change and vary by model.
                estimated_cost_usd=0,
            ),
        )


def create_provider() -> ModelProvider:
    mode = os.environ.get("WORKER_MODE", "mock").lower()
    if mode == "openai":
        if not os.environ.get("OPENAI_API_KEY"):
            raise RuntimeError("OPENAI_API_KEY is required when WORKER_MODE=openai")
        return OpenAIResponsesProvider()
    return MockProvider()


def serialize_input(value: Any) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, sort_keys=True)

