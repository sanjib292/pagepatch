import { buildFixPlan, summariseFindings } from "./audit.js";
import { estimateCostUsd, type ChatMessage, type LlmProvider } from "./llm.js";
import { checkLinks, fetchPage, analyzeHtml } from "./tools.js";
import { setConversationId, startSpan } from "./tracing.js";
import type { AgentRunResult, Finding } from "./types.js";

export const AGENT_NAME = "PagePatch";
const SYSTEM =
  "You are PagePatch, a frontend audit agent. You call tools to fetch and " +
  "analyse a page, then produce a fix plan ranked by impact per hour. " +
  "Never invent findings; only use tool output.";

const TOOL_DEFINITIONS = [
  { name: "fetch_page", description: "Fetch the target page HTML (retries once on 503)" },
  { name: "analyze_html", description: "Run accessibility/performance/SEO heuristics on HTML" },
  { name: "check_links", description: "Check every link on the page for 404s and timeouts" },
  { name: "score_findings", description: "Rank findings by impact per hour" },
];

export interface AgentOptions {
  mode: "naive" | "fixed";
  target: string;
  fixturePath: string;
  conversationId: string;
  provider: LlmProvider;
  flakyFetch?: boolean;
}

/**
 * One audit run = one gen_ai.invoke_agent span containing sibling
 * gen_ai.chat and gen_ai.execute_tool spans, per Sentry's manual
 * Agent Tracing conventions.
 *
 * naive vs fixed — same tools, same final plan, different agent hygiene:
 *  naive: re-sends the FULL page HTML to the model on every turn, and
 *         re-runs the whole check_links batch (uncached) three times;
 *         one slow link throws and the batch restarts.
 *  fixed: sends a compact findings summary, checks links once with
 *         per-link retry + cache, truncates tool results fed to the model.
 * The trace diff is the story: tokens, cost, tool calls, errors.
 */
