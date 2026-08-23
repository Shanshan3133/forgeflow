FROM python:3.13-slim
WORKDIR /app
RUN useradd --create-home --uid 10001 forgeflow
COPY apps/agent-worker/pyproject.toml ./
COPY apps/agent-worker/src ./src
RUN pip install --no-cache-dir .
USER forgeflow
EXPOSE 8090
CMD ["uvicorn", "forgeflow_worker.main:app", "--host", "0.0.0.0", "--port", "8090"]

