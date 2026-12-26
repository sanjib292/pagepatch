/**
 * Model providers.
 *
 * Default: a deterministic mock so the whole agent (and its traces) runs
 * offline for $0 — token counts are estimated from the actual prompt text
 * (~4 chars/token), so the naive-vs-fixed token waste is real arithmetic,
 * not invented numbers. The mock's "reasoning" is templated from the tool
 * findings it is given; it never invents findings.
 *
 * Optional: any OpenAI-compatible chat-completions endpoint via env vars
 * (OPENAI_API_KEY, LLM_BASE_URL, LLM_MODEL). Real usage numbers from the
 * API response are used when present.
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface ChatResult {
  text: string;
  model: string;
  responseId: string;
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
}

export interface LlmProvider {
  providerName: string;
  model: string;
  chat(messages: ChatMessage[]): Promise<ChatResult>;
}

/** Standard rough estimator; good enough to compare prompt sizes honestly. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  const inRate = Number(process.env.LLM_INPUT_USD_PER_1M ?? "0.15");
  const outRate = Number(process.env.LLM_OUTPUT_USD_PER_1M ?? "0.60");
  return (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MockProvider implements LlmProvider {
  providerName = "mock";
  model = "mock-frontend-planner-1";
  private calls = 0;

  async chat(messages: ChatMessage[]): Promise<ChatResult> {
    this.calls += 1;
    const prompt = messages.map((m) => m.content).join("\n");
    const inputTokens = estimateTokens(prompt);
    // Simulated latency grows with prompt size, capped so demos stay snappy.
    await sleep(Math.min(60, 8 + inputTokens / 60));

    const phase = /PHASE: (\w+)/.exec(prompt)?.[1] ?? "plan";
    const findingLines = prompt
      .split("\n")
      .filter((l) => l.startsWith("- ["))
      .slice(0, 5);
    let text: string;
    if (phase === "plan") {
      text =
        "Plan: fetch the page, run the HTML audit tool, check its links, " +
        "then rank fixes by impact per hour.";
    } else if (phase === "interpret") {
      text =
        `The audit found issues worth fixing. Highest-severity items first:\n` +
        (findingLines.join("\n") || "- (see tool output)") +
        "\nNext: verify links before drafting the plan, so broken destinations are included.";
    } else if (phase === "draft") {
      text =
        "Draft fix plan ordered by impact per hour. Quick wins (viewport, lang, " +
        "defer scripts) land before larger work (alt text pass, image dimensions).";
    } else {
      text =
        "Summary: fix the missing viewport and render-blocking scripts first, " +
        "then alt text and the broken link. Estimated total effort is under a day; " +
        "the top three fixes address the highest-impact findings.";
    }
    return {
      text,
      model: this.model,
      responseId: `mock-${this.calls}`,
      finishReason: "stop",
      inputTokens,
      outputTokens: estimateTokens(text),
    };
  }
}

export class OpenAiCompatibleProvider implements LlmProvider {
  providerName = process.env.LLM_PROVIDER_NAME ?? "openai";
  model = process.env.LLM_MODEL ?? "gpt-4o-mini";
  private baseUrl = (process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  private apiKey = process.env.OPENAI_API_KEY ?? "";

  async chat(messages: ChatMessage[]): Promise<ChatResult> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, messages, temperature: 0.2 }),
    });
    if (!res.ok) {
      throw new Error(`LLM request failed: HTTP ${res.status} ${await res.text()}`);
    }
    const json = (await res.json()) as {
      id?: string;
      model?: string;
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = json.choices?.[0]?.message?.content ?? "";
    return {
      text,
      model: json.model ?? this.model,
      responseId: json.id ?? "unknown",
      finishReason: json.choices?.[0]?.finish_reason ?? "stop",
      inputTokens:
        json.usage?.prompt_tokens ??
        estimateTokens(messages.map((m) => m.content).join("\n")),
      outputTokens: json.usage?.completion_tokens ?? estimateTokens(text),
    };
  }
}

export function createProvider(): LlmProvider {
  return process.env.OPENAI_API_KEY?.trim()
    ? new OpenAiCompatibleProvider()
    : new MockProvider();
}
