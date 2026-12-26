import { readFile } from "node:fs/promises";
import { auditHtml } from "./audit.js";
import type { AuditResult, LinkResult } from "./types.js";

export class FlakyFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlakyFetchError";
  }
}

export class ToolTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolTimeoutError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tool: fetch_page.
 * - fixture://sample-page  -> bundled intentionally-flawed page. The first
 *   attempt deliberately fails with a simulated 503 so the trace shows a
 *   real error span + retry (this is the "what went wrong" story). Pass
 *   { flaky: false } to disable.
 * - https://...            -> real fetch with a timeout.
 */
export async function fetchPage(
  target: string,
  opts: { attempt: number; flaky?: boolean; fixturePath: string },
): Promise<{ html: string; bytes: number; source: string }> {
  if (target.startsWith("fixture://")) {
    await sleep(12);
    if (opts.flaky !== false && opts.attempt === 1) {
      throw new FlakyFetchError("Simulated upstream 503 from origin (first attempt)");
    }
    const html = await readFile(opts.fixturePath, "utf8");
    return { html, bytes: Buffer.byteLength(html), source: "fixture" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(target, { signal: controller.signal });
    if (!res.ok) throw new FlakyFetchError(`HTTP ${res.status} fetching ${target}`);
    const html = await res.text();
    return { html, bytes: Buffer.byteLength(html), source: "http" };
  } finally {
    clearTimeout(timer);
  }
}

/** Tool: analyze_html — deterministic heuristics, see audit.ts. */
export async function analyzeHtml(html: string): Promise<AuditResult> {
  await sleep(6);
  return auditHtml(html);
}

/**
 * Known statuses for fixture links so link checking is deterministic
 * offline. /old-landing-page is broken (404); /slow-report times out on
 * its first check and succeeds on retry — the broken-tool-call story.
 */
const FIXTURE_LINK_STATUS: Record<string, number> = {
  "/old-landing-page": 404,
};

export async function checkOneLink(
  url: string,
  base: string,
  attempt: number,
): Promise<LinkResult> {
  if (base.startsWith("fixture://")) {
    await sleep(4);
    if (url === "/slow-report" && attempt === 1) {
      return { url, status: "timeout", ok: false, attempts: attempt };
    }
    const status = FIXTURE_LINK_STATUS[url] ?? 200;
    return { url, status, ok: status < 400, attempts: attempt };
  }
  try {
    const absolute = new URL(url, base).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetch(absolute, { method: "HEAD", signal: controller.signal });
      return { url, status: res.status, ok: res.ok, attempts: attempt };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { url, status: "error", ok: false, attempts: attempt };
  }
}

/**
 * Tool: check_links.
 * naive behaviour (retryWholeBatch): if any link times out, the whole tool
 * throws and the agent re-runs the entire batch — visible in traces as
 * repeated tool spans checking the same URLs.
 * fixed behaviour: per-link retry inside the tool; returns partial results
 * with the broken links listed, never throws for one slow link.
 */
export async function checkLinks(
  links: string[],
  base: string,
  opts: { retryWholeBatch: boolean; batchAttempt: number },
): Promise<{ results: LinkResult[]; broken: LinkResult[]; retries: number }> {
  const results: LinkResult[] = [];
  let retries = 0;
  for (const url of links) {
    // In whole-batch-retry mode the batch attempt doubles as the per-link
    // attempt, so a slow link that timed out on attempt 1 succeeds when the
    // (wasteful) full batch is re-run as attempt 2.
    let result = await checkOneLink(url, base, opts.retryWholeBatch ? opts.batchAttempt : 1);
    if (result.status === "timeout") {
      if (opts.retryWholeBatch) {
        throw new ToolTimeoutError(
          `check_links timed out on ${url} (batch attempt ${opts.batchAttempt}); ` +
            "naive agent retries the whole batch",
        );
      }
      retries += 1;
      result = await checkOneLink(url, base, 2);
    }
    results.push(result);
  }
  return { results, broken: results.filter((r) => !r.ok), retries };
}
