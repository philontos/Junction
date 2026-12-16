// Read-only compatibility for reports stored by previous versions.
import type Database from "better-sqlite3";

export interface PreparationItem {
  id: string;
  kind: "context" | "workspace" | "reference" | "environment" | "agent";
  title: string;
  status: "ready" | "missing" | "unknown" | "different" | "not_applicable";
  message: string;
  alias?: string;
  repo_url?: string;
  branch?: string | null;
  commit?: string | null;
  path?: string;
}
export interface ContinuationReport {
  schema_version: "junction.continuation/1";
  task_id: number;
  context_id: string;
  revision_id: string;
  recorded_at: string;
  mode: "repo" | "directory";
  agent: string;
  launch: "preparing" | "started" | "failed";
  cwd: string;
  items: PreparationItem[];
}
export function reportSummary(report: ContinuationReport | null) {
  if (!report) return undefined;
  return { launch: report.launch, mode: report.mode, issues: report.items.filter(i => !["ready", "not_applicable"].includes(i.status)).length };
}
export function readContinuationReport(db: Database.Database, id: number): ContinuationReport | null {
  const row = db.prepare("SELECT report_json FROM task_continuations WHERE task_id=?").get(id) as { report_json: string } | undefined;
  return row ? JSON.parse(row.report_json) : null;
}
