# PagePatch — frontend audit agent, traced with Sentry Agent Tracing

Entry prototype for the [DEV Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)
(9–27 Dec 2026, ends 27 Dec 23:59 PST = 28 Dec 13:29 IST; 3 × $1,000).

PagePatch audits a web page for accessibility / performance / SEO problems
(missing viewport, render-blocking scripts, images without alt text, broken
links, …) and produces a fix plan ranked by impact per hour. It is a small
hand-written agent loop in TypeScript — no framework — with four tools
(`fetch_page`, `analyze_html`, `check_links`, `score_findings`) and manual
Sentry `gen_ai` span instrumentation.

The point of the demo: the agent has two modes with identical output.

- **`naive`** — re-sends the full page HTML to the model on every turn and
  re-runs the whole uncached `check_links` batch three times; one slow link
  throws the batch and it restarts.
- **`fixed`** — sends a compact findings summary, checks links once with
  per-link retry + cache.

Same page, same 11 findings, same fix plan — but the traces show
**11,790 → 1,016 total tokens (−91%), 10 → 5 tool calls, 4 → 1 tool errors**
(local mock-model run, 17 Dec 2026; your timings will vary slightly).

## Run it (no account, no keys, $0)

Requires Node ≥ 20.

```bash
npm install
npm run demo        # naive vs fixed comparison + trace trees
npm test            # 6 tests: audit heuristics, plan ranking, trace shape
npm run demo:html   # regenerate demo/index.html trace visualisation
```

By default PagePatch uses a deterministic **mock model provider** (token
counts are estimated from the real prompt text, ~4 chars/token, so the
token-waste comparison is honest arithmetic) and exports the full span tree
to `traces/trace-naive.json` / `traces/trace-fixed.json`.

Other runs:

```bash
npm start -- --mode fixed                     # one audit
npm start -- --mode fixed --url https://example.com   # audit a real page
```

## Plug in real Sentry (<5 minutes)

The challenge requires traces + screenshots from Sentry. The free Developer
plan includes Agent Tracing (one user), no promo code needed.

1. Create a free account at [sentry.io](https://sentry.io) and create a
   **Node.js** project (any name, e.g. `pagepatch`).
2. Copy the DSN: *Settings → Projects → pagepatch → Client Keys (DSN)*.
3. Run with the DSN set:

   ```bash
   SENTRY_DSN='https://<key>@<org>.ingest.sentry.io/<project>' npm run demo
   ```

4. In Sentry, open **Explore → Agents** (or Dashboards → AI Agents):
   - **Conversations** — both runs share one conversation ID
     (`pagepatch-<date>-demo`), so naive and fixed appear as two turns you
     can compare side by side.
   - A conversation's **Timeline / AI Spans** view shows the
     `invoke_agent → chat / execute_tool` tree with tokens and cost.
   - **Tools** shows `check_links` errors in naive mode (Tool Errors widget).

What gets sent (manual instrumentation per
[Sentry's Agent Tracing guide](https://docs.sentry.io/platforms/javascript/guides/react-router/agent-tracing/manual-instrumentation/)):

```
invoke_agent PagePatch            (gen_ai.invoke_agent)
├─ chat <model>                   (gen_ai.chat)         plan
├─ execute_tool fetch_page        (gen_ai.execute_tool) ERROR FlakyFetchError, then retry
├─ execute_tool analyze_html      (gen_ai.execute_tool)
├─ chat <model>                   (gen_ai.chat)         interpret findings
├─ execute_tool check_links       (gen_ai.execute_tool) broken/slow links
├─ chat <model>                   (gen_ai.chat)         draft plan
├─ execute_tool score_findings    (gen_ai.execute_tool)
└─ chat <model>                   (gen_ai.chat)         summarise
```

Each `gen_ai.chat` span carries `gen_ai.provider.name`,
`gen_ai.request.model`, input/output messages, `gen_ai.usage.*_tokens` and
estimated `gen_ai.cost.*_usd`. Tool spans carry arguments, result, and
`error.type` + ERROR status on failure. `Sentry.setConversationId()` groups
runs into Conversations. Note: `dataCollection.genAI` inputs/outputs are
explicitly **on** so prompts are visible in the challenge screenshots —
turn them off for real user data.

## Plug in a real model (optional)

Any OpenAI-compatible endpoint:

```bash
OPENAI_API_KEY=... LLM_MODEL=gpt-4o-mini npm run demo
# LLM_BASE_URL / LLM_PROVIDER_NAME / LLM_*_USD_PER_1M also configurable (.env.example)
```

Real usage numbers from the API response replace the mock estimates. The
tools and findings stay deterministic either way — the model plans,
interprets and summarises; it never invents findings.

## Layout

| File | What |
|---|---|
| `src/agent.ts` | Agent loop, naive vs fixed, span creation |
| `src/tracing.ts` | Sentry init + local span recorder/exporter (same tree, two sinks) |
| `src/tools.ts` | `fetch_page` (flaky-then-retry), `analyze_html`, `check_links` |
| `src/audit.ts` | Deterministic HTML heuristics + impact/hour ranking |
| `src/llm.ts` | Mock provider (default) + OpenAI-compatible provider |
| `fixtures/sample-page.html` | Intentionally flawed landing page (11 planted issues) |
| `DRAFT_POST.md` | DEV submission draft (needs real Sentry screenshots) |
| `DEMO_ASSETS.md` | Demo video storyboard + Sentry screenshot shot list |
| `demo/index.html` | Self-contained trace visualisation (fallback demo) |
| `scripts/build-demo.mjs` | Regenerates `demo/index.html` from trace JSON |

## Honest limitations

- The audit heuristics are a cheap, explainable subset — not Lighthouse/axe.
- Mock-model token counts are estimates; cost uses illustrative small-model
  rates (`LLM_*_USD_PER_1M`), labelled as estimated everywhere.
- The fixture's first fetch fails with a simulated 503 and one link times
  out, deliberately, so error spans and retries are visible in the trace.
  Against a real URL the same code paths handle real 5xx/timeouts.


## Repo metadata (suggested)

- **Description:** PagePatch — a frontend audit agent traced with Sentry
  Agent Tracing. Same fix plan, 91% fewer tokens: a controlled
  naive-vs-fixed trace comparison. TypeScript, no framework, reproducible
  offline.
- **Topics:** `sentry`, `agent-tracing`, `ai-agents`, `typescript`,
  `nodejs`, `observability`, `accessibility`, `devchallenge`
- **License:** MIT (see `LICENSE`)
