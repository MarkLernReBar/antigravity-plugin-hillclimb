import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ClimbCompassResult,
  ForgeClimbResult,
  RepoDiscoveryResult,
  ScannedCacheStats,
  ScannedSliceSummary,
} from "../repo-ops.js";
import { TrajectoryChart } from "./TrajectoryChart.js";
import { MissionForge } from "./MissionForge.js";

export interface ScannedClimbRow {
  kind: string;
  step?: number | null;
  result: string | null;
  score: number | null;
  devScore?: number | null;
  valScore?: number | null;
  idea: string | null;
  why: string | null;
  time: string | null;
  commit: string | null;
  seconds?: number | null;
  diffLines?: number | null;
  files?: string[];
  deltaSummary?: string | null;
  skeptic?: string | null;
  prevScore?: number | null;
  visible?: number | null;
  statTest?: {
    method?: string;
    pValue?: number | null;
    alpha?: number | null;
    sufficient?: boolean;
    significant?: boolean;
    n?: number | null;
    ciLow?: number | null;
    ciHigh?: number | null;
  } | null;
  earlyStopped?: boolean;
  runsSaved?: number | null;
  simpler?: boolean;
  complexityDelta?: { lines: number; regexes: number } | null;
  archiveCell?: string | null;
  thresholdoutTriggered?: boolean | null;
  values?: Record<string, number> | null;
  hypervolume?: number | null;
}

export interface ClimbSteerRequest {
  climbName: string;
  directory: string;
  action:
    | "pareto_select"
    | "archive_checkout"
    | "race_graft"
    | "race_promote"
    | "race_run"
    | "ablate"
    | "attest"
    | "verify_invariants"
    | "preflight_adversarial"
    | "check_invariance";
  target?: string;
  secondary?: string;
}

export interface ScannedClimbRunning {
  kind: string;
  phase: string;
  step: number | null;
  idea: string | null;
  startedAt: number;
  pid: number;
}

export interface ScannedRaceLane {
  lane: string;
  idea: string | null;
  status: string;
  phase: string | null;
  score: number | null;
  devScore: number | null;
  valScore: number | null;
  delta: number | null;
  beatsBest: boolean;
  held: boolean | null;
  guardsOk: boolean | null;
  seconds: number | null;
  elapsed: number | null;
  diffLines: number | null;
  files: string[];
  why: string | null;
  deltaSummary: string | null;
  pid: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  runningLogTail: string[];
}

export interface ScannedClimbHealth {
  overfitWarning: string | null;
  lowTransferWarning?: string | null;
  holdoutPlateauWarning?: string | null;
  gapWideningWarning?: string | null;
  holdoutCheckpointWarning: string | null;
  thrashWarning: string | null;
  stallWarning: string | null;
  notesWarning: string | null;
  probeWarning?: string | null;
  branchWarning: string | null;
}

export interface ScannedClimbBreakdownMetric {
  key: string;
  value: number;
  raw?: string;
  status?: "pass" | "fail" | null;
  target?: string | null;
}

export interface ScannedClimbBreakdown {
  summaryLine: string | null;
  metrics: ScannedClimbBreakdownMetric[];
}

export interface ScannedParetoFront {
  objectives: Array<{ name: string; direction: "min" | "max" }>;
  reference: Record<string, number>;
  hypervolume: number;
  frontier: Array<{
    step: number;
    commit: string | null;
    tree: string | null;
    idea: string | null;
    values: Record<string, number>;
  }>;
}

export interface ScannedArchiveSummary {
  cellCount: number;
  cells: Array<{
    cell: string;
    score: number;
    step: number;
    lines: number | null;
    regexes: number | null;
    idea: string | null;
  }>;
}

export interface ScannedTelemetrySummary {
  totalCases: number;
  flakyCases: string[];
  failureClusters: Array<{ errorClass: string; count: number; cases: string[] }>;
}

export interface ScannedVaultStatus {
  enabled: boolean;
  budget: number | null;
  remaining: number | null;
  thresholdout: boolean;
}

export interface ScannedAttestationSummary {
  commitSha: string | null;
  strictAuditClean: boolean;
  holdoutScore: number | null;
  issuedAt: number | null;
}

export interface ScannedClimb {
  id: string;
  name: string;
  status: "active" | "prepared";
  origin: "antigravity" | "checkout" | "archived";
  isLive: boolean;
  directory: string;
  worktreeName: string;
  workerLabel: string;
  isMainCheckout: boolean;
  conversationId: string | null;
  branch: string | null;
  base?: string | null;
  goal: string | null;
  direction: "min" | "max" | null;
  baseline: number | null;
  devBaseline?: number | null;
  valBaseline?: number | null;
  best: number | null;
  devBest?: number | null;
  valBest?: number | null;
  target: number | null;
  targetText: string | null;
  holdoutTarget?: number | null;
  holdoutTargetMet?: boolean | null;
  devTargetReached?: boolean;
  selectOn?: "dev" | "val" | "min";
  val?: string | null;
  steps: number;
  kept: number;
  undone: number;
  sinceGain: number;
  verdict: string;
  sparkline: string;
  check: string[];
  probe?: string | null;
  guards: string[];
  holdout: string | null;
  holdoutEvery?: number | null;
  locked: string[];
  scoreMode: string | null;
  rows: ScannedClimbRow[];
  notes: string | null;
  preparedFiles: number;
  preparedSampleFiles: string[];
  updatedAt: string | null;
  outcomeKey?: string | null;
  running?: ScannedClimbRunning | null;
  runningLogTail?: string[];
  raceLanes?: ScannedRaceLane[];
  avgCheckSeconds?: number | null;
  keptSinceHoldout?: number;
  relockCount?: number;
  behindBase?: number;
  notesStaleSteps?: number;
  holdoutGain?: number | null;
  transferRatio?: number | null;
  health?: ScannedClimbHealth;
  breakdown?: ScannedClimbBreakdown | null;
  paretoFront?: ScannedParetoFront | null;
  archiveSummary?: ScannedArchiveSummary | null;
  telemetrySummary?: ScannedTelemetrySummary | null;
  cacheStats?: ScannedCacheStats | null;
  sliceSummary?: ScannedSliceSummary | null;
  vaultStatus?: ScannedVaultStatus | null;
  attestation?: ScannedAttestationSummary | null;
  statTest?: string | null;
  alpha?: number | null;
  raceEarlyStop?: boolean;
  autoMinGain?: boolean;
  preferSimpler?: boolean;
  objectives?: Array<{ name: string; direction: "min" | "max" }> | null;
  hasBestOutput?: boolean;
  hasLastOutput?: boolean;
}

export interface RepoClimbsPayload {
  projectDirectory: string | null;
  engineInstalled: boolean;
  engineDrift?: "current" | "missing" | "diverged";
  worktreesScanned: number;
  currentCount: number;
  archivedCount: number;
  autoTrackClimbs?: boolean;
  climbs: ScannedClimb[];
}

function fmtNum(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(5)));
}

function fmtSigned(v: number): string {
  return `${v >= 0 ? "+" : "-"}${fmtNum(Math.abs(v))}`;
}

function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return "";
  const whole = Math.round(sec);
  if (whole < 60) return `${whole}s`;
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

function relativeTime(raw: string | null): string {
  if (!raw) return "";
  const ts = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
  if (!Number.isFinite(ts)) return raw;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86_400);
  if (days < 14) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface StatusDisplay {
  label: string;
  tone: "ok" | "live" | "prep" | "warn" | "bad";
}

function statusOf(verdict: string, climb?: ScannedClimb): StatusDisplay {
  const runningLanes = climb?.raceLanes?.filter((l) => l.status === "running").length ?? 0;
  if (climb?.running && runningLanes > 0) {
    return { label: `Running · ${runningLanes} lane${runningLanes === 1 ? "" : "s"}`, tone: "live" };
  }
  if (runningLanes > 0) {
    return { label: `Racing · ${runningLanes} lane${runningLanes === 1 ? "" : "s"}`, tone: "live" };
  }
  if (climb?.running) {
    return { label: "Running", tone: "live" };
  }
  if (climb?.health?.overfitWarning && verdict !== "stuck") {
    return { label: "Overfit risk", tone: "bad" };
  }
  if (
    verdict !== "bar-reached" &&
    climb?.devTargetReached &&
    typeof climb.holdoutTarget === "number" &&
    climb.holdoutTargetMet === false
  ) {
    return { label: "Dev hit · Holdout < target", tone: "warn" };
  }
  if (verdict === "bar-reached" && climb?.health?.lowTransferWarning) {
    return { label: "Dev target · Low transfer", tone: "warn" };
  }
  if (
    verdict === "bar-reached" &&
    climb?.holdout &&
    typeof climb.transferRatio === "number" &&
    climb.transferRatio < 0.5
  ) {
    return { label: "Dev target · Partial transfer", tone: "warn" };
  }
  if (climb?.health?.thrashWarning && verdict === "climbing") {
    return { label: "Thrashing", tone: "bad" };
  }
  if (climb?.health?.stallWarning && verdict === "climbing") {
    return { label: "Stalled", tone: "warn" };
  }
  switch (verdict) {
    case "bar-reached":
      return { label: "Target reached", tone: "ok" };
    case "climbing":
      return { label: "Climbing", tone: "live" };
    case "preparing":
      return { label: "Setting up", tone: "prep" };
    case "plateau":
      return { label: "Plateau", tone: "warn" };
    case "stuck":
      return { label: "Stuck", tone: "bad" };
    default:
      return { label: verdict, tone: "live" };
  }
}

function progressPct(climb: ScannedClimb): number | null {
  if (climb.baseline === null || climb.best === null || climb.target === null) return null;
  const total = climb.target - climb.baseline;
  if (total === 0) return climb.best === climb.target ? 100 : 0;
  const moved = climb.best - climb.baseline;
  return Math.max(0, Math.min(100, Math.round((moved / total) * 100)));
}

function plainSummary(climb: ScannedClimb): string {
  if (climb.status === "prepared") {
    if (climb.running) {
      return "climb.py init is measuring the baseline score right now (live progress streams below). Once baseline finishes, the full 3-split telemetry, chart, and parallel race track will appear automatically.";
    }
    return "This agent is building the test/benchmark inputs before starting the scored loop. Once it runs climb.py init, the baseline score and every edit it tries will stream in here automatically.";
  }
  const verb = climb.direction === "min" ? "down" : "up";
  const base = fmtNum(climb.baseline);
  const best = fmtNum(climb.best);
  const target = climb.targetText ?? fmtNum(climb.target);
  const keptWord = `${climb.kept} kept ${climb.kept === 1 ? "edit" : "edits"}`;
  const undoneWord = climb.undone > 0 ? `, ${climb.undone} discarded` : "";

  if (climb.verdict === "bar-reached") {
    if (climb.health?.overfitWarning || climb.health?.lowTransferWarning) {
      return `Hit Dev target ${target} (${base} → ${best} in ${keptWord}${undoneWord}), but blind holdout generalization needs audit before accepting.`;
    }
    if (climb.baseline === climb.best) {
      return `Baseline already matched target ${target} (${base}).`;
    }
    return `Hit target ${target} — moved ${verb} from ${base} to ${best} in ${keptWord}${undoneWord}.`;
  }
  if (climb.verdict === "stuck") {
    return `Stopped after repeated attempts without further gain. Best score is ${best} (started at ${base}, target ${target}).`;
  }
  if (climb.health?.thrashWarning) {
    return `Last ${climb.sinceGain} tries repeated the same approach without gain — needs a different failure bucket or parallel subagents. Best is ${best} (target ${target}).`;
  }
  if (climb.verdict === "plateau" || climb.health?.stallWarning) {
    return `No improvement in the last ${climb.sinceGain} tries — needs a fresh angle. Best is ${best} (started at ${base}, target ${target}).`;
  }
  const pct = progressPct(climb);
  const pctText = pct !== null ? ` (${pct}% of the way to target ${target})` : "";
  if (climb.baseline === climb.best) {
    return `Started at ${base}${climb.target !== null ? ` aiming for ${target}` : ""}. Waiting for the first winning edit.`;
  }
  return `Moving ${verb} from ${base} to ${best}${pctText} across ${keptWord}${undoneWord}.`;
}

function phaseLabel(running: ScannedClimbRunning): string {
  if (running.kind === "init") {
    if (running.phase === "val") return "Initializing baseline · scoring blind validation split";
    if (running.phase === "guards") return "Initializing baseline · running pre-climb guards";
    return "Initializing baseline · scoring dev check";
  }
  if (running.kind === "holdout" || running.phase === "holdout") return "Running blind holdout check";
  if (running.phase === "val") return running.step ? `Step ${running.step} · scoring blind validation split` : "Scoring blind validation split";
  if (running.kind === "relock") return running.phase === "guards" ? "Relocking · running guards" : "Relocking · re-measuring check";
  if (running.phase === "guards") return `Step ${running.step ?? "?"} · running pre-check guards`;
  if (running.phase === "probe") return `Step ${running.step ?? "?"} · running fast slice probe`;
  return running.step ? `Step ${running.step} · scoring check` : "Running check";
}

function RunningBanner({ running, avgSeconds }: { running: ScannedClimbRunning; avgSeconds?: number | null }) {
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = window.setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => window.clearInterval(id);
  }, [running.startedAt]);
  const elapsed = Math.max(0, Math.round(nowSec - running.startedAt));
  return (
    <div className="cl-running" role="status">
      <div className="cl-running-head">
        <span className="cl-pill cl-pill-live">
          <i className="cl-pulse" />
          {phaseLabel(running)}
        </span>
        <span className="cl-running-timer">
          <strong>{fmtDuration(elapsed)}</strong> elapsed
          {avgSeconds && avgSeconds > 5 ? ` · ~${fmtDuration(avgSeconds)} typical` : ""}
        </span>
      </div>
      {running.idea ? <p className="cl-running-idea">{running.idea}</p> : null}
    </div>
  );
}

