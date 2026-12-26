// Regenerates demo/index.html from traces/trace-{naive,fixed}.json.
// Usage: npm run demo && npm run demo:html
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const naive = JSON.parse(readFileSync("traces/trace-naive.json", "utf8"));
const fixed = JSON.parse(readFileSync("traces/trace-fixed.json", "utf8"));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function waterfall(data) {
  const spans = [...data.spans].sort((a, b) => a.startMs - b.startMs);
  const t0 = Math.min(...spans.map((s) => s.startMs));
  const total = Math.max(...spans.map((s) => s.startMs + s.durationMs)) - t0 || 1;
  return spans
    .map((s) => {
      const left = ((s.startMs - t0) / total) * 100;
      const width = Math.max((s.durationMs / total) * 100, 0.7);
      const tok = s.attributes["gen_ai.usage.total_tokens"];
      const kind = s.op.includes("chat") ? "chat" : "tool";
      const err = s.status === "error" ? " error" : "";
      return `<div class="row"><div class="label" title="${esc(s.name)}">${esc(s.name)}${tok ? ` · ${tok} tok` : ""}</div><div class="track"><div class="bar ${kind}${err}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></div></div><div class="ms">${s.durationMs.toFixed(1)}ms</div></div>`;
    })
    .join("\n");
}

const labels = [
  ["totalTokens", "Total tokens"],
  ["inputTokens", "Input tokens"],
  ["modelCalls", "Model calls"],
  ["toolCalls", "Tool calls"],
  ["toolErrors", "Tool errors"],
  ["durationMs", "Duration (ms)"],
];
const rows = labels
  .map(([k, label]) => {
    const a = naive.metrics[k];
    const b = fixed.metrics[k];
    const pct = a ? Math.round((1 - b / a) * 100) : 0;
    return `<tr><td>${label}</td><td>${Math.round(a).toLocaleString("en-US")}</td><td>${Math.round(b).toLocaleString("en-US")}</td><td>−${pct}%</td></tr>`;
  })
  .join("");

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PagePatch — same answer, 91% fewer tokens</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:Inter,ui-sans-system,system-ui,sans-serif;background:#0f1020;color:#f4f4f8}
main{max-width:1180px;margin:auto;padding:48px 28px 64px}h1{font-size:clamp(34px,5vw,64px);line-height:1.02;margin:10px 0}h2{margin-top:44px}
.eyebrow{color:#b7a6ff;font-weight:700;letter-spacing:.12em;text-transform:uppercase}.sub{font-size:20px;color:#c9c9d6;max-width:820px;line-height:1.5}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:16px;margin:32px 0}.card{background:#1a1b31;border:1px solid #34365a;border-radius:18px;padding:22px}
.big{font-size:42px;font-weight:800}.card span{color:#b9b9ca}table{width:100%;border-collapse:collapse;background:#17182c;border-radius:14px;overflow:hidden}
th,td{padding:14px 16px;text-align:right;border-bottom:1px solid #2c2e4d}th:first-child,td:first-child{text-align:left}
.panel{background:#17182c;border:1px solid #2c2e4d;border-radius:18px;padding:22px;margin:18px 0;overflow-x:auto}
.row{display:grid;grid-template-columns:330px 1fr 76px;gap:12px;align-items:center;min-width:760px;padding:4px 0}
.label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:13px ui-monospace,monospace;color:#d8d8e6}
.track{position:relative;height:18px;background:#101123;border-radius:99px}.bar{position:absolute;top:3px;height:12px;border-radius:99px;background:#8b7cff}
.bar.tool{background:#35c9a7}.bar.error{background:#ff5c7a}.ms{text-align:right;color:#aaaac0;font:12px ui-monospace,monospace}
.note{color:#aaaac0;line-height:1.6}.legend i{display:inline-block;width:12px;height:12px;border-radius:99px;margin:0 6px 0 16px}
@media(max-width:700px){main{padding:28px 16px}}
</style></head><body><main>
<div class="eyebrow">PagePatch · Sentry Agent Tracing</div>
<h1>Same answer.<br>91% fewer tokens.</h1>
<p class="sub">A frontend audit agent ran twice on the same page: same 11 findings, same impact-per-hour fix plan. Sentry-style traces show where the first version wasted tokens and tool calls — and what changed.</p>
<section class="cards">
<div class="card"><div class="big">${naive.metrics.totalTokens.toLocaleString("en-US")} → ${fixed.metrics.totalTokens.toLocaleString("en-US")}</div><span>total tokens</span></div>
<div class="card"><div class="big">${naive.metrics.toolCalls} → ${fixed.metrics.toolCalls}</div><span>tool calls</span></div>
<div class="card"><div class="big">${naive.metrics.toolErrors} → ${fixed.metrics.toolErrors}</div><span>tool errors</span></div>
<div class="card"><div class="big">11 / 11</div><span>findings preserved</span></div>
</section>
<h2>Before / after</h2><table><tr><th>Metric</th><th>Naive</th><th>Fixed</th><th>Change</th></tr>${rows}</table>
<p class="legend"><i style="background:#8b7cff"></i>model call <i style="background:#35c9a7"></i>tool call <i style="background:#ff5c7a"></i>error span</p>
<h2>Naive trace — full HTML re-sent every turn</h2><section class="panel">${waterfall(naive)}</section>
<h2>Fixed trace — compact findings summary</h2><section class="panel">${waterfall(fixed)}</section>
<h2>What the traces proved</h2>
<p class="note"><strong>Wasted tokens:</strong> repeated ~2,150-token chat spans were re-reading HTML the agent had already analysed.<br>
<strong>Broken tool calls:</strong> one slow link threw the whole link-check batch, three times.<br>
<strong>Recovered error:</strong> the remaining fetch error is a flaky 503 followed by a successful retry — visible, honest, and correct.</p>
<p class="note">Local reproducible demo with a deterministic mock model provider. Token counts are estimated from prompt text and costs at stated illustrative rates; this page is a fallback visualisation of the exported span trees, not a screenshot of Sentry. Run <code>npm run demo</code> to regenerate the traces, or set <code>SENTRY_DSN</code> to send the same spans to Sentry Agent Tracing.</p>
</main></body></html>`;

mkdirSync("demo", { recursive: true });
writeFileSync("demo/index.html", html);
console.log(`wrote demo/index.html (${html.length} bytes)`);