export async function runAgent(opts: AgentOptions): Promise<AgentRunResult> {
  const { mode, target, provider } = opts;
  const started = performance.now();
  setConversationId(opts.conversationId);

  let modelCalls = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const linkCache = new Map<string, unknown>();

  async function chat(phase: string, userContent: string): Promise<string> {
    modelCalls += 1;
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM },
      { role: "user", content: `PHASE: ${phase}\n${userContent}` },
    ];
    return startSpan(
      {
        op: "gen_ai.chat",
        name: `chat ${provider.model}`,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": provider.providerName,
          "gen_ai.request.model": provider.model,
          "gen_ai.agent.name": AGENT_NAME,
          "gen_ai.system_instructions": SYSTEM,
          "gen_ai.tool.definitions": JSON.stringify(TOOL_DEFINITIONS),
          "gen_ai.input.messages": JSON.stringify(
            messages.map((m) => ({
              role: m.role,
              parts: [{ type: "text", content: m.content }],
            })),
          ),
          "pagepatch.mode": mode,
          "pagepatch.phase": phase,
        },
      },
      async (span) => {
        const result = await provider.chat(messages);
        inputTokens += result.inputTokens;
        outputTokens += result.outputTokens;
        span.setAttributes({
          "gen_ai.response.model": result.model,
          "gen_ai.response.id": result.responseId,
          "gen_ai.response.finish_reasons": JSON.stringify([result.finishReason]),
          "gen_ai.output.messages": JSON.stringify([
            { role: "assistant", parts: [{ type: "text", content: result.text }] },
          ]),
          "gen_ai.usage.input_tokens": result.inputTokens,
          "gen_ai.usage.output_tokens": result.outputTokens,
          "gen_ai.usage.total_tokens": result.inputTokens + result.outputTokens,
          "gen_ai.cost.input_usd": estimateCostUsd(result.inputTokens, 0),
          "gen_ai.cost.output_usd": estimateCostUsd(0, result.outputTokens),
        });
        return result.text;
      },
    );
  }

  async function tool<T>(
    name: string,
    description: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>,
    summarise: (result: T) => string,
  ): Promise<T> {
    toolCalls += 1;
    try {
      return await startSpan(
        {
          op: "gen_ai.execute_tool",
          name: `execute_tool ${name}`,
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.agent.name": AGENT_NAME,
            "gen_ai.tool.name": name,
            "gen_ai.tool.description": description,
            "gen_ai.tool.call.arguments": JSON.stringify(args),
            "pagepatch.mode": mode,
          },
        },
        async (span) => {
          const result = await fn();
          span.setAttribute("gen_ai.tool.call.result", summarise(result).slice(0, 2000));
          return result;
        },
      );
    } catch (err) {
      toolErrors += 1;
      throw err;
    }
  }

  return startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: `invoke_agent ${AGENT_NAME}`,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.input.messages": JSON.stringify([
          {
            role: "user",
            parts: [
              { type: "text", content: `Audit ${target} and produce a prioritised fix plan.` },
            ],
          },
        ]),
        "gen_ai.tool.definitions": JSON.stringify(TOOL_DEFINITIONS),
        "pagepatch.mode": mode,
        "pagepatch.target": target,
      },
    },
    async (agentSpan) => {
      await chat("plan", `Target: ${target}. Decide which tools to call, in order.`);

      // fetch_page with one retry: first attempt fails (simulated 503 on the
      // fixture; a real 5xx/timeout behaves the same in the trace).
      let page: { html: string; bytes: number; source: string };
      try {
        page = await tool(
          "fetch_page",
          TOOL_DEFINITIONS[0].description,
          { target, attempt: 1 },
          () => fetchPage(target, { attempt: 1, flaky: opts.flakyFetch, fixturePath: opts.fixturePath }),
          (r) => `${r.bytes} bytes from ${r.source}`,
        );
      } catch {
        page = await tool(
          "fetch_page",
          TOOL_DEFINITIONS[0].description,
          { target, attempt: 2, retry_of: 1 },
          () => fetchPage(target, { attempt: 2, flaky: opts.flakyFetch, fixturePath: opts.fixturePath }),
          (r) => `${r.bytes} bytes from ${r.source} (retry succeeded)`,
        );
      }

      const audit = await tool(
        "analyze_html",
        TOOL_DEFINITIONS[1].description,
        { bytes: page.bytes },
        () => analyzeHtml(page.html),
        (r) => `${r.findings.length} findings, ${r.links.length} links`,
      );

      // The payload difference that the traces expose:
      const contextForModel =
        mode === "naive"
          ? `Full page HTML:\n${page.html}\n\nFindings JSON:\n${JSON.stringify(audit.findings, null, 2)}`
          : `Findings summary:\n${summariseFindings(audit.findings)}`;

      await chat("interpret", contextForModel);

      // check_links: naive re-runs the whole uncached batch 3x and a slow
      // link throws the batch; fixed runs once with per-link retry + cache.
      const linkRounds = mode === "naive" ? 3 : 1;
      let brokenCount = 0;
      for (let round = 1; round <= linkRounds; round++) {
        const cacheKey = audit.links.join("|");
        if (mode === "fixed" && linkCache.has(cacheKey)) {
          await tool(
            "check_links",
            TOOL_DEFINITIONS[2].description,
            { links: audit.links.length, cache: "hit" },
            async () => linkCache.get(cacheKey) as { broken: unknown[] },
            () => "served from cache",
          );
          continue;
        }
        let attempt = 1;
        for (;;) {
          try {
            const checked = await tool(
              "check_links",
              TOOL_DEFINITIONS[2].description,
              { links: audit.links.length, round, attempt, cache: mode === "fixed" ? "miss" : "none" },
              () =>
                checkLinks(audit.links, target, {
                  retryWholeBatch: mode === "naive",
                  batchAttempt: attempt,
                }),
              (r) => `${r.results.length} checked, ${r.broken.length} broken, ${r.retries} per-link retries`,
            );
            brokenCount = checked.broken.length;
            if (mode === "fixed") linkCache.set(cacheKey, checked);
            break;
          } catch (err) {
            if (attempt >= 2) throw err;
            attempt += 1; // naive: restart the entire batch because one link was slow
          }
        }
        if (round < linkRounds) {
          await chat("interpret", `Re-verifying links (round ${round + 1}).\n${contextForModel}`);
        }
      }

      const findings: Finding[] = [...audit.findings];
      if (brokenCount > 0) {
        findings.push({
          id: "broken-links",
          category: "ux",
          severity: "high",
          title: `${brokenCount} broken link(s) on the page`,
          evidence: "check_links found destinations returning 404 (see tool span results).",
          fix: "Update or remove broken links; add a link check to CI.",
          impact: 7,
          effortHours: 0.5,
        });
      }

      await chat("draft", contextForModel);

      const plan = await tool(
        "score_findings",
        TOOL_DEFINITIONS[3].description,
        { findings: findings.length },
        async () => buildFixPlan(findings),
        (r) => `top fix: ${r[0]?.title ?? "none"} (score ${r[0]?.score ?? 0})`,
      );

      const summary = await chat(
        "summarise",
        mode === "naive"
          ? `${contextForModel}\n\nPlan JSON:\n${JSON.stringify(plan, null, 2)}`
          : `Findings summary:\n${summariseFindings(findings)}\nTop fixes: ${plan
              .slice(0, 3)
              .map((p) => p.title)
              .join("; ")}`,
      );

      agentSpan.setAttributes({
        "gen_ai.output.messages": JSON.stringify([
          { role: "assistant", parts: [{ type: "text", content: summary }] },
        ]),
        "gen_ai.usage.input_tokens": inputTokens,
        "gen_ai.usage.output_tokens": outputTokens,
        "gen_ai.usage.total_tokens": inputTokens + outputTokens,
        "pagepatch.findings": findings.length,
        "pagepatch.tool_errors": toolErrors,
      });

      return {
        mode,
        conversationId: opts.conversationId,
        target,
        findings,
        plan,
        summary,
        metrics: {
          durationMs: Math.round((performance.now() - started) * 10) / 10,
          modelCalls,
          toolCalls,
          toolErrors,
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
        },
      };
    },
  );
}