function PlainEnglishSummary({ climb }: { climb: ScannedClimb }) {
  if (climb.status !== "active") return null;
  const isMin = climb.direction === "min";
  const holdouts = climb.rows.filter(
    (r) => r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score),
  );
  const latestH = holdouts.length > 0 ? holdouts[holdouts.length - 1]!.score! : null;
  const firstH = holdouts.length > 0 ? holdouts[0]!.score! : null;
  const peakH =
    holdouts.length > 0
      ? holdouts.reduce((acc, r) => (isMin ? Math.min(acc, r.score!) : Math.max(acc, r.score!)), holdouts[0]!.score!)
      : null;

  const progressLine =
    climb.baseline !== null && climb.best !== null
      ? `Score moved from ${fmtNum(climb.baseline)} → ${fmtNum(climb.best)}${
          climb.target !== null ? ` (goal ${fmtNum(climb.target)})` : ""
        } across ${climb.steps} tries (${climb.kept} kept).`
      : `${climb.steps} tries recorded (${climb.kept} kept).`;

  let realWorldLine: string | null = null;
  if (latestH !== null) {
    const droppedFromPeak =
      peakH !== null && (isMin ? latestH > peakH + 2 : latestH < peakH - 2);
    const goalPart =
      typeof climb.holdoutTarget === "number" ? ` (goal ${fmtNum(climb.holdoutTarget)})` : "";
    if (droppedFromPeak) {
      realWorldLine = `Real-world test on unseen examples is at ${fmtNum(latestH)}${goalPart}, down from a peak of ${fmtNum(peakH)} — likely live throttling/rate limits or recent edits that didn't generalize.`;
    } else if (climb.holdoutTargetMet === true) {
      realWorldLine = `Real-world test on unseen examples hit ${fmtNum(latestH)}${goalPart} — gains are holding up live.`;
    } else if (firstH !== null && holdouts.length > 1) {
      realWorldLine = `Real-world test on unseen examples moved from ${fmtNum(firstH)} → ${fmtNum(latestH)}${goalPart}.`;
    } else {
      realWorldLine = `Real-world test on unseen examples is at ${fmtNum(latestH)}${goalPart}.`;
    }
  }

  let nextLine = "";
  if (climb.running) {
    nextLine = `Currently testing step ${climb.running.step ?? climb.steps + 1} — wait for the result.`;
  } else if (climb.verdict === "bar-reached" && !climb.health?.lowTransferWarning) {
    nextLine = "Both the main score and real-world test hit their goals — ready to review and ship.";
  } else if (climb.health?.overfitWarning || climb.health?.gapWideningWarning || climb.health?.lowTransferWarning) {
    nextLine = "Next: figure out why live unseen tests lag behind the practice score before doing more practice-set tuning.";
  } else if (climb.sinceGain >= 3) {
    nextLine = `Stalled for ${climb.sinceGain} tries — inspect the remaining misses and try 2–3 fresh ideas in parallel.`;
  } else {
    nextLine = "Next: keep testing small targeted improvements until both the main score and real-world test reach their goals.";
  }

  return (
    <div className="cl-plain-summary" aria-label="At a glance summary">
      <div className="cl-plain-summary-title">At a glance</div>
      <p className="cl-plain-summary-line">{progressLine}</p>
      {realWorldLine ? <p className="cl-plain-summary-line">{realWorldLine}</p> : null}
      <p className="cl-plain-summary-next">{nextLine}</p>
    </div>
  );
}

