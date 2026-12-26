import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "./agent.js";
import { createProvider } from "./llm.js";
import {
  flushTracing,
  getRecordedSpans,
  initTracing,
  renderTraceTree,
  resetRecordedSpans,
} from "./tracing.js";
import type { AgentRunResult } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "..", "..", "fixtures", "sample-page.html");
const tracesDir = join(here, "..", "..", "traces");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function printRun(result: AgentRunResult): void {
  console.log(`\n=== PagePatch audit (${result.mode}) — ${result.target} ===`);
  console.log(`Conversation: ${result.conversationId}`);
  console.log(`\nFindings (${result.findings.length}):`);
  for (const f of result.findings) console.log(`  [${f.severity}] ${f.title}`);
  console.log("\nFix plan (impact per hour):");
  result.plan.forEach((p, i) =>
    console.log(`  ${i + 1}. ${p.title} — score ${p.score}, ~${p.effortHours}h`),
  );
  console.log(`\nAgent summary: ${result.summary}`);
  const m = result.metrics;
  console.log(
    `\nMetrics: ${m.durationMs}ms | model calls ${m.modelCalls} | tool calls ${m.toolCalls} ` +
      `(errors ${m.toolErrors}) | tokens in=${m.inputTokens} out=${m.outputTokens} ` +
      `total=${m.totalTokens} | est. cost $${m.estimatedCostUsd.toFixed(6)}`,
  );
}

async function runMode(
  mode: "naive" | "fixed",
  target: string,
  conversationId: string,
): Promise<AgentRunResult> {
  resetRecordedSpans();
  const result = await runAgent({
    mode,
    target,
    fixturePath,
    conversationId,
    provider: createProvider(),
  });
  printRun(result);
  const spans = getRecordedSpans();
  console.log(`\nTrace tree (${mode}):`);
  console.log(renderTraceTree(spans));
  await mkdir(tracesDir, { recursive: true });
  const out = join(tracesDir, `trace-${mode}.json`);
  await writeFile(
    out,
    JSON.stringify({ conversationId, mode, target, metrics: result.metrics, spans }, null, 2),
  );
  console.log(`\nLocal trace export: ${out}`);
  return result;
}

async function main(): Promise<void> {
  const mode = arg("mode", "compare");
  const target = arg("url", "fixture://sample-page");
  const conversationId = arg(
    "conversation",
    `pagepatch-${new Date().toISOString().slice(0, 10)}-demo`,
  );
  const { sentryEnabled } = initTracing();
  console.log(
    sentryEnabled
      ? "Sentry: DSN found — gen_ai spans will be sent to Sentry Agent Tracing."
      : "Sentry: no SENTRY_DSN set — running offline with local trace export (see README to plug in a free DSN).",
  );
  console.log(
    process.env.OPENAI_API_KEY
      ? `Model: ${process.env.LLM_MODEL ?? "gpt-4o-mini"} via OpenAI-compatible endpoint.`
      : "Model: deterministic mock provider ($0, offline). Set OPENAI_API_KEY for a real model.",
  );

  if (mode === "naive" || mode === "fixed") {
    await runMode(mode, target, conversationId);
  } else if (mode === "compare") {
    // Same conversation ID for both runs: in Sentry's Conversations view
    // they appear as two turns of one conversation — before and after.
    const naive = await runMode("naive", target, conversationId);
    const fixed = await runMode("fixed", target, conversationId);
    const n = naive.metrics;
    const f = fixed.metrics;
    const pct = (a: number, b: number) =>
      a === 0 ? "n/a" : `${Math.round(((a - b) / a) * 100)}% less`;
    console.log("\n=== Naive vs fixed (same page, same findings, same plan) ===");
    console.log(`  total tokens : ${n.totalTokens} -> ${f.totalTokens} (${pct(n.totalTokens, f.totalTokens)})`);
    console.log(`  input tokens : ${n.inputTokens} -> ${f.inputTokens} (${pct(n.inputTokens, f.inputTokens)})`);
    console.log(`  model calls  : ${n.modelCalls} -> ${f.modelCalls}`);
    console.log(`  tool calls   : ${n.toolCalls} -> ${f.toolCalls} (errors ${n.toolErrors} -> ${f.toolErrors})`);
    console.log(`  est. cost    : $${n.estimatedCostUsd.toFixed(6)} -> $${f.estimatedCostUsd.toFixed(6)} (${pct(n.estimatedCostUsd, f.estimatedCostUsd)})`);
    console.log(`  duration     : ${n.durationMs}ms -> ${f.durationMs}ms`);
  } else {
    console.error(`Unknown --mode "${mode}". Use naive | fixed | compare.`);
    process.exitCode = 2;
  }
  await flushTracing();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
