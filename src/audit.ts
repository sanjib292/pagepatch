import type { AuditResult, Finding, FixPlanItem } from "./types.js";

/**
 * Deterministic, dependency-free HTML heuristics.
 * This is deliberately NOT a full Lighthouse/axe replacement: it is the
 * cheap, explainable tool layer an agent can call, whose output the model
 * then turns into a prioritised fix plan.
 */
export function auditHtml(html: string): AuditResult {
  const findings: Finding[] = [];
  const lower = html.toLowerCase();

  const imgTags = html.match(/<img\b[^>]*>/gi) ?? [];
  const imagesMissingAlt = imgTags.filter((t) => !/\balt\s*=/.test(t)).length;
  const imagesMissingDimensions = imgTags.filter(
    (t) => !(/\bwidth\s*=/.test(t) && /\bheight\s*=/.test(t)),
  ).length;
  const h1Count = (html.match(/<h1\b/gi) ?? []).length;
  const head = lower.split("</head>")[0] ?? "";
  const renderBlockingScripts = (head.match(/<script\b[^>]*src=/g) ?? []).filter(
    (t) => !/\b(async|defer)\b/.test(t),
  ).length;
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/gi)].map((m) => m[1]);

  if (!/<html[^>]*\blang\s*=/.test(lower)) {
    findings.push({
      id: "missing-lang",
      category: "accessibility",
      severity: "medium",
      title: "Missing lang attribute on <html>",
      evidence: "<html> has no lang attribute; screen readers may use the wrong pronunciation rules.",
      fix: 'Add lang="en" (or the page language) to the <html> element.',
      impact: 5,
      effortHours: 0.1,
    });
  }
  if (!/name="viewport"/.test(lower)) {
    findings.push({
      id: "missing-viewport",
      category: "ux",
      severity: "high",
      title: "Missing meta viewport",
      evidence: "No <meta name=\"viewport\">; mobile browsers render at desktop width and shrink text.",
      fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.',
      impact: 9,
      effortHours: 0.1,
    });
  }
  if (!/name="description"/.test(lower)) {
    findings.push({
      id: "missing-meta-description",
      category: "seo",
      severity: "low",
      title: "Missing meta description",
      evidence: "Search engines will invent the snippet instead of using your pitch.",
      fix: "Add a 150-character meta description with the primary value proposition.",
      impact: 3,
      effortHours: 0.25,
    });
  }
  if (h1Count !== 1) {
    findings.push({
      id: "h1-count",
      category: "seo",
      severity: "medium",
      title: `Page has ${h1Count} <h1> elements (expected exactly 1)`,
      evidence: "Multiple h1s dilute the page topic for search engines and heading navigation.",
      fix: "Keep one h1 for the page title; demote the rest to h2.",
      impact: 4,
      effortHours: 0.25,
    });
  }
  if (imagesMissingAlt > 0) {
    findings.push({
      id: "images-missing-alt",
      category: "accessibility",
      severity: "high",
      title: `${imagesMissingAlt} of ${imgTags.length} images missing alt text`,
      evidence: "Images without alt are announced as filenames (or skipped) by screen readers.",
      fix: 'Add meaningful alt text, or alt="" for purely decorative images.',
      impact: 8,
      effortHours: 1,
    });
  }
  if (imagesMissingDimensions > 0) {
    findings.push({
      id: "images-missing-dimensions",
      category: "performance",
      severity: "medium",
      title: `${imagesMissingDimensions} images missing width/height (layout shift risk)`,
      evidence: "Without dimensions the browser cannot reserve space, so content jumps as images load (CLS).",
      fix: "Add width/height attributes or CSS aspect-ratio to every image.",
      impact: 6,
      effortHours: 0.5,
    });
  }
  if (renderBlockingScripts > 0) {
    findings.push({
      id: "render-blocking-scripts",
      category: "performance",
      severity: "high",
      title: `${renderBlockingScripts} render-blocking scripts in <head>`,
      evidence: "Synchronous scripts in <head> block first paint until they download and execute.",
      fix: "Add defer (or async where order does not matter) and move non-critical widgets below the fold.",
      impact: 8,
      effortHours: 0.5,
    });
  }
  if (/<button\b[^>]*>\s*<svg/.test(lower) && !/aria-label/.test(lower)) {
    findings.push({
      id: "unlabelled-icon-button",
      category: "accessibility",
      severity: "high",
      title: "Icon-only button has no accessible name",
      evidence: "A <button> containing only an SVG and no aria-label is announced as just \"button\".",
      fix: 'Add aria-label="..." describing the action to icon-only buttons.',
      impact: 7,
      effortHours: 0.25,
    });
  }
  if (/<input\b[^>]*type="email"/.test(lower) && !/<label\b/.test(lower)) {
    findings.push({
      id: "unlabelled-input",
      category: "accessibility",
      severity: "medium",
      title: "Email input has a placeholder but no <label>",
      evidence: "Placeholders disappear on typing and are not a reliable accessible name.",
      fix: "Add a visible <label for=...> (or aria-label) for every form field.",
      impact: 6,
      effortHours: 0.25,
    });
  }
  const tinyTarget = html.match(/style="[^"]*width:\s*(\d+)px[^"]*height:\s*(\d+)px/);
  if (tinyTarget && (Number(tinyTarget[1]) < 44 || Number(tinyTarget[2]) < 44)) {
    findings.push({
      id: "small-tap-target",
      category: "ux",
      severity: "medium",
      title: `Tap target is ${tinyTarget[1]}x${tinyTarget[2]}px (below the 44px guideline)`,
      evidence: "Small targets cause mis-taps, especially on the primary signup action.",
      fix: "Make interactive targets at least 44x44px.",
      impact: 5,
      effortHours: 0.25,
    });
  }

  return {
    findings,
    links: [...new Set(links)],
    stats: {
      htmlBytes: Buffer.byteLength(html),
      images: imgTags.length,
      imagesMissingAlt,
      imagesMissingDimensions,
      renderBlockingScripts,
      h1Count,
    },
  };
}

/** Prioritise by impact per hour, highest first. Pure and testable. */
export function buildFixPlan(findings: Finding[]): FixPlanItem[] {
  return findings
    .map((f) => ({
      findingId: f.id,
      title: f.title,
      severity: f.severity,
      impact: f.impact,
      effortHours: f.effortHours,
      score: Math.round((f.impact / Math.max(f.effortHours, 0.01)) * 10) / 10,
      fix: f.fix,
    }))
    .sort((a, b) => b.score - a.score || b.impact - a.impact);
}

/**
 * Compact one-line-per-finding summary. This is the "fixed" mode payload:
 * the model gets the evidence it needs without re-reading the whole page.
 */
export function summariseFindings(findings: Finding[]): string {
  return findings
    .map((f) => `- [${f.severity}] ${f.title} (impact ${f.impact}/10, ~${f.effortHours}h)`)
    .join("\n");
}
