import { AsyncLocalStorage } from "node:async_hooks";
import * as Sentry from "@sentry/node";

/**
 * Tracing layer: one API, two sinks.
 *
 * 1. Sentry (when SENTRY_DSN is set) — real gen_ai spans following Sentry's
 *    manual Agent Tracing conventions:
 *    https://docs.sentry.io/platforms/javascript/guides/react-router/agent-tracing/manual-instrumentation/
 *    - op "gen_ai.invoke_agent", name "invoke_agent {agent}"
 *    - op "gen_ai.chat",         name "chat {model}"
 *    - op "gen_ai.execute_tool", name "execute_tool {tool}"
 *    with gen_ai.operation.name / provider / model / tool attributes set at
 *    span start, token usage + output set before the span ends, and
 *    error.type + ERROR status on failures.
 *
 * 2. A local recorder (always on) — the same span tree kept in memory so the
 *    CLI can print it and export traces/*.json with no account and no DSN.
 *    The local tree is what makes the naive-vs-fixed comparison auditable
 *    offline; with a DSN, Sentry receives the identical structure.
 */

export type SpanAttributes = Record<string, string | number | boolean>;

export interface RecordedSpan {
  id: number;
  parentId: number | null;
  op: string;
  name: string;
  startMs: number;
  durationMs: number;
  status: "ok" | "error";
  attributes: SpanAttributes;
}

export interface SpanHandle {
  setAttribute(key: string, value: string | number | boolean): void;
  setAttributes(attrs: SpanAttributes): void;
}

const als = new AsyncLocalStorage<{ spanId: number }>();
let nextId = 1;
const recorded: RecordedSpan[] = [];
let sentryEnabled = false;

export function initTracing(): { sentryEnabled: boolean } {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (dsn) {
    Sentry.init({
      dsn,
      tracesSampleRate: 1.0, // demo: sample everything; lower this in production
      environment: process.env.SENTRY_ENVIRONMENT ?? "development",
      release: process.env.SENTRY_RELEASE ?? "pagepatch-agent@0.1.0",
      dataCollection: {
        userInfo: false,
        // Explicit: the challenge post needs prompts/outputs visible in
        // Conversations. Turn these off for real user data.
        genAI: { inputs: true, outputs: true },
      },
    });
    sentryEnabled = true;
  }
  return { sentryEnabled };
}

export function isSentryEnabled(): boolean {
  return sentryEnabled;
}

/** Group all spans of one audit conversation in Sentry's Conversations view. */
export function setConversationId(id: string): void {
  if (sentryEnabled) Sentry.setConversationId(id);
}

export async function flushTracing(): Promise<void> {
  if (sentryEnabled) await Sentry.flush(3000);
}

export function getRecordedSpans(): RecordedSpan[] {
  return [...recorded];
}

export function resetRecordedSpans(): void {
  recorded.length = 0;
  nextId = 1;
}

export async function startSpan<T>(
  opts: { op: string; name: string; attributes?: SpanAttributes },
  fn: (span: SpanHandle) => Promise<T>,
): Promise<T> {
  const id = nextId++;
  const parentId = als.getStore()?.spanId ?? null;
  const start = performance.now();
  const attributes: SpanAttributes = { ...(opts.attributes ?? {}) };
  let status: "ok" | "error" = "ok";

  const handle: SpanHandle = {
    setAttribute(key, value) {
      attributes[key] = value;
    },
    setAttributes(attrs) {
      Object.assign(attributes, attrs);
    },
  };

  const run = async (sentrySpan?: {
    setAttribute: (k: string, v: string | number | boolean) => void;
    setAttributes: (a: SpanAttributes) => void;
    setStatus: (s: { code: number; message?: string }) => void;
  }): Promise<T> => {
    const bridged: SpanHandle = {
      setAttribute(key, value) {
        handle.setAttribute(key, value);
        sentrySpan?.setAttribute(key, value);
      },
      setAttributes(attrs) {
        handle.setAttributes(attrs);
        sentrySpan?.setAttributes(attrs);
      },
    };
    try {
      return await als.run({ spanId: id }, () => fn(bridged));
    } catch (err) {
      status = "error";
      const errorType = err instanceof Error ? err.constructor.name : "Error";
      attributes["error.type"] = errorType;
      sentrySpan?.setAttribute("error.type", errorType);
      // Sentry span status code 2 = ERROR; populates the Tool Errors widget.
      sentrySpan?.setStatus({ code: 2, message: "internal_error" });
      throw err;
    } finally {
      recorded.push({
        id,
        parentId,
        op: opts.op,
        name: opts.name,
        startMs: Math.round(start * 10) / 10,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        status,
        attributes,
      });
    }
  };

  if (sentryEnabled) {
    return Sentry.startSpan(
      { op: opts.op, name: opts.name, attributes: opts.attributes ?? {} },
      async (sentrySpan) => run(sentrySpan as never),
    );
  }
  return run();
}

/** Render the recorded spans as an indented tree, like Sentry's trace view. */
export function renderTraceTree(spans: RecordedSpan[]): string {
  const byParent = new Map<number | null, RecordedSpan[]>();
  for (const s of spans) {
    const list = byParent.get(s.parentId) ?? [];
    list.push(s);
    byParent.set(s.parentId, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.startMs - b.startMs);

  const lines: string[] = [];
  const walk = (parentId: number | null, depth: number) => {
    for (const s of byParent.get(parentId) ?? []) {
      const tokens =
        s.attributes["gen_ai.usage.total_tokens"] !== undefined
          ? ` tokens=${s.attributes["gen_ai.usage.total_tokens"]} (in=${s.attributes["gen_ai.usage.input_tokens"]}, out=${s.attributes["gen_ai.usage.output_tokens"]})`
          : "";
      const err = s.status === "error" ? ` ERROR ${s.attributes["error.type"] ?? ""}` : "";
      lines.push(
        `${"  ".repeat(depth)}${depth === 0 ? "" : "├─ "}[${s.op}] ${s.name} — ${s.durationMs}ms${tokens}${err}`,
      );
      walk(s.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n");
}
