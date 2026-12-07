import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { HillClimbError } from "./errors.js";
import {
  bundledCiFiles,
  bundledEngineFiles,
  bundledKitFiles,
  climbCommand,
  engineDir,
  engineFile,
  ENGINE_FILES,
  excludePath,
  hasIgnoreRule,
  joinPath,
  readEngineSource,
  resolvePath,
  stateDir,
  withIgnoreRule,
  type EngineFile,
} from "./engine.js";
import {
  formatRig,
  formatSummary,
  listClimbs,
  number,
  parseBestBreakdown,
  parseCard,
  parseLog,
  redactSecrets,
  summarize,
  verdictLine,
  type ClimbBreakdown,
  type ClimbCard,
  type ClimbFiles,
  type ClimbSummary,
  type LogRow,
} from "./state.js";

export { redactSecrets } from "./state.js";

export const ENGINE_COMMANDS = [
  'init <name> --goal "..." --check "<command>" --direction min|max [--objectives "acc:max,ms:min"] [--val "<blind-val-cmd>" --select-on dev|val|min] [--holdout-target <bar>] [--holdout-vault <dir> --holdout-budget N] [--thresholdout] [--stat-test bootstrap|permutation|mcnemar|wilcoxon] [--race-early-stop] [--prefer-simpler] [--probe "<fast-cmd>"] [--holdout-every N] --lock <check files>',
  'try "<idea>"  [--fix] [--accept-drop] [--probe "<fast-cmd>"] [--guards-first]',
  "status [name]",
  'relock [name] --why "..."',
  'holdout --why "..."',
  "check-noise [name] [--runs 3]",
  "audit [name] [--strict] [--json]",
  'raise <bar> --why "..."',
  'review "<what you found>"',
  'budget [name] [--hours N] [--steps N] [--probe "..."] [--holdout-every N] [--holdout-target <bar>] [--holdout-budget N] [--race-clone ...] [--off]',
  'race start <lane...> [--clone ...] [--exclude "*holdout*"] [--seed-patch ...]',
  'race check <lane> "<idea>"',
  "race run [lane...] [--all] [--parallel 4] [--asha] [--auto-graft] [--json]",
  'race graft <lane-a> <lane-b> [--json]',
  'race status [name] [--json]',
  'race promote <lane>',
  'race clean [lane...] [--all]',
  "archive list|checkout [cell] [--name <climb>]",
  "pareto list|select [step] [--name <climb>]",
  "telemetry [name] [--json]",
  'attest [name] [--out hillclimb-attestation.json] [--json]',
  'preflight-adversarial --check "<cmd>" --baseline <num> [--direction max|min] [--json]',
  'check-invariance --cases <file.json> --cmd "<cmd>" [--max-drop 0.1] [--json]',
  'stress-test --cases <file.json> --cmd "<cmd>" [--max-drop 0.1] [--json]',
  "discover [--dir <repo>] [--json]",
  'forge <name> [--kind auto|code|perf|agent|prompt|rag|api|ui] [--dataset <file>] [--apply] [--json]',
  "next [name] [--json]",
  "ablate [name] [--apply] [--json]",
  "cache [status|clear] [--name <climb>] [--json]",
  "drop [name]",
  "list",
  "save [name]",
  "kits [words]",
  "reuse <name or repo/name>",
] as const;

interface MaybeFile {
  text: string | null;
  error: string | null;
}

