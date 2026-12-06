import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface CaseTelemetryRow {
  step: number;
  runIndex: number;
  commitSha: string | null;
  caseId: string;
  passed: boolean;
  score: number;
  latencyMs: number | null;
  errorClass: string | null;
  ts: number | null;
}

export interface FailureCluster {
  errorClass: string;
  count: number;
  cases: string[];
}

export interface TelemetrySyncResult {
  casesIngested: number;
  flakyCases: string[];
  failureClusters: FailureCluster[];
}

export interface CaseTelemetryQueryResult {
  cases: CaseTelemetryRow[];
  flakyCases: string[];
  failureClusters: FailureCluster[];
}

export interface TransferMemoryInput {
  climbName: string;
  step: number;
  idea: string;
  files: string[];
  failureClusters: string[];
  devDelta: number;
  holdoutDelta: number;
  transferRatio: number;
  transferredWell?: boolean;
}

export interface TransferMemoryEntry {
  id: number;
  projectId: string;
  climbName: string;
  step: number;
  idea: string;
  files: string[];
  failureClusters: string[];
  devDelta: number;
  holdoutDelta: number;
  transferRatio: number;
  transferredWell: boolean;
  createdAt: string;
}

export interface TelemetryStore {
  syncClimbTelemetry(projectId: string, repoDir: string, climbName: string): TelemetrySyncResult;
  queryCaseTelemetry(projectId: string, climbName: string): CaseTelemetryQueryResult;
  recordTransferEntry(projectId: string, entry: TransferMemoryInput): TransferMemoryEntry;
  queryTransferMemory(projectId: string, query?: string): TransferMemoryEntry[];
}

function ensureTelemetryTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hc_case_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      climb_name TEXT NOT NULL,
      step INTEGER NOT NULL,
      run_index INTEGER NOT NULL DEFAULT 0,
      commit_sha TEXT,
      case_id TEXT NOT NULL,
      passed INTEGER NOT NULL,
      score REAL NOT NULL,
      latency_ms REAL,
      error_class TEXT,
      ts REAL,
      UNIQUE(project_id, climb_name, step, run_index, case_id)
    );

    CREATE INDEX IF NOT EXISTS idx_hc_case_telemetry_proj_climb
      ON hc_case_telemetry (project_id, climb_name, step);

    CREATE TABLE IF NOT EXISTS hc_transfer_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      climb_name TEXT NOT NULL,
      step INTEGER NOT NULL,
      idea TEXT NOT NULL,
      files_json TEXT NOT NULL,
      failure_clusters_json TEXT NOT NULL,
      dev_delta REAL NOT NULL,
      holdout_delta REAL NOT NULL,
      transfer_ratio REAL NOT NULL,
      transferred_well INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, climb_name, step)
    );

    CREATE INDEX IF NOT EXISTS idx_hc_transfer_memory_proj
      ON hc_transfer_memory (project_id, transferred_well DESC, transfer_ratio DESC);
  `);
}

function summarizeRows(rows: CaseTelemetryRow[]): {
  flakyCases: string[];
  failureClusters: FailureCluster[];
} {
  const byStepCase = new Map<string, CaseTelemetryRow[]>();
  let latestStep = -1;
  for (const r of rows) {
    if (r.step > latestStep) latestStep = r.step;
    const key = `${r.step}::${r.caseId}`;
    const list = byStepCase.get(key);
    if (list) list.push(r);
    else byStepCase.set(key, [r]);
  }

  const flakySet = new Set<string>();
  for (const group of byStepCase.values()) {
    if (group.length < 2) continue;
    const first = group[0]!;
    for (const item of group.slice(1)) {
      if (item.passed !== first.passed || Math.abs(item.score - first.score) > 1e-9) {
        flakySet.add(first.caseId);
        break;
      }
    }
  }

  const clusterCases = new Map<string, Set<string>>();
  const clusterCounts = new Map<string, number>();
  const latestRows = latestStep >= 0 ? rows.filter((r) => r.step === latestStep) : [];
  for (const r of latestRows) {
    if (!r.passed || r.errorClass) {
      const label = r.errorClass ?? "failed";
      const set = clusterCases.get(label) ?? new Set<string>();
      set.add(r.caseId);
      clusterCases.set(label, set);
      clusterCounts.set(label, (clusterCounts.get(label) ?? 0) + 1);
    }
  }
  if (clusterCounts.size === 0) {
    for (const r of rows) {
      if (r.errorClass) {
        const set = clusterCases.get(r.errorClass) ?? new Set<string>();
        set.add(r.caseId);
        clusterCases.set(r.errorClass, set);
        clusterCounts.set(r.errorClass, (clusterCounts.get(r.errorClass) ?? 0) + 1);
      }
    }
  }

  const failureClusters: FailureCluster[] = [...clusterCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([errorClass, count]) => ({
      errorClass,
      count,
      cases: [...(clusterCases.get(errorClass) ?? [])].sort(),
    }));

  return {
    flakyCases: [...flakySet].sort(),
    failureClusters,
  };
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function createTelemetryStore(db: DatabaseSync): TelemetryStore {
  ensureTelemetryTables(db);

  const upsertCase = db.prepare(`
    INSERT INTO hc_case_telemetry (
      project_id, climb_name, step, run_index, commit_sha, case_id, passed, score, latency_ms, error_class, ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, climb_name, step, run_index, case_id) DO UPDATE SET
      commit_sha = excluded.commit_sha,
      passed = excluded.passed,
      score = excluded.score,
      latency_ms = excluded.latency_ms,
      error_class = excluded.error_class,
      ts = excluded.ts
  `);

  const selectCases = db.prepare(`
    SELECT step, run_index, commit_sha, case_id, passed, score, latency_ms, error_class, ts
    FROM hc_case_telemetry
    WHERE project_id = ? AND climb_name = ?
    ORDER BY step ASC, run_index ASC, case_id ASC
  `);

  const upsertTransfer = db.prepare(`
    INSERT INTO hc_transfer_memory (
      project_id, climb_name, step, idea, files_json, failure_clusters_json,
      dev_delta, holdout_delta, transfer_ratio, transferred_well, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, climb_name, step) DO UPDATE SET
      idea = excluded.idea,
      files_json = excluded.files_json,
      failure_clusters_json = excluded.failure_clusters_json,
      dev_delta = excluded.dev_delta,
      holdout_delta = excluded.holdout_delta,
      transfer_ratio = excluded.transfer_ratio,
      transferred_well = excluded.transferred_well,
      created_at = excluded.created_at
  `);

  const selectTransferByProject = db.prepare(`
    SELECT id, project_id, climb_name, step, idea, files_json, failure_clusters_json,
           dev_delta, holdout_delta, transfer_ratio, transferred_well, created_at
    FROM hc_transfer_memory
    WHERE project_id = ?
    ORDER BY transferred_well DESC, transfer_ratio DESC, holdout_delta DESC, id DESC
  `);

  const selectTransferAll = db.prepare(`
    SELECT id, project_id, climb_name, step, idea, files_json, failure_clusters_json,
           dev_delta, holdout_delta, transfer_ratio, transferred_well, created_at
    FROM hc_transfer_memory
    ORDER BY transferred_well DESC, transfer_ratio DESC, holdout_delta DESC, id DESC
  `);

  function queryCaseTelemetry(projectId: string, climbName: string): CaseTelemetryQueryResult {
    const rawRows = selectCases.all(projectId, climbName) as Array<Record<string, unknown>>;
    const cases: CaseTelemetryRow[] = rawRows.map((r) => ({
      step: Number(r.step ?? 0),
      runIndex: Number(r.run_index ?? 0),
      commitSha: typeof r.commit_sha === "string" ? r.commit_sha : null,
      caseId: String(r.case_id ?? ""),
      passed: Number(r.passed ?? 0) !== 0,
      score: Number(r.score ?? 0),
      latencyMs: typeof r.latency_ms === "number" && Number.isFinite(r.latency_ms) ? r.latency_ms : null,
      errorClass: typeof r.error_class === "string" && r.error_class.length > 0 ? r.error_class : null,
      ts: typeof r.ts === "number" && Number.isFinite(r.ts) ? r.ts : null,
    }));
    const { flakyCases, failureClusters } = summarizeRows(cases);
    return { cases, flakyCases, failureClusters };
  }

  const deleteCasesForClimb = db.prepare(`
    DELETE FROM hc_case_telemetry WHERE project_id = ? AND climb_name = ?
  `);

  function syncClimbTelemetry(projectId: string, repoDir: string, climbName: string): TelemetrySyncResult {
    const casesPath = join(repoDir, ".hill-climb", climbName, "cases.jsonl");
    let casesIngested = 0;
    db.exec("BEGIN");
    try {
      deleteCasesForClimb.run(projectId, climbName);
      if (existsSync(casesPath)) {
        const lines = readFileSync(casesPath, "utf8").split(/\r?\n/);
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            continue;
          }
          const rawCid = obj.case_id ?? obj.case ?? obj.id;
          const caseId =
            typeof rawCid === "string"
              ? rawCid.trim()
              : typeof rawCid === "number" && Number.isFinite(rawCid)
                ? String(rawCid)
                : "";
          if (!caseId) continue;
          const step = typeof obj.step === "number" && Number.isFinite(obj.step) ? Math.trunc(obj.step) : 0;
          const runIndex = typeof obj.run === "number" && Number.isFinite(obj.run) ? Math.trunc(obj.run) : 0;
          const commitSha = typeof obj.commit === "string" ? obj.commit : null;
          const passed = obj.passed === true || obj.passed === 1 ? 1 : 0;
          const score = typeof obj.score === "number" && Number.isFinite(obj.score) ? obj.score : passed;
          const latencyMs = typeof obj.latency_ms === "number" && Number.isFinite(obj.latency_ms) ? obj.latency_ms : null;
          const errorClass = typeof obj.error_class === "string" && obj.error_class.trim().length > 0 ? obj.error_class.trim() : null;
          const ts = typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : null;
          upsertCase.run(projectId, climbName, step, runIndex, commitSha, caseId, passed, score, latencyMs, errorClass, ts);
          casesIngested += 1;
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    const q = queryCaseTelemetry(projectId, climbName);
    return {
      casesIngested,
      flakyCases: q.flakyCases,
      failureClusters: q.failureClusters,
    };
  }

  function recordTransferEntry(projectId: string, entry: TransferMemoryInput): TransferMemoryEntry {
    const transferredWell =
      typeof entry.transferredWell === "boolean"
        ? entry.transferredWell
        : entry.transferRatio >= 0.3 && entry.holdoutDelta > 0;
    const createdAt = new Date().toISOString();
    upsertTransfer.run(
      projectId,
      entry.climbName,
      Math.trunc(entry.step),
      entry.idea,
      JSON.stringify(entry.files ?? []),
      JSON.stringify(entry.failureClusters ?? []),
      entry.devDelta,
      entry.holdoutDelta,
      entry.transferRatio,
      transferredWell ? 1 : 0,
      createdAt,
    );
    const row = db
      .prepare(
        "SELECT id, project_id, climb_name, step, idea, files_json, failure_clusters_json, dev_delta, holdout_delta, transfer_ratio, transferred_well, created_at FROM hc_transfer_memory WHERE project_id = ? AND climb_name = ? AND step = ?",
      )
      .get(projectId, entry.climbName, Math.trunc(entry.step)) as Record<string, unknown>;
    return {
      id: Number(row.id),
      projectId: String(row.project_id),
      climbName: String(row.climb_name),
      step: Number(row.step),
      idea: String(row.idea),
      files: parseJsonStringArray(row.files_json),
      failureClusters: parseJsonStringArray(row.failure_clusters_json),
      devDelta: Number(row.dev_delta),
      holdoutDelta: Number(row.holdout_delta),
      transferRatio: Number(row.transfer_ratio),
      transferredWell: Number(row.transferred_well) !== 0,
      createdAt: String(row.created_at),
    };
  }

  function queryTransferMemory(projectId: string, query?: string): TransferMemoryEntry[] {
    const rawRows = (projectId === "*" ? selectTransferAll.all() : selectTransferByProject.all(projectId)) as Array<
      Record<string, unknown>
    >;
    const all: TransferMemoryEntry[] = rawRows.map((row) => ({
      id: Number(row.id),
      projectId: String(row.project_id),
      climbName: String(row.climb_name),
      step: Number(row.step),
      idea: String(row.idea),
      files: parseJsonStringArray(row.files_json),
      failureClusters: parseJsonStringArray(row.failure_clusters_json),
      devDelta: Number(row.dev_delta),
      holdoutDelta: Number(row.holdout_delta),
      transferRatio: Number(row.transfer_ratio),
      transferredWell: Number(row.transferred_well) !== 0,
      createdAt: String(row.created_at),
    }));
    const needle = (query ?? "").trim().toLowerCase();
    if (!needle) return all;
    const terms = needle.split(/\s+/).filter(Boolean);
    return all.filter((item) => {
      const haystack = [
        item.climbName,
        item.idea,
        ...item.files,
        ...item.failureClusters,
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((t) => haystack.includes(t));
    });
  }

  return {
    syncClimbTelemetry,
    queryCaseTelemetry,
    recordTransferEntry,
    queryTransferMemory,
  };
}
