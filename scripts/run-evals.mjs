import { readFile } from "node:fs/promises";

const baseUrl = process.env.FORGEFLOW_URL ?? "http://localhost:8080";
const workflow = JSON.parse(await readFile(new URL("../examples/research-publish.json", import.meta.url)));
const cases = JSON.parse(await readFile(new URL("../evals/cases.json", import.meta.url)));

async function request(path, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${path}: ${JSON.stringify(body)}`);
  return body;
}

await request("/v1/workflows", { method: "POST", body: JSON.stringify(workflow) });
let failed = 0;
for (const testCase of cases) {
  const run = await request("/v1/runs", {
    method: "POST",
    body: JSON.stringify({ workflow: testCase.workflow, input: testCase.input }),
  });
  const totalTokens = Object.values(run.nodes).reduce(
    (sum, node) => sum + (node.usage?.totalTokens ?? 0),
    0,
  );
  const checks = testCase.assertions.map((assertion) => {
    if (assertion.type === "run_status") return run.status === assertion.value;
    if (assertion.type === "node_completed") return run.nodes[assertion.value]?.status === "completed";
    if (assertion.type === "max_total_tokens") return totalTokens <= assertion.value;
    throw new Error(`Unknown assertion: ${assertion.type}`);
  });
  const passed = checks.every(Boolean);
  if (!passed) failed += 1;
  console.log(`${passed ? "PASS" : "FAIL"} ${testCase.name}`, { status: run.status, totalTokens });
}

if (failed > 0) process.exitCode = 1;