function readLocalFile(path: string): MaybeFile {
  try {
    return { text: readFileSync(path, "utf8"), error: null };
  } catch (error) {
    return { text: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function writeLocalFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

export function resolveRepoDirectory(directory?: string): string {
  const target = directory && directory.trim() !== "" ? resolve(directory.trim()) : process.cwd();
  if (!existsSync(target)) {
    throw new HillClimbError(`Directory does not exist: ${target}`, {
      code: "missing_directory",
      hint: "Pass an existing absolute git repository path.",
    });
  }
  return target;
}

const IGNORED_STATE_DIRS = new Set(["engine", "bridge", "regressions", "ci", "node_modules", "venv", "tmp", "cache"]);
const CACHE_ONLY_EXTS = /\.(?:pyc|pyo|pyd|class|o|so|dylib|swp|swo)$/i;

function isIgnoredStateDir(name: string): boolean {
  if (!name || name.startsWith(".") || name.startsWith("__")) return true;
  return IGNORED_STATE_DIRS.has(name.toLowerCase());
}

function hasRealClimbContent(dir: string): boolean {
  try {
    const stack = [dir];
    let checked = 0;
    while (stack.length > 0 && checked < 64) {
      const current = stack.pop()!;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.name === "node_modules") continue;
        checked += 1;
        if (entry.isDirectory()) {
          stack.push(join(current, entry.name));
        } else if (entry.isFile() && !CACHE_ONLY_EXTS.test(entry.name)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function discoverClimbs(repoPath: string): { climbs: string[]; prepared: string[] } {
  const base = stateDir(repoPath);
  if (!existsSync(base)) return { climbs: [], prepared: [] };
  const entries = readdirSync(base, { withFileTypes: true });
  const climbs: string[] = [];
  const prepared: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || isIgnoredStateDir(entry.name)) continue;
    const card = readCardFile(repoPath, entry.name);
    if (entry.name === "kits" && card.text === null) continue;
    if (card.text !== null) {
      climbs.push(entry.name);
    } else if (hasRealClimbContent(join(base, entry.name))) {
      prepared.push(entry.name);
    }
  }
  return { climbs: climbs.sort(), prepared: prepared.sort() };
}

export function preparedNote(prepared: string[]): string {
  if (prepared.length === 0) return "";
  const list = prepared.join(", ");
  return `\n\nNot a climb yet: ${list} — check files without a card.json, so init never completed there. Start it with: ${
    prepared.length === 1 ? `init ${list}` : "init <name>"
  }`;
}

export function readCardFile(repoPath: string, name: string): MaybeFile {
  return readLocalFile(joinPath(stateDir(repoPath), name, "card.json"));
}

export function readRows(repoPath: string, name: string): LogRow[] {
  const base = joinPath(stateDir(repoPath), name);
  const log = readLocalFile(joinPath(base, "log.jsonl"));
  return log.text === null ? [] : parseLog(log.text);
}

export function readClimb(repoPath: string, wanted?: string): { card: ClimbCard; name: string } {
  const found = discoverClimbs(repoPath);
  if (wanted !== undefined && wanted !== "") {
    const file = found.climbs.includes(wanted) ? readCardFile(repoPath, wanted) : { text: null, error: null };
    if (file.text === null) {
      const why = found.prepared.includes(wanted)
        ? `${wanted} has check files but no card.json, so init never completed there. Start it with: ${climbCommand(repoPath)} init ${wanted}`
        : undefined;
      throw new HillClimbError(`no climb named ${JSON.stringify(wanted)} in ${stateDir(repoPath)}`, {
        code: "climb_not_found",
        hint:
          why ??
          (found.climbs.length > 0
            ? `Climbs here: ${found.climbs.join(", ")}.`
            : `Start one with: ${climbCommand(repoPath)} init <name> …`),
      });
    }
    return { card: parseCard(file.text), name: wanted };
  }
  const names = found.climbs;
  if (names.length === 0) {
    throw new HillClimbError(`no climb in ${stateDir(repoPath)}`, {
      code: "no_climb",
      hint: `Nothing is initialized here. Start one with: ${climbCommand(repoPath)} init <name> --goal "…" --check "…" --direction min|max --lock <check files>${preparedNote(found.prepared)}`,
    });
  }
  if (names.length > 1) {
    const branch = readWorktreeBranch(repoPath);
    if (branch) {
      if (branch.startsWith("climb/")) {
        const fromBranch = branch.slice("climb/".length);
        if (names.includes(fromBranch)) {
          const file = readCardFile(repoPath, fromBranch);
          if (file.text !== null) return { card: parseCard(file.text), name: fromBranch };
        }
      }
      const matching: Array<{ card: ClimbCard; name: string }> = [];
      for (const candidate of names) {
        const file = readCardFile(repoPath, candidate);
        if (file.text === null) continue;
        try {
          const card = parseCard(file.text);
          if (card.branch === branch) matching.push({ card, name: candidate });
        } catch {
          // ignore malformed card while probing branch match
        }
      }
      if (matching.length === 1) {
        return matching[0]!;
      }
    }
    throw new HillClimbError("name the climb: this repository has more than one", {
      code: "ambiguous_climb",
      hint: `Climbs here: ${names.join(", ")}.`,
    });
  }
  const only = names[0] as string;
  const file = readCardFile(repoPath, only);
  if (file.text === null) {
    throw new HillClimbError(`climb directory ${only} has no readable card.json`, {
      code: "climb_corrupt",
      hint: file.error ?? undefined,
    });
  }
  return { card: parseCard(file.text), name: only };
}

export function readState(repoPath: string, wanted?: string): ClimbFiles & { name: string } {
  const { card, name } = readClimb(repoPath, wanted);
  const base = joinPath(stateDir(repoPath), name);
  const notesPath = joinPath(base, "notes.md");
  const notes = readLocalFile(notesPath);
  const pending = readLocalFile(joinPath(base, "pending-tree"));
  return {
    name,
    card,
    rows: readRows(repoPath, name),
    notes: notes.text,
    notesMtimeMs: notes.text === null ? null : statMtimeMs(notesPath),
    pendingTree: pending.text !== null,
  };
}

export function installEngine(repoPath: string): {
  engine: string;
  command: string;
  wrote: string[];
  exclude: string | null;
  warning: string | null;
} {
  const wrote: string[] = [];
  const target = engineDir(repoPath);
  let exclude: string | null = null;
  let warning: string | null = null;

  const head = readLocalFile(joinPath(repoPath, ".git", "HEAD"));
  const layout =
    head.text !== null
      ? excludePath(repoPath, { dotGitIsDirectory: true })
      : (() => {
          const pointer = readLocalFile(joinPath(repoPath, ".git"));
          if (pointer.text === null) {
            throw new HillClimbError(`${repoPath} is not a git repository`, {
              code: "not_a_repository",
              hint: "Hill Climb commits every kept step, so the target must be a git checkout.",
            });
          }
          const gitdir = /^gitdir:\s*(.+)$/m.exec(pointer.text);
          const common =
            gitdir === null
              ? { text: null }
              : readLocalFile(joinPath(resolvePath(repoPath, gitdir[1]?.trim() ?? ""), "commondir"));
          return excludePath(repoPath, {
            dotGitIsDirectory: false,
            dotGitText: pointer.text,
            commonDirText: common.text,
          });
        })();

  exclude = layout.excludePath;
  const existing = readLocalFile(layout.excludePath);
  if (!hasIgnoreRule(existing.text)) {
    try {
      writeLocalFile(layout.excludePath, withIgnoreRule(existing.text));
      wrote.push(layout.excludePath);
    } catch (error) {
      warning = `could not write ${layout.excludePath}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  for (const file of bundledEngineFiles()) {
    const path = joinPath(target, file.path);
    writeLocalFile(path, file.content);
    wrote.push(path);
  }

  for (const kit of bundledKitFiles()) {
    const path = joinPath(repoPath, ".hill-climb", "kits", kit.path);
    writeLocalFile(path, kit.content);
    wrote.push(path);
  }

  for (const ciFile of bundledCiFiles()) {
    const path = joinPath(repoPath, ".hill-climb", "ci", ciFile.path);
    writeLocalFile(path, ciFile.content);
    wrote.push(path);
  }

  clearScanCache(repoPath);
  return { engine: target, command: climbCommand(repoPath), wrote, exclude, warning };
}

export function formatSetupText(result: ReturnType<typeof installEngine>, repoPath: string): string {
  const lines = [
    `Engine: ${result.engine}`,
    `Benchmark kits: ${joinPath(repoPath, ".hill-climb", "kits")}`,
    `CI verifier: ${joinPath(repoPath, ".hill-climb", "ci", "verify-attestation.mjs")}`,
    `CLIMB="${result.engine}/climb.py"`,
    "",
    "Next (write the check first, then start the climb in your own shell):",
    `  ${result.command} init <name> --goal "…" --check "<command>" --direction min|max --lock <check files>`,
    `  ${result.command} try "<idea>"`,
    `  ${result.command} status`,
    "",
    "Commands:",
    ...ENGINE_COMMANDS.map((command) => `  ${command}`),
    "",
    `Read state without running checks: hillclimb_status (or hillclimb status --dir ${repoPath})`,
  ];
  if (result.warning !== null) lines.push("", `Warning: ${result.warning}`);
  return lines.join("\n");
}

export function checkEngineDrift(repoPath: string): {
  status: "current" | "missing" | "diverged";
  hint: string | null;
} {
  const installed = readLocalFile(engineFile(repoPath, "climb.py"));
  if (installed.text === null) {
    return {
      status: "missing",
      hint: "Engine not installed in this repo; run hillclimb_setup.",
    };
  }
  try {
    const bundledFiles = bundledEngineFiles();
    for (const file of bundledFiles) {
      const installedFile = readLocalFile(joinPath(engineDir(repoPath), file.path));
      if (installedFile.text === null) {
        return {
          status: "diverged",
          hint: `Note: .hill-climb/engine/${file.path} is missing compared to the bundled Hill Climb plugin engine. Run hillclimb_setup to upgrade it.`,
        };
      }
      if (installedFile.text.replace(/\r\n/g, "\n") !== file.content.replace(/\r\n/g, "\n")) {
        return {
          status: "diverged",
          hint: `Note: .hill-climb/engine/${file.path} differs from the bundled Hill Climb plugin engine (may be older or locally patched). Run hillclimb_setup if you want to upgrade it.`,
        };
      }
    }
    for (const ciFile of bundledCiFiles()) {
      const installedCi = readLocalFile(joinPath(stateDir(repoPath), "ci", ciFile.path));
      if (installedCi.text === null) {
        return {
          status: "diverged",
          hint: `Note: .hill-climb/ci/${ciFile.path} is missing compared to the bundled Hill Climb plugin CI helper. Run hillclimb_setup to install it.`,
        };
      }
      if (installedCi.text.replace(/\r\n/g, "\n") !== ciFile.content.replace(/\r\n/g, "\n")) {
        return {
          status: "diverged",
          hint: `Note: .hill-climb/ci/${ciFile.path} differs from the bundled Hill Climb plugin CI helper. Run hillclimb_setup to upgrade it.`,
        };
      }
    }
    return { status: "current", hint: null };
  } catch {
    return { status: "current", hint: null };
  }
}

export function branchBehindBase(repoPath: string, branch?: string | null, base?: string | null): number {
  if (!branch || !base || branch === base) return 0;
  try {
    const out = execFileSync("git", ["rev-list", "--count", `${branch}..${base}`], {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const n = Number.parseInt(out, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function getClimbStatus(repoPath: string, name?: string, last = 15) {
  const state = readState(repoPath, name);
  const summary = summarize(state, last);
  const climbDir = joinPath(stateDir(repoPath), state.name);
  const paretoFront = readParetoFront(climbDir);
  const archiveSummary = readArchiveSummary(climbDir, state.card.direction);
  const telemetrySummary = readTelemetrySummary(climbDir);
  const vaultStatus = readVaultStatus(
    state.card as unknown as Record<string, unknown>,
    state.rows as unknown as Array<Record<string, unknown>>,
    climbDir,
  );
  const attestation = readAttestationSummary(climbDir);
  const enrichedSummary = {
    ...summary,
    objectives: state.card.objectives ?? null,
    paretoFront,
    archiveSummary,
    telemetrySummary,
    vaultStatus,
    attestation,
  };
  const sotaLines: string[] = [];
  if (paretoFront) {
    sotaLines.push(
      `Pareto frontier: ${paretoFront.frontier.length} point(s), hypervolume ${number(paretoFront.hypervolume)} (${paretoFront.objectives.map((o) => `${o.name}:${o.direction}`).join(", ")})`,
    );
  }
  if (vaultStatus) {
    const rem = vaultStatus.budget !== null ? `budget ${vaultStatus.remaining ?? vaultStatus.budget}/${vaultStatus.budget} remaining` : "isolated";
    sotaLines.push(`Vault: ${rem}${vaultStatus.thresholdout ? " | Thresholdout ON" : ""}`);
  }
  if (archiveSummary) {
    sotaLines.push(`MAP-Elites archive: ${archiveSummary.cellCount} niche(s)`);
  }
  if (telemetrySummary) {
    sotaLines.push(
      `Telemetry: ${telemetrySummary.totalCases} case(s)${telemetrySummary.flakyCases.length ? `, ${telemetrySummary.flakyCases.length} flaky` : ""}${telemetrySummary.failureClusters.length ? `, ${telemetrySummary.failureClusters.length} failure cluster(s)` : ""}`,
    );
  }
  if (attestation) {
    sotaLines.push(
      `Attestation: ${attestation.strictAuditClean ? "clean" : "findings"} (${attestation.commitSha ? attestation.commitSha.slice(0, 8) : "unknown"})`,
    );
  }
  const baseText = formatSummary(summary);
  const text = sotaLines.length > 0 ? `${baseText}\n${sotaLines.join("\n")}` : baseText;
  const drift = checkEngineDrift(repoPath);
  const behindBase = branchBehindBase(repoPath, state.card.branch, state.card.base);
  const needsFinalHoldout = summary.hasHoldout && (summary.holdouts.length === 0 || summary.keptSinceHoldout > 0);
  const next =
    summary.verdict === "bar-reached"
      ? needsFinalHoldout
        ? `\n\nNext: run the holdout, then the final review — ${climbCommand(repoPath)} holdout --why final`
        : `\n\nNext: run strict audit and final review — ${climbCommand(repoPath)} audit ${state.name} --strict`
      : `\n\nNext step in your shell: ${climbCommand(repoPath)} try "<idea>"`;
  const branchNote =
    behindBase > 0 && state.card.branch && state.card.base
      ? `\nBranch warning: ${state.card.branch} is ${behindBase} commit${behindBase === 1 ? "" : "s"} behind ${state.card.base} — merge or rebase ${state.card.base} before landing.`
      : "";
  const driftNote = drift.status === "diverged" && drift.hint ? `\n${drift.hint}` : "";
  return {
    summary: enrichedSummary,
    text,
    textWithNext: `${text}${next}${branchNote}${driftNote}`,
    directory: repoPath,
    engine: engineDir(repoPath),
    engineDrift: drift.status,
    behindBase,
    cardStartedMs: typeof state.card.started === "number" ? state.card.started * 1000 : null,
    lastRelockMs: (() => {
      const relocks = state.rows.filter((r) => r.kind === "relock" && typeof r.time === "string");
      if (relocks.length === 0) return null;
      const raw = relocks[relocks.length - 1]!.time!;
      const ms = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
      return Number.isFinite(ms) ? ms : null;
    })(),
  };
}

export function getClimbCard(repoPath: string, name?: string) {
  const state = readState(repoPath, name);
  const { card } = state;
  const summary = summarize(state, 0);
  const extras: string[] = [];
  if (summary.notes) extras.push(`Notes:\n${summary.notes}`);
  if (summary.holdoutWarning) extras.push(summary.holdoutWarning);
  else if (summary.lowTransferWarning) extras.push(summary.lowTransferWarning);
  if (summary.holdoutPlateauWarning) extras.push(summary.holdoutPlateauWarning);
  if (summary.gapWideningWarning) extras.push(summary.gapWideningWarning);
  if (summary.holdoutCheckpointWarning) extras.push(summary.holdoutCheckpointWarning);
  if (summary.thrashWarning) extras.push(summary.thrashWarning);
  else if (summary.stallWarning) extras.push(summary.stallWarning);
  if (summary.notesWarning) extras.push(summary.notesWarning);
  if (summary.probeWarning) extras.push(summary.probeWarning);
  const baseText = formatRig(card);
  const text = extras.length > 0 ? `${baseText}\n\n${extras.join("\n")}` : baseText;
  const climbDir = joinPath(stateDir(repoPath), state.name);
  return {
    text,
    data: {
      directory: repoPath,
      name: card.name,
      goal: redactSecrets(card.goal),
      branch: card.branch ?? null,
      base: card.base ?? null,
      check: (Array.isArray(card.check) ? card.check : card.check === undefined ? [] : [card.check]).map(redactSecrets),
      probe: card.probe ? redactSecrets(card.probe) : null,
      score: card.score ?? [],
      direction: card.direction,
      objectives: card.objectives ?? null,
      target: card.target,
      targetText: card.target_text ?? null,
      holdoutTarget: summary.holdoutTarget,
      holdoutTargetMet: summary.holdoutTargetMet,
      selectOn: summary.selectOn,
      val: card.val ? redactSecrets(card.val) : null,
      after: card.after ?? "stop",
      runs: card.runs ?? 1,
      paired: card.paired ?? false,
      scoreMode: card.score_mode ?? "failure-count",
      minGain: card.min_gain ?? 0,
      autoMinGain: Boolean(card.auto_min_gain),
      statTest: card.stat_test ?? null,
      alpha: typeof card.alpha === "number" ? card.alpha : null,
      raceEarlyStop: Boolean(card.race_early_stop),
      preferSimpler: Boolean(card.prefer_simpler),
      thresholdout: Boolean(card.thresholdout),
      thresholdoutTol: typeof card.thresholdout_tol === "number" ? card.thresholdout_tol : null,
      thresholdoutNoise: typeof card.thresholdout_noise === "number" ? card.thresholdout_noise : null,
      holdoutVault: card.holdout_vault ?? null,
      holdoutBudget: typeof card.holdout_budget === "number" ? card.holdout_budget : null,
      timeout: card.timeout ?? null,
      guards: (card.guards ?? []).map(redactSecrets),
      holdout: card.holdout ? redactSecrets(card.holdout) : null,
      holdoutEvery: summary.holdoutEvery,
      keptSinceHoldout: summary.keptSinceHoldout,
      holdoutWarning: summary.holdoutWarning,
      lowTransferWarning: summary.lowTransferWarning,
      holdoutPlateauWarning: summary.holdoutPlateauWarning,
      gapWideningWarning: summary.gapWideningWarning,
      holdoutCheckpointWarning: summary.holdoutCheckpointWarning,
      probeWarning: summary.probeWarning,
      relockCount: summary.relockCount,
      locked: card.lock ?? [],
      fingerprint: card.fingerprint ?? null,
      repos: (card.repos ?? []).map((repo) => repo.path),
      maxSteps: card.max_steps ?? null,
      maxHours: card.max_hours ?? null,
      hard: card.hard ?? false,
      notes: summary.notes,
      thrashWarning: summary.thrashWarning,
      stallWarning: summary.stallWarning,
      notesWarning: summary.notesWarning,
      paretoFront: readParetoFront(climbDir),
      archiveSummary: readArchiveSummary(climbDir, card.direction),
      telemetrySummary: readTelemetrySummary(climbDir),
      vaultStatus: readVaultStatus(
        card as unknown as Record<string, unknown>,
        state.rows as unknown as Array<Record<string, unknown>>,
        climbDir,
      ),
      attestation: readAttestationSummary(climbDir),
    },
  };
}

export function getClimbList(repoPath: string) {
  const { climbs: names, prepared } = discoverClimbs(repoPath);
  const entries: Array<{ card: ClimbCard; rows: LogRow[] }> = [];
  for (const name of names) {
    const card = readCardFile(repoPath, name);
    if (card.text === null) continue;
    entries.push({ card: parseCard(card.text), rows: readRows(repoPath, name) });
  }
  const summaries = listClimbs(entries);
  const text =
    entries.length === 0
      ? `No climbs in ${stateDir(repoPath)}. Start one with: ${climbCommand(repoPath)} init <name> …${preparedNote(prepared)}`
      : `${summaries
          .map((entry) => {
            const verdict = entry.verdict === "climbing" ? "" : `  [${entry.verdict}]`;
            return `${entry.name}: ${number(entry.baseline)} -> ${number(entry.best)} (${entry.direction}), ${entry.steps} steps${verdict}`;
          })
          .join("\n")}${preparedNote(prepared)}`;
  return { directory: repoPath, climbs: summaries, prepared, text };
}

export function getClimbLog(repoPath: string, name?: string, limit = 40) {
  const { name: climbName } = readClimb(repoPath, name);
  const rows = readRows(repoPath, climbName);
  const slice = rows.slice(-limit).map((row) => ({
    ...row,
    ...(typeof row.idea === "string" ? { idea: redactSecrets(row.idea) } : {}),
    ...(typeof row.why === "string" ? { why: redactSecrets(row.why) } : {}),
  }));
  const text = slice
    .map((row) => {
      const score = typeof row.score === "number" ? number(row.score) : "-";
      const label = row.idea ?? row.why ?? "";
      return `${row.time ?? ""}  ${row.kind.padEnd(9)} ${(row.result ?? "").padEnd(6)} ${score.padStart(10)}  ${label}`;
    })
    .join("\n");
  return { name: climbName, rows: slice, text: text === "" ? "No log rows." : text };
}

export function getClimbNotes(repoPath: string, name?: string): string {
  const { name: climbName } = readClimb(repoPath, name);
  const notes = readLocalFile(joinPath(stateDir(repoPath), climbName, "notes.md"));
  if (notes.text === null) {
    throw new HillClimbError(`climb ${climbName} has no notes.md yet`, {
      code: "no_notes",
      hint: `Write a few lines after every 5 steps: ${joinPath(stateDir(repoPath), climbName, "notes.md")}`,
    });
  }
  return redactSecrets(notes.text);
}

export function getClimbVerdict(repoPath: string, name?: string): string {
  const state = readState(repoPath, name);
  const summary = summarize(state, 0);
  const line = verdictLine(summary);
  return line === "" ? "CLIMBING" : line;
}

export interface ScannedClimbRow {
  kind: string;
  step: number | null;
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
  holdoutMode?: string | null;
  earlyStopped?: boolean;
  runsSaved?: number | null;
  simpler?: boolean;
  complexityDelta?: { lines: number; regexes: number } | null;
  archiveCell?: string | null;
  thresholdoutTriggered?: boolean | null;
  values?: Record<string, number> | null;
  hypervolume?: number | null;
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
  lowTransferWarning: string | null;
  holdoutPlateauWarning?: string | null;
  gapWideningWarning?: string | null;
  holdoutCheckpointWarning: string | null;
  thrashWarning: string | null;
  stallWarning: string | null;
  notesWarning: string | null;
  probeWarning: string | null;
  branchWarning: string | null;
}

export interface ParetoObjectiveSpec {
  name: string;
  direction: "min" | "max";
}

export interface ParetoFrontierPoint {
  step: number;
  commit: string | null;
  tree: string | null;
  idea: string | null;
  values: Record<string, number>;
}

export interface ScannedArchiveCell {
  cell: string;
  score: number;
  step: number;
  lines: number | null;
  regexes: number | null;
  idea: string | null;
}

export interface ScannedArchiveSummary {
  cellCount: number;
  cells: ScannedArchiveCell[];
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

export interface ScannedParetoFront {
  objectives: ParetoObjectiveSpec[];
  reference: Record<string, number>;
  hypervolume: number;
  frontier: ParetoFrontierPoint[];
}

export interface ScannedCacheStats {
  entries: number;
  hits: number;
  misses: number;
  hitRate: number;
  secondsSaved: number;
}

export interface ScannedSliceSummary {
  sliceCount: number;
  worstSlice: { slice: string; passRate: number; cases: number; failedCases: string[] } | null;
  sliceGap: number;
  topStageBottleneck: { stage: string; failedCases: number; share: number } | null;
}

export interface RepoDiscoveryBlueprint {
  id: string;
  kind: string;
  title: string;
  why: string;
  command: string;
}

export interface RepoDiscoveryResult {
  directory: string;
  languages: string[];
  guards: string[];
  test_commands: Array<{ runner: string; cmd: string; format: string }>;
  datasets: string[];
  has_playwright: boolean;
  has_agent_code: boolean;
  recommended_kind: string;
  blueprints: RepoDiscoveryBlueprint[];
}

export interface ForgeClimbOptions {
  name: string;
  kind?: "auto" | "code" | "perf" | "agent" | "prompt" | "rag" | "api" | "ui";
  goal?: string;
  dataset?: string;
  groupKey?: string;
  candidate?: string;
  vault?: string;
  apply?: boolean;
}

export interface ForgeClimbResult {
  name: string;
  kind: string;
  title: string;
  applied: boolean;
  split_counts: {
    dev: number;
    val: number;
    holdout: number;
    group_key: string | null;
    groups: number;
    leaked_groups: number;
  };
  vault_dir: string;
  files_written: string[];
  guards: string[];
  check: string;
  val: string;
  holdout: string;
  init_command: string;
}

export interface ClimbCompassResult {
  name: string;
  phase: string;
  action: string;
  headline: string;
  next_command: string;
  direction: string;
  select_on: string;
  scores: {
    baseline: number | null;
    best: number | null;
    dev_best: number | null;
    val_best: number | null;
    target: number | null;
    holdout_latest: number | null;
    holdout_target: number | null;
    holdout_target_met: boolean | null;
    transfer_ratio: number | null;
  };
  steps: { total: number; kept: number; kept_since_holdout: number };
  top_failure_clusters: Array<{ error_class: string; count: number; cases: string[] }>;
  flaky_cases: string[];
  worst_slice: { slice: string; cases: number; pass_rate: number; mean_score: number; failed_cases: string[] } | null;
  slice_gap: number;
  forgetting_slices: Array<{ slice: string; peak_pass_rate: number; current_pass_rate: number; drop: number }>;
  stage_bottlenecks: Array<{ stage: string; failed_cases: number; share: number; cases: string[] }>;
  dead_ends: string[];
  winning_lanes: string[];
  complementary_lanes: Array<{ lanes: [string, string]; only_a: string[]; only_b: string[]; combined_fixed: number }>;
  pareto_points: number;
  cache: { enabled: boolean; entries: number; hits: number; misses: number; hit_rate: number; seconds_saved: number };
  locked: string[];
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
  bestCommit: string | null;
  preparedFiles: number;
  preparedSampleFiles: string[];
  started?: number | null;
  updatedAt: string | null;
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
  breakdown?: ClimbBreakdown | null;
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
  objectives?: ParetoObjectiveSpec[] | null;
  hasBestOutput?: boolean;
  hasLastOutput?: boolean;
}

export interface ScannedProjectClimbs {
  projectDirectory: string | null;
  engineInstalled: boolean;
  engineDrift?: "current" | "missing" | "diverged";
  worktreesScanned: number;
  currentCount: number;
  archivedCount: number;
  climbs: ScannedClimb[];
  warnings: string[];
}

function readArchiveSummary(climbDir: string, direction: "min" | "max" = "max"): ScannedArchiveSummary | null {
  try {
    const raw = JSON.parse(readFileSync(joinPath(climbDir, "archive.json"), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || !raw.cells || typeof raw.cells !== "object") return null;
    const cells: ScannedArchiveCell[] = Object.entries(raw.cells as Record<string, unknown>)
      .filter(([, v]) => Boolean(v && typeof v === "object"))
      .map(([cell, v]) => {
        const entry = v as Record<string, unknown>;
        const comp = entry.complexity && typeof entry.complexity === "object" ? (entry.complexity as Record<string, unknown>) : {};
        return {
          cell,
          score: typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : 0,
          step: typeof entry.step === "number" ? entry.step : 0,
          lines: typeof comp.lines === "number" ? comp.lines : null,
          regexes: typeof comp.regexes === "number" ? comp.regexes : null,
          idea: typeof entry.idea === "string" ? redactSecrets(entry.idea) : null,
        };
      })
      .sort((a, b) => (direction === "min" ? a.score - b.score : b.score - a.score) || a.cell.localeCompare(b.cell));
    return cells.length > 0 ? { cellCount: cells.length, cells } : null;
  } catch {
    return null;
  }
}

function readTelemetrySummary(climbDir: string): ScannedTelemetrySummary | null {
  try {
    const lines = readFileSync(joinPath(climbDir, "cases.jsonl"), "utf8").split(/\r?\n/);
    const rows: Array<{ step: number; caseId: string; passed: boolean; score: number; errorClass: string | null }> = [];
    for (const ln of lines) {
      const t = ln.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t) as Record<string, unknown>;
        const rawCid = obj.case_id ?? obj.case ?? obj.id;
        const cid =
          typeof rawCid === "string"
            ? rawCid.trim()
            : typeof rawCid === "number" && Number.isFinite(rawCid)
              ? String(rawCid)
              : "";
        if (!cid) continue;
        rows.push({
          step: typeof obj.step === "number" ? obj.step : 0,
          caseId: cid,
          passed: obj.passed === true || obj.passed === 1,
          score: typeof obj.score === "number" && Number.isFinite(obj.score) ? obj.score : obj.passed ? 1 : 0,
          errorClass: typeof obj.error_class === "string" && obj.error_class.trim() ? obj.error_class.trim() : null,
        });
      } catch {
        continue;
      }
    }
    if (rows.length === 0) return null;
    const caseIds = new Set<string>();
    const byStepCase = new Map<string, Array<{ passed: boolean; score: number; caseId: string }>>();
    let latestStep = -1;
    for (const r of rows) {
      caseIds.add(r.caseId);
      if (r.step > latestStep) latestStep = r.step;
      const k = `${r.step}::${r.caseId}`;
      const list = byStepCase.get(k);
      if (list) list.push(r);
      else byStepCase.set(k, [r]);
    }
    const flaky = new Set<string>();
    for (const grp of byStepCase.values()) {
      if (grp.length < 2) continue;
      const first = grp[0]!;
      if (grp.some((g) => g.passed !== first.passed || Math.abs(g.score - first.score) > 1e-9)) {
        flaky.add(first.caseId);
      }
    }
    const cCases = new Map<string, Set<string>>();
    const cCounts = new Map<string, number>();
    const addFailure = (r: { caseId: string; passed: boolean; errorClass: string | null }) => {
      if (!r.passed || r.errorClass) {
        const label = r.errorClass ?? "failed";
        const s = cCases.get(label) ?? new Set<string>();
        s.add(r.caseId);
        cCases.set(label, s);
        cCounts.set(label, (cCounts.get(label) ?? 0) + 1);
      }
    };
    for (const r of rows.filter((x) => x.step === latestStep)) {
      addFailure(r);
    }
    const failureClusters = [...cCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([errorClass, count]) => ({
        errorClass,
        count,
        cases: [...(cCases.get(errorClass) ?? [])].sort(),
      }));
    return {
      totalCases: caseIds.size,
      flakyCases: [...flaky].sort(),
      failureClusters,
    };
  } catch {
    return null;
  }
}

function readAttestationSummary(climbDir: string): ScannedAttestationSummary | null {
  try {
    const raw = JSON.parse(readFileSync(joinPath(climbDir, "attestation.json"), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw.schema !== "hc-attest/1") return null;
    return {
      commitSha: typeof raw.commit_sha === "string" ? raw.commit_sha : null,
      strictAuditClean: raw.strict_audit_clean === true,
      holdoutScore: typeof raw.holdout_score === "number" && Number.isFinite(raw.holdout_score) ? raw.holdout_score : null,
      issuedAt: typeof raw.issued_at === "number" && Number.isFinite(raw.issued_at) ? raw.issued_at : null,
    };
  } catch {
    return null;
  }
}

function readVaultStatus(
  card: Record<string, unknown>,
  rawRows: Array<Record<string, unknown>>,
  climbDir?: string,
): ScannedVaultStatus | null {
  const explicitPath = typeof card.holdout_vault === "string" && card.holdout_vault.trim().length > 0 ? card.holdout_vault.trim() : null;
  const budget = typeof card.holdout_budget === "number" && Number.isFinite(card.holdout_budget) ? card.holdout_budget : null;
  const enabled = explicitPath !== null || budget !== null;
  const thresholdout = card.thresholdout === true;
  if (!enabled && !thresholdout) return null;
  let vaultPath = explicitPath;
  if (!vaultPath && budget !== null && climbDir && typeof card.name === "string" && card.name.trim()) {
    const repoRoot = dirname(dirname(climbDir));
    const realRoot = safeRealpath(repoRoot) ?? resolve(repoRoot);
    const repoHash = createHash("sha256").update(realRoot, "utf8").digest("hex").slice(0, 12);
    const vaultBase = process.env.HILL_CLIMB_VAULT?.trim() || join(homedir(), ".hill-climb-vault");
    vaultPath = join(vaultBase, repoHash, card.name.trim());
  }
  let queriesUsed: number | null = null;
  if (vaultPath) {
    try {
      const st = JSON.parse(readFileSync(join(vaultPath, "state.json"), "utf8")) as Record<string, unknown>;
      if (typeof st.queries_used === "number" && Number.isFinite(st.queries_used)) {
        queriesUsed = st.queries_used;
      }
    } catch {
      // fall through to log receipt inspection
    }
  }
  let receiptRemaining: number | null = null;
  let maxQueryIdx = 0;
  let holdoutCount = 0;
  for (const r of rawRows) {
    if (r.kind === "holdout") {
      holdoutCount += 1;
      if (r.receipt && typeof r.receipt === "object") {
        const rec = r.receipt as Record<string, unknown>;
        if (typeof rec.query_index === "number" && Number.isFinite(rec.query_index)) {
          maxQueryIdx = Math.max(maxQueryIdx, rec.query_index);
        }
        if (typeof rec.budget_remaining === "number" && Number.isFinite(rec.budget_remaining)) {
          receiptRemaining = rec.budget_remaining;
        }
      }
    }
  }
  let remaining: number | null = null;
  if (budget !== null) {
    if (queriesUsed !== null) {
      remaining = Math.max(0, budget - queriesUsed);
    } else if (maxQueryIdx > 0) {
      remaining = Math.max(0, budget - maxQueryIdx);
    } else if (receiptRemaining !== null) {
      remaining = Math.min(budget, receiptRemaining);
    } else {
      remaining = Math.max(0, budget - holdoutCount);
    }
  } else {
    remaining = receiptRemaining;
  }
  return { enabled, budget, remaining, thresholdout };
}

function readParetoFront(climbDir: string): ScannedParetoFront | null {
  try {
    const raw = JSON.parse(readFileSync(joinPath(climbDir, "pareto.json"), "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.frontier)) return null;
    const objectives: ParetoObjectiveSpec[] = Array.isArray(raw.objectives)
      ? raw.objectives
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o): ParetoObjectiveSpec => ({
            name: String(o.name ?? ""),
            direction: o.direction === "min" ? "min" : "max",
          }))
          .filter((o) => o.name.length > 0)
      : [];
    const frontier: ParetoFrontierPoint[] = raw.frontier
      .filter((pt): pt is Record<string, unknown> => Boolean(pt && typeof pt === "object"))
      .map((pt) => {
        const vals: Record<string, number> = {};
        if (pt.values && typeof pt.values === "object") {
          for (const [k, v] of Object.entries(pt.values as Record<string, unknown>)) {
            if (typeof v === "number" && Number.isFinite(v)) vals[k] = v;
          }
        }
        return {
          step: typeof pt.step === "number" ? pt.step : 0,
          commit: typeof pt.commit === "string" ? pt.commit : null,
          tree: typeof pt.tree === "string" ? pt.tree : null,
          idea: typeof pt.idea === "string" ? redactSecrets(pt.idea) : null,
          values: vals,
        };
      });
    const reference: Record<string, number> = {};
    if (raw.reference && typeof raw.reference === "object") {
      for (const [k, v] of Object.entries(raw.reference as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) reference[k] = v;
      }
    }
    const hypervolume = typeof raw.hypervolume === "number" && Number.isFinite(raw.hypervolume) ? raw.hypervolume : 0;
    return { objectives, reference, hypervolume, frontier };
  } catch {
    return null;
  }
}

function statMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function statSignature(path: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function collectSampleFiles(dir: string, limit = 200): { count: number; samples: string[]; maxMtimeMs: number } {
  let count = 0;
  let maxMtimeMs = statMtimeMs(dir);
  const samples: string[] = [];
  const stack: Array<{ full: string; rel: string }> = [{ full: dir, rel: "" }];
  while (stack.length > 0 && count < limit) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur.full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const e of entries) {
      if (count >= limit) break;
      const rel = cur.rel ? `${cur.rel}/${e.name}` : e.name;
      const fullPath = join(cur.full, e.name);
      if (e.isDirectory()) {
        if (e.name !== "__pycache__") stack.push({ full: fullPath, rel });
      } else if (e.isFile()) {
        count += 1;
        if (samples.length < 8) samples.push(rel);
        const mtime = statMtimeMs(fullPath);
        if (mtime > maxMtimeMs) maxMtimeMs = mtime;
      }
    }
  }
  return { count, samples, maxMtimeMs };
}

function classifyOrigin(dir: string, isMain: boolean): { origin: "antigravity" | "checkout" | "archived"; workerLabel: string } {
  const norm = dir.replaceAll("\\", "/");
  const base = basename(dir);
  if (isMain) return { origin: "checkout", workerLabel: "main checkout" };
  if (norm.includes("/.gemini/antigravity/worktrees/")) {
    const cleaned = base.replace(/^swarm-/, "").replace(/-[0-9a-f]{6,10}$/i, "");
    return { origin: "antigravity", workerLabel: cleaned || base };
  }
  if (/\/\.[^/]+\/.*(?:worktree|storage|cache|plugins)/i.test(norm)) {
    return { origin: "archived", workerLabel: base };
  }
  return { origin: "checkout", workerLabel: base };
}

function latestMtimeIso(dir: string): string | null {
  try {
    return statSync(dir).mtime.toISOString();
  } catch {
    return null;
  }
}

export function readWorktreeBranch(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    let headPath = join(dotGit, "HEAD");
    if (!existsSync(headPath) && existsSync(dotGit)) {
      const pointer = readFileSync(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (m?.[1]) headPath = join(resolvePath(dir, m[1].trim()), "HEAD");
    }
    if (!existsSync(headPath)) return null;
    const head = readFileSync(headPath, "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return ref?.[1] ?? head.slice(0, 10);
  } catch {
    return null;
  }
}

function linkedWorktreesOf(repoPath: string, warnings: string[]): string[] {
  const seen = new Set<string>();
  const normalizedMain = resolve(repoPath);
  const expectedGitDir = join(normalizedMain, ".git").replaceAll("\\", "/");
  const add = (candidate: string) => {
    const abs = resolve(candidate);
    if (abs === normalizedMain || seen.has(abs)) return;
    if (abs.replaceAll("\\", "/").includes("/.hill-climb/.lanes/")) return;
    if (existsSync(abs)) seen.add(abs);
  };

  // 1. Linked git worktrees recorded in <repo>/.git/worktrees/*/gitdir
  const gitWorktreesDir = join(normalizedMain, ".git", "worktrees");
  if (existsSync(gitWorktreesDir)) {
    try {
      for (const entry of readdirSync(gitWorktreesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const gitdirFile = join(gitWorktreesDir, entry.name, "gitdir");
        if (!existsSync(gitdirFile)) continue;
        const targetGitFile = readFileSync(gitdirFile, "utf8").trim();
        if (!targetGitFile) continue;
        const wtDir = dirname(resolve(gitWorktreesDir, entry.name, targetGitFile));
        add(wtDir);
      }
    } catch (error) {
      if (!isEnoent(error)) {
        warnings.push(`Failed to scan git worktrees in ${gitWorktreesDir}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // 2. Antigravity worktrees (~/.gemini/antigravity/worktrees/<convId>/<wt>/) pointing back to this repo
  const agyWorktreesRoot = join(homedir(), ".gemini", "antigravity", "worktrees");
  if (existsSync(agyWorktreesRoot)) {
    try {
      for (const conv of readdirSync(agyWorktreesRoot, { withFileTypes: true })) {
        if (!conv.isDirectory()) continue;
        const convDir = join(agyWorktreesRoot, conv.name);
        for (const wt of readdirSync(convDir, { withFileTypes: true })) {
          if (!wt.isDirectory()) continue;
          const wtPath = join(convDir, wt.name);
          const absWt = resolve(wtPath);
          if (absWt === normalizedMain || seen.has(absWt)) continue;
          const dotGit = join(wtPath, ".git");
          try {
            const pointer = readFileSync(dotGit, "utf8").replaceAll("\\", "/");
            if (pointer.includes(expectedGitDir)) {
              add(wtPath);
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code !== "ENOENT" && code !== "EISDIR") {
              warnings.push(`Failed to read worktree pointer ${dotGit}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      }
    } catch (error) {
      if (!isEnoent(error)) {
        warnings.push(`Failed to scan Antigravity worktrees in ${agyWorktreesRoot}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return [...seen];
}

function conversationIdFromPath(dir: string): string | null {
  const norm = dir.replaceAll("\\", "/");
  const m = /\/\.gemini\/antigravity\/worktrees\/([0-9a-f-]{36})\//i.exec(norm);
  return m?.[1] ?? null;
}

const SCAN_CACHE_TTL_MS = 60_000;
const LIVE_RECENCY_MS = 15 * 60 * 1000;
const CLIMB_STAT_MEMO_MAX = 500;
const scanCache = new Map<string, { at: number; fp: string; value: ScannedProjectClimbs }>();

function safeStatTag(path: string): string {
  try {
    const st = statSync(path);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return "-";
  }
}

/** Fast (<0.5ms) stat-only repo fingerprint so unchanged repos skip git subprocesses while any change invalidates immediately. */
function repoFastFingerprint(repoPath: string): string {
  const parts: string[] = [
    safeStatTag(join(repoPath, ".git", "HEAD")),
    safeStatTag(join(repoPath, ".git", "worktrees")),
  ];
  const base = stateDir(repoPath);
  if (!existsSync(base)) return parts.join("|");
  parts.push(safeStatTag(base));
  try {
    const entries = readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() || isIgnoredStateDir(ent.name)) continue;
      const cdir = join(base, ent.name);
      parts.push(
        ent.name,
        safeStatTag(cdir),
        safeStatTag(join(cdir, "card.json")),
        safeStatTag(join(cdir, "log.jsonl")),
        safeStatTag(join(cdir, "running.json")),
        safeStatTag(join(cdir, "pareto.json")),
        safeStatTag(join(cdir, "archive.json")),
        safeStatTag(join(cdir, "cases.jsonl")),
        safeStatTag(join(cdir, "attestation.json")),
        safeStatTag(join(cdir, "eval-cache.sqlite")),
        safeStatTag(join(cdir, "lanes")),
      );
    }
  } catch {
    parts.push("err");
  }
  return parts.join("|");
}

function readEvalCacheStats(climbDir: string): ScannedCacheStats | null {
  const dbPath = joinPath(climbDir, "eval-cache.sqlite");
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const cntRow = db.prepare("SELECT COUNT(*) as c FROM eval_cache").get() as { c?: number } | undefined;
    const sRow = db.prepare("SELECT hits, misses, seconds_saved FROM cache_stats WHERE id = 1").get() as
      | { hits?: number; misses?: number; seconds_saved?: number }
      | undefined;
    const entries = Number(cntRow?.c ?? 0);
    const hits = Number(sRow?.hits ?? 0);
    const misses = Number(sRow?.misses ?? 0);
    const secondsSaved = Number(Number(sRow?.seconds_saved ?? 0).toFixed(3));
    const total = hits + misses;
    return { entries, hits, misses, hitRate: total > 0 ? Number((hits / total).toFixed(4)) : 0, secondsSaved };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function readSliceSummary(climbDir: string): ScannedSliceSummary | null {
  const casesPath = joinPath(climbDir, "cases.jsonl");
  if (!existsSync(casesPath)) return null;
  try {
    const raw = readFileSync(casesPath, "utf8");
    const rows: Array<{ step: number; caseId: string; passed: boolean; slice: string; stage: string | null }> = [];
    let latestStep = -1;
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        const o = JSON.parse(s) as Record<string, unknown>;
        const cid = typeof o.case_id === "string" ? o.case_id : "";
        if (!cid) continue;
        const step = typeof o.step === "number" ? o.step : 0;
        if (step > latestStep) latestStep = step;
        const sl = String(o.slice ?? o.category ?? o.tag ?? o.domain ?? "").trim();
        const st = typeof o.stage === "string" && o.stage.trim() ? o.stage.trim() : null;
        rows.push({ step, caseId: cid, passed: Boolean(o.passed), slice: sl || "default", stage: st });
      } catch {
        continue;
      }
    }
    if (latestStep < 0) return null;
    const latest = rows.filter((r) => r.step === latestStep);
    const bySlice = new Map<string, Map<string, boolean>>();
    const stageFails = new Map<string, Set<string>>();
    const totalFailed = new Set<string>();
    for (const r of latest) {
      let m = bySlice.get(r.slice);
      if (!m) {
        m = new Map<string, boolean>();
        bySlice.set(r.slice, m);
      }
      const prev = m.get(r.caseId);
      m.set(r.caseId, prev === undefined ? r.passed : prev && r.passed);
      if (!r.passed) {
        totalFailed.add(r.caseId);
        if (r.stage) {
          let sSet = stageFails.get(r.stage);
          if (!sSet) {
            sSet = new Set<string>();
            stageFails.set(r.stage, sSet);
          }
          sSet.add(r.caseId);
        }
      }
    }
    const sliceArr = [...bySlice.entries()].map(([slice, cMap]) => {
      const failedCases = [...cMap.entries()].filter(([, ok]) => !ok).map(([id]) => id).sort();
      const total = cMap.size;
      const passRate = total > 0 ? Number(((total - failedCases.length) / total).toFixed(4)) : 1;
      return { slice, passRate, cases: total, failedCases };
    });
    sliceArr.sort((a, b) => a.passRate - b.passRate || a.slice.localeCompare(b.slice));
    const worstSlice = sliceArr[0] ?? null;
    const bestRate = sliceArr.reduce((acc, s) => Math.max(acc, s.passRate), 0);
    const sliceGap = worstSlice ? Number((bestRate - worstSlice.passRate).toFixed(4)) : 0;
    let topStageBottleneck: ScannedSliceSummary["topStageBottleneck"] = null;
    if (stageFails.size > 0 && totalFailed.size > 0) {
      const sortedStages = [...stageFails.entries()].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
      const [stage, set] = sortedStages[0]!;
      topStageBottleneck = { stage, failedCases: set.size, share: Number((set.size / totalFailed.size).toFixed(4)) };
    }
    if (sliceArr.length <= 1 && !topStageBottleneck && (sliceArr[0]?.slice === "default")) return null;
    return { sliceCount: sliceArr.length, worstSlice, sliceGap, topStageBottleneck };
  } catch {
    return null;
  }
}

function bundledClimbScript(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const cand of [
    join(here, "..", "assets", "engine", "climb.py"),
    join(here, "assets", "engine", "climb.py"),
    join(here, "..", "..", "assets", "engine", "climb.py"),
  ]) {
    if (existsSync(cand)) return cand;
  }
  throw new HillClimbError("Bundled climb.py not found; reinstall the plugin.", { code: "missing_engine" });
}

export function discoverRepository(repoPath: string): RepoDiscoveryResult {
  const dir = resolveRepoDirectory(repoPath);
  const script = bundledClimbScript();
  const out = execFileSync("python3", ["-B", script, "discover", "--dir", dir, "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  return JSON.parse(out) as RepoDiscoveryResult;
}

export function forgeRepositoryClimb(repoPath: string, opts: ForgeClimbOptions): ForgeClimbResult {
  const dir = resolveRepoDirectory(repoPath);
  const name = opts.name.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) {
    throw new HillClimbError(`Invalid climb name ${JSON.stringify(opts.name)}; use lowercase letters, digits, and dashes.`, {
      code: "invalid_climb_name",
    });
  }
  const script = bundledClimbScript();
  const argv = ["-B", script, "forge", name, "--kind", opts.kind ?? "auto", "--dir", dir, "--json"];
  if (opts.goal?.trim()) argv.push("--goal", opts.goal.trim());
  if (opts.dataset?.trim()) argv.push("--dataset", opts.dataset.trim());
  if (opts.groupKey?.trim()) argv.push("--group-key", opts.groupKey.trim());
  if (opts.candidate?.trim()) argv.push("--candidate", opts.candidate.trim());
  if (opts.vault?.trim()) argv.push("--vault", opts.vault.trim());
  if (opts.apply) argv.push("--apply");
  const out = execFileSync("python3", argv, {
    cwd: dir,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  clearScanCache(dir);
  return JSON.parse(out) as ForgeClimbResult;
}

export function getClimbCompass(repoPath: string, name?: string): ClimbCompassResult {
  const dir = resolveRepoDirectory(repoPath);
  const script = bundledClimbScript();
  const argv = ["-B", script, "next"];
  if (name?.trim()) argv.push(name.trim());
  argv.push("--json");
  const out = execFileSync("python3", argv, {
    cwd: dir,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  return JSON.parse(out) as ClimbCompassResult;
}
const climbStatMemo = new Map<
  string,
  {
    cardMtimeMs: number;
    cardSize: number;
    logMtimeMs: number;
    logSize: number;
    notesMtimeMs: number;
    bestMtimeMs: number;
    card: ClimbCard;
    rows: LogRow[];
    summary: ClimbSummary;
    checks: string[];
    breakdown: ClimbBreakdown | null;
  }
>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function readRunningHeartbeat(climbDir: string, nowMs: number): ScannedClimbRunning | null {
  const file = readLocalFile(joinPath(climbDir, "running.json"));
  if (file.text === null) return null;
  try {
    const raw = JSON.parse(file.text) as Record<string, unknown>;
    const pid = typeof raw.pid === "number" ? raw.pid : 0;
    const startedAt = typeof raw.started_at === "number" ? raw.started_at : 0;
    if (!isPidAlive(pid)) return null;
    if (startedAt <= 0 || nowMs - startedAt * 1000 > 6 * 3_600_000) return null;
    return {
      kind: typeof raw.kind === "string" ? raw.kind : "try",
      phase: typeof raw.phase === "string" ? raw.phase : "check",
      step: typeof raw.step === "number" ? raw.step : null,
      idea: typeof raw.idea === "string" && raw.idea.trim() !== "" ? redactSecrets(raw.idea) : null,
      startedAt,
      pid,
    };
  } catch {
    return null;
  }
}

function readRunningLogTail(dir: string, maxLines = 24): string[] {
  const file = readLocalFile(joinPath(dir, "running.log"));
  if (file.text === null) return [];
  const raw = file.text.length > 24_000 ? file.text.slice(-24_000) : file.text;
  const lines = raw
    .split("\n")
    .map((ln) => ln.replace(/\r$/, "").trimEnd())
    .filter((ln) => ln.trim() !== "");
  return lines.slice(-maxLines).map((ln) => redactSecrets(ln));
}

function parseMinGainVal(raw: number | string | undefined, baseVal: number): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const s = raw.trim();
  if (!s) return 0;
  if (s.endsWith("%")) {
    const pct = Number(s.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.abs(baseVal) * (pct / 100)) : 0;
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function readRaceLanes(climbDir: string, card: ClimbCard, nowMs: number): ScannedRaceLane[] {
  const lanesRoot = joinPath(climbDir, "lanes");
  if (!existsSync(lanesRoot)) return [];
  let entries;
  try {
    entries = readdirSync(lanesRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const best = card.best.score;
  const gain = parseMinGainVal(card.min_gain, best);
  const out: ScannedRaceLane[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const laneDir = joinPath(lanesRoot, entry.name);
    const metaFile = readLocalFile(joinPath(laneDir, "lane.json"));
    if (metaFile.text === null) continue;
    try {
      const raw = JSON.parse(metaFile.text) as Record<string, unknown>;
      const laneName = typeof raw.lane === "string" && raw.lane.trim() ? raw.lane.trim() : entry.name;
      const pid = typeof raw.pid === "number" && Number.isInteger(raw.pid) ? raw.pid : null;
      const rawStatus = typeof raw.status === "string" ? raw.status : "created";
      const status = rawStatus === "running" && (pid === null || !isPidAlive(pid)) ? "interrupted" : rawStatus;
      const startedAt = typeof raw.started_at === "number" && Number.isFinite(raw.started_at) ? raw.started_at : null;
      const finishedAt = typeof raw.finished_at === "number" && Number.isFinite(raw.finished_at) ? raw.finished_at : null;
      const elapsed =
        status === "running" && startedAt !== null ? Math.max(0, Math.round((nowMs / 1000 - startedAt) * 10) / 10) : null;
      const score = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : null;
      const devScore = typeof raw.dev_score === "number" && Number.isFinite(raw.dev_score) ? raw.dev_score : null;
      const valScore = typeof raw.val_score === "number" && Number.isFinite(raw.val_score) ? raw.val_score : null;
      const delta = score !== null ? Math.round((score - best) * 1e6) / 1e6 : null;
      const guardsOk = typeof raw.guards_ok === "boolean" ? raw.guards_ok : null;
      const isMultiObjectiveDev =
        Array.isArray(card.objectives) && card.objectives.length >= 2 && (!card.select_on || card.select_on === "dev");
      const scoreBeats =
        score !== null &&
        guardsOk !== false &&
        (card.direction === "max" ? score > best + gain : score < best - gain);
      const beatsBest = isMultiObjectiveDev
        ? raw.beats_best === true && guardsOk !== false
        : raw.beats_best !== false && scoreBeats;
      const effectiveStatus = beatsBest && status !== "promoted" && status !== "running" ? "winner" : status;
      out.push({
        lane: laneName,
        idea: typeof raw.idea === "string" && raw.idea.trim() ? redactSecrets(raw.idea) : null,
        status: effectiveStatus,
        phase: typeof raw.phase === "string" ? raw.phase : null,
        score,
        devScore,
        valScore,
        delta,
        beatsBest,
        held: typeof raw.held === "boolean" ? raw.held : null,
        guardsOk,
        seconds: typeof raw.seconds === "number" && Number.isFinite(raw.seconds) ? raw.seconds : null,
        elapsed,
        diffLines: typeof raw.diff_lines === "number" && Number.isFinite(raw.diff_lines) ? raw.diff_lines : null,
        files: Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === "string") : [],
        why: typeof raw.why === "string" && raw.why.trim() ? redactSecrets(raw.why) : null,
        deltaSummary: typeof raw.delta_summary === "string" && raw.delta_summary.trim() ? redactSecrets(raw.delta_summary) : null,
        pid,
        startedAt,
        finishedAt,
        runningLogTail: readRunningLogTail(laneDir, 24),
      });
    } catch {
      continue;
    }
  }
  const rank: Record<string, number> = {
    winner: 0,
    running: 1,
    checked: 2,
    created: 3,
    promoted: 4,
    failed: 5,
    broke: 6,
    interrupted: 7,
  };
  out.sort((a, b) => {
    const ba = a.beatsBest ? 0 : 1;
    const bb = b.beatsBest ? 0 : 1;
    if (ba !== bb) return ba - bb;
    const ra = rank[a.status] ?? 9;
    const rb = rank[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    if (a.score !== null && b.score !== null && a.score !== b.score) {
      return card.direction === "max" ? b.score - a.score : a.score - b.score;
    }
    return a.lane.localeCompare(b.lane);
  });
  return out;
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function mainCheckoutOf(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    if (!existsSync(dotGit)) return null;
    const st = statSync(dotGit);
    if (st.isDirectory()) return resolve(dir);
    if (!st.isFile()) return null;
    const pointer = readFileSync(dotGit, "utf8");
    const m = /^gitdir:\s*(.+)$/m.exec(pointer);
    if (!m?.[1]) return null;
    const gitDir = resolve(dir, m[1].trim());
    const commonDirPath = join(gitDir, "commondir");
    if (existsSync(commonDirPath)) {
      const relCommon = readFileSync(commonDirPath, "utf8").trim();
      if (relCommon) {
        const commonGitDir = resolve(gitDir, relCommon);
        return dirname(commonGitDir);
      }
    }
    const norm = gitDir.replaceAll("\\", "/");
    const idx = norm.lastIndexOf("/.git/worktrees/");
    if (idx > 0) return resolve(norm.slice(0, idx));
    return null;
  } catch {
    return null;
  }
}

export function clearScanCache(repoPath?: string): void {
  if (!repoPath) {
    scanCache.clear();
    climbStatMemo.clear();
    return;
  }
  const abs = resolve(repoPath);
  const mainCheckout = mainCheckoutOf(abs);
  if (!mainCheckout) {
    // Ambiguous or non-git path: clear all scan/stat caches to avoid stale entries.
    scanCache.clear();
    climbStatMemo.clear();
    return;
  }
  const targets = new Set<string>([abs, resolve(mainCheckout)]);
  for (const p of [abs, resolve(mainCheckout)]) {
    const real = safeRealpath(p);
    if (real) targets.add(real);
  }
  for (const key of scanCache.keys()) {
    const sepIdx = key.indexOf("|");
    const keyRoot = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
    if (targets.has(keyRoot)) {
      scanCache.delete(key);
      continue;
    }
    const realKeyRoot = safeRealpath(keyRoot);
    if (realKeyRoot && targets.has(realKeyRoot)) {
      scanCache.delete(key);
    }
  }
  // Clear per-climb stat memo entries under both the given worktree and its main checkout.
  const isUnderTargets = (candidate: string): boolean => {
    for (const target of targets) {
      if (candidate === target || candidate.startsWith(`${target}${sep}`)) return true;
    }
    return false;
  };
  for (const climbDir of climbStatMemo.keys()) {
    if (isUnderTargets(climbDir)) {
      climbStatMemo.delete(climbDir);
      continue;
    }
    const realClimbDir = safeRealpath(climbDir);
    if (realClimbDir && isUnderTargets(realClimbDir)) {
      climbStatMemo.delete(climbDir);
    }
  }
}

export interface ScanProjectClimbsOptions {
  force?: boolean;
  bypassCache?: boolean;
  rowLimit?: number;
  includeNotes?: boolean;
}

/**
 * Scan the project's main checkout AND all linked git worktrees (including Antigravity swarm worktrees)
 * for active and prepared `.hill-climb/` runs. Uses a short TTL cache unless `force`/`bypassCache` is true.
 */
export function scanProjectClimbs(repoPath: string | null, opts?: ScanProjectClimbsOptions): ScannedProjectClimbs {
  if (!repoPath || !existsSync(repoPath)) {
    return {
      projectDirectory: repoPath,
      engineInstalled: false,
      engineDrift: "missing",
      worktreesScanned: 0,
      currentCount: 0,
      archivedCount: 0,
      climbs: [],
      warnings: [],
    };
  }
  const normalizedMain = resolve(repoPath);
  const bypassCache = Boolean(opts?.bypassCache || opts?.force);
  const rowLimit = opts?.rowLimit === undefined ? 120 : Math.max(0, Math.floor(opts.rowLimit));
  const includeNotes = opts?.includeNotes ?? true;
  const cacheKey = `${normalizedMain}|${rowLimit}|${includeNotes ? 1 : 0}`;
  const nowMs = Date.now();

  const currentFp = bypassCache ? "" : repoFastFingerprint(normalizedMain);
  if (!bypassCache) {
    const cached = scanCache.get(cacheKey);
    const cachedHasLiveRun = Boolean(
      cached?.value.climbs.some((c) => c.running || c.raceLanes?.some((l) => l.status === "running")),
    );
    const effectiveTtl = cachedHasLiveRun ? 1_000 : SCAN_CACHE_TTL_MS;
    if (cached && cached.fp === currentFp && nowMs - cached.at < effectiveTtl) {
      return cached.value;
    }
  }

  const warnings: string[] = [];
  const mainCheckout = mainCheckoutOf(normalizedMain);
  const effectiveMain = mainCheckout && existsSync(mainCheckout) ? resolve(mainCheckout) : normalizedMain;
  const engineInstalled = existsSync(engineFile(normalizedMain, "climb.py")) || existsSync(engineFile(effectiveMain, "climb.py"));
  const worktrees = linkedWorktreesOf(effectiveMain, warnings);
  const rootSet = new Set<string>([effectiveMain, normalizedMain, ...worktrees]);
  const roots = [...rootSet];
  const climbs: ScannedClimb[] = [];

  for (const root of roots) {
    const isMain = root === effectiveMain;
    const baseStateDir = stateDir(root);
    if (!existsSync(baseStateDir)) continue;
    const found = discoverClimbs(root);
    if (found.climbs.length === 0 && found.prepared.length === 0) continue;

    const branch = readWorktreeBranch(root);
    const worktreeName = basename(root);
    const conversationId = conversationIdFromPath(root);
    const { origin, workerLabel } = classifyOrigin(root, isMain);

    const parsedEntries: Array<{
      dirName: string;
      climbDir: string;
      card: ClimbCard;
      rows: LogRow[];
      summary: ClimbSummary;
      checks: string[];
      breakdown: ClimbBreakdown | null;
      hasBestOutput: boolean;
      hasLastOutput: boolean;
      running: ScannedClimbRunning | null;
      runningLogTail: string[];
      raceLanes: ScannedRaceLane[];
      latestMtimeMs: number;
    }> = [];

    for (const dirName of found.climbs) {
      const climbDir = joinPath(baseStateDir, dirName);
      try {
        const cardPath = joinPath(climbDir, "card.json");
        const logPath = joinPath(climbDir, "log.jsonl");
        const lastPath = joinPath(climbDir, "last.txt");
        const bestPath = joinPath(climbDir, "best.txt");
        const notesPath = joinPath(climbDir, "notes.md");
        const cardSig = statSignature(cardPath);
        if (!cardSig) continue;
        const logSig = statSignature(logPath);
        const lastMtimeMs = statMtimeMs(lastPath);
        const bestMtimeMs = statMtimeMs(bestPath);
        const notesMtimeMs = statMtimeMs(notesPath);
        const logMtimeMs = logSig?.mtimeMs ?? 0;
        const logSize = logSig?.size ?? 0;
        const running = readRunningHeartbeat(climbDir, nowMs);
        const runningLogTail = readRunningLogTail(climbDir, 24);
        const runningLogMtimeMs = statMtimeMs(joinPath(climbDir, "running.log"));
        const latestMtimeMs = Math.max(
          cardSig.mtimeMs,
          logMtimeMs,
          lastMtimeMs,
          bestMtimeMs,
          runningLogMtimeMs,
          running ? running.startedAt * 1000 : 0,
        );

        const memo = !bypassCache ? climbStatMemo.get(climbDir) : undefined;
        if (
          memo &&
          memo.cardMtimeMs === cardSig.mtimeMs &&
          memo.cardSize === cardSig.size &&
          memo.logMtimeMs === logMtimeMs &&
          memo.logSize === logSize &&
          memo.notesMtimeMs === notesMtimeMs &&
          memo.bestMtimeMs === bestMtimeMs
        ) {
          const raceLanes = readRaceLanes(climbDir, memo.card, nowMs);
          parsedEntries.push({
            dirName,
            climbDir,
            card: memo.card,
            rows: memo.rows,
            summary: memo.summary,
            checks: memo.checks,
            breakdown: memo.breakdown,
            hasBestOutput: bestMtimeMs > 0,
            hasLastOutput: lastMtimeMs > 0,
            running,
            runningLogTail,
            raceLanes,
            latestMtimeMs,
          });
          continue;
        }

        const cardText = readFileSync(cardPath, "utf8");
        const card = parseCard(cardText);
        const logText = logSig ? readFileSync(logPath, "utf8") : "";
        const rows = logText === "" ? [] : parseLog(logText);
        const pendingTree = existsSync(joinPath(climbDir, "pending-tree"));
        const notesText = notesMtimeMs > 0 ? readLocalFile(notesPath).text : null;
        const summary = summarize(
          { card, rows, notes: notesText, notesMtimeMs: notesMtimeMs > 0 ? notesMtimeMs : null, pendingTree },
          0,
          nowMs,
        );
        const checks = Array.isArray(card.check) ? card.check : card.check === undefined ? [] : [card.check];
        const breakdown = bestMtimeMs > 0 ? parseBestBreakdown(readLocalFile(bestPath).text) : null;
        const raceLanes = readRaceLanes(climbDir, card, nowMs);

        if (climbStatMemo.size >= CLIMB_STAT_MEMO_MAX) {
          climbStatMemo.clear();
        }
        climbStatMemo.set(climbDir, {
          cardMtimeMs: cardSig.mtimeMs,
          cardSize: cardSig.size,
          logMtimeMs,
          logSize,
          notesMtimeMs,
          bestMtimeMs,
          card,
          rows,
          summary,
          checks,
          breakdown,
        });
        parsedEntries.push({
          dirName,
          climbDir,
          card,
          rows,
          summary,
          checks,
          breakdown,
          hasBestOutput: bestMtimeMs > 0,
          hasLastOutput: lastMtimeMs > 0,
          running,
          runningLogTail,
          raceLanes,
          latestMtimeMs,
        });
      } catch (error) {
        warnings.push(
          `Failed to read climb ${dirName} in ${root}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
    }

    // Identify canonical climbs (folder name === card.name) and any sibling fixture folders
    // referenced in their check/guard/holdout/lock commands (e.g., `.hill-climb/unit-count-bench/`).
    const canonicalNames = new Set(
      parsedEntries.filter((e) => !e.card.name || e.card.name === e.dirName).map((e) => e.dirName),
    );
    const referencedSiblingDirs = new Set<string>();
    const refRegex = /\.hill-climb\/([^/\s"'`]+)/g;
    for (const entry of parsedEntries) {
      if (!canonicalNames.has(entry.dirName)) continue;
      const card = entry.card;
      const texts = [...entry.checks, ...(card.guards ?? []), ...(card.lock ?? []), ...(card.holdout ? [card.holdout] : [])];
      for (const text of texts) {
        for (const match of text.matchAll(refRegex)) {
          const refDir = match[1];
          if (refDir && refDir !== entry.dirName && refDir !== "engine" && refDir !== "kits" && refDir !== "bridge") {
            referencedSiblingDirs.add(refDir);
          }
        }
      }
    }

    for (const {
      dirName: name,
      climbDir,
      card,
      rows: allRows,
      summary,
      checks,
      breakdown,
      hasBestOutput,
      hasLastOutput,
      running,
      runningLogTail,
      raceLanes,
      latestMtimeMs,
    } of parsedEntries) {
      const cardName = card.name?.trim() || name;
      // Skip orphaned/moved fixture directories that still contain a stale card.json from an earlier init
      // (folder name != card.name when the real climb exists alongside it, is referenced as fixtures, or has no log).
      if (
        cardName !== name &&
        (canonicalNames.has(cardName) || referencedSiblingDirs.has(name) || allRows.length === 0)
      ) {
        continue;
      }
      const rows: ScannedClimbRow[] =
        rowLimit === 0
          ? []
          : allRows.slice(-rowLimit).map((r) => ({
              kind: r.kind,
              step: typeof r.step === "number" && Number.isFinite(r.step) ? r.step : null,
              result: r.result ?? null,
              score: typeof r.score === "number" ? r.score : null,
              devScore: typeof r.dev_score === "number" && Number.isFinite(r.dev_score) ? r.dev_score : null,
              valScore: typeof r.val_score === "number" && Number.isFinite(r.val_score) ? r.val_score : null,
              idea: typeof r.idea === "string" ? redactSecrets(r.idea) : null,
              why: typeof r.why === "string" ? redactSecrets(r.why) : null,
              time: r.time ?? null,
              commit: typeof r.commit === "string" ? r.commit : null,
              seconds: typeof r.seconds === "number" && Number.isFinite(r.seconds) ? r.seconds : null,
              diffLines: typeof r.diff_lines === "number" && Number.isFinite(r.diff_lines) ? r.diff_lines : null,
              files: Array.isArray(r.files) ? r.files.filter((f): f is string => typeof f === "string") : undefined,
              deltaSummary: typeof r.delta_summary === "string" ? redactSecrets(r.delta_summary) : null,
              skeptic: typeof r.skeptic === "string" ? redactSecrets(r.skeptic) : null,
              prevScore: typeof r.prev_score === "number" && Number.isFinite(r.prev_score) ? r.prev_score : null,
              visible: typeof r.visible === "number" && Number.isFinite(r.visible) ? r.visible : null,
              statTest:
                r.stat_test && typeof r.stat_test === "object"
                  ? {
                      method: typeof r.stat_test.method === "string" ? r.stat_test.method : undefined,
                      pValue: typeof r.stat_test.p_value === "number" && Number.isFinite(r.stat_test.p_value) ? r.stat_test.p_value : null,
                      alpha: typeof r.stat_test.alpha === "number" && Number.isFinite(r.stat_test.alpha) ? r.stat_test.alpha : null,
                      sufficient: typeof r.stat_test.sufficient === "boolean" ? r.stat_test.sufficient : undefined,
                      significant: typeof r.stat_test.significant === "boolean" ? r.stat_test.significant : undefined,
                      n: typeof r.stat_test.n === "number" && Number.isFinite(r.stat_test.n) ? r.stat_test.n : null,
                      ciLow: typeof r.stat_test.ci_low === "number" && Number.isFinite(r.stat_test.ci_low) ? r.stat_test.ci_low : null,
                      ciHigh: typeof r.stat_test.ci_high === "number" && Number.isFinite(r.stat_test.ci_high) ? r.stat_test.ci_high : null,
                    }
                  : null,
              holdoutMode: typeof r.holdout_mode === "string" ? r.holdout_mode : null,
              earlyStopped: r.early_stopped === true,
              runsSaved: typeof r.runs_saved === "number" && Number.isFinite(r.runs_saved) ? r.runs_saved : null,
              simpler: r.simpler === true,
              complexityDelta:
                r.complexity_delta && typeof r.complexity_delta === "object"
                  ? {
                      lines: typeof r.complexity_delta.lines === "number" ? r.complexity_delta.lines : 0,
                      regexes: typeof r.complexity_delta.regexes === "number" ? r.complexity_delta.regexes : 0,
                    }
                  : null,
              archiveCell: typeof r.archive_cell === "string" && r.archive_cell.trim() ? r.archive_cell.trim() : null,
              thresholdoutTriggered: typeof r.thresholdout_triggered === "boolean" ? r.thresholdout_triggered : null,
              values:
                r.values && typeof r.values === "object"
                  ? Object.fromEntries(
                      Object.entries(r.values).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
                    )
                  : null,
              hypervolume: typeof r.hypervolume === "number" && Number.isFinite(r.hypervolume) ? r.hypervolume : null,
            }));
      const rawTargetText = card.target_text ?? null;
      const targetTextMatches =
        rawTargetText !== null &&
        (summary.target === null ||
          (Number.isFinite(Number(rawTargetText)) && Math.abs(Number(rawTargetText) - summary.target) < 1e-9));
      const hasRunningLane = raceLanes.some((l) => l.status === "running");
      const isLive =
        Boolean(running) ||
        hasRunningLane ||
        ((summary.verdict === "climbing" || summary.verdict === "plateau") &&
          latestMtimeMs > 0 &&
          nowMs - latestMtimeMs <= LIVE_RECENCY_MS);
      const rawNotes = includeNotes ? readLocalFile(joinPath(climbDir, "notes.md")).text : null;
      const notes = rawNotes === null ? null : redactSecrets(rawNotes);
      const behindBase = branchBehindBase(root, card.branch ?? branch, card.base);
      const branchWarning =
        behindBase > 0 && (card.branch ?? branch) && card.base
          ? `${card.branch ?? branch} is ${behindBase} commit${behindBase === 1 ? "" : "s"} behind ${card.base} — merge or rebase ${card.base} before landing.`
          : null;
      const updatedAt =
        allRows[allRows.length - 1]?.time ??
        (latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : latestMtimeIso(climbDir));
      climbs.push({
        id: `${root}::${name}`,
        name,
        status: "active",
        origin,
        isLive,
        directory: root,
        worktreeName,
        workerLabel,
        isMainCheckout: isMain,
        conversationId,
        branch: card.branch ?? branch,
        base: card.base ?? null,
        goal: typeof card.goal === "string" ? redactSecrets(card.goal) : null,
        direction: card.direction,
        baseline: summary.baseline,
        devBaseline: summary.devBaseline,
        valBaseline: summary.valBaseline,
        best: summary.best,
        devBest: summary.devBest,
        valBest: summary.valBest,
        target: summary.target,
        targetText: targetTextMatches ? rawTargetText : null,
        holdoutTarget: summary.holdoutTarget,
        holdoutTargetMet: summary.holdoutTargetMet,
        devTargetReached: summary.devTargetReached,
        selectOn: summary.selectOn,
        val: card.val ? redactSecrets(card.val) : null,
        steps: summary.steps,
        kept: summary.kept,
        undone: Math.max(0, summary.steps - summary.kept),
        sinceGain: summary.sinceGain,
        verdict: summary.verdict,
        sparkline: summary.spark,
        check: checks.map(redactSecrets),
        probe: card.probe ? redactSecrets(card.probe) : null,
        guards: (card.guards ?? []).map(redactSecrets),
        holdout: card.holdout ? redactSecrets(card.holdout) : null,
        holdoutEvery: summary.holdoutEvery,
        locked: card.lock ?? [],
        scoreMode: card.score_mode ?? "failure-count",
        rows,
        notes,
        bestCommit: card.best.commit?.trim() || null,
        preparedFiles: 0,
        preparedSampleFiles: [],
        started: typeof card.started === "number" && Number.isFinite(card.started) ? card.started : null,
        updatedAt,
        running,
        runningLogTail,
        raceLanes,
        avgCheckSeconds: summary.checkSeconds,
        keptSinceHoldout: summary.keptSinceHoldout,
        relockCount: summary.relockCount,
        behindBase,
        notesStaleSteps: summary.notesStaleSteps,
        holdoutGain: summary.holdoutGain,
        transferRatio: summary.transferRatio,
        health: {
          overfitWarning: summary.holdoutWarning,
          lowTransferWarning: summary.lowTransferWarning,
          holdoutPlateauWarning: summary.holdoutPlateauWarning,
          gapWideningWarning: summary.gapWideningWarning,
          holdoutCheckpointWarning: summary.holdoutCheckpointWarning,
          thrashWarning: summary.thrashWarning,
          stallWarning: summary.stallWarning,
          notesWarning: summary.notesWarning,
          probeWarning: summary.probeWarning,
          branchWarning,
        },
        breakdown,
        paretoFront: readParetoFront(climbDir),
        archiveSummary: readArchiveSummary(climbDir, card.direction),
        telemetrySummary: readTelemetrySummary(climbDir),
        cacheStats: readEvalCacheStats(climbDir),
        sliceSummary: readSliceSummary(climbDir),
        vaultStatus: readVaultStatus(card as unknown as Record<string, unknown>, allRows as unknown as Array<Record<string, unknown>>, climbDir),
        attestation: readAttestationSummary(climbDir),
        statTest: typeof card.stat_test === "string" && card.stat_test.trim() ? card.stat_test.trim() : null,
        alpha: typeof card.alpha === "number" && Number.isFinite(card.alpha) ? card.alpha : null,
        raceEarlyStop: Boolean(card.race_early_stop),
        autoMinGain: Boolean(card.auto_min_gain),
        preferSimpler: Boolean(card.prefer_simpler),
        objectives: Array.isArray(card.objectives) ? card.objectives : null,
        hasBestOutput,
        hasLastOutput,
      });
    }

    for (const name of found.prepared) {
      if (name === "bridge" || referencedSiblingDirs.has(name)) continue;
      const dir = joinPath(baseStateDir, name);
      const { count, samples, maxMtimeMs } = collectSampleFiles(dir);
      const running = readRunningHeartbeat(dir, nowMs);
      const runningLogTail = readRunningLogTail(dir, 24);
      const isLive = Boolean(running) || (maxMtimeMs > 0 && nowMs - maxMtimeMs <= LIVE_RECENCY_MS);
      climbs.push({
        id: `${root}::${name}`,
        name,
        status: "prepared",
        origin,
        isLive,
        directory: root,
        worktreeName,
        workerLabel,
        isMainCheckout: isMain,
        conversationId,
        branch,
        goal: null,
        direction: null,
        baseline: null,
        best: null,
        target: null,
        targetText: null,
        steps: 0,
        kept: 0,
        undone: 0,
        sinceGain: 0,
        verdict: "preparing",
        sparkline: "",
        check: [],
        guards: [],
        holdout: null,
        locked: [],
        scoreMode: null,
        rows: [],
        notes: null,
        bestCommit: null,
        preparedFiles: count,
        preparedSampleFiles: samples,
        updatedAt: maxMtimeMs > 0 ? new Date(maxMtimeMs).toISOString() : latestMtimeIso(dir),
        running,
        runningLogTail,
        raceLanes: [],
      });
    }
  }

  const timeMs = (v: string | null): number => {
    if (!v) return 0;
    const ms = Date.parse(v.includes("T") ? v : v.replace(" ", "T"));
    return Number.isFinite(ms) ? ms : 0;
  };
  const originRank = (o: ScannedClimb["origin"]): number => (o === "antigravity" ? 0 : o === "checkout" ? 1 : 2);
  const isActivelyRunning = (c: ScannedClimb): boolean =>
    Boolean(c.running) || Boolean(c.raceLanes?.some((l) => l.status === "running"));

  climbs.sort((a, b) => {
    if (isActivelyRunning(a) !== isActivelyRunning(b)) return isActivelyRunning(a) ? -1 : 1;
    if (originRank(a.origin) !== originRank(b.origin)) return originRank(a.origin) - originRank(b.origin);
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return timeMs(b.updatedAt) - timeMs(a.updatedAt) || a.name.localeCompare(b.name);
  });

  const currentCount = climbs.filter((c) => c.origin !== "archived" || c.isLive).length;
  const archivedCount = climbs.length - currentCount;

  const result: ScannedProjectClimbs = {
    projectDirectory: normalizedMain,
    engineInstalled,
    engineDrift: checkEngineDrift(normalizedMain).status,
    worktreesScanned: worktrees.length,
    currentCount,
    archivedCount,
    climbs,
    warnings,
  };
  scanCache.set(cacheKey, { at: Date.now(), fp: currentFp || repoFastFingerprint(normalizedMain), value: result });
  return result;
}