function SplitTelemetryStrip({ climb }: { climb: ScannedClimb }) {
  const hasVal = Boolean(climb.val);
  const hasHoldoutGate = typeof climb.holdoutTarget === "number";
  if (!hasVal && !hasHoldoutGate) return null;

  const isMin = climb.direction === "min";
  const selectOn = climb.selectOn ?? (hasVal ? "val" : "dev");
  const devCurrent = typeof climb.devBest === "number" ? climb.devBest : climb.best;
  const devStart = typeof climb.devBaseline === "number" ? climb.devBaseline : climb.baseline;
  const devDelta = devCurrent !== null && devStart !== null ? devCurrent - devStart : null;
  const devImproved = devDelta !== null && (isMin ? devDelta < -1e-9 : devDelta > 1e-9);

  const valCurrent = typeof climb.valBest === "number" ? climb.valBest : hasVal ? climb.best : null;
  const valStart = typeof climb.valBaseline === "number" ? climb.valBaseline : hasVal ? climb.baseline : null;
  const valDelta = valCurrent !== null && valStart !== null ? valCurrent - valStart : null;
  const valImproved = valDelta !== null && (isMin ? valDelta < -1e-9 : valDelta > 1e-9);

  const holdouts = climb.rows.filter(
    (r) => r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score),
  );
  const latestHoldout = holdouts.length > 0 ? holdouts[holdouts.length - 1]!.score! : null;
  const firstHoldout = holdouts.length > 0 ? holdouts[0]!.score! : null;
  const holdoutDelta =
    latestHoldout !== null && firstHoldout !== null && holdouts.length > 1 ? latestHoldout - firstHoldout : null;
  const holdoutImproved = holdoutDelta !== null && (isMin ? holdoutDelta < -1e-9 : holdoutDelta > 1e-9);

  return (
    <div className="cl-split-grid" aria-label="Three-split telemetry">
      <div className={`cl-split-box${selectOn === "dev" ? " is-primary" : ""}`}>
        <div className="cl-split-top">
          <span>Practice Set</span>
          <span className={`cl-pill ${selectOn === "dev" ? "cl-pill-info" : "cl-pill-muted"}`}>
            {selectOn === "dev" ? "Decides Keep/Discard" : "Debug set"}
          </span>
        </div>
        <div className="cl-split-val">
          <span>{fmtNum(devCurrent)}</span>
          {devDelta !== null && Math.abs(devDelta) > 1e-9 ? (
            <span className={devImproved ? "cl-split-delta-ok" : "cl-split-delta-warn"}>{fmtSigned(devDelta)}</span>
          ) : null}
        </div>
        <span className="cl-split-foot">
          {devStart !== null ? `Started at ${fmtNum(devStart)} · ` : ""}Examples the agent can inspect to fix misses
        </span>
      </div>

      {hasVal ? (
        <div className={`cl-split-box${selectOn !== "dev" ? " is-primary" : ""}`}>
          <div className="cl-split-top">
            <span>Blind Check</span>
            <span className="cl-pill cl-pill-ok">
              {selectOn === "min" ? "Lower of Practice & Blind" : selectOn === "val" ? "Decides Keep/Discard" : "Tracking"}
            </span>
          </div>
          <div className="cl-split-val">
            <span>{fmtNum(valCurrent)}</span>
            {valDelta !== null && Math.abs(valDelta) > 1e-9 ? (
              <span className={valImproved ? "cl-split-delta-ok" : "cl-split-delta-warn"}>{fmtSigned(valDelta)}</span>
            ) : null}
          </div>
          <span className="cl-split-foot">
            {valStart !== null ? `Started at ${fmtNum(valStart)} · ` : ""}Unseen examples to catch practice-set tricks
          </span>
        </div>
      ) : null}

      {climb.holdout || hasHoldoutGate ? (
        <div className="cl-split-box">
          <div className="cl-split-top">
            <span>Real-World Test</span>
            <span
              className={`cl-pill ${
                climb.holdoutTargetMet === true
                  ? "cl-pill-ok"
                  : climb.holdoutTargetMet === false
                    ? "cl-pill-warn"
                    : "cl-pill-muted"
              }`}
            >
              {hasHoldoutGate ? `Goal ${fmtNum(climb.holdoutTarget)}` : "Unseen"}
            </span>
          </div>
          <div className="cl-split-val">
            <span>{latestHoldout !== null ? fmtNum(latestHoldout) : "Not run yet"}</span>
            {holdoutDelta !== null && Math.abs(holdoutDelta) > 1e-9 ? (
              <span className={holdoutImproved ? "cl-split-delta-ok" : "cl-split-delta-warn"}>
                {fmtSigned(holdoutDelta)}
              </span>
            ) : null}
          </div>
          <span className="cl-split-foot">
            {climb.holdoutTargetMet === true
              ? "Real-world goal met — ready to finish"
              : hasHoldoutGate
                ? `Live untouched final exam — needs ${isMin ? "≤" : "≥"} ${fmtNum(climb.holdoutTarget)} to finish`
                : "Live untouched final exam on unseen examples"}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function lanePhases(climb: ScannedClimb): Array<{ id: string; label: string }> {
  const steps: Array<{ id: string; label: string }> = [];
  if (climb.guards.length > 0) steps.push({ id: "guards", label: "Guards" });
  if (climb.probe) steps.push({ id: "probe", label: "Probe" });
  steps.push({ id: "check", label: climb.val ? "Dev" : "Check" });
  if (climb.val) steps.push({ id: "val", label: "Blind Val" });
  return steps;
}

function laneProgressPct(
  lane: ScannedRaceLane,
  phases: Array<{ id: string; label: string }>,
  elapsedSec: number,
  avgSeconds?: number | null,
): number {
  const idx = phases.findIndex((p) => p.id === lane.phase);
  if (idx >= 0 && phases.length > 0) {
    const base = (idx / phases.length) * 100;
    const slice = 100 / phases.length;
    const intra = avgSeconds && avgSeconds > 5 ? Math.min(0.85, elapsedSec / avgSeconds) : 0.45;
    return Math.max(8, Math.min(94, Math.round(base + slice * intra)));
  }
  if (avgSeconds && avgSeconds > 5) {
    return Math.max(8, Math.min(92, Math.round((elapsedSec / avgSeconds) * 100)));
  }
  return 38;
}

function ParallelRaceTrack({
  climb,
  selectedSource,
  onSelectSource,
  onSteerClimb,
}: {
  climb: ScannedClimb;
  selectedSource: string;
  onSelectSource: (source: string) => void;
  onSteerClimb?: (req: ClimbSteerRequest) => Promise<{ ok: boolean; message: string }>;
}) {
  const lanes = climb.raceLanes ?? [];
  const hasRunning = lanes.some((l) => l.status === "running");
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);
  const checkedLanes = lanes.filter((l) => l.status === "checked" || l.status === "winner");
  const [graftA, setGraftA] = useState("");
  const [graftB, setGraftB] = useState("");
  const [graftBusy, setGraftBusy] = useState(false);
  const [graftMsg, setGraftMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!hasRunning) return;
    const id = window.setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  if (lanes.length === 0) return null;

  const runningCount = lanes.filter((l) => l.status === "running").length;
  const winnerCount = lanes.filter((l) => l.beatsBest && l.status !== "promoted").length;
  const phases = lanePhases(climb);
  const isMin = climb.direction === "min";
  const laneA = graftA && checkedLanes.some((l) => l.lane === graftA) ? graftA : checkedLanes[0]?.lane ?? "";
  const laneB =
    graftB && graftB !== laneA && checkedLanes.some((l) => l.lane === graftB)
      ? graftB
      : checkedLanes.find((l) => l.lane !== laneA)?.lane ?? "";

  const handleGraft = async () => {
    if (!onSteerClimb || !laneA || !laneB || laneA === laneB) return;
    setGraftBusy(true);
    setGraftMsg(null);
    try {
      const res = await onSteerClimb({
        climbName: climb.name,
        directory: climb.directory,
        action: "race_graft",
        target: laneA,
        secondary: laneB,
      });
      setGraftMsg({ ok: res.ok, text: res.message });
    } catch (err) {
      setGraftMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGraftBusy(false);
    }
  };

  return (
    <section className="cl-race-wrap" aria-label="Parallel Race Track">
      <div className="cl-race-head">
        <div>
          <span className="cl-section-label">Parallel Race Track</span>
          <p className="cl-race-sub">
            {lanes.length} {lanes.length === 1 ? "lane" : "lanes"}
            {runningCount > 0 ? ` · ${runningCount} running` : ""}
            {winnerCount > 0 ? ` · ${winnerCount} ${winnerCount === 1 ? "beats" : "beat"} best` : ""}
            {" · Click a lane to inspect its live activity tail"}
          </p>
        </div>
        {runningCount > 0 ? (
          <span className="cl-pill cl-pill-live">
            <i className="cl-pulse" />
            {runningCount} live {runningCount === 1 ? "lane" : "lanes"}
          </span>
        ) : winnerCount > 0 ? (
          <span className="cl-pill cl-pill-ok">
            {winnerCount} ready to promote
          </span>
        ) : null}
      </div>

      {checkedLanes.length >= 2 ? (
        <div className="cl-small" style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 8 }}>
          <span className="cl-muted">Graft lanes:</span>
          <select aria-label="Graft lane A" value={laneA} onChange={(e) => setGraftA(e.target.value)}>
            {checkedLanes.map((l) => (
              <option key={l.lane} value={l.lane}>{l.lane}</option>
            ))}
          </select>
          <span className="cl-muted">+</span>
          <select aria-label="Graft lane B" value={laneB} onChange={(e) => setGraftB(e.target.value)}>
            {checkedLanes.map((l) => (
              <option key={l.lane} value={l.lane}>{l.lane}</option>
            ))}
          </select>
          <button
            type="button"
            className="hill-action-btn"
            disabled={!onSteerClimb || graftBusy || !laneA || !laneB || laneA === laneB}
            onClick={() => void handleGraft()}
          >
            {graftBusy ? "Grafting…" : "Graft lanes"}
          </button>
          {graftMsg ? (
            <span className={graftMsg.ok ? "cl-split-delta-ok" : "cl-split-delta-warn"} role="status">
              {graftMsg.text}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="cl-race-grid">
        {lanes.map((lane) => {
          const isRunning = lane.status === "running";
          const isWinner = lane.status === "winner" || (lane.beatsBest && lane.status !== "promoted" && !isRunning);
          const isSelected = selectedSource === lane.lane;
          const liveElapsed =
            isRunning && lane.startedAt !== null
              ? Math.max(0, Math.round(nowSec - lane.startedAt))
              : lane.elapsed !== null
                ? Math.round(lane.elapsed)
                : null;
          const activeIdx = phases.findIndex((p) => p.id === lane.phase);
          const pct = isRunning ? laneProgressPct(lane, phases, liveElapsed ?? 0, climb.avgCheckSeconds) : 0;

          const devBeatButValFailed =
            !isRunning &&
            !lane.beatsBest &&
            lane.status === "checked" &&
            climb.selectOn &&
            climb.selectOn !== "dev" &&
            lane.devScore !== null &&
            typeof climb.devBest === "number" &&
            (isMin ? lane.devScore < climb.devBest - 1e-9 : lane.devScore > climb.devBest + 1e-9);

          const pill = isWinner
            ? { label: "WINNER", tone: "ok" }
            : isRunning
              ? { label: `RUN${liveElapsed !== null ? ` · ${fmtDuration(liveElapsed)}` : ""}`, tone: "live" }
              : lane.status === "promoted"
                ? { label: "PROMOTED", tone: "ok" }
                : lane.status === "failed" || lane.status === "broke" || lane.status === "interrupted"
                  ? { label: lane.status.toUpperCase(), tone: "bad" }
                  : lane.status === "checked"
                    ? { label: "NO GAIN", tone: "muted" }
                    : { label: "READY", tone: "prep" };

          return (
            <div
              key={lane.lane}
              className={`cl-lane-card${isWinner ? " is-winner" : ""}${isRunning ? " is-running" : ""}${isSelected ? " is-selected" : ""}`}
              onClick={() => onSelectSource(lane.lane)}
            >
              <div className="cl-lane-top">
                <button
                  type="button"
                  className="cl-lane-select"
                  aria-pressed={isSelected}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectSource(lane.lane);
                  }}
                >
                  <span className="cl-lane-name">{lane.lane}</span>
                </button>
                <span className={`cl-pill cl-pill-${pill.tone}`}>
                  {isRunning ? <i className="cl-pulse" /> : null}
                  {pill.label}
                </span>
              </div>

              <div className="cl-lane-score">
                {lane.score !== null ? (
                  <>
                    <span>{fmtNum(lane.score)}</span>
                    {lane.delta !== null && Math.abs(lane.delta) > 1e-9 ? (
                      <span className={lane.beatsBest ? "cl-split-delta-ok" : "cl-delta"}>
                        {fmtSigned(lane.delta)}
                      </span>
                    ) : null}
                  </>
                ) : isRunning ? (
                  <span className="cl-muted" style={{ fontSize: 13, fontWeight: 600 }}>
                    {lane.devScore !== null && lane.phase === "val"
                      ? `Dev ${fmtNum(lane.devScore)} · Scoring blind val…`
                      : lane.phase === "guards"
                        ? "Running guards…"
                        : lane.phase === "probe"
                          ? "Running fast probe…"
                          : "Scoring check…"}
                  </span>
                ) : (
                  <span className="cl-muted">—</span>
                )}
              </div>

              {lane.devScore !== null || lane.valScore !== null || (isRunning && lane.phase === "val") ? (
                <div className="cl-lane-splits">
                  {lane.devScore !== null ? <span className="cl-lane-chip">Dev {fmtNum(lane.devScore)}</span> : null}
                  {lane.valScore !== null ? (
                    <span className={`cl-lane-chip${lane.beatsBest ? " is-ok" : ""}`}>Val {fmtNum(lane.valScore)}</span>
                  ) : isRunning && lane.phase === "val" ? (
                    <span className="cl-lane-chip">Val running…</span>
                  ) : null}
                </div>
              ) : null}

              {isRunning ? (
                <>
                  <div className="cl-lane-stepper" aria-label="Lane phase progress">
                    {phases.map((p, idx) => {
                      const state =
                        activeIdx >= 0 ? (idx < activeIdx ? "done" : idx === activeIdx ? "now" : "wait") : idx === 0 ? "now" : "wait";
                      return (
                        <span key={p.id} className={`cl-step-tag cl-step-${state}`}>
                          {state === "done" ? "✓ " : state === "now" ? "● " : ""}
                          {p.label}
                        </span>
                      );
                    })}
                  </div>
                  <div className="cl-lane-bar" aria-hidden="true">
                    <div className="cl-lane-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </>
              ) : null}

              {lane.idea ? <p className="cl-lane-idea">{lane.idea}</p> : null}

              {devBeatButValFailed ? (
                <div className="cl-lane-discard-note">
                  Auto-caught Dev-only gain — blind val did not beat best
                </div>
              ) : !isRunning && !lane.beatsBest && lane.why && lane.status !== "promoted" ? (
                <div className="cl-lane-discard-note">{lane.why}</div>
              ) : null}

              <div className="cl-lane-foot">
                <span>
                  {lane.diffLines !== null
                    ? `${lane.diffLines} line${lane.diffLines === 1 ? "" : "s"}${(lane.files?.length ?? 0) > 0 ? ` · ${lane.files.length} file${lane.files.length === 1 ? "" : "s"}` : ""}`
                    : isRunning && lane.pid
                      ? `PID ${lane.pid}`
                      : (lane.files?.length ?? 0) > 0
                        ? `${lane.files.length} file${lane.files.length === 1 ? "" : "s"}`
                        : "worktree isolated"}
                </span>
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  {lane.beatsBest && lane.status !== "promoted" && !isRunning ? (
                    <button
                      type="button"
                      className="hill-action-btn"
                      disabled={!onSteerClimb || graftBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!onSteerClimb || graftBusy) return;
                        setGraftBusy(true);
                        setGraftMsg(null);
                        void onSteerClimb({
                          climbName: climb.name,
                          directory: climb.directory,
                          action: "race_promote",
                          target: lane.lane,
                        })
                          .then((res) => setGraftMsg({ ok: res.ok, text: res.message }))
                          .catch((err) => setGraftMsg({ ok: false, text: err instanceof Error ? err.message : String(err) }))
                          .finally(() => setGraftBusy(false));
                      }}
                    >
                      Promote
                    </button>
                  ) : null}
                  {lane.seconds !== null
                    ? fmtDuration(lane.seconds)
                    : isRunning && liveElapsed !== null
                      ? fmtDuration(liveElapsed)
                      : ""}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function classifyLogLine(line: string): string {
  if (/(?:✓|\bPASS\b|\bkept\b|\bBEAT BEST\b|guards passed)/i.test(line)) return "cl-log-line is-ok";
  if (/(?:✗|\bFAIL\b|\bERROR\b|\bbroke\b|\bBLOCKED\b|\bTraceback\b)/i.test(line)) return "cl-log-line is-err";
  if (/(?:▸|●|===|phase:|blind val|blind holdout|running guards|running probe|running check)/i.test(line)) {
    return "cl-log-line is-hi";
  }
  return "cl-log-line";
}

function LiveActivityTail({
  climb,
  selectedSource,
  onSelectSource,
}: {
  climb: ScannedClimb;
  selectedSource: string;
  onSelectSource: (source: string) => void;
}) {
  const [autoScroll, setAutoScroll] = useState(true);
  const bodyRef = useRef<HTMLPreElement | null>(null);

  const sources = useMemo(() => {
    const items: Array<{ id: string; label: string; path: string; lines: string[]; active: boolean }> = [
      {
        id: "main",
        label: "Main climb",
        path: `.hill-climb/${climb.name}/running.log`,
        lines: climb.runningLogTail ?? [],
        active: Boolean(climb.running),
      },
    ];
    for (const lane of climb.raceLanes ?? []) {
      items.push({
        id: lane.lane,
        label: lane.lane,
        path: `.hill-climb/${climb.name}/lanes/${lane.lane}/running.log`,
        lines: lane.runningLogTail ?? [],
        active: lane.status === "running",
      });
    }
    return items;
  }, [climb]);

  const hasAnyContent = sources.some((s) => s.active || s.lines.length > 0);

  const activeSource = useMemo(() => {
    const explicit = sources.find((s) => s.id === selectedSource);
    if (explicit && (explicit.active || explicit.lines.length > 0 || sources.length === 1)) {
      return explicit;
    }
    return (
      sources.find((s) => s.active) ??
      sources.find((s) => s.lines.length > 0) ??
      sources[0]!
    );
  }, [sources, selectedSource]);

  useEffect(() => {
    if (!autoScroll || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [autoScroll, activeSource.id, activeSource.lines.length]);

  if (!hasAnyContent) return null;

  const isBlindProtected = Boolean(climb.val || climb.holdout);

  return (
    <section className="cl-log-wrap" aria-label="Live Activity Tail">
      <div className="cl-log-topbar">
        <div className="cl-log-sources">
          <span className="cl-section-label">Live Activity Tail</span>
          {sources.length > 1
            ? sources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  className={`cl-log-tab${activeSource.id === src.id ? " is-active" : ""}`}
                  onClick={() => onSelectSource(src.id)}
                >
                  {src.active ? "● " : ""}
                  {src.label}
                </button>
              ))
            : null}
        </div>
        <button
          type="button"
          className={`cl-log-tab${autoScroll ? " is-active" : ""}`}
          onClick={() => setAutoScroll((prev) => !prev)}
        >
          Auto-scroll: {autoScroll ? "On" : "Off"}
        </button>
      </div>

      <div className="cl-log-card">
        <div className="cl-log-head">
          <span className="cl-log-path">{activeSource.path}</span>
          {isBlindProtected ? (
            <span className="cl-blind-badge">
              Blind-split guard: val/holdout show phase &amp; elapsed only
            </span>
          ) : null}
        </div>
        <pre ref={bodyRef} className="cl-log-body">
          {activeSource.lines.length > 0 ? (
            activeSource.lines.map((line, i) => (
              <span key={i} className={classifyLogLine(line)}>
                {line}
              </span>
            ))
          ) : (
            <span className="cl-log-line">
              {activeSource.active ? "Waiting for first output line…" : "No live output lines recorded yet."}
            </span>
          )}
        </pre>
      </div>
    </section>
  );
}

interface HealthItem {
  label: string;
  value: string;
  tone: "ok" | "warn" | "bad" | "info" | "muted";
}

function SotaInsightsPanel({
  climb,
  onSteerClimb,
}: {
  climb: ScannedClimb;
  onSteerClimb?: (req: ClimbSteerRequest) => Promise<{ ok: boolean; message: string }>;
}) {
  const pf = climb.paretoFront;
  const arch = climb.archiveSummary;
  const tel = climb.telemetrySummary;
  const vault = climb.vaultStatus;
  const att = climb.attestation;
  const [xAxisIdx, setXAxisIdx] = useState(0);
  const [yAxisIdx, setYAxisIdx] = useState(1);
  const [steerBusy, setSteerBusy] = useState<string | null>(null);
  const [steerNotice, setSteerNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [showInvariance, setShowInvariance] = useState(false);
  const [invCases, setInvCases] = useState("");
  const [invCmd, setInvCmd] = useState(() => climb.check[0] ?? "");

  if (!pf && !arch && !tel && !vault && !att && !onSteerClimb) return null;

  const runSteer = async (key: string, req: ClimbSteerRequest) => {
    if (!onSteerClimb) return;
    setSteerBusy(key);
    setSteerNotice(null);
    try {
      const res = await onSteerClimb(req);
      setSteerNotice({ ok: res.ok, text: res.message });
    } catch (err) {
      setSteerNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSteerBusy(null);
    }
  };

  const canPlot2D = Boolean(pf && pf.objectives.length >= 2 && pf.frontier.length >= 1);
  let svgPlot: React.ReactNode = null;
  if (canPlot2D && pf) {
    const safeX = xAxisIdx < pf.objectives.length ? xAxisIdx : 0;
    const safeY = yAxisIdx < pf.objectives.length && yAxisIdx !== safeX ? yAxisIdx : safeX === 0 ? 1 : 0;
    const ox = pf.objectives[safeX]!;
    const oy = pf.objectives[safeY]!;
    const xs = pf.frontier.map((p) => p.values[ox.name] ?? 0);
    const ys = pf.frontier.map((p) => p.values[oy.name] ?? 0);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const rawSpanX = maxX - minX;
    const rawSpanY = maxY - minY;
    const W = 320;
    const H = 136;
    const padL = 44;
    const padR = 16;
    const padT = 18;
    const padB = 24;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const mapX = (v: number) => (rawSpanX === 0 ? padL + innerW / 2 : padL + ((v - minX) / rawSpanX) * innerW);
    const mapY = (v: number) => (rawSpanY === 0 ? padT + innerH / 2 : padT + innerH - ((v - minY) / rawSpanY) * innerH);
    const pts = pf.frontier
      .map((p) => ({
        step: p.step,
        xVal: p.values[ox.name] ?? 0,
        yVal: p.values[oy.name] ?? 0,
        cx: mapX(p.values[ox.name] ?? 0),
        cy: mapY(p.values[oy.name] ?? 0),
      }))
      .sort((a, b) => a.cx - b.cx);
    const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.cx.toFixed(1)},${p.cy.toFixed(1)}`).join(" ");
    const optX = ox.direction === "max" ? W - padR - 4 : padL + 4;
    const optY = oy.direction === "max" ? padT + 10 : H - padB - 4;
    const optAnchor = ox.direction === "max" ? "end" : "start";
    svgPlot = (
      <div style={{ marginTop: 6 }}>
        <div className="cl-small" style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 4 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span className="cl-muted">X</span>
            <select
              aria-label="Pareto X objective"
              value={safeX}
              onChange={(e) => {
                const nextX = Number(e.target.value);
                if (nextX === safeY) setYAxisIdx(safeX);
                setXAxisIdx(nextX);
              }}
            >
              {pf.objectives.map((o, idx) => (
                <option key={o.name} value={idx}>{o.name} ({o.direction})</option>
              ))}
            </select>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span className="cl-muted">Y</span>
            <select
              aria-label="Pareto Y objective"
              value={safeY}
              onChange={(e) => {
                const nextY = Number(e.target.value);
                if (nextY === safeX) setXAxisIdx(safeY);
                setYAxisIdx(nextY);
              }}
            >
              {pf.objectives.map((o, idx) => (
                <option key={o.name} value={idx}>{o.name} ({o.direction})</option>
              ))}
            </select>
          </label>
          {pf.objectives.length > 2 ? (
            <span className="cl-muted">{pf.objectives.length}D projection (2D line omitted)</span>
          ) : null}
        </div>
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label="Pareto frontier scatter">
          <rect x={padL} y={padT} width={innerW} height={innerH} rx={4} fill="none" stroke="currentColor" strokeOpacity={0.12} />
          <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="currentColor" strokeOpacity={0.25} />
          <line x1={padL} y1={padT} x2={padL} y2={H - padB} stroke="currentColor" strokeOpacity={0.25} />
          {rawSpanY === 0 ? (
            <text className="cl-axis" x={padL - 5} y={padT + innerH / 2 + 3} textAnchor="end" fontSize={9}>{fmtNum(minY)}</text>
          ) : (
            <>
              <text className="cl-axis" x={padL - 5} y={padT + 8} textAnchor="end" fontSize={9}>{fmtNum(maxY)}</text>
              <text className="cl-axis" x={padL - 5} y={H - padB} textAnchor="end" fontSize={9}>{fmtNum(minY)}</text>
            </>
          )}
          {rawSpanX === 0 ? (
            <text className="cl-axis" x={padL + innerW / 2} y={H - 8} textAnchor="middle" fontSize={9}>{fmtNum(minX)}</text>
          ) : (
            <>
              <text className="cl-axis" x={padL} y={H - 8} textAnchor="start" fontSize={9}>{fmtNum(minX)}</text>
              <text className="cl-axis" x={W - padR} y={H - 8} textAnchor="end" fontSize={9}>{fmtNum(maxX)}</text>
            </>
          )}
          <text className="cl-axis" x={optX} y={optY} textAnchor={optAnchor} fontSize={9}>★ optimal</text>
          {pf.objectives.length === 2 && pts.length >= 2 ? (
            <path d={linePath} fill="none" stroke="var(--cl-accent, #4f8cff)" strokeWidth={1.75} />
          ) : null}
          {pts.map((p) => (
            <g
              key={p.step}
              style={{ cursor: onSteerClimb ? "pointer" : "default" }}
              onClick={() => {
                if (onSteerClimb && steerBusy === null) {
                  void runSteer(`pareto:${p.step}`, {
                    climbName: climb.name,
                    directory: climb.directory,
                    action: "pareto_select",
                    target: String(p.step),
                  });
                }
              }}
            >
              <circle cx={Number(p.cx.toFixed(1))} cy={Number(p.cy.toFixed(1))} r={4.5} fill="var(--cl-accent, #4f8cff)" />
              <title>{`step ${p.step}: ${ox.name}=${fmtNum(p.xVal)}, ${oy.name}=${fmtNum(p.yVal)}`}</title>
            </g>
          ))}
        </svg>
        <div className="cl-muted cl-small" style={{ display: "flex", justifyContent: "space-between" }}>
          <span>X: {ox.name} ({ox.direction})</span>
          <span>Y: {oy.name} ({oy.direction})</span>
        </div>
      </div>
    );
  }

  const vaultTone = vault
    ? vault.remaining === 0
      ? "bad"
      : vault.enabled || vault.thresholdout
        ? "ok"
        : "info"
    : "muted";
  const attTone = att ? (att.strictAuditClean ? "ok" : "warn") : "muted";
  const telTone = tel ? (tel.flakyCases.length > 0 ? "warn" : "info") : "muted";

  return (
    <div className="cl-section">
      <div className="cl-section-label">Verification, Frontier &amp; Archive</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6, alignItems: "center" }}>
        {vault ? (
          <span className={`cl-pill cl-pill-${vaultTone}`}>
            Vault{vault.enabled ? " isolated" : ""}{vault.budget !== null ? ` · budget ${vault.remaining ?? vault.budget}/${vault.budget}` : ""}
            {vault.thresholdout ? " · Thresholdout" : ""}
          </span>
        ) : null}
        {att ? (
          <span className={`cl-pill cl-pill-${attTone}`}>
            Attestation {att.strictAuditClean ? "signed/clean" : "signed/findings"}
            {att.commitSha ? ` (${att.commitSha.slice(0, 7)})` : ""}
          </span>
        ) : null}
        {tel ? (
          <span className={`cl-pill cl-pill-${telTone}`}>
            Telemetry: {tel.totalCases} cases
            {tel.flakyCases.length > 0 ? ` · ${tel.flakyCases.length} flaky` : ""}
            {tel.failureClusters.length > 0 ? ` · ${tel.failureClusters.length} clusters` : ""}
          </span>
        ) : null}
        {arch ? (
          <span className="cl-pill cl-pill-info">
            MAP-Elites: {arch.cellCount} niche{arch.cellCount === 1 ? "" : "s"}
          </span>
        ) : null}
        <span style={{ marginLeft: "auto", display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="hill-action-btn"
            disabled={!onSteerClimb || steerBusy !== null}
            onClick={() =>
              void runSteer("preflight", {
                climbName: climb.name,
                directory: climb.directory,
                action: "preflight_adversarial",
              })
            }
          >
            {steerBusy === "preflight" ? "Testing…" : "Preflight Adversarial"}
          </button>
          <button
            type="button"
            className="hill-action-btn"
            disabled={!onSteerClimb || steerBusy !== null}
            onClick={() =>
              void runSteer("attest", { climbName: climb.name, directory: climb.directory, action: "attest" })
            }
          >
            {steerBusy === "attest" ? "Signing…" : "Sign Attestation"}
          </button>
          <button
            type="button"
            className="hill-action-btn"
            disabled={!onSteerClimb || steerBusy !== null}
            onClick={() =>
              void runSteer("invariants", {
                climbName: climb.name,
                directory: climb.directory,
                action: "verify_invariants",
              })
            }
          >
            {steerBusy === "invariants" ? "Checking…" : "Verify Invariants"}
          </button>
          <button
            type="button"
            className="hill-action-btn"
            disabled={!onSteerClimb || steerBusy !== null}
            aria-expanded={showInvariance}
            onClick={() => setShowInvariance((v) => !v)}
          >
            {steerBusy === "invariance" ? "Testing…" : "Check Invariance"}
          </button>
        </span>
      </div>
      {showInvariance ? (
        <form
          style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", margin: "6px 0" }}
          onSubmit={(e) => {
            e.preventDefault();
            const casesPath = invCases.trim();
            const cmdStr = invCmd.trim();
            if (!casesPath || !cmdStr) {
              setSteerNotice({ ok: false, text: "Provide both a cases JSON path and candidate command." });
              return;
            }
            void runSteer("invariance", {
              climbName: climb.name,
              directory: climb.directory,
              action: "check_invariance",
              target: casesPath,
              secondary: cmdStr,
            });
          }}
        >
          <input
            type="text"
            aria-label="Invariance cases JSON path"
            placeholder="cases.json (repo-relative)"
            value={invCases}
            onChange={(e) => setInvCases(e.target.value)}
            style={{ flex: "1 1 160px", minWidth: 140 }}
          />
          <input
            type="text"
            aria-label="Invariance candidate command"
            placeholder="candidate command"
            value={invCmd}
            onChange={(e) => setInvCmd(e.target.value)}
            style={{ flex: "2 1 200px", minWidth: 160 }}
          />
          <button type="submit" className="hill-action-btn" disabled={!onSteerClimb || steerBusy !== null}>
            {steerBusy === "invariance" ? "Running…" : "Run"}
          </button>
        </form>
      ) : null}
      {steerNotice ? (
        <p className={`cl-small ${steerNotice.ok ? "cl-split-delta-ok" : "cl-split-delta-warn"}`} role="status" style={{ margin: "4px 0 6px" }}>
          {steerNotice.text}
        </p>
      ) : null}
      {pf ? (
        <div style={{ marginTop: 6 }}>
          <div className="cl-small">
            <strong>Pareto Frontier</strong> ({pf.frontier.length} point{pf.frontier.length === 1 ? "" : "s"}, HV {fmtNum(pf.hypervolume)})
          </div>
          {svgPlot}
          {pf.frontier.length > 0 ? (
            <div style={{ overflowX: "auto", marginTop: 6 }}>
              <table className="pf-table" aria-label="Pareto operating points" style={{ width: "100%", fontSize: 11.5 }}>
                <thead>
                  <tr>
                    <th scope="col">Step</th>
                    {pf.objectives.map((o) => (
                      <th key={o.name} scope="col">{o.name} ({o.direction})</th>
                    ))}
                    <th scope="col">Idea</th>
                    <th scope="col">Commit</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {pf.frontier.map((pt) => (
                    <tr key={pt.step}>
                      <td>#{pt.step}</td>
                      {pf.objectives.map((o) => (
                        <td key={o.name}>{fmtNum(pt.values[o.name])}</td>
                      ))}
                      <td>{pt.idea ?? "—"}</td>
                      <td>{pt.commit ? <code>{pt.commit.slice(0, 7)}</code> : "—"}</td>
                      <td>
                        <button
                          type="button"
                          className="hill-action-btn"
                          disabled={!onSteerClimb || steerBusy !== null}
                          onClick={() =>
                            void runSteer(`pareto:${pt.step}`, {
                              climbName: climb.name,
                              directory: climb.directory,
                              action: "pareto_select",
                              target: String(pt.step),
                            })
                          }
                        >
                          {steerBusy === `pareto:${pt.step}` ? "Selecting…" : "Select"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
      {arch && arch.cells.length > 0 ? (
        <div className="cl-small" style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <span className="cl-muted">Archive niches:</span>
          {arch.cells.slice(0, 8).map((c) => (
            <span key={c.cell} className="cl-meta-chip" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span>
                {c.cell}={fmtNum(c.score)}{c.lines !== null ? ` (${c.lines}L)` : ""}
              </span>
              <button
                type="button"
                className="hc-link"
                style={{ fontSize: 11 }}
                disabled={!onSteerClimb || steerBusy !== null}
                onClick={() =>
                  void runSteer(`arch:${c.cell}`, {
                    climbName: climb.name,
                    directory: climb.directory,
                    action: "archive_checkout",
                    target: c.cell,
                  })
                }
              >
                {steerBusy === `arch:${c.cell}` ? "…" : "Checkout"}
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {tel && (tel.flakyCases.length > 0 || tel.failureClusters.length > 0) ? (
        <div className="cl-small cl-muted" style={{ marginTop: 4 }}>
          {tel.flakyCases.length > 0 ? `Quarantined flaky: ${tel.flakyCases.slice(0, 6).join(", ")}` : null}
          {tel.flakyCases.length > 0 && tel.failureClusters.length > 0 ? " · " : null}
          {tel.failureClusters.length > 0
            ? `Top clusters: ${tel.failureClusters.slice(0, 4).map((c) => `${c.errorClass}(${c.count})`).join(", ")}`
            : null}
        </div>
      ) : null}
    </div>
  );
}

function HealthStrip({ climb }: { climb: ScannedClimb }) {
  const h = climb.health;
  const holdouts = climb.rows.filter((r) => r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score));
  const relocks = climb.relockCount ?? climb.rows.filter((r) => r.kind === "relock").length;

  const momentum: HealthItem =
    climb.verdict === "bar-reached"
      ? h?.overfitWarning || h?.lowTransferWarning
        ? { label: "Momentum", value: "Dev bar reached", tone: "warn" }
        : { label: "Momentum", value: "Bar reached", tone: "ok" }
      : h?.thrashWarning
        ? { label: "Momentum", value: `Thrashing (${climb.sinceGain} tries)`, tone: "bad" }
        : climb.verdict === "stuck"
          ? { label: "Momentum", value: "Stuck", tone: "bad" }
          : climb.verdict === "plateau"
            ? { label: "Momentum", value: `Plateau (${climb.sinceGain} tries)`, tone: "warn" }
            : h?.stallWarning
              ? { label: "Momentum", value: `Stalled (${climb.sinceGain} tries)`, tone: "warn" }
              : climb.kept > 0
                ? { label: "Momentum", value: `Gaining (${climb.kept}/${climb.steps})`, tone: "ok" }
                : { label: "Momentum", value: climb.steps === 0 ? "Baseline" : `${climb.steps} tried`, tone: "info" };

  let generalization: HealthItem;
  if (!climb.holdout) {
    generalization = { label: "Generalization", value: "Visible-only", tone: "muted" };
  } else if (h?.overfitWarning) {
    generalization = { label: "Generalization", value: "Overfit risk", tone: "bad" };
  } else if (typeof climb.holdoutGain === "number" && climb.holdoutGain > 1e-9) {
    const ratio = typeof climb.transferRatio === "number" ? climb.transferRatio : null;
    const pct = ratio !== null ? ` · ${Math.round(ratio * 100)}%` : "";
    if (ratio !== null && ratio < 0.2) {
      generalization = { label: "Generalization", value: `Low transfer (${fmtSigned(climb.holdoutGain)}${pct})`, tone: "warn" };
    } else if (ratio !== null && ratio < 0.5) {
      generalization = { label: "Generalization", value: `Partial transfer (${fmtSigned(climb.holdoutGain)}${pct})`, tone: "warn" };
    } else {
      generalization = { label: "Generalization", value: `Transfers (${fmtSigned(climb.holdoutGain)}${pct})`, tone: "ok" };
    }
  } else if (h?.holdoutCheckpointWarning) {
    generalization = { label: "Generalization", value: `Checkpoint due (${climb.keptSinceHoldout ?? 0} kept)`, tone: "warn" };
  } else if (holdouts.length === 1) {
    generalization = { label: "Generalization", value: `Baseline ${fmtNum(holdouts[0]!.score)}`, tone: "info" };
  } else {
    generalization = { label: "Generalization", value: "Baseline missing", tone: "warn" };
  }

  const integrity: HealthItem =
    climb.locked.length === 0
      ? { label: "Check lock", value: "Unlocked", tone: "warn" }
      : relocks > 0
        ? { label: "Check lock", value: `Locked · ${relocks} relock${relocks === 1 ? "" : "s"}`, tone: "warn" }
        : { label: "Check lock", value: `Locked (${climb.locked.length})`, tone: "ok" };

  const bundledKept = climb.rows.filter(
    (r) => r.kind === "step" && r.result === "kept" && typeof r.diffLines === "number" && r.diffLines > 250,
  ).length;
  const hygieneIssues: string[] = [];
  if (bundledKept > 0) hygieneIssues.push(`${bundledKept} bundled edit${bundledKept === 1 ? "" : "s"} (>250 lines)`);
  if ((climb.behindBase ?? 0) > 0) hygieneIssues.push(`${climb.behindBase} behind ${climb.base ?? "base"}`);
  if (h?.notesWarning) hygieneIssues.push(`Notes ${climb.notesStaleSteps ?? 0} steps stale`);
  if (h?.probeWarning) hygieneIssues.push("No fast probe");
  const hygiene: HealthItem =
    hygieneIssues.length === 0
      ? { label: "Hygiene", value: "Clean", tone: "ok" }
      : { label: "Hygiene", value: hygieneIssues.join(" · "), tone: "warn" };

  const items = [momentum, generalization, integrity, hygiene];

  const alerts: Array<{ tone: "bad" | "warn"; tag: string; text: string }> = [];
  if (
    climb.verdict !== "bar-reached" &&
    climb.devTargetReached &&
    typeof climb.holdoutTarget === "number" &&
    climb.holdoutTargetMet === false
  ) {
    const staleN = climb.keptSinceHoldout ?? 0;
    const latestH =
      holdouts.length > 0
        ? staleN > 0
          ? `${fmtNum(holdouts[holdouts.length - 1]!.score)} (stale: ${staleN} kept step${staleN === 1 ? "" : "s"} since holdout)`
          : fmtNum(holdouts[holdouts.length - 1]!.score)
        : "not yet run";
    alerts.push({
      tone: "warn",
      tag: "Holdout bar",
      text: `Selection bar met (${fmtNum(climb.best)}), but blind holdout (${latestH}) has not freshly met holdout target ${fmtNum(climb.holdoutTarget)} — re-run holdout or keep generalizing before claiming victory.`,
    });
  }
  if (h?.overfitWarning) alerts.push({ tone: "bad", tag: "Overfit", text: h.overfitWarning });
  else if (h?.lowTransferWarning) alerts.push({ tone: "warn", tag: "Transfer", text: h.lowTransferWarning });
  else if (
    typeof climb.holdoutGain === "number" &&
    climb.holdoutGain > 1e-9 &&
    typeof climb.transferRatio === "number" &&
    climb.transferRatio < 0.5
  ) {
    const pct = Math.round(climb.transferRatio * 100);
    alerts.push({
      tone: "warn",
      tag: "Transfer",
      text: `Only ${pct}% of visible dev gain transferred to blind holdout${
        relocks > 0 ? ` across ${relocks} relock${relocks === 1 ? "" : "s"}` : ""
      } — review relock and holdout steps before treating the visible score as real gain.`,
    });
  }
  if (h?.holdoutPlateauWarning) alerts.push({ tone: "warn", tag: "Holdout plateau", text: h.holdoutPlateauWarning });
  if (h?.gapWideningWarning) alerts.push({ tone: "warn", tag: "Gap widening", text: h.gapWideningWarning });
  if (h?.thrashWarning) alerts.push({ tone: "bad", tag: "Thrash", text: h.thrashWarning });
  else if (h?.stallWarning) alerts.push({ tone: "warn", tag: "Stall", text: h.stallWarning });
  if (h?.holdoutCheckpointWarning) alerts.push({ tone: "warn", tag: "Holdout", text: h.holdoutCheckpointWarning });
  if (h?.probeWarning) alerts.push({ tone: "warn", tag: "Probe", text: h.probeWarning });
  if (h?.branchWarning) alerts.push({ tone: "warn", tag: "Branch", text: h.branchWarning });
  if (h?.notesWarning) alerts.push({ tone: "warn", tag: "Notes", text: h.notesWarning });

  return (
    <div className="cl-health-wrap">
      <div className="cl-health-grid" aria-label="Climb health and trust signals">
        {items.map((it) => (
          <div key={it.label} className={`cl-health-card cl-health-${it.tone}`}>
            <span className="cl-health-label">{it.label}</span>
            <strong className="cl-health-val">{it.value}</strong>
          </div>
        ))}
      </div>
      {alerts.length > 0 ? (
        <ul className="cl-alerts" aria-label="Active climb warnings">
          {alerts.map((a, idx) => (
            <li key={idx} className={`cl-alert cl-alert-${a.tone}`}>
              <span className={`cl-pill cl-pill-${a.tone}`}>{a.tag}</span>
              <span>{a.text}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ScoreChart({ climb }: { climb: ScannedClimb }) {
  const { points, holdoutPoints, relockPos } = useMemo(() => {
    const pts: Array<{
      idx: number;
      score: number;
      label: string;
      kept: boolean;
      isBaseline: boolean;
      why?: string | null;
      deltaSummary?: string | null;
      seconds?: number | null;
    }> = [];
    const hPts: Array<{ pos: number; score: number; why: string; visible?: number | null }> = [];
    const rPos: Array<{ pos: number; why: string; score: number | null; prevScore?: number | null }> = [];

    if (climb.baseline !== null) {
      pts.push({ idx: 0, score: climb.baseline, label: "Start (baseline)", kept: true, isBaseline: true });
    }
    let step = 0;
    for (const r of climb.rows) {
      if (r.kind === "step" && typeof r.score === "number" && Number.isFinite(r.score)) {
        step += 1;
        const stepLabel = r.step ?? step;
        pts.push({
          idx: stepLabel,
          score: r.score,
          label: r.idea ?? `Step ${stepLabel}`,
          kept: r.result === "kept",
          isBaseline: false,
          why: r.why,
          deltaSummary: r.deltaSummary,
          seconds: r.seconds,
        });
      } else if (r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score)) {
        hPts.push({
          pos: Math.max(0, pts.length - 1),
          score: r.score,
          why: r.why ?? "holdout",
          visible: r.visible,
        });
      } else if (r.kind === "relock") {
        rPos.push({
          pos: Math.max(0, pts.length - 1),
          why: r.why ?? "check updated",
          score: r.score,
          prevScore: r.prevScore,
        });
      }
    }
    return { points: pts, holdoutPoints: hPts, relockPos: rPos };
  }, [climb]);

  if (points.length === 0) return null;

  const hasDiscardedPoint = points.some((p) => !p.kept);
  const w = 520;
  const h = 172;
  const l = 54;
  const r = 18;
  const t = 24;
  const b = 26;
  const innerW = w - l - r;
  const innerH = h - t - b;

  const vals = [
    ...points.map((p) => p.score),
    ...holdoutPoints.map((p) => p.score),
    ...(climb.target !== null ? [climb.target] : []),
    ...(climb.baseline !== null ? [climb.baseline] : []),
  ];
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const span = rawMax - rawMin;
  const pad = span === 0 ? Math.max(1, Math.abs(rawMin) * 0.15) : span * 0.14;
  const min = rawMin - pad;
  const max = rawMax + pad;

  const y = (v: number) => t + innerH - ((v - min) / (max - min)) * innerH;
  const x = (i: number) => (points.length <= 1 ? l + innerW / 2 : l + (i / (points.length - 1)) * innerW);

  const targetY = climb.target !== null ? y(climb.target) : null;
  const showMaxAxis = targetY === null || Math.abs(targetY - (t + 8)) >= 14;
  const showMinAxis = rawMin !== rawMax && (targetY === null || Math.abs(targetY - (t + innerH)) >= 14);

  const keptPoints = points.map((p, pos) => ({ ...p, pos })).filter((p) => p.kept);
  const linePath = keptPoints
    .map((p, idx) => `${idx === 0 ? "M" : "L"} ${x(p.pos).toFixed(1)} ${y(p.score).toFixed(1)}`)
    .join(" ");

  const areaPath =
    keptPoints.length >= 2
      ? `${linePath} L ${x(keptPoints[keptPoints.length - 1]!.pos).toFixed(1)} ${(t + innerH).toFixed(1)} L ${x(keptPoints[0]!.pos).toFixed(1)} ${(t + innerH).toFixed(1)} Z`
      : "";

  const holdoutPath =
    holdoutPoints.length >= 2
      ? holdoutPoints.map((p, idx) => `${idx === 0 ? "M" : "L"} ${x(p.pos).toFixed(1)} ${y(p.score).toFixed(1)}`).join(" ")
      : "";

  return (
    <div className="cl-chart-card">
      <div className="cl-chart-head">
        <span className="cl-section-label">
          Score trajectory ({climb.direction === "min" ? "lower is better" : "higher is better"})
        </span>
        <div className="cl-chart-legend">
          <span>
            <i className="cl-dot cl-dot-kept" /> Kept
          </span>
          {hasDiscardedPoint ? (
            <span>
              <i className="cl-dot cl-dot-undone" /> Discarded
            </span>
          ) : null}
          {holdoutPoints.length > 0 ? (
            <span>
              <i className="cl-diamond" /> Holdout
            </span>
          ) : null}
          {relockPos.length > 0 ? (
            <span>
              <i className="cl-relock-tick" /> Relock
            </span>
          ) : null}
          {climb.target !== null ? (
            <span>
              <i className="cl-dash cl-dash-target" /> Target ({climb.targetText ?? fmtNum(climb.target)})
            </span>
          ) : null}
        </div>
      </div>
      <svg className="cl-chart" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Score trajectory for ${climb.name}`}>
        <rect className="cl-chart-bg" x={l} y={t} width={innerW} height={innerH} rx={6} />
        <line className="cl-chart-grid" x1={l} x2={w - r} y1={t + innerH / 2} y2={t + innerH / 2} />

        {(() => {
          // Group relocks that happened at the same step so lines/labels never collide.
          const groups: Array<{ pos: number; indices: number[]; items: typeof relockPos }> = [];
          for (let i = 0; i < relockPos.length; i += 1) {
            const rk = relockPos[i]!;
            const last = groups[groups.length - 1];
            if (last && last.pos === rk.pos) {
              last.indices.push(i + 1);
              last.items.push(rk);
            } else {
              groups.push({ pos: rk.pos, indices: [i + 1], items: [rk] });
            }
          }
          const compact = groups.length > 1 || relockPos.length > 1;
          let prevLabelX = -Infinity;
          let tier = 0;
          return groups.map((g, gi) => {
            const rx = x(g.pos);
            const label = !compact
              ? "relock"
              : g.indices.length === 1
                ? `R${g.indices[0]}`
                : `R${g.indices[0]}–${g.indices[g.indices.length - 1]}`;
            const labelX = Math.max(l + 12, Math.min(w - r - 12, rx));
            if (labelX - prevLabelX < 20) {
              tier = tier === 0 ? 1 : 0;
            } else {
              tier = 0;
            }
            prevLabelX = labelX;
            const labelY = tier === 0 ? t - 5 : t - 14;
            const tooltip = g.items
              .map(
                (rk, idx) =>
                  `Relock #${g.indices[idx]}: ${rk.why}${rk.score !== null ? ` (re-measured ${fmtNum(rk.score)})` : ""}`,
              )
              .join("\n");
            return (
              <g key={`rk-${gi}`} className="cl-rule-relock">
                <line x1={rx} x2={rx} y1={t} y2={t + innerH} />
                <text x={labelX} y={labelY} textAnchor="middle">
                  {label}
                </text>
                <title>{tooltip}</title>
              </g>
            );
          });
        })()}

        {climb.target !== null && targetY !== null ? (
          <g className="cl-rule-target">
            <line x1={l} x2={w - r} y1={targetY} y2={targetY} />
            <text x={l - 8} y={Math.min(t + innerH, Math.max(t + 8, targetY + 3))} textAnchor="end">
              {climb.targetText ?? fmtNum(climb.target)}
            </text>
          </g>
        ) : null}

        {showMaxAxis ? (
          <text className="cl-axis" x={l - 8} y={t + 8} textAnchor="end">
            {fmtNum(rawMax)}
          </text>
        ) : null}
        {showMinAxis ? (
          <text className="cl-axis" x={l - 8} y={t + innerH} textAnchor="end">
            {fmtNum(rawMin)}
          </text>
        ) : null}

        {areaPath ? <path className="cl-chart-area" d={areaPath} /> : null}
        {linePath ? <path className="cl-chart-line" d={linePath} /> : null}
        {holdoutPath ? <path className="cl-chart-holdout-line" d={holdoutPath} /> : null}

        {(() => {
          const maxTicks = 7;
          const stride = points.length <= maxTicks ? 1 : Math.ceil((points.length - 1) / (maxTicks - 1));
          return points.map((p, i) => {
            const cx = x(i);
            const cy = y(p.score);
            const extra = [
              p.why && !p.kept ? `why: ${p.why}` : "",
              p.deltaSummary ? `diff: ${p.deltaSummary}` : "",
              p.seconds ? fmtDuration(p.seconds) : "",
            ]
              .filter(Boolean)
              .join(" · ");
            const showTick =
              i === 0 ||
              i === points.length - 1 ||
              (i % stride === 0 && points.length - 1 - i >= Math.ceil(stride * 0.55));
            const anchor =
              points.length > maxTicks && i === 0
                ? "start"
                : points.length > maxTicks && i === points.length - 1
                  ? "end"
                  : "middle";
            return (
              <g key={i}>
                <circle
                  className={p.isBaseline ? "cl-pt cl-pt-base" : p.kept ? "cl-pt cl-pt-kept" : "cl-pt cl-pt-undone"}
                  cx={cx}
                  cy={cy}
                  r={p.kept ? 4.5 : 3.5}
                >
                  <title>{`${p.label} — score ${fmtNum(p.score)}${p.isBaseline ? "" : p.kept ? " (kept)" : " (discarded)"}${extra ? `\n${extra}` : ""}`}</title>
                </circle>
                {showTick ? (
                  <text className="cl-axis" x={cx} y={h - 6} textAnchor={anchor}>
                    {p.isBaseline ? "Start" : `#${p.idx}`}
                  </text>
                ) : null}
              </g>
            );
          });
        })()}

        {holdoutPoints.map((hp, i) => {
          const cx = x(hp.pos);
          const cy = y(hp.score);
          const d = 5;
          return (
            <polygon
              key={`ho-${i}`}
              className="cl-pt-holdout"
              points={`${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}`}
            >
              <title>{`Holdout (${hp.why}): ${fmtNum(hp.score)}${hp.visible !== null && hp.visible !== undefined ? ` (visible ${fmtNum(hp.visible)})` : ""}`}</title>
            </polygon>
          );
        })}
      </svg>
    </div>
  );
}

function BreakdownCard({
  climb,
  onOpenFile,
}: {
  climb: ScannedClimb;
  onOpenFile?: (filePath: string, baseDir?: string | null) => Promise<void>;
}) {
  const bd = climb.breakdown;
  if (!bd || (!bd.summaryLine && bd.metrics.length === 0)) return null;
  return (
    <div className="cl-breakdown">
      <div className="cl-breakdown-head">
        <span className="cl-section-label">Latest score breakdown (best.txt)</span>
        <div className="cl-breakdown-links">
          {onOpenFile && climb.hasBestOutput ? (
            <button
              type="button"
              className="hc-link hc-file-link"
              onClick={() => void onOpenFile(`.hill-climb/${climb.name}/best.txt`, climb.directory)}
            >
              best.txt ↗
            </button>
          ) : null}
          {onOpenFile && climb.hasLastOutput ? (
            <button
              type="button"
              className="hc-link hc-file-link"
              onClick={() => void onOpenFile(`.hill-climb/${climb.name}/last.txt`, climb.directory)}
            >
              last.txt ↗
            </button>
          ) : null}
        </div>
      </div>
      {bd.summaryLine ? <code className="cl-breakdown-summary">{bd.summaryLine}</code> : null}
      {bd.metrics.length > 0 ? (
        <div className="cl-metric-grid">
          {bd.metrics.map((m) => (
            <div
              key={m.key}
              className={`cl-metric-chip${m.status === "pass" ? " is-pass" : m.status === "fail" ? " is-fail" : ""}`}
              title={m.target ? `${m.key}: ${m.raw ?? fmtNum(m.value)} (${m.target})` : `${m.key}: ${m.raw ?? fmtNum(m.value)}`}
            >
              <span className="cl-metric-key">{m.key}</span>
              <strong className="cl-metric-val">{m.raw ?? fmtNum(m.value)}</strong>
              {m.target ? <span className="cl-metric-sub">{m.target}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function StepTimeline({ climb }: { climb: ScannedClimb }) {
  const [filter, setFilter] = useState<"all" | "kept" | "milestones">("all");
  const [showAll, setShowAll] = useState(false);

  const entries = useMemo(() => {
    let prevScore = climb.baseline;
    let firstHoldout: number | null = null;
    const list: Array<{
      index: number;
      kind: string;
      kept: boolean;
      milestone: boolean;
      badge: string;
      tone: "ok" | "muted" | "warn" | "bad" | "info";
      score: number | null;
      delta: string | null;
      text: string;
      whyDetail: string | null;
      deltaSummary: string | null;
      duration: string;
      diffMeta: string;
      skeptic: string | null;
      time: string;
      devScore?: number | null;
      valScore?: number | null;
      statTest?: ScannedClimbRow["statTest"];
      earlyStopped?: boolean;
      runsSaved?: number | null;
      simpler?: boolean;
      complexityDelta?: { lines: number; regexes: number } | null;
      archiveCell?: string | null;
      thresholdoutTriggered?: boolean | null;
      values?: Record<string, number> | null;
    }> = [];
    let stepNum = 0;
    for (const row of climb.rows) {
      if (row.kind === "baseline") {
        prevScore = row.score;
        list.push({
          index: list.length,
          kind: "baseline",
          kept: true,
          milestone: true,
          badge: "Baseline",
          tone: "info",
          score: row.score,
          delta: null,
          text: "Measured starting score before any code changes.",
          whyDetail: null,
          deltaSummary: null,
          duration: fmtDuration(row.seconds),
          diffMeta: "",
          skeptic: null,
          time: relativeTime(row.time),
          devScore: row.devScore ?? null,
          valScore: row.valScore ?? null,
          values: row.values ?? null,
        });
        continue;
      }
      if (row.kind === "step") {
        stepNum += 1;
        const displayStep = row.step ?? stepNum;
        const kept = row.result === "kept";
        const broke = row.result === "broke";
        let delta: string | null = null;
        if (prevScore !== null && row.score !== null) {
          const diff = row.score - prevScore;
          if (Math.abs(diff) > 1e-9) delta = fmtSigned(diff);
        }
        if (kept && row.score !== null) prevScore = row.score;
        const fileCount = row.files?.length ?? 0;
        const diffMeta =
          row.diffLines && row.diffLines > 0
            ? `${row.diffLines} line${row.diffLines === 1 ? "" : "s"}${fileCount > 0 ? ` · ${fileCount} file${fileCount === 1 ? "" : "s"}` : ""}`
            : fileCount > 0
              ? `${fileCount} file${fileCount === 1 ? "" : "s"}`
              : "";
        list.push({
          index: list.length,
          kind: "step",
          kept,
          milestone: kept,
          badge: kept ? `Step ${displayStep} · Kept` : broke ? `Step ${displayStep} · Broke` : `Step ${displayStep} · Discarded`,
          tone: kept ? "ok" : broke ? "bad" : "muted",
          score: row.score,
          delta,
          text: row.idea ?? "No description recorded",
          whyDetail: kept ? null : row.why ?? null,
          deltaSummary: kept ? null : row.deltaSummary ?? null,
          duration: fmtDuration(row.seconds),
          diffMeta,
          skeptic: null,
          time: relativeTime(row.time),
          devScore: row.devScore ?? null,
          valScore: row.valScore ?? null,
          statTest: row.statTest ?? null,
          earlyStopped: row.earlyStopped === true,
          runsSaved: row.runsSaved ?? null,
          simpler: row.simpler === true,
          complexityDelta: row.complexityDelta ?? null,
          archiveCell: row.archiveCell ?? null,
          values: row.values ?? null,
        });
        continue;
      }
      if (row.kind === "holdout") {
        let delta: string | null = null;
        if (firstHoldout === null && row.score !== null) {
          firstHoldout = row.score;
        } else if (firstHoldout !== null && row.score !== null) {
          const diff = row.score - firstHoldout;
          if (Math.abs(diff) > 1e-9) delta = `${fmtSigned(diff)} vs start`;
        }
        const visNote = row.visible !== null && row.visible !== undefined ? `visible ${fmtNum(row.visible)}` : null;
        list.push({
          index: list.length,
          kind: "holdout",
          kept: false,
          milestone: true,
          badge: "Blind holdout",
          tone: "info",
          score: row.score,
          delta,
          text: row.why ?? "Holdout check",
          whyDetail: visNote,
          deltaSummary: null,
          duration: "",
          diffMeta: "",
          skeptic: null,
          time: relativeTime(row.time),
          devScore: row.devScore ?? null,
          valScore: row.valScore ?? null,
          values: row.values ?? null,
          thresholdoutTriggered: row.thresholdoutTriggered ?? null,
        });
        continue;
      }
      if (row.kind === "relock") {
        let delta: string | null = null;
        if (row.prevScore !== null && row.prevScore !== undefined && row.score !== null) {
          const diff = row.score - row.prevScore;
          if (Math.abs(diff) > 1e-9) delta = `${fmtSigned(diff)} from ${fmtNum(row.prevScore)}`;
        }
        if (row.score !== null) prevScore = row.score;
        const filesNote =
          row.files && row.files.length > 0
            ? `${row.files.join(", ")}${row.diffLines ? ` (${row.diffLines} lines)` : ""}`
            : null;
        list.push({
          index: list.length,
          kind: "relock",
          kept: false,
          milestone: true,
          badge: "Check relocked",
          tone: "warn",
          score: row.score,
          delta,
          text: row.why ?? "Locked check updated",
          whyDetail: filesNote,
          deltaSummary: null,
          duration: "",
          diffMeta: "",
          skeptic: null,
          time: relativeTime(row.time),
          devScore: row.devScore ?? null,
          valScore: row.valScore ?? null,
          values: row.values ?? null,
          thresholdoutTriggered: row.thresholdoutTriggered ?? null,
        });
        continue;
      }
      list.push({
        index: list.length,
        kind: row.kind,
        kept: false,
        milestone: true,
        badge:
          row.kind === "review"
            ? "Blocker review"
            : row.kind === "raise"
              ? "Target raised"
              : row.kind === "budget"
                ? "Budget updated"
                : row.kind,
        tone: row.kind === "review" ? "warn" : "info",
        score: row.score,
        delta: null,
        text: row.why ?? row.idea ?? "",
        whyDetail: null,
        deltaSummary: null,
        duration: "",
        diffMeta: "",
        skeptic: row.skeptic ?? null,
        time: relativeTime(row.time),
      });
    }
    return list.reverse();
  }, [climb]);

  const filtered = useMemo(() => {
    if (filter === "kept") return entries.filter((e) => e.kept);
    if (filter === "milestones") return entries.filter((e) => e.milestone);
    return entries;
  }, [entries, filter]);

  if (entries.length === 0) return null;
  const visibleEntries = showAll ? filtered : filtered.slice(0, 25);
  const truncated = filtered.length > 25 && !showAll;

  return (
    <div className="cl-section">
      <div className="cl-timeline-head">
        <span className="cl-section-label">
          What happened ({truncated ? `latest 25 of ${filtered.length}` : `${filtered.length} events`}, newest first)
        </span>
        <div className="cl-timeline-controls">
          <div className="cl-seg cl-seg-sm" role="tablist" aria-label="Filter timeline">
            {(
              [
                ["all", "All"],
                ["kept", "Kept"],
                ["milestones", "Milestones"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                className={filter === id ? "is-active" : ""}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {filtered.length > 25 ? (
            <button type="button" className="hill-action-btn" onClick={() => setShowAll((prev) => !prev)}>
              {showAll ? "Latest 25" : `All ${filtered.length}`}
            </button>
          ) : null}
        </div>
      </div>
      <ol className="cl-timeline">
        {visibleEntries.map((e) => {
          const isCancelOut = Boolean(e.deltaSummary?.startsWith("cancel-out:"));
          const isZeroChange = e.deltaSummary === "zero-case-change";
          return (
            <li key={e.index} className={`cl-event cl-event-${e.tone}`}>
              <div className="cl-event-head">
                <span className={`cl-pill cl-pill-${e.tone}`}>{e.badge}</span>
                {e.skeptic ? <span className="cl-pill cl-pill-ok">Skeptic-audited</span> : null}
                {e.simpler ? (
                  <span className="cl-pill cl-pill-ok">
                    Simpler
                    {e.complexityDelta
                      ? ` (${e.complexityDelta.lines >= 0 ? `+${e.complexityDelta.lines}` : e.complexityDelta.lines}L${
                          e.complexityDelta.regexes !== 0
                            ? `, ${e.complexityDelta.regexes >= 0 ? `+${e.complexityDelta.regexes}` : e.complexityDelta.regexes} regex`
                            : ""
                        })`
                      : ""}
                  </span>
                ) : null}
                {e.statTest ? (
                  <span
                    className={`cl-pill ${
                      e.statTest.sufficient === false
                        ? "cl-pill-muted"
                        : e.statTest.significant
                          ? "cl-pill-ok"
                          : "cl-pill-warn"
                    }`}
                  >
                    {e.statTest.method ?? "stat"}
                    {e.statTest.sufficient === false
                      ? ` insufficient (n=${e.statTest.n ?? 0})`
                      : `${typeof e.statTest.pValue === "number" ? ` p=${fmtNum(e.statTest.pValue)}` : ""}${
                          typeof e.statTest.ciLow === "number" && typeof e.statTest.ciHigh === "number"
                            ? ` [${fmtNum(e.statTest.ciLow)}, ${fmtNum(e.statTest.ciHigh)}]`
                            : ""
                        }${typeof e.statTest.n === "number" ? ` (n=${e.statTest.n})` : ""}`}
                  </span>
                ) : null}
                {e.thresholdoutTriggered ? <span className="cl-pill cl-pill-info">Thresholdout DP</span> : null}
                <span className="cl-event-score">
                  {e.score !== null ? <strong>{fmtNum(e.score)}</strong> : null}
                  {e.delta ? <span className="cl-delta"> ({e.delta})</span> : null}
                </span>
                {typeof e.devScore === "number" || typeof e.valScore === "number" ? (
                  <span className="cl-meta-chip">
                    {typeof e.devScore === "number" ? `dev ${fmtNum(e.devScore)}` : ""}
                    {typeof e.devScore === "number" && typeof e.valScore === "number" ? " / " : ""}
                    {typeof e.valScore === "number" ? `val ${fmtNum(e.valScore)}` : ""}
                  </span>
                ) : null}
                {e.earlyStopped ? (
                  <span className="cl-meta-chip">
                    Early-stopped
                    {typeof e.runsSaved === "number" && e.runsSaved > 0
                      ? ` · saved ${e.runsSaved} run${e.runsSaved === 1 ? "" : "s"}`
                      : ""}
                  </span>
                ) : null}
                {e.archiveCell ? <span className="cl-meta-chip">Archive: {e.archiveCell}</span> : null}
                {e.values && Object.keys(e.values).length > 0 ? (
                  <span className="cl-meta-chip">
                    {Object.entries(e.values)
                      .map(([k, v]) => `${k}=${fmtNum(v)}`)
                      .join(" · ")}
                  </span>
                ) : null}
                {e.duration ? <span className="cl-meta-chip">{e.duration}</span> : null}
                {e.diffMeta ? <span className="cl-meta-chip">{e.diffMeta}</span> : null}
                {e.time ? <span className="cl-muted cl-event-time">{e.time}</span> : null}
              </div>
              {e.text ? <p className="cl-event-text">{e.text}</p> : null}
              {e.whyDetail || e.deltaSummary ? (
                <div className="cl-event-diag">
                  {e.whyDetail ? (
                    <span className="cl-diag-item">
                      <strong>{e.kind === "relock" ? "Files:" : e.kind === "holdout" ? "Context:" : "Why:"}</strong>{" "}
                      {e.whyDetail}
                    </span>
                  ) : null}
                  {e.deltaSummary ? (
                    <span className={`cl-diag-item${isCancelOut || isZeroChange ? " is-warn" : ""}`}>
                      <strong>{isCancelOut ? "Cancel-out:" : isZeroChange ? "No trigger:" : "Case diff:"}</strong>{" "}
                      {isCancelOut
                        ? e.deltaSummary.replace(/^cancel-out:\s*/i, "")
                        : isZeroChange
                          ? "output metrics identical to best (edit likely did not fire on missed cases)"
                          : e.deltaSummary}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {e.skeptic ? (
                <details className="cl-skeptic-details">
                  <summary>Skeptic audit evidence</summary>
                  <p>{e.skeptic}</p>
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function buildClimbContextMarkdown(climb: ScannedClimb): string {
  const lines = [
    `Hill Climb Run: ${climb.name}`,
    `Status: ${statusOf(climb.verdict, climb).label} (${climb.verdict}) | Directory: ${climb.directory}${climb.branch ? ` | Branch: ${climb.branch}` : ""}`,
    `Score: baseline ${fmtNum(climb.baseline)} → best ${fmtNum(climb.best)}${climb.target !== null ? ` (target ${climb.targetText ?? fmtNum(climb.target)})` : ""} | ${climb.kept}/${climb.steps} edits kept`,
  ];
  if (climb.running) {
    lines.push(`Currently running: ${phaseLabel(climb.running)}${climb.running.idea ? ` — ${climb.running.idea}` : ""}`);
  }
  if (climb.raceLanes && climb.raceLanes.length > 0) {
    lines.push(
      `Parallel race lanes (${climb.raceLanes.length}): ${climb.raceLanes
        .map((l) => `${l.lane}[${l.status}${l.score !== null ? `=${fmtNum(l.score)}` : ""}]`)
        .join(", ")}`,
    );
  }
  if (climb.goal) lines.push(`Goal: ${climb.goal}`);
  if (typeof climb.holdoutGain === "number") {
    const pct = typeof climb.transferRatio === "number" ? ` (transfer ratio ${Math.round(climb.transferRatio * 100)}%)` : "";
    lines.push(`Holdout delta: ${fmtSigned(climb.holdoutGain)}${pct}`);
  }
  const h = climb.health;
  const warnings = [
    h?.overfitWarning,
    h?.lowTransferWarning,
    h?.holdoutPlateauWarning,
    h?.gapWideningWarning,
    h?.thrashWarning,
    h?.stallWarning,
    h?.holdoutCheckpointWarning,
    h?.probeWarning,
    h?.branchWarning,
    h?.notesWarning,
  ].filter(Boolean);
  if (warnings.length > 0) {
    lines.push("", "Active warnings:", ...warnings.map((w) => `- ${w}`));
  }
  if (climb.breakdown?.summaryLine) {
    lines.push("", `Latest breakdown: ${climb.breakdown.summaryLine}`);
  }
  if (climb.check.length > 0) lines.push(`Check: ${climb.check.join(" ; ")}`);
  if (climb.probe) lines.push(`Fast probe: ${climb.probe}`);
  if (climb.guards.length > 0) lines.push(`Guards: ${climb.guards.join(" ; ")}`);
  if (climb.locked.length > 0) lines.push(`Locked files: ${climb.locked.join(", ")}`);
  const recentSteps = climb.rows.filter((r) => r.kind === "step").slice(-6);
  if (recentSteps.length > 0) {
    lines.push(
      "",
      "Recent steps:",
      ...recentSteps.map((s) => {
        const why = s.result !== "kept" && s.why ? ` [${s.why}]` : "";
        const diff = s.deltaSummary ? ` (${s.deltaSummary})` : "";
        return `- [${s.result ?? "?"}] score=${fmtNum(s.score)}: ${s.idea ?? ""}${why}${diff}`;
      }),
    );
  }
  return lines.join("\n");
}

function MissionCompassHero({
  climb,
  onLoadCompass,
  onSteerClimb,
}: {
  climb: ScannedClimb;
  onLoadCompass?: (climbName: string, directory?: string) => Promise<ClimbCompassResult>;
  onSteerClimb?: (req: ClimbSteerRequest) => Promise<{ ok: boolean; message: string }>;
}) {
  const [compass, setCompass] = useState<ClimbCompassResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    setCompass(null);
    setActionMsg(null);
  }, [climb.id]);

  const refreshCompass = async () => {
    if (!onLoadCompass) return;
    setLoading(true);
    setActionMsg(null);
    try {
      const res = await onLoadCompass(climb.name, climb.directory);
      setCompass(res);
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  };

  const triggerSteer = async (action: "ablate" | "race_run") => {
    if (!onSteerClimb) return;
    setBusyAction(action);
    setActionMsg(null);
    try {
      const res = await onSteerClimb({
        climbName: climb.name,
        directory: climb.directory,
        action,
      });
      setActionMsg({ ok: res.ok, text: res.message });
    } catch (err) {
      setActionMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const st = statusOf(climb.verdict, climb);
  const cache = climb.cacheStats;
  const sliceSum = climb.sliceSummary;
  const worstSlice = compass?.worst_slice
    ? {
        slice: compass.worst_slice.slice,
        passRate: compass.worst_slice.pass_rate,
        cases: compass.worst_slice.cases,
      }
    : sliceSum?.worstSlice ?? null;
  const topStage = compass?.stage_bottlenecks?.[0]
    ? {
        stage: compass.stage_bottlenecks[0].stage,
        failedCases: compass.stage_bottlenecks[0].failed_cases,
        share: compass.stage_bottlenecks[0].share,
      }
    : sliceSum?.topStageBottleneck ?? null;
  const hasLanes = Boolean(climb.raceLanes && climb.raceLanes.length > 0);
  const headline = compass?.headline ?? plainSummary(climb);
  const phaseTag = compass ? `${compass.phase} · ${compass.action.replaceAll("_", " ")}` : st.label;

  return (
    <section className={`cl-compass cl-compass-${st.tone}`} aria-label="Mission Compass">
      <div className="cl-compass-top">
        <div className="cl-compass-badges">
          <span className="cl-section-label">Mission Compass</span>
          <span className={`cl-pill cl-pill-${st.tone}`}>{phaseTag}</span>
          {cache && (cache.hits > 0 || cache.entries > 0) ? (
            <span
              className="cl-pill cl-pill-info"
              title={`EvalCache: ${cache.entries} entries, ${cache.hits} hits / ${cache.misses} misses`}
            >
              Cache {cache.hits} hit{cache.hits === 1 ? "" : "s"}
              {cache.secondsSaved > 0.05 ? ` · ${cache.secondsSaved.toFixed(1)}s saved` : ""}
            </span>
          ) : null}
          {worstSlice ? (
            <span
              className={`cl-pill ${worstSlice.passRate < 0.7 ? "cl-pill-warn" : "cl-pill-muted"}`}
              title={`Group-DRO worst slice (${worstSlice.cases} cases)`}
            >
              Worst slice: {worstSlice.slice} ({Math.round(worstSlice.passRate * 100)}%)
            </span>
          ) : null}
          {topStage ? (
            <span className="cl-pill cl-pill-warn" title="Stage where most failures originate">
              Bottleneck: {topStage.stage} ({Math.round(topStage.share * 100)}%)
            </span>
          ) : null}
        </div>
        <div className="cl-compass-actions">
          {onLoadCompass ? (
            <button
              type="button"
              className="hill-action-btn"
              disabled={loading || busyAction !== null}
              onClick={() => void refreshCompass()}
            >
              {loading ? "Loading…" : compass ? "Refresh Compass" : "Load Next Action"}
            </button>
          ) : null}
          {onSteerClimb ? (
            <button
              type="button"
              className="hill-action-btn"
              disabled={busyAction !== null}
              title="Counterfactually revert each changed file in an isolated worktree to detect zero-gain bloat"
              onClick={() => void triggerSteer("ablate")}
            >
              {busyAction === "ablate" ? "Ablating…" : "Ablate Bloat"}
            </button>
          ) : null}
          {onSteerClimb && hasLanes ? (
            <button
              type="button"
              className="hc-btn hc-btn-primary"
              disabled={busyAction !== null}
              title="Run all pending race lanes concurrently and auto-graft complementary winners"
              onClick={() => void triggerSteer("race_run")}
            >
              {busyAction === "race_run" ? "Racing…" : "Run Parallel Race"}
            </button>
          ) : null}
        </div>
      </div>

      <p className="cl-compass-headline">{headline}</p>
      {climb.goal ? (
        <p className="cl-goal">
          <strong>Goal:</strong> {climb.goal}
        </p>
      ) : null}

      {compass?.next_command ? (
        <div className="cl-compass-cmd">
          <code>{compass.next_command}</code>
          <button
            type="button"
            className="hill-action-btn"
            onClick={() => {
              if (typeof navigator !== "undefined" && navigator.clipboard) {
                void navigator.clipboard.writeText(compass.next_command);
                setCopiedCmd(true);
                setTimeout(() => setCopiedCmd(false), 1500);
              }
            }}
          >
            {copiedCmd ? "Copied ✓" : "Copy"}
          </button>
        </div>
      ) : null}

      {compass && compass.dead_ends.length > 0 ? (
        <p className="cl-small cl-muted" style={{ margin: 0 }}>
          <strong>Dead ends to skip:</strong> {compass.dead_ends.slice(0, 3).join(" · ")}
        </p>
      ) : null}

      {actionMsg ? (
        <p
          className={`cl-small ${actionMsg.ok ? "cl-split-delta-ok" : "cl-split-delta-warn"}`}
          role="status"
          style={{ margin: 0 }}
        >
          {actionMsg.text}
        </p>
      ) : null}
    </section>
  );
}

export function RepoClimbsView({
  payload,
  loading,
  onRefresh,
  onUpgradeEngine,
  onToggleAutoTrack,
  onTrackClimb,
  onOpenOutcome,
  attachedContextId,
  onAttachContext,
  onOpenFile,
  onSteerClimb,
  onDiscover,
  onForge,
  onLoadCompass,
  initialSelectedClimbId,
  openForgeNonce,
}: {
  payload: RepoClimbsPayload | null;
  loading: boolean;
  onRefresh: () => void;
  onUpgradeEngine?: () => Promise<void> | void;
  onToggleAutoTrack?: (enabled: boolean) => Promise<void> | void;
  onTrackClimb?: (climbId: string) => Promise<void> | void;
  onOpenOutcome?: (outcomeKey: string) => void;
  attachedContextId?: string | null;
  onAttachContext?: (id: string, label: string, markdown: string) => Promise<void>;
  onOpenFile?: (filePath: string, baseDir?: string | null) => Promise<void>;
  onSteerClimb?: (req: ClimbSteerRequest) => Promise<{ ok: boolean; message: string }>;
  onDiscover?: () => Promise<RepoDiscoveryResult>;
  onForge?: (opts: {
    name: string;
    kind: "auto" | "code" | "perf" | "agent" | "prompt" | "rag" | "api" | "ui";
    goal?: string;
    dataset?: string;
    candidate?: string;
    apply?: boolean;
  }) => Promise<ForgeClimbResult>;
  onLoadCompass?: (climbName: string, directory?: string) => Promise<ClimbCompassResult>;
  initialSelectedClimbId?: string | null;
  openForgeNonce?: number;
}) {
  const [scope, setScope] = useState<"current" | "all">("current");
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedClimbId ?? null);
  const [logSourceByClimb, setLogSourceByClimb] = useState<Record<string, string>>({});
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [upgradingEngine, setUpgradingEngine] = useState(false);
  const [forgeOpen, setForgeOpen] = useState(false);
  const [chartMode, setChartMode] = useState<"trajectory" | "attempts">("trajectory");

  useEffect(() => {
    if (initialSelectedClimbId) setSelectedId(initialSelectedClimbId);
  }, [initialSelectedClimbId]);

  useEffect(() => {
    if (openForgeNonce && openForgeNonce > 0) setForgeOpen(true);
  }, [openForgeNonce]);

  if (loading && !payload) {
    return <p className="cl-loading" role="status">Checking repository for active climbs…</p>;
  }

  if (!payload || !payload.projectDirectory) {
    return (
      <section className="cl-root">
        <div className="cl-empty">
          <h3>No repository linked</h3>
          <p>
            Choose <strong>+ Link repository…</strong> from the project menu above to connect a local git repository.
            Active and completed climbs will appear here automatically.
          </p>
        </div>
      </section>
    );
  }

  const currentClimbs = payload.climbs.filter((c) => c.origin !== "archived" || c.isLive);
  const archivedClimbs = payload.climbs.filter((c) => c.origin === "archived" && !c.isLive);
  const effectiveScope = scope === "current" && currentClimbs.length === 0 && archivedClimbs.length > 0 ? "all" : scope;
  const visible = effectiveScope === "current" ? currentClimbs : payload.climbs;
  const chosen = visible.find((c) => c.id === selectedId) ?? visible[0] ?? null;
  const hasLiveActivity = payload.climbs.some(
    (c) => Boolean(c.running) || Boolean(c.raceLanes?.some((l) => l.status === "running")),
  );
  const chosenLogSource = chosen ? logSourceByClimb[chosen.id] ?? "" : "";
  const setChosenLogSource = (src: string) => {
    if (!chosen) return;
    setLogSourceByClimb((prev) => ({ ...prev, [chosen.id]: src }));
  };

  return (
    <section className="cl-root">
      <div className="cl-topbar">
        <div className="cl-seg" role="tablist" aria-label="Climb filter">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveScope === "current"}
            className={effectiveScope === "current" ? "is-active" : ""}
            onClick={() => setScope("current")}
          >
            Current ({currentClimbs.length})
          </button>
          {archivedClimbs.length > 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveScope === "all"}
              className={effectiveScope === "all" ? "is-active" : ""}
              onClick={() => setScope("all")}
            >
              All history ({payload.climbs.length})
            </button>
          ) : null}
        </div>
        <div className="cl-topbar-right">
          {onToggleAutoTrack ? (
            <button
              type="button"
              className={`cl-auto-toggle${payload.autoTrackClimbs !== false ? " is-on" : ""}`}
              disabled={togglingAuto}
              title="Automatically track current climbs as Outcomes in the Goals tab"
              onClick={async () => {
                setTogglingAuto(true);
                try {
                  await onToggleAutoTrack(payload.autoTrackClimbs === false);
                } finally {
                  setTogglingAuto(false);
                }
              }}
            >
              <i className="cl-auto-dot" />
              Auto-track Outcomes: {payload.autoTrackClimbs !== false ? "On" : "Off"}
            </button>
          ) : null}
          {hasLiveActivity ? (
            <span className="cl-pill cl-pill-live">
              <i className="cl-pulse" />
              Live · updates every 2s
            </span>
          ) : (
            <span className="cl-muted">Updates every 10s</span>
          )}
          {onDiscover && onForge ? (
            <button
              type="button"
              className="hc-btn hc-btn-primary"
              aria-expanded={forgeOpen}
              onClick={() => setForgeOpen((open) => !open)}
            >
              {forgeOpen ? "Hide Mission Forge" : "+ New climb"}
            </button>
          ) : null}
          <button type="button" className="hill-action-btn" onClick={onRefresh} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {forgeOpen && onDiscover && onForge ? (
        <MissionForge
          onDiscover={onDiscover}
          onForge={async (opts) => {
            const res = await onForge(opts);
            if (opts.apply) onRefresh();
            return res;
          }}
          onClose={() => setForgeOpen(false)}
        />
      ) : null}

      {payload.engineDrift === "diverged" || (payload.engineDrift === "missing" && payload.climbs.length > 0) ? (
        <div className="cl-engine-banner">
          <span>
            {payload.engineDrift === "diverged"
              ? "Local .hill-climb/engine/climb.py differs from the bundled Hill Climb plugin engine (upgrade to get live running heartbeats, plateau/thrash diagnostics, holdout checkpoints, and audit checks)."
              : "Hill Climb engine is not installed in this repository yet."}
          </span>
          {onUpgradeEngine ? (
            <button
              type="button"
              className="hc-btn hc-btn-primary"
              disabled={upgradingEngine}
              onClick={async () => {
                setUpgradingEngine(true);
                try {
                  await onUpgradeEngine();
                } finally {
                  setUpgradingEngine(false);
                }
              }}
            >
              {upgradingEngine
                ? payload.engineDrift === "missing"
                  ? "Installing…"
                  : "Upgrading…"
                : payload.engineDrift === "missing"
                  ? "Install engine"
                  : "Upgrade engine"}
            </button>
          ) : null}
        </div>
      ) : null}

      {visible.length === 0 ? (
        onDiscover && onForge && !forgeOpen ? (
          <MissionForge
            onDiscover={onDiscover}
            onForge={async (opts) => {
              const res = await onForge(opts);
              if (opts.apply) onRefresh();
              return res;
            }}
          />
        ) : (
          <div className="cl-empty">
            <h3>No climbs running yet</h3>
            <p>
              When an agent runs <code>climb.py</code> in this project or a swarm worktree, its live score trajectory and
              every edit it tries will show up here.
            </p>
          </div>
        )
      ) : (
        <>
          {visible.length > 1 ? (
            <label className="cl-compact-picker">
              <span className="cl-muted cl-small">Climb</span>
              <select
                value={chosen?.id ?? ""}
                onChange={(e) => setSelectedId(e.target.value)}
                aria-label="Select climb"
              >
                {visible.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} — {statusOf(c.verdict, c).label}
                    {c.status === "active" ? ` (${fmtNum(c.baseline)} → ${fmtNum(c.best)})` : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="cl-grid">
            <div className="cl-list" role="listbox" aria-label="Climbs">
              {visible.map((climb) => {
                const st = statusOf(climb.verdict, climb);
                const pct = progressPct(climb);
                const isSelected = chosen?.id === climb.id;
                return (
                  <button
                    key={climb.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`cl-item${isSelected ? " is-selected" : ""}`}
                    onClick={() => setSelectedId(climb.id)}
                  >
                    <div className="cl-item-top">
                      <span className="cl-item-name">{climb.name}</span>
                      <span className={`cl-pill cl-pill-${st.tone}`}>
                        {st.tone === "prep" || st.tone === "live" ? <i className="cl-pulse" /> : null}
                        {st.label}
                      </span>
                    </div>

                    <div className="cl-item-meta">
                      <span>
                        {climb.origin === "antigravity"
                          ? `Swarm · ${climb.workerLabel}`
                          : climb.origin === "archived"
                            ? `${climb.workerLabel} (archived)`
                            : climb.workerLabel}
                      </span>
                      {climb.updatedAt ? <span>{relativeTime(climb.updatedAt)}</span> : null}
                    </div>

                    {climb.status === "active" ? (
                      <>
                        <div className="cl-item-score">
                          <span className="cl-score-nums">
                            <strong>{fmtNum(climb.baseline)}</strong>
                            <span className="cl-arrow">→</span>
                            <strong>{fmtNum(climb.best)}</strong>
                          </span>
                          {climb.target !== null ? (
                            <span className="cl-muted">target {climb.targetText ?? fmtNum(climb.target)}</span>
                          ) : null}
                          <span className="cl-muted">
                            {climb.kept}/{climb.steps} kept
                          </span>
                        </div>
                        {pct !== null ? (
                          <div className="cl-bar" aria-hidden="true">
                            <span className={`cl-bar-fill cl-bar-${st.tone}`} style={{ width: `${pct}%` }} />
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="cl-muted cl-small">
                        Staging benchmark ({climb.preparedFiles} {climb.preparedFiles === 1 ? "file" : "files"}) —
                        waiting for baseline
                      </div>
                    )}
                  </button>
                );
              })}
            </div>

            {chosen ? (
              <article className="cl-detail">
                <header className="cl-detail-head">
                  <div>
                    <div className="cl-detail-title-row">
                      <h2>{chosen.name}</h2>
                      <span className={`cl-pill cl-pill-${statusOf(chosen.verdict, chosen).tone}`}>
                        {chosen.running || chosen.raceLanes?.some((l) => l.status === "running") ? (
                          <i className="cl-pulse" />
                        ) : null}
                        {statusOf(chosen.verdict, chosen).label}
                      </span>
                    </div>
                    <p className="cl-muted cl-small">
                      {chosen.origin === "antigravity"
                        ? `Antigravity swarm worker (${chosen.workerLabel})`
                        : chosen.origin === "archived"
                          ? `Archived worktree (${chosen.workerLabel})`
                          : "Local checkout"}
                      {chosen.branch ? ` · branch ${chosen.branch}` : ""}
                      {chosen.avgCheckSeconds ? ` · ~${fmtDuration(chosen.avgCheckSeconds)}/check` : ""}
                      {chosen.updatedAt ? ` · updated ${relativeTime(chosen.updatedAt)}` : ""}
                    </p>
                  </div>
                  <div className="cl-detail-actions">
                    {onAttachContext ? (
                      <button
                        type="button"
                        className={`hill-action-btn hc-attach-btn${attachedContextId === `climb:${chosen.id}` ? " is-attached" : ""}`}
                        aria-pressed={attachedContextId === `climb:${chosen.id}`}
                        title="Attach this climb's diagnostics, warnings, and steps as context for your next chat message"
                        onClick={() => void onAttachContext(`climb:${chosen.id}`, `climb "${chosen.name}"`, buildClimbContextMarkdown(chosen))}
                      >
                        {attachedContextId === `climb:${chosen.id}` ? "Attached ✓" : "Attach to chat"}
                      </button>
                    ) : null}
                    {chosen.outcomeKey ? (
                      <button
                        type="button"
                        className="cl-outcome-link"
                        onClick={() => onOpenOutcome?.(chosen.outcomeKey!)}
                      >
                        Outcome: {chosen.outcomeKey} ↗
                      </button>
                    ) : onTrackClimb ? (
                      <button
                        type="button"
                        className="hill-action-btn"
                        disabled={trackingId === chosen.id}
                        onClick={async () => {
                          setTrackingId(chosen.id);
                          try {
                            await onTrackClimb(chosen.id);
                          } finally {
                            setTrackingId(null);
                          }
                        }}
                      >
                        {trackingId === chosen.id ? "Tracking…" : "+ Track as Outcome"}
                      </button>
                    ) : null}
                  </div>
                </header>

                {chosen.running ? (
                  <RunningBanner running={chosen.running} avgSeconds={chosen.avgCheckSeconds} />
                ) : null}

                {chosen.status === "active" ? (
                  <MissionCompassHero
                    climb={chosen}
                    onLoadCompass={onLoadCompass}
                    onSteerClimb={onSteerClimb}
                  />
                ) : (
                  <div className={`cl-summary cl-summary-${statusOf(chosen.verdict, chosen).tone}`}>
                    <p>{plainSummary(chosen)}</p>
                    {chosen.goal ? <p className="cl-goal"><strong>Goal:</strong> {chosen.goal}</p> : null}
                  </div>
                )}

                {chosen.status === "active" ? <PlainEnglishSummary climb={chosen} /> : null}

                {chosen.status === "active" ? <SplitTelemetryStrip climb={chosen} /> : null}

                {chosen.status === "active" ? (
                  <ParallelRaceTrack
                    key={chosen.id}
                    climb={chosen}
                    selectedSource={chosenLogSource}
                    onSelectSource={setChosenLogSource}
                    onSteerClimb={onSteerClimb}
                  />
                ) : null}

                <LiveActivityTail
                  climb={chosen}
                  selectedSource={chosenLogSource}
                  onSelectSource={setChosenLogSource}
                />

                {chosen.status === "prepared" ? (
                  <div className="cl-section">
                    <div className="cl-section-label">Staged files so far ({chosen.preparedFiles})</div>
                    {chosen.preparedSampleFiles.length > 0 ? (
                      <ul className="cl-file-list">
                        {chosen.preparedSampleFiles.map((f) => (
                          <li key={f}>
                            {onOpenFile ? (
                              <button
                                type="button"
                                className="hc-link hc-file-link"
                                onClick={() => void onOpenFile(`.hill-climb/${chosen.name}/${f}`, chosen.directory)}
                              >
                                <code>.hill-climb/{chosen.name}/{f}</code> ↗
                              </button>
                            ) : (
                              <code>.hill-climb/{chosen.name}/{f}</code>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="cl-muted cl-small">Directory created; waiting for benchmark scripts and data.</p>
                    )}
                  </div>
                ) : (
                  <>
                    <details className="cl-tech-details">
                      <summary className="cl-tech-summary">
                        Technical details · Health, Verification, Frontier &amp; Archive
                      </summary>
                      <div className="cl-tech-body">
                        <HealthStrip climb={chosen} />
                        <SotaInsightsPanel key={chosen.id} climb={chosen} onSteerClimb={onSteerClimb} />
                      </div>
                    </details>

                    <div className="cl-stats">
                      <div className="cl-stat">
                        <span className="cl-stat-label">Started at</span>
                        <strong className="cl-stat-val">{fmtNum(chosen.baseline)}</strong>
                      </div>
                      <div className="cl-stat">
                        <span className="cl-stat-label">
                          {chosen.selectOn && chosen.selectOn !== "dev" ? `Best (${chosen.selectOn})` : "Best so far"}
                        </span>
                        <strong className="cl-stat-val cl-stat-ok">{fmtNum(chosen.best)}</strong>
                        {chosen.baseline !== null && chosen.best !== null && chosen.best !== chosen.baseline ? (
                          <span className="cl-stat-sub">
                            {fmtSigned(chosen.best - chosen.baseline)}
                            {typeof chosen.devBest === "number" && typeof chosen.valBest === "number"
                              ? ` · dev ${fmtNum(chosen.devBest)} / val ${fmtNum(chosen.valBest)}`
                              : ""}
                          </span>
                        ) : typeof chosen.devBest === "number" && typeof chosen.valBest === "number" ? (
                          <span className="cl-stat-sub">
                            dev {fmtNum(chosen.devBest)} / val {fmtNum(chosen.valBest)}
                          </span>
                        ) : null}
                      </div>
                      <div className="cl-stat">
                        <span className="cl-stat-label">Target</span>
                        <strong className="cl-stat-val">{chosen.targetText ?? fmtNum(chosen.target)}</strong>
                      </div>
                      <div className="cl-stat">
                        <span className="cl-stat-label">Edits kept</span>
                        <strong className="cl-stat-val">
                          {chosen.kept} <span className="cl-muted">/ {chosen.steps}</span>
                        </strong>
                        {chosen.sinceGain > 0 ? (
                          <span className="cl-stat-sub">{chosen.sinceGain} since gain</span>
                        ) : null}
                      </div>
                      {(() => {
                        const holdouts = chosen.rows.filter(
                          (r) => r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score),
                        );
                        if (holdouts.length === 0) return null;
                        const latest = holdouts[holdouts.length - 1]!.score!;
                        const first = holdouts[0]!.score!;
                        return (
                          <div className="cl-stat">
                            <span className="cl-stat-label">
                              Holdout{typeof chosen.holdoutTarget === "number" ? ` (bar ${fmtNum(chosen.holdoutTarget)})` : ""}
                            </span>
                            <strong
                              className={`cl-stat-val${
                                chosen.health?.overfitWarning
                                  ? " cl-stat-bad"
                                  : chosen.holdoutTargetMet === false ||
                                      chosen.health?.lowTransferWarning ||
                                      (typeof chosen.transferRatio === "number" && chosen.transferRatio < 0.5)
                                    ? " cl-stat-warn"
                                    : typeof chosen.holdoutGain === "number" && chosen.holdoutGain > 1e-9
                                      ? " cl-stat-ok"
                                      : ""
                              }`}
                            >
                              {fmtNum(latest)}
                            </strong>
                            {holdouts.length > 1 ? (
                              <span className="cl-stat-sub">
                                {fmtSigned(latest - first)} from {fmtNum(first)}
                              </span>
                            ) : null}
                          </div>
                        );
                      })()}
                    </div>

                    <div className="cl-chart-switch-row">
                      <div className="cl-seg cl-seg-sm" role="tablist" aria-label="Chart view">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={chartMode === "trajectory"}
                          className={chartMode === "trajectory" ? "is-active" : ""}
                          onClick={() => setChartMode("trajectory")}
                        >
                          3-Split Trajectory
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={chartMode === "attempts"}
                          className={chartMode === "attempts" ? "is-active" : ""}
                          onClick={() => setChartMode("attempts")}
                        >
                          All Attempts &amp; Relocks
                        </button>
                      </div>
                    </div>
                    {chartMode === "trajectory" ? (
                      <TrajectoryChart
                        rows={chosen.rows}
                        baseline={chosen.baseline}
                        target={chosen.target}
                        holdoutTarget={chosen.holdoutTarget}
                        direction={chosen.direction}
                      />
                    ) : (
                      <ScoreChart climb={chosen} />
                    )}
                    <BreakdownCard climb={chosen} onOpenFile={onOpenFile} />
                    <StepTimeline key={chosen.id} climb={chosen} />

                    {chosen.notes ? (
                      <details className="cl-disclosure">
                        <summary className="cl-disclosure-row">
                          <span>
                            Agent notes (notes.md)
                            {chosen.health?.notesWarning ? (
                              <span className="cl-pill cl-pill-warn" style={{ marginLeft: 8 }}>
                                Stale ({chosen.notesStaleSteps} steps)
                              </span>
                            ) : null}
                          </span>
                          {onOpenFile ? (
                            <button
                              type="button"
                              className="hc-link hc-file-link"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                void onOpenFile(`.hill-climb/${chosen.name}/notes.md`, chosen.directory);
                              }}
                            >
                              Open file ↗
                            </button>
                          ) : null}
                        </summary>
                        <pre className="cl-pre">{chosen.notes}</pre>
                      </details>
                    ) : null}

                    <details className="cl-disclosure">
                      <summary className="cl-disclosure-row">
                        <span>How it scores &amp; guardrails</span>
                        {onOpenFile ? (
                          <button
                            type="button"
                            className="hc-link hc-file-link"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              void onOpenFile(`.hill-climb/${chosen.name}/card.json`, chosen.directory);
                            }}
                          >
                            Open card.json ↗
                          </button>
                        ) : null}
                      </summary>
                      <dl className="cl-kv">
                        <dt>Scoring check</dt>
                        <dd><code>{chosen.check.join(" ; ") || "—"}</code></dd>
                        {chosen.val ? (
                          <>
                            <dt>Validation split</dt>
                            <dd>
                              <code>{chosen.val}</code>
                              <span className="cl-muted"> (select_on: {chosen.selectOn ?? "dev"})</span>
                            </dd>
                          </>
                        ) : null}
                        {chosen.probe ? (
                          <>
                            <dt>Fast probe</dt>
                            <dd><code>{chosen.probe}</code></dd>
                          </>
                        ) : null}
                        <dt>Direction</dt>
                        <dd>{chosen.direction === "min" ? "Lower is better" : "Higher is better"} ({chosen.scoreMode ?? "failure-count"})</dd>
                        {chosen.objectives && chosen.objectives.length > 0 ? (
                          <>
                            <dt>Pareto objectives</dt>
                            <dd>
                              <code>{chosen.objectives.map((o) => `${o.name}:${o.direction}`).join(", ")}</code>
                            </dd>
                          </>
                        ) : null}
                        {chosen.statTest ? (
                          <>
                            <dt>Statistical test</dt>
                            <dd>
                              <code>{chosen.statTest}</code>
                              {typeof chosen.alpha === "number" ? <span className="cl-muted"> (alpha {chosen.alpha})</span> : null}
                            </dd>
                          </>
                        ) : null}
                        {chosen.preferSimpler || chosen.raceEarlyStop || chosen.autoMinGain ? (
                          <>
                            <dt>Selection policies</dt>
                            <dd>
                              {[
                                chosen.preferSimpler ? "prefer-simpler (parsimony)" : null,
                                chosen.raceEarlyStop ? "race early-stop" : null,
                                chosen.autoMinGain ? "auto min-gain" : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </dd>
                          </>
                        ) : null}
                        {chosen.vaultStatus ? (
                          <>
                            <dt>Holdout vault</dt>
                            <dd>
                              {chosen.vaultStatus.enabled ? "Isolated vault" : "Local holdout"}
                              {chosen.vaultStatus.budget !== null
                                ? ` · budget ${chosen.vaultStatus.remaining ?? chosen.vaultStatus.budget}/${chosen.vaultStatus.budget}`
                                : ""}
                              {chosen.vaultStatus.thresholdout ? " · Thresholdout DP" : ""}
                            </dd>
                          </>
                        ) : null}
                        <dt>Regression guards</dt>
                        <dd><code>{chosen.guards.join(" ; ") || "none"}</code></dd>
                        <dt>Holdout check</dt>
                        <dd>
                          <code>{chosen.holdout ?? "none"}</code>
                          {typeof chosen.holdoutTarget === "number" ? (
                            <span className="cl-muted"> (bar {fmtNum(chosen.holdoutTarget)})</span>
                          ) : null}
                          {chosen.holdoutEvery ? (
                            <span className="cl-muted"> (auto every {chosen.holdoutEvery} kept steps)</span>
                          ) : null}
                        </dd>
                        <dt>Locked files</dt>
                        <dd>
                          {chosen.locked.length === 0 ? (
                            <code>none</code>
                          ) : onOpenFile ? (
                            <span className="hc-inline-group">
                              {chosen.locked.map((file) => (
                                <button
                                  key={file}
                                  type="button"
                                  className="hc-chip hc-file-chip"
                                  onClick={() => void onOpenFile(file, chosen.directory)}
                                >
                                  <code>{file}</code> ↗
                                </button>
                              ))}
                            </span>
                          ) : (
                            <code>{chosen.locked.join(", ")}</code>
                          )}
                        </dd>
                        <dt>Worktree path</dt>
                        <dd><code>{chosen.directory}</code></dd>
                      </dl>
                    </details>
                  </>
                )}
              </article>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
