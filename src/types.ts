export type Severity = "high" | "medium" | "low";

export interface Finding {
  id: string;
  category: "accessibility" | "performance" | "seo" | "ux";
  severity: Severity;
  title: string;
  evidence: string;
  fix: string;
  /** Rough user-impact score, 1 (cosmetic) .. 10 (blocks users). */
  impact: number;
  /** Rough implementation effort in hours for a frontend dev. */
  effortHours: number;
}

export interface LinkResult {
  url: string;
  status: number | "timeout" | "error";
  ok: boolean;
  attempts: number;
}

export interface AuditResult {
  findings: Finding[];
  links: string[];
  stats: {
    htmlBytes: number;
    images: number;
    imagesMissingAlt: number;
    imagesMissingDimensions: number;
    renderBlockingScripts: number;
    h1Count: number;
  };
}

export interface FixPlanItem {
  findingId: string;
  title: string;
  severity: Severity;
  impact: number;
  effortHours: number;
  /** impact per hour: the prioritisation key. */
  score: number;
  fix: string;
}

export interface AgentRunResult {
  mode: "naive" | "fixed";
  conversationId: string;
  target: string;
  findings: Finding[];
  plan: FixPlanItem[];
  summary: string;
  metrics: {
    durationMs: number;
    modelCalls: number;
    toolCalls: number;
    toolErrors: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
}
