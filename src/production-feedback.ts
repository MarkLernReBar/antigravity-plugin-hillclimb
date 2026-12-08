import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Repository } from "./repository.js";
import { redactSecrets } from "./state.js";

export interface ProductionFailureInput {
  project: string;
  directory?: string;
  outcomeKey: string;
  criterionIds?: string[];
  traceId: string;
  title: string;
  input: unknown;
  expectedBehavior: string;
  actualError: string;
  severity?: "critical" | "error" | "warning";
  source?: string;
  track?: string;
  actor?: string;
}

export interface ProductionFailureResult {
  fixturePath: string;
  evidenceId: string;
  outcomeSignal: string;
  suggestedGuardCommand: string;
  regressionRunnerPath: string;
}

const REGRESSION_RUNNER_SCRIPT = `#!/usr/bin/env python3
"""Auto-generated zero-dep Hill Climb production regression guard runner."""
from __future__ import annotations
import argparse, json, subprocess, sys
from pathlib import Path

def main() -> int:
    p = argparse.ArgumentParser(description="Verify all recorded Hill Climb production regression fixtures.")
    p.add_argument("--outcome", help="Optional outcome key filter")
    p.add_argument("--cmd", help="Optional command receiving fixture JSON on stdin; must exit 0 to pass")
    args = p.parse_args()
    base = Path(__file__).resolve().parent
    fixtures = sorted(base.rglob("*.json"))
    if args.outcome:
        fixtures = [f for f in fixtures if f.parent.name == args.outcome]
    if not fixtures:
        print("No regression fixtures found.")
        return 0
    failed = 0
    for fp in fixtures:
        try:
            doc = json.loads(fp.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"FAIL {fp.name}: invalid JSON ({exc})", file=sys.stderr)
            failed += 1
            continue
        if doc.get("schema") != "hc-regression-fixture/1" or not doc.get("traceId"):
            print(f"FAIL {fp.name}: malformed regression fixture schema", file=sys.stderr)
            failed += 1
            continue
        if args.cmd:
            proc = subprocess.run(args.cmd, shell=True, input=json.dumps(doc), text=True, capture_output=True, timeout=60)
            if proc.returncode != 0:
                print(f"FAIL {fp.relative_to(base)}: command exited {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:200]}", file=sys.stderr)
                failed += 1
    if failed:
        print(f"Regressions failed: {failed}/{len(fixtures)}", file=sys.stderr)
        return 1
    print(f"Regressions verified: {len(fixtures)}/{len(fixtures)}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`;

const SENSITIVE_KEY_RE =
  /(?:^|[-_])(?:token|jwt|secret|password|passwd|passphrase|credential|cookie|bearer|auth|authorization|session|signature|sig|private)(?:[-_]|$)|(?:api|access|refresh|client|signing|encryption|private|secret)[-_]?key|(?:session|auth)[-_]?(?:id|header)/i;

function isSensitiveKey(key: string): boolean {
  const snake = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return SENSITIVE_KEY_RE.test(snake);
}

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*:[^/\s@]+@/gi,
  /\b(?:sk|rk)[-_](?:proj[-_]|live[-_]|test[-_])?[A-Za-z0-9_-]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
];

function redactStringValue(text: string): string {
  let out = redactSecrets(text);
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, (_match, proto?: unknown) => (typeof proto === "string" ? `${proto}[REDACTED]@` : "[REDACTED]"));
  }
  return out;
}

function deepRedact(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[TRUNCATED]";
  if (typeof value === "string") return redactStringValue(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => deepRedact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = deepRedact(v, depth + 1);
    }
  }
  return out;
}

function safeSegment(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
}

