import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auditHtml, buildFixPlan, summariseFindings } from "../src/audit.js";
import { runAgent } from "../src/agent.js";
import { estimateTokens, MockProvider } from "../src/llm.js";
import { getRecordedSpans, resetRecordedSpans } from "../src/tracing.js";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "fixtures",
  "sample-page.html",
);

test("auditHtml finds the planted problems", () => {
  const html = `<html><head><script src="/a.js"></script></head><body>
    <h1>One</h1><h1>Two</h1><img src="/x.png"><a href="/gone">x</a></body></html>`;
  const result = auditHtml(html);
  const ids = result.findings.map((f) => f.id);
  assert.ok(ids.includes("missing-lang"));
  assert.ok(ids.includes("missing-viewport"));
  assert.ok(ids.includes("h1-count"));
  assert.ok(ids.includes("images-missing-alt"));
  assert.ok(ids.includes("render-blocking-scripts"));
  assert.deepEqual(result.links, ["/gone"]);
});

test("buildFixPlan ranks impact per hour first", () => {
  const plan = buildFixPlan([
    { id: "big", category: "ux", severity: "high", title: "Big", evidence: "", fix: "", impact: 10, effortHours: 10 },
    { id: "quick", category: "ux", severity: "high", title: "Quick", evidence: "", fix: "", impact: 9, effortHours: 0.1 },
  ]);
  assert.equal(plan[0].findingId, "quick");
});

test("summariseFindings is far smaller than raw HTML context", () => {
  const summary = summariseFindings(auditHtml("<html><body><h1>x</h1></body></html>").findings);
  assert.ok(summary.length < 600);
});

test("estimateTokens grows with prompt size", () => {
  assert.ok(estimateTokens("x".repeat(4000)) > estimateTokens("x".repeat(40)) * 50);
});

test("fixed mode uses fewer tokens and tool calls than naive, same plan", async () => {
  resetRecordedSpans();
  const naive = await runAgent({
    mode: "naive",
    target: "fixture://sample-page",
    fixturePath,
    conversationId: "test-conv",
    provider: new MockProvider(),
  });
  resetRecordedSpans();
  const fixed = await runAgent({
    mode: "fixed",
    target: "fixture://sample-page",
    fixturePath,
    conversationId: "test-conv",
    provider: new MockProvider(),
  });

  assert.equal(naive.findings.length, fixed.findings.length);
  assert.deepEqual(
    naive.plan.map((p) => p.findingId),
    fixed.plan.map((p) => p.findingId),
  );
  assert.ok(
    fixed.metrics.totalTokens < naive.metrics.totalTokens / 2,
    `fixed ${fixed.metrics.totalTokens} should be < half of naive ${naive.metrics.totalTokens}`,
  );
  assert.ok(fixed.metrics.toolCalls < naive.metrics.toolCalls);
  assert.ok(naive.metrics.toolErrors >= 2, "naive: flaky fetch + slow-link batch throw");
  assert.equal(fixed.metrics.toolErrors, 1, "fixed: only the flaky fetch errors");
});

test("trace tree has invoke_agent > chat/execute_tool gen_ai spans with tokens", async () => {
  resetRecordedSpans();
  await runAgent({
    mode: "fixed",
    target: "fixture://sample-page",
    fixturePath,
    conversationId: "test-conv",
    provider: new MockProvider(),
  });
  const spans = getRecordedSpans();
  const agent = spans.find((s) => s.op === "gen_ai.invoke_agent");
  assert.ok(agent, "invoke_agent span exists");
  assert.equal(agent.name, "invoke_agent PagePatch");
  const chats = spans.filter((s) => s.op === "gen_ai.chat");
  const tools = spans.filter((s) => s.op === "gen_ai.execute_tool");
  assert.ok(chats.length >= 3);
  assert.ok(tools.length >= 3);
  for (const child of [...chats, ...tools]) {
    assert.equal(child.parentId, agent.id, `${child.name} is a child of the agent span`);
  }
  for (const chat of chats) {
    assert.equal(chat.attributes["gen_ai.operation.name"], "chat");
    assert.ok(Number(chat.attributes["gen_ai.usage.total_tokens"]) > 0);
  }
  const errored = spans.filter((s) => s.status === "error");
  assert.equal(errored.length, 1);
  assert.equal(errored[0].attributes["error.type"], "FlakyFetchError");
});