export function ingestProductionFailure(
  repo: Repository,
  failure: ProductionFailureInput,
): ProductionFailureResult {
  const projectInfo = repo.getProject(failure.project);
  const projectDir = projectInfo?.directory ?? failure.directory ?? null;
  if (!projectDir) {
    throw new Error(`Project ${failure.project} has no registered repository directory`);
  }
  const track = failure.track ?? "main";
  const snapBefore = repo.view(failure.project, track);
  const outcomeNode = snapBefore.outcomes.find((item) => item.key === failure.outcomeKey);
  if (!outcomeNode) {
    throw new Error(`Outcome ${failure.outcomeKey} not found in project ${failure.project}`);
  }
  const version = outcomeNode.version;
  const knownCriteria = new Set(outcomeNode.criteria.map((c) => c.id));
  const criterionIds =
    failure.criterionIds && failure.criterionIds.length > 0
      ? failure.criterionIds
      : outcomeNode.criteria.map((c) => c.id);
  const unknownCriteria = criterionIds.filter((id) => !knownCriteria.has(id));
  if (unknownCriteria.length > 0) {
    throw new Error(`criterion ${unknownCriteria.join(", ")} is not in ${failure.outcomeKey} v${version}`);
  }
  const treeNow = repo.read(failure.project);
  if (!treeNow.tracks.some((t) => t.name === track)) {
    throw new Error(`unknown track ${track}`);
  }

  const safeOutcome = safeSegment(failure.outcomeKey, "outcome");
  const safeTrace = safeSegment(failure.traceId, "trace");
  const regressionsDir = join(projectDir, ".hill-climb", "regressions", safeOutcome);
  mkdirSync(regressionsDir, { recursive: true });
  const fixturePath = join(regressionsDir, `${safeTrace}.json`);
  const existedBefore = existsSync(fixturePath);
  const previousContent = existedBefore ? readFileSync(fixturePath, "utf8") : null;

  const fixturePayload = {
    schema: "hc-regression-fixture/1",
    project: failure.project,
    outcomeKey: failure.outcomeKey,
    criterionIds,
    traceId: safeTrace,
    severity: failure.severity ?? "error",
    source: redactStringValue(failure.source ?? "production"),
    title: redactStringValue(failure.title),
    input: deepRedact(failure.input),
    expectedBehavior: redactStringValue(failure.expectedBehavior),
    actualError: redactStringValue(failure.actualError),
    recordedAt: new Date().toISOString(),
  };
  writeFileSync(fixturePath, JSON.stringify(fixturePayload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });

  const relFixture = `.hill-climb/regressions/${safeOutcome}/${safeTrace}.json`;
  const evidenceText = [
    `[${fixturePayload.severity.toUpperCase()}] ${fixturePayload.title}`,
    `trace=${safeTrace}`,
    `expected=${fixturePayload.expectedBehavior}`,
    `actual=${fixturePayload.actualError}`,
    `fixture: ${relFixture}`,
  ].join(" | ");

  try {
    repo.act(
      failure.project,
      {
        op: "add_evidence",
        key: failure.outcomeKey,
        version,
        kind: "denies",
        criterionIds,
        track,
        source: fixturePayload.source,
        text: evidenceText,
        attachments: [
          {
            label: `Regression fixture (${safeTrace})`,
            path: relFixture,
            mimeType: "application/json",
          },
        ],
      },
      { actor: failure.actor ?? "production-feedback", via: "hook" },
    );
  } catch (err) {
    try {
      if (existedBefore && previousContent !== null) {
        writeFileSync(fixturePath, previousContent, { encoding: "utf8", mode: 0o600 });
      } else if (!existedBefore) {
        rmSync(fixturePath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  const snapAfter = repo.view(failure.project, track);
  const updated = snapAfter.ranked.find((item) => item.key === failure.outcomeKey);
  const outcomeSignal = updated?.signal ?? "broken";
  const outcomeEvidence = snapAfter.evidence.filter((e) => e.key === failure.outcomeKey);
  const latestEvidence = outcomeEvidence[outcomeEvidence.length - 1];
  const evidenceId = latestEvidence?.id ?? `ev-${safeTrace}`;
  const runnerPath = join(projectDir, ".hill-climb", "regressions", "run_regressions.py");
  try {
    writeFileSync(runnerPath, REGRESSION_RUNNER_SCRIPT, { encoding: "utf8", mode: 0o755 });
  } catch {
    // non-fatal if filesystem is read-only
  }
  const suggestedGuardCommand = `python3 -B .hill-climb/regressions/run_regressions.py --outcome ${safeOutcome}`;

  return {
    fixturePath,
    evidenceId,
    outcomeSignal,
    suggestedGuardCommand,
    regressionRunnerPath: runnerPath,
  };
}
