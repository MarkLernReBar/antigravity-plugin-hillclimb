import correctnessKit from "../../assets/kits/correctness/kit.json"
import latencyKit from "../../assets/kits/latency-cost/kit.json"
import retrievalKit from "../../assets/kits/retrieval/kit.json"
import agentKit from "../../assets/kits/agent-outcomes/kit.json"
import tuningKit from "../../assets/kits/tuning/kit.json"
import flowUxKit from "../../assets/kits/flow-ux/kit.json"
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Outcome } from '../model.js'
import type { RepoRig, Rig, SearchRig } from '../search-bridge.js'

// ---------------------------------------------------------------------------
// The shipped kits
// ---------------------------------------------------------------------------

/** `kit.json` as shipped in `assets/kits/<id>/`. */
export interface KitMeta {
  id: string
  title: string
  summary: string
  goal: string
  metric: string
  metricLabel: string
  unit: string
  /** The adapter's own word for what the number is: count, percentile, rank, … */
  scoreMode: string
  direction: 'min' | 'max'
  targetGuidance: string
  /** `score.py` invocation with `{kit}`, `{manifest}`, `{holdout}`, `{candidate}`. */
  check: string
  /** The disjoint holdout invocation, same placeholders. */
  holdout?: string
  guards: string[]
  guardDetails?: Record<string, string>
  /** The kit's own fixture baseline. Not the project's baseline. */
  baseline: { fixture: string; expected: number | null }
  knownBad: Array<{ id: string; fixture: string; expect: 'worse' | 'rejected' | 'guard_fail'; guard?: string }>
  repeats: { runs: number; maxSpread: number; why: string }
  data: { manifest: string; holdout: string; sample: boolean; label: string }
  notes: string
}

export const KITS: readonly KitMeta[] = [correctnessKit, latencyKit, retrievalKit, agentKit, tuningKit, flowUxKit].map(kit => {
  if (kit.direction !== "min" && kit.direction !== "max") throw new Error("Invalid direction in " + kit.id);
  const knownBad = kit.knownBad.map(control => {
    const expect = control.expect;
    if (expect !== "worse" && expect !== "rejected" && expect !== "guard_fail") {
      throw new Error("Invalid known-bad expectation in " + kit.id);
    }
    return { ...control, expect } as KitMeta["knownBad"][number];
  });
  const label = "label" in kit.data ? kit.data.label : "Packaged example";
  return { ...kit, direction: kit.direction, knownBad, data: { ...kit.data, label } };
});

export function kitById(id: string, kits: readonly KitMeta[] = KITS): KitMeta | null {
  return kits.find((kit) => kit.id === id) ?? null
}

/** Where the kits are installed in the project checkout. */
export const DEFAULT_KIT_ROOT = '.hill-climb/kits'

// ---------------------------------------------------------------------------
// The commands: the kit's CLI, the project's data
// ---------------------------------------------------------------------------

/**
 * Python's `shlex.quote`, which `preflight.py` uses. Byte-for-byte matters:
 * these strings are the commands a person reads and the engine runs.
 */
export function shellQuote(value: string): string {
  if (value === '') return "''"
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** Minimal POSIX shlex tokenizer for round-tripping kit commands back into the editor. */
export function splitShellArgs(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < command.length) {
        current += command[++i]!
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    inToken = true
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!
    } else {
      current += ch
    }
  }
  if (inToken) tokens.push(current)
  return tokens
}

export interface KitInputs {
  kitRoot: string
  /** The project's data directory: its own kit.json, manifest, holdout, fixtures. */
  dataDir: string
  /** The project command that writes validation JSON rows to stdout. */
  candidate: string
  /** The command for the held-out split; the kit's holdout command runs it. */
  holdoutCandidate: string
  /** The project's holdout manifest; defaults to the kit's own name in the data dir. */
  holdoutPath: string
}

const trimSlash = (path: string): string => path.replace(/\/+$/, '')

/** Where the kits are installed, and this kit's folder inside it. */
export function kitDir(kit: KitMeta, kitRoot: string): string {
  return `${trimSlash(kitRoot)}/${kit.id}`
}

/** The project's manifest and holdout, named by the kit's own descriptor. */
export function manifestPath(kit: KitMeta, inputs: KitInputs): string {
  return `${trimSlash(inputs.dataDir)}/${kit.data.manifest}`
}

export function holdoutPathOf(kit: KitMeta, inputs: KitInputs): string {
  return inputs.holdoutPath.trim() === '' ? `${trimSlash(inputs.dataDir)}/${kit.data.holdout}` : inputs.holdoutPath.trim()
}

/** `preflight.py`'s `substitute()`: kit dir verbatim, everything else quoted. */
function substitute(
  template: string,
  kit: KitMeta,
  inputs: KitInputs,
  candidate: string,
  holdout: { path: string; placeholder: string } | null,
): string {
  return template
    .replace(/\{kit\}/g, kitDir(kit, inputs.kitRoot))
    .replace(/\{manifest\}/g, shellQuote(manifestPath(kit, inputs)))
    .replace(/\{holdout\}/g, holdout === null ? '<holdout>' : shellQuote(holdout.path))
    .replace(/\{candidate\}/g, candidate === '' ? '<candidate>' : shellQuote(candidate))
}

export interface KitCommands {
  score: string
  guards: Record<string, string>
  /** Single-pass command validating every guard in one candidate run. */
  allGuards: string
  /** The holdout invocation: scored on the held-out split, run by its own command. */
  holdout: string | null
  /** The preflight the worker runs before `init`; the shipped CLI is the whole proof. */
  preflight: string
}

export function kitCommands(kit: KitMeta, inputs: KitInputs): KitCommands {
  const score = substitute(kit.check, kit, inputs, inputs.candidate, null)
  const guards: Record<string, string> = {}
  for (const guard of kit.guards) guards[guard] = `${score} --guard ${shellQuote(guard)}`
  const allGuards = `${score} --all-guards`
  const preflight = [
    'python3',
    shellQuote(`${trimSlash(inputs.kitRoot)}/preflight.py`),
    'preflight',
    '--kit',
    shellQuote(kit.id),
    '--data',
    shellQuote(inputs.dataDir),
    '--candidate',
    shellQuote(inputs.candidate),
    '--holdout-candidate',
    shellQuote(inputs.holdoutCandidate),
    // A kit with a holdout step has a configured holdout manifest; pass it so
    // preflight validates the real file instead of the default holdout.json.
    ...(kit.holdout === undefined ? [] : ['--holdout', shellQuote(holdoutPathOf(kit, inputs))]),
  ].join(' ')
  return {
    score,
    guards,
    allGuards,
    holdout:
      kit.holdout === undefined
        ? null
        : substitute(kit.holdout, kit, inputs, inputs.holdoutCandidate, { path: holdoutPathOf(kit, inputs), placeholder: '<holdout candidate>' }),
    preflight,
  }
}

/** The files a step may not edit: the project's data and the kit that scores it. */
export function lockPaths(kit: KitMeta, inputs: KitInputs): string[] {
  const paths = [inputs.dataDir.trim(), holdoutPathOf(kit, inputs), kitDir(kit, inputs.kitRoot)].filter((path) => path !== '')
  return [...new Set(paths)]
}

const normalize = (path: string): string => path.trim().replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '')

/**
 * The packaged example is refused as project data. `preflight.py` itself needs
 * `--data <dir>/kit.json` with `data.sample: false` and its own baseline and
 * known-bad fixtures; a verifier pointed at the kit folder would certify the
 * sample, never the project.
 */
export function isPackagedSample(kit: KitMeta, inputs: KitInputs): boolean {
  const data = normalize(inputs.dataDir)
  return data === '' || data === normalize(kitDir(kit, inputs.kitRoot)) || data === normalize(trimSlash(inputs.kitRoot))
}

// ---------------------------------------------------------------------------
// The form, as data
// ---------------------------------------------------------------------------


export interface Draft {
  kit: string
  engine: 'repo' | 'search'
  kitRoot: string
  /** The project's own data directory: its kit.json, manifest, holdout, fixtures. */
  dataDir: string
  /** The project's holdout manifest; blank means the kit's own name in the data dir. */
  holdoutPath: string
  /** The validation command, and the separate held-out command. */
  candidate: string
  holdoutCandidate: string
  /** Which of the kit's guards run on every step. */
  guards: Record<string, boolean>
  /** Criteria this verifier is asserted to cover. */
  covers: Record<string, boolean>
  scoreMode: 'numeric' | 'failure-count'
  /** True once a person or a kit made the meaning a decision; legacy rigs stay quiet. */
  scoreModeChosen: boolean
  direction: 'min' | 'max'
  target: string
  runs: string
  minGain: string
  paired: boolean
  hard: boolean
  maxSteps: string
  maxHours: string
  after: 'stop' | 'raise'
  name: string
  /** Hand-written verifiers keep their own fields; a kit generates them. */
  check: string
  score: string
  guard: string
  lock: string
  holdout: string
  preflight: string
  // 3-split & v0.13.0+ SOTA verification controls (repo engine)
  val: string
  selectOn: '' | 'dev' | 'val' | 'min'
  holdoutTarget: string
  holdoutVault: string
  holdoutBudget: string
  thresholdout: boolean
  thresholdoutTol: string
  thresholdoutNoise: string
  statTest: '' | 'bootstrap' | 'permutation' | 'mcnemar' | 'wilcoxon'
  alpha: string
  raceEarlyStop: boolean
  autoMinGain: boolean
  objectives: string
  preferSimpler: boolean
  showAdvanced?: boolean
  problemId: string
  metric: string
  verifier: string
  baseline: string
  budget: string
  agent: string
  model: string
  parallelSearches: string
  climber: 'greedy' | 'openevolve' | 'gepa'
  tuner: 'random' | 'optuna'
  features: string
  tuneBudget: string
}

export function emptyDraft(engine: 'repo' | 'search'): Draft {
  return {
    kit: '',
    engine,
    kitRoot: DEFAULT_KIT_ROOT,
    dataDir: '',
    holdoutPath: '',
    candidate: '',
    holdoutCandidate: '',
    guards: {},
    covers: {},
    scoreMode: 'failure-count',
    scoreModeChosen: false,
    direction: engine === 'repo' ? 'min' : 'max',
    target: '',
    runs: '',
    minGain: '',
    paired: false,
    hard: false,
    maxSteps: '',
    maxHours: '',
    after: 'stop',
    name: '',
    check: '',
    score: '',
    guard: '',
    lock: '',
    holdout: '',
    preflight: '',
    val: '',
    selectOn: '',
    holdoutTarget: '',
    holdoutVault: '',
    holdoutBudget: '',
    thresholdout: false,
    thresholdoutTol: '',
    thresholdoutNoise: '',
    statTest: '',
    alpha: '',
    raceEarlyStop: false,
    autoMinGain: false,
    objectives: '',
    preferSimpler: false,
    problemId: '',
    metric: '',
    verifier: '',
    baseline: '',
    budget: '',
    agent: '',
    model: '',
    parallelSearches: '',
    climber: 'greedy',
    tuner: 'random',
    features: '',
    tuneBudget: '',
  }
}

const KIT_DEFAULTS: Record<string, { target: string; minGain: string; runner: string }> = {
  'flow-ux': { target: '8.0', minGain: '0.15', runner: 'run_flows.py' },
  // `cases_correct` counts cases (sample baseline 5): the bar is a count, not a ratio.
  correctness: { target: '10', minGain: '1', runner: 'run_eval.py' },
  retrieval: { target: '0.85', minGain: '0.01', runner: 'run_eval.py' },
  // `tasks_completed` counts tasks (sample baseline 3): likewise a count.
  'agent-outcomes': { target: '5', minGain: '1', runner: 'run_eval.py' },
  'latency-cost': { target: '100', minGain: '2%', runner: 'run_bench.py' },
  // `validation_objective` is minimised (sample baseline 11.8 ms), so the bar sits below it.
  tuning: { target: '10', minGain: '0.1', runner: 'run_eval.py' },
}

function outcomeSlug(key: string): string {
  return (
    key
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'ux-flow'
  )
}

export function starterKitInputs(kit: KitMeta, outcome?: Outcome): { dataDir: string; candidate: string; holdoutCandidate: string } {
  const slug = outcome ? outcomeSlug(outcome.key) : kit.id
  const defaults = KIT_DEFAULTS[kit.id] ?? { target: '', minGain: '0', runner: 'run_eval.py' }
  const dataDir = `.hill-climb/${slug}`
  return {
    dataDir,
    candidate: `python3 ${dataDir}/${defaults.runner} --split dev`,
    holdoutCandidate: `python3 ${dataDir}/${defaults.runner} --split holdout`,
  }
}

/** Choosing a kit sets what the kit decides: direction, guards, repeats, meaning, and starter defaults. */
export function draftForKit(draft: Draft, kit: KitMeta, outcome?: Outcome): Draft {
  const guards: Record<string, boolean> = {}
  for (const guard of kit.guards) guards[guard] = true
  const defaults = KIT_DEFAULTS[kit.id]
  const starter = outcome ? starterKitInputs(kit, outcome) : null
  const prevKit = draft.kit ? kitById(draft.kit) : null
  const prevDefaults = prevKit ? KIT_DEFAULTS[prevKit.id] : undefined
  const prevStarter = prevKit && outcome ? starterKitInputs(prevKit, outcome) : null
  const switchingKit = prevKit !== null && prevKit.id !== kit.id
  const hasCovered = Object.values(draft.covers).some(Boolean)
  const covers =
    !hasCovered && outcome && outcome.criteria.length > 0
      ? Object.fromEntries(outcome.criteria.map((c) => [c.id, true]))
      : draft.covers
  const replaceTarget = draft.target.trim() === '' || (switchingKit && prevDefaults !== undefined && draft.target.trim() === prevDefaults.target)
  const replaceMinGain = draft.minGain === '' || draft.minGain === '0' || (switchingKit && prevDefaults !== undefined && draft.minGain.trim() === prevDefaults.minGain)
  const replaceDataDir = draft.dataDir.trim() === '' || (switchingKit && prevStarter !== null && draft.dataDir.trim() === prevStarter.dataDir)
  const replaceCandidate = draft.candidate.trim() === '' || (switchingKit && prevStarter !== null && draft.candidate.trim() === prevStarter.candidate)
  const replaceHoldout = draft.holdoutCandidate.trim() === '' || (switchingKit && prevStarter !== null && draft.holdoutCandidate.trim() === prevStarter.holdoutCandidate)
  return {
    ...draft,
    kit: kit.id,
    engine: 'repo',
    direction: kit.direction,
    guards,
    covers,
    // A kit's adapter always prints a number the score must contain; that is a
    // required observation, never the failure-count reading.
    scoreMode: 'numeric',
    scoreModeChosen: true,
    runs: String(kit.repeats.runs),
    target: replaceTarget && defaults ? defaults.target : draft.target,
    minGain: replaceMinGain && defaults ? defaults.minGain : draft.minGain === '' ? '0' : draft.minGain,
    dataDir: replaceDataDir && starter ? starter.dataDir : draft.dataDir,
    candidate: replaceCandidate && starter ? starter.candidate : draft.candidate,
    holdoutCandidate: replaceHoldout && starter ? starter.holdoutCandidate : draft.holdoutCandidate,
    objectives: '',
  }
}

/** Reconstruct kit editor fields from a saved kit-configured RepoRig so re-editing preserves kit mode. */
function detectKitFromRig(existing: RepoRig): Partial<Draft> | null {
  if (!existing.preflight) return null
  const tokens = splitShellArgs(existing.preflight)
  const preflightIdx = tokens.findIndex((t) => t === 'preflight')
  if (preflightIdx < 1) return null
  const scriptPath = tokens[preflightIdx - 1] ?? ''
  if (!scriptPath.endsWith('preflight.py')) return null
  const flagValue = (flag: string): string => {
    const idx = tokens.indexOf(flag, preflightIdx + 1)
    return idx >= 0 && idx + 1 < tokens.length ? tokens[idx + 1]! : ''
  }
  const kitId = flagValue('--kit')
  const kit = kitById(kitId)
  if (!kit) return null
  const dataDir = flagValue('--data')
  const candidate = flagValue('--candidate')
  const holdoutCandidate = flagValue('--holdout-candidate')
  if (!dataDir || !candidate) return null
  const kitRoot = scriptPath.replace(/\/preflight\.py$/, '') || DEFAULT_KIT_ROOT
  const guards: Record<string, boolean> = {}
  for (const g of kit.guards) guards[g] = false
  let sawGuardFlag = false
  for (const cmd of existing.guard) {
    const gTokens = splitShellArgs(cmd)
    if (gTokens.includes('--all-guards')) {
      for (const g of kit.guards) guards[g] = true
      sawGuardFlag = true
    }
    for (let i = 0; i < gTokens.length - 1; i++) {
      if (gTokens[i] === '--guard' && gTokens[i + 1]! in guards) {
        guards[gTokens[i + 1]!] = true
        sawGuardFlag = true
      }
    }
  }
  if (!sawGuardFlag) {
    for (const g of kit.guards) guards[g] = true
  }
  let holdoutPath = ''
  if (existing.holdout) {
    const hTokens = splitShellArgs(existing.holdout)
    const hIdx = hTokens.indexOf('--holdout')
    const explicit = hIdx >= 0 && hIdx + 1 < hTokens.length ? hTokens[hIdx + 1]! : ''
    const defaultHoldout = `${trimSlash(dataDir)}/${kit.data.holdout}`
    if (explicit && explicit !== defaultHoldout) {
      holdoutPath = explicit
    }
  }
  return {
    kit: kit.id,
    kitRoot,
    dataDir,
    candidate,
    holdoutCandidate,
    holdoutPath,
    guards,
  }
}

/** A stored rig as the editor's strings. */
export function seedDraft(existing: Rig | null, engine: 'repo' | 'search'): Draft {
  const draft = emptyDraft(engine)
  if (existing === null) return draft
  const covered = (): Record<string, boolean> => Object.fromEntries((existing.criterionIds ?? []).map((id) => [id, true]))
  if (existing.engine === 'repo') {
    const kitFields = detectKitFromRig(existing)
    return {
      ...draft,
      ...(kitFields ?? {}),
      covers: covered(),
      preflight: existing.preflight ?? '',
      // Without a recorded meaning, read it off what the stored rig does: a
      // pattern that may match nothing is the count convention; no pattern
      // means the check has to print the number.
      scoreModeChosen: existing.scoreMode !== undefined,
      scoreMode: existing.scoreMode ?? ((existing.score ?? []).length > 0 ? 'failure-count' : 'numeric'),
      engine: 'repo',
      check: existing.check.join('\n'),
      score: (existing.score ?? []).join('\n'),
      direction: existing.direction,
      target: String(existing.target),
      guard: existing.guard.join('\n'),
      lock: existing.lock.join('\n'),
      holdout: existing.holdout,
      runs: existing.runs === undefined ? '' : String(existing.runs),
      minGain: existing.minGain ?? '',
      paired: existing.paired === true,
      hard: existing.hard === true,
      maxSteps: existing.maxSteps === undefined ? '' : String(existing.maxSteps),
      maxHours: existing.maxHours === undefined ? '' : String(existing.maxHours),
      after: existing.after ?? 'stop',
      name: existing.name ?? '',
      val: existing.val ?? '',
      selectOn: existing.selectOn ?? '',
      holdoutTarget: existing.holdoutTarget === undefined ? '' : String(existing.holdoutTarget),
      holdoutVault: existing.holdoutVault ?? '',
      holdoutBudget: existing.holdoutBudget === undefined ? '' : String(existing.holdoutBudget),
      thresholdout: existing.thresholdout === true,
      thresholdoutTol: existing.thresholdoutTol === undefined ? '' : String(existing.thresholdoutTol),
      thresholdoutNoise: existing.thresholdoutNoise === undefined ? '' : String(existing.thresholdoutNoise),
      statTest: existing.statTest ?? '',
      alpha: existing.alpha === undefined ? '' : String(existing.alpha),
      raceEarlyStop: existing.raceEarlyStop === true,
      autoMinGain: existing.autoMinGain === true,
      objectives: existing.objectives ?? '',
      preferSimpler: existing.preferSimpler === true,
    }
  }
  const climber = existing.climber
  return {
    ...draft,
    covers: covered(),
    engine: 'search',
    problemId: existing.problemId,
    metric: existing.metric,
    direction: existing.higherIsBetter ? 'max' : 'min',
    target: String(existing.target),
    verifier: existing.verifier,
    baseline: existing.baseline,
    budget: existing.budget ?? '',
    agent: existing.agent ?? '',
    model: existing.model ?? '',
    parallelSearches: existing.parallelSearches === undefined ? '' : String(existing.parallelSearches),
    climber: climber?.name ?? 'greedy',
    tuner: climber?.tuner ?? 'random',
    features: (climber?.featureDimensions ?? []).join(', '),
    tuneBudget: climber?.tuneBudget === undefined ? '' : String(climber.tuneBudget),
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface FieldError {
  /** The control's element id, so the first one can take focus. */
  field: string
  message: string
}

const linesOf = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

const numeric = (text: string): number | null => {
  if (text.trim() === '') return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

const integer = (text: string): number | null => {
  const value = numeric(text)
  return value !== null && Number.isInteger(value) ? value : null
}

export function covered(draft: Draft): string[] {
  return Object.keys(draft.covers)
    .filter((id) => draft.covers[id])
    .sort()
}

export function selectedGuards(draft: Draft, kit: KitMeta): string[] {
  return kit.guards.filter((guard) => draft.guards[guard] === true)
}

const MIN_GAIN = /^(?:\d+(?:\.\d*)?|\.\d+)%?$/
const BUDGET = /^\d+(?:\.\d+)?[smh]$/
const PROBLEM_ID = /^[a-z0-9][a-z0-9._-]*$/

/** The draft's kit inputs, as the command builder wants them. */
export function inputsOf(draft: Draft): KitInputs {
  return {
    kitRoot: draft.kitRoot.trim() === '' ? DEFAULT_KIT_ROOT : draft.kitRoot.trim(),
    dataDir: draft.dataDir.trim(),
    candidate: draft.candidate.trim(),
    holdoutCandidate: draft.holdoutCandidate.trim(),
    holdoutPath: draft.holdoutPath.trim(),
  }
}

export function validateDraft(draft: Draft, outcome: Outcome, kit: KitMeta | null, existing: Rig | null = null): FieldError[] {
  const errors: FieldError[] = []
  const need = (field: string, message: string): void => {
    errors.push({ field, message })
  }

  if (draft.kit !== '' && kit === null) need('kit', 'That kit is not installed here; choose another or configure the verifier by hand.')
  if (existing === null && outcome.criteria.length > 0 && covered(draft).length === 0) {
    need('covers', 'Say which criteria these checks cover before saving a new verifier.')
  }
  if (numeric(draft.target) === null) need('target', 'Give the bar as a number: the score that means done.')

  if (draft.engine === 'repo' && kit !== null) {
    // The project's data directory, not the kit's packaged example.
    if (draft.dataDir.trim() === '') need('dataDir', 'Give your project’s data directory: it holds a kit.json with data.sample false, the manifest, the holdout and the project’s own fixtures.')
    else if (isPackagedSample(kit, inputsOf(draft))) {
      need('dataDir', `That is the kit’s packaged example (${kit.data.label.toLowerCase()}). Name your project’s own data directory: the shipped CLI refuses a directory without a project kit.json.`)
    }
    if (draft.candidate.trim() === '') need('candidate', 'Give the project command that writes validation JSON rows to stdout.')
    if (draft.holdoutCandidate.trim() === '') need('holdoutCandidate', 'Give the command for the held-out split. The kit scores the holdout with its own command, never the visible one.')
    if (selectedGuards(draft, kit).length === 0) need('guards', 'Keep at least one guard: the conditions that must stay true whatever the score does.')
  }

  if (draft.engine === 'repo' && kit === null) {
    if (linesOf(draft.check).length === 0) need('check', 'Give at least one scoring command.')
    if (linesOf(draft.guard).length === 0) need('guard', 'Give at least one guard: the commands that must keep passing.')
    if (linesOf(draft.lock).length === 0) need('lock', 'Lock the check and its fixtures, so a step cannot edit what scores it.')
    if (draft.holdout.trim() === '') need('holdout', 'Give the holdout check: the cases the climber never sees.')
    if (draft.scoreMode === 'failure-count' && linesOf(draft.score).length === 0) {
      need('score', 'Count mode reads a number from a pattern, usually one that matches nothing when nothing failed. Give the pattern, or switch to a required measurement.')
    }
    const patterns = linesOf(draft.score)
    if (patterns.length > 1 && patterns.length !== linesOf(draft.check).length) {
      need('score', `Give one pattern for all checks, or one per check: ${patterns.length} for ${linesOf(draft.check).length}.`)
    }
  }

  if (draft.engine === 'repo') {
    if (draft.name.trim() !== '' && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(draft.name.trim())) {
      need('name', 'Climb name is lowercase letters, digits and dashes, at most 41 characters.')
    }
    const runs = integer(draft.runs)
    if (draft.runs.trim() !== '' && (runs === null || runs < 1 || runs > 1000)) need('runs', 'Runs is a whole number between 1 and 1000.')
    if (draft.minGain.trim() !== '' && !MIN_GAIN.test(draft.minGain.trim())) need('minGain', 'Minimum gain is a number or a percentage, like 1.5 or 2%.')
    if (draft.paired && runs !== null && runs < 2) need('runs', 'Paired measurement alternates candidate and incumbent, so it needs at least 2 runs per score.')
    const maxStepsNum = integer(draft.maxSteps)
    if (draft.maxSteps.trim() !== '' && (maxStepsNum === null || maxStepsNum < 1 || maxStepsNum > 100_000)) need('maxSteps', 'Max steps is a whole number between 1 and 100000.')
    const maxHoursNum = numeric(draft.maxHours)
    if (draft.maxHours.trim() !== '' && (maxHoursNum === null || maxHoursNum <= 0 || maxHoursNum > 8760)) need('maxHours', 'Max hours is a positive number up to 8760.')
    if (draft.hard && draft.maxSteps.trim() === '' && draft.maxHours.trim() === '') need('maxSteps', 'A hard stop needs a step or an hour limit to stop at.')
    if (draft.holdoutTarget.trim() !== '' && numeric(draft.holdoutTarget) === null) need('holdoutTarget', 'Holdout target must be a number.')
    const hbNum = integer(draft.holdoutBudget)
    if (draft.holdoutBudget.trim() !== '' && (hbNum === null || hbNum < 1 || hbNum > 1000)) need('holdoutBudget', 'Holdout budget is a whole number between 1 and 1000.')
    const thTolNum = numeric(draft.thresholdoutTol)
    if (draft.thresholdoutTol.trim() !== '' && (thTolNum === null || thTolNum <= 0 || thTolNum > 1000)) need('thresholdoutTol', 'Thresholdout tolerance must be a positive number up to 1000.')
    const thNoiseNum = numeric(draft.thresholdoutNoise)
    if (draft.thresholdoutNoise.trim() !== '' && (thNoiseNum === null || thNoiseNum < 0 || thNoiseNum > 1000)) need('thresholdoutNoise', 'Thresholdout noise scale must be between 0 and 1000.')
    if (draft.alpha.trim() !== '') {
      const a = numeric(draft.alpha)
      if (a === null || a <= 0 || a >= 0.5) need('alpha', 'Significance alpha must be between 0 and 0.5 (e.g. 0.05).')
    }
    if ((draft.selectOn === 'val' || draft.selectOn === 'min') && draft.val.trim() === '') {
      need('val', 'Selecting on val or min requires a blind validation command.')
    }
    if (draft.paired && (draft.selectOn === 'val' || draft.selectOn === 'min')) {
      need('selectOn', 'Paired measurement is only supported with select-on dev.')
    }
    if (kit === null && draft.objectives.trim() !== '') {
      const parts = draft.objectives.split(',').map((s) => s.trim()).filter(Boolean)
      const seenObj = new Set<string>()
      let badObj = false
      for (const p of parts) {
        const idx = p.indexOf(':')
        const nm = idx > 0 ? p.slice(0, idx).trim() : ''
        const dr = idx > 0 ? p.slice(idx + 1).trim() : ''
        if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(nm) || (dr !== 'max' && dr !== 'min') || seenObj.has(nm)) {
          badObj = true
          break
        }
        seenObj.add(nm)
      }
      if (badObj || seenObj.size < 2) {
        need('objectives', 'Objectives must list at least 2 unique <name>:max|min pairs (e.g. accuracy:max,latency_ms:min).')
      }
      if (draft.direction === 'min') {
        need('objectives', 'Multi-objective Pareto mode always maximizes hypervolume; set direction to max.')
      }
      if (draft.statTest !== '') {
        need('objectives', 'Multi-objective Pareto mode cannot combine with single-scalar stat-test.')
      }
    }
  } else {
    if (!PROBLEM_ID.test(draft.problemId.trim())) need('problemId', 'Problem id is lowercase letters, digits, dot, dash or underscore.')
    if (draft.metric.trim() === '') need('metric', 'Name the metric the verifier reports.')
    if (draft.verifier.trim() === '') need('verifier', 'Paste the verifier script: it prints the score.')
    if (draft.baseline.trim() === '') need('baseline', 'Paste the starting solution; it is scored as the baseline candidate.')
    if (draft.budget.trim() !== '' && !BUDGET.test(draft.budget.trim())) need('budget', 'Budget is a wall-clock span like 30m or 2h.')
    const ps = integer(draft.parallelSearches)
    if (draft.parallelSearches.trim() !== '' && (ps === null || ps < 1 || ps > 64)) {
      need('parallelSearches', 'Parallel searches is a whole number between 1 and 64.')
    }
    const featureList = draft.features.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
    if (featureList.length > 0 && draft.climber !== 'openevolve') {
      need('features', 'Feature dimensions are a MAP-Elites setting, and this climber has no grid.')
    } else if (featureList.length > 3 || featureList.some((f) => !/^[a-z0-9][a-z0-9_]*$/.test(f))) {
      need('features', 'Give 1 to 3 lowercase feature dimension names (letters, digits, underscores).')
    }
    const tb = integer(draft.tuneBudget)
    if (draft.tuneBudget.trim() !== '' && draft.climber === 'gepa') {
      need('tuneBudget', 'Tuning trials do not apply to the GEPA climber.')
    } else if (draft.tuneBudget.trim() !== '' && (tb === null || tb < 0 || tb > 1000)) {
      need('tuneBudget', 'Tuning trials is a whole number between 0 and 1000.')
    }
    if (draft.tuner === 'optuna' && tb === 0) need('tuneBudget', 'Optuna is selected and no trial is allowed, so the tuner would never run.')
  }
  return errors
}

/** The tuning default a climber ships, as measured on the pinned 0.8.2 catalog. */
export function tuneDefaultFor(climber: Draft['climber']): { trials: number | null; text: string } {
  if (climber === 'greedy') return { trials: 8, text: '8 extra trials per tuned candidate' }
  if (climber === 'openevolve') return { trials: 0, text: '0 extra trials, so tuning is off' }
  return { trials: null, text: 'not declared by this climber' }
}

// ---------------------------------------------------------------------------
// The payload
// ---------------------------------------------------------------------------

export interface BuildResult {
  rig: Rig | null
  errors: FieldError[]
}

/**
 * The editor's payload: the stored rig as the typed base, overwritten with what
 * the form holds. Setting a field to `undefined` removes it rather than keeping
 * a stale value, which is how clearing a bar, name or allowance works. For a
 * kit the check, guards, holdout and preflight are generated from the kit's
 * own CLI and the project's paths; for a hand-written rig they are typed in.
 */
// The SDK rejects undefined even for optional keys. Omission also clears fields
// that the operator removed while editing a previously saved rig.
function omitUnset<T extends object>(value: T): T {
  const result = { ...value }
  for (const key in result) {
    if (result[key] === undefined) delete result[key]
  }
  return result
}

export function buildRig(draft: Draft, outcome: Outcome, existing: Rig | null, kit: KitMeta | null): BuildResult {
  const errors = validateDraft(draft, outcome, kit, existing)
  if (errors.length > 0) return { rig: null, errors }
  const inputs = inputsOf(draft)
  const commands = kit === null ? null : kitCommands(kit, inputs)
  const features = draft.features
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean)

  if (draft.engine === 'repo') {
    const check = commands === null ? linesOf(draft.check) : [commands.score]
    const pickedGuards = kit === null ? [] : selectedGuards(draft, kit)
    const guard =
      commands === null
        ? linesOf(draft.guard)
        : pickedGuards.length === kit!.guards.length
          ? [commands.allGuards]
          : pickedGuards.map((name) => commands.guards[name]!)
    const holdout = commands === null ? draft.holdout.trim() : (commands.holdout ?? '')
    const lock = kit === null ? linesOf(draft.lock) : lockPaths(kit, inputs)
    const preflight = kit === null ? draft.preflight.trim() : commands!.preflight
    const rig: RepoRig = {
      ...(existing?.engine === 'repo' ? existing : {}),
      engine: 'repo',
      check,
      direction: draft.direction,
      target: numeric(draft.target)!,
      guard,
      holdout,
      lock,
      name: draft.name.trim() === '' ? undefined : draft.name.trim(),
      score: commands === null && linesOf(draft.score).length > 0 ? linesOf(draft.score) : undefined,
      runs: integer(draft.runs) ?? undefined,
      minGain: draft.minGain.trim() === '' ? undefined : draft.minGain.trim(),
      maxSteps: integer(draft.maxSteps) ?? undefined,
      maxHours: numeric(draft.maxHours) ?? undefined,
      after: draft.after === 'raise' ? 'raise' : undefined,
      preflight: preflight === '' ? undefined : preflight,
      criterionIds: covered(draft).length === 0 ? undefined : covered(draft),
      scoreMode: draft.scoreModeChosen ? draft.scoreMode : undefined,
      paired: draft.paired || undefined,
      hard: draft.hard || undefined,
      val: draft.val.trim() === '' ? undefined : draft.val.trim(),
      selectOn: draft.selectOn === '' ? undefined : draft.selectOn,
      holdoutTarget: numeric(draft.holdoutTarget) ?? undefined,
      holdoutVault: draft.holdoutVault.trim() === '' ? undefined : draft.holdoutVault.trim(),
      holdoutBudget: integer(draft.holdoutBudget) ?? undefined,
      thresholdout: draft.thresholdout || undefined,
      thresholdoutTol: numeric(draft.thresholdoutTol) ?? undefined,
      thresholdoutNoise: numeric(draft.thresholdoutNoise) ?? undefined,
      statTest: draft.statTest === '' ? undefined : draft.statTest,
      alpha: numeric(draft.alpha) ?? undefined,
      raceEarlyStop: draft.raceEarlyStop || undefined,
      autoMinGain: draft.autoMinGain || undefined,
      objectives: kit === null && draft.objectives.trim() !== '' ? draft.objectives.trim() : undefined,
      preferSimpler: draft.preferSimpler || undefined,
    }
    return { rig: omitUnset(rig), errors: [] }
  }

  // The climber block stays absent for a plain greedy run with no tuner, no grid
  // and no tuning allowance: that is the legacy command line, unchanged.
  const plainClimber = draft.climber === 'greedy' && draft.tuner === 'random' && features.length === 0 && draft.tuneBudget.trim() === ''
  const climber: SearchRig['climber'] | undefined = plainClimber
    ? undefined
    : {
        name: draft.climber,
        tuner: draft.tuner === 'random' ? undefined : draft.tuner,
        featureDimensions: features.length === 0 ? undefined : features,
        tuneBudget: integer(draft.tuneBudget) ?? undefined,
      }
  const rig: SearchRig = {
    ...(existing?.engine === 'search' ? existing : {}),
    engine: 'search',
    problemId: draft.problemId.trim(),
    metric: draft.metric.trim(),
    higherIsBetter: draft.direction === 'max',
    target: numeric(draft.target)!,
    verifier: draft.verifier,
    baseline: draft.baseline,
    budget: draft.budget.trim() === '' ? undefined : draft.budget.trim(),
    agent: draft.agent.trim() === '' ? undefined : draft.agent.trim(),
    model: draft.model.trim() === '' ? undefined : draft.model.trim(),
    parallelSearches: integer(draft.parallelSearches) ?? undefined,
    climber: climber && omitUnset(climber),
    criterionIds: covered(draft).length === 0 ? undefined : covered(draft),
  }
  return { rig: omitUnset(rig), errors: [] }
}

// ---------------------------------------------------------------------------
// Cost preview
// ---------------------------------------------------------------------------

export interface BudgetLine {
  label: string
  detail: string
  /** False when the real number cannot be known from what was entered. */
  known: boolean
}

/**
 * What the run may spend, in the four currencies that differ: steps, verifier
 * executions, wall clock, and money. A price is never filled in: an unpriced
 * run reads `unknown` instead of a comfortable zero.
 */
export function budgetPreview(draft: Draft, kit: KitMeta | null): BudgetLine[] {
  const out: BudgetLine[] = []
  const runs = integer(draft.runs)
  const steps = integer(draft.maxSteps)
  const hours = numeric(draft.maxHours)
  const guards = kit === null ? linesOf(draft.guard).length : selectedGuards(draft, kit).length
  if (draft.engine === 'repo') {
    out.push({
      label: 'Scored steps',
      detail: steps === null ? 'no step limit recorded' : `${steps} steps · ${draft.hard ? 'hard stop at that count' : 'soft: past it, only steps that still gain'}`,
      known: steps !== null,
    })
    out.push({
      label: 'Verifier runs',
      detail:
        runs === null
          ? 'runs per score not stated, so the run count cannot be stated in verifier time'
          : `${runs} runs plus the engine’s warm-up per step${draft.paired ? ', paired against the incumbent' : ''}` +
            (steps === null ? '' : ` → up to ${(runs + 1) * steps} scoring runs`),
      known: runs !== null,
    })
    const allKitGuards = kit !== null && guards === kit.guards.length && guards > 1
    out.push({
      label: 'Guard runs',
      detail: allKitGuards
        ? `1 single-pass guard command (${guards} checks) on every kept step`
        : `${guards} guard command${guards === 1 ? '' : 's'} on every kept step`,
      known: true,
    })
    if (draft.paired) out.push({ label: 'Paired measurement', detail: 'candidate and incumbent are measured alternately in the same step', known: true })
    if (draft.holdoutVault.trim() !== '' || draft.holdoutBudget.trim() !== '' || draft.thresholdout) {
      const budget = integer(draft.holdoutBudget)
      out.push({
        label: draft.holdoutVault.trim() !== '' || draft.holdoutBudget.trim() !== '' ? 'Holdout vault' : 'Holdout privacy',
        detail: `${draft.holdoutVault.trim() || (draft.holdoutBudget.trim() !== '' ? 'sandboxed' : 'local')}${budget === null ? '' : ` · ${budget} blind query budget`}${draft.thresholdout ? ' · Thresholdout DP' : ''}`,
        known: budget !== null || (draft.thresholdout && draft.holdoutVault.trim() === '' && draft.holdoutBudget.trim() === ''),
      })
    }
    if (draft.statTest !== '' || draft.objectives.trim() !== '' || draft.preferSimpler || draft.raceEarlyStop || draft.autoMinGain) {
      const modes = [
        draft.statTest ? `stat-test ${draft.statTest}${draft.alpha.trim() ? ` (α=${draft.alpha.trim()})` : ''}` : null,
        draft.objectives.trim() ? `Pareto (${draft.objectives.trim()})` : null,
        draft.preferSimpler ? 'prefer-simpler parsimony' : null,
        draft.raceEarlyStop ? 'race early-stop' : null,
        draft.autoMinGain ? 'auto min-gain' : null,
      ].filter(Boolean)
      out.push({ label: 'Selection guards', detail: modes.join(' · '), known: true })
    }
    out.push({
      label: 'Wall clock',
      detail: hours === null ? 'no hour limit recorded' : `${hours} h since init · ${draft.hard ? 'hard stop' : 'soft: keeps going while steps gain'}`,
      known: hours !== null,
    })
  } else {
    const parallel = integer(draft.parallelSearches)
    out.push({ label: 'Search budget', detail: draft.budget.trim() === '' ? 'no wall-clock budget recorded' : draft.budget.trim(), known: draft.budget.trim() !== '' })
    out.push({
      label: 'Generators',
      detail:
        draft.agent.trim() === ''
          ? 'agent unset here, so the engine’s own default runs · its cost cannot be attributed'
          : `${draft.agent}${draft.model.trim() === '' ? ' on its default model' : ` running ${draft.model}`}${parallel === null ? '' : ` · ${parallel} searches at once`}`,
      known: draft.agent.trim() !== '',
    })
    const trials = integer(draft.tuneBudget)
    out.push({
      label: 'Tuning trials',
      detail: trials === null ? `not stated here · the climber default is ${tuneDefaultFor(draft.climber).text}` : `${trials} extra trials per tuned candidate, on top of its own scored trial`,
      known: trials !== null,
    })
    out.push({ label: 'Search candidates', detail: 'each candidate is one agent generation, and each may add tuning trials and verifier calls', known: true })
  }
  out.push({ label: 'Model spend', detail: 'unknown · no price is configured for this run, so a money figure here would be invented', known: false })
  out.push({ label: 'Cost of a false win', detail: `a rejected step still pays for its scoring runs${draft.engine === 'search' ? ' and its generation' : ''}`, known: true })
  return out
}

// ---------------------------------------------------------------------------
// The rendered form (no hooks, so a test can walk it)
// ---------------------------------------------------------------------------

export interface RigFieldsProps {
  outcome: Outcome
  draft: Draft
  kit: KitMeta | null
  kits: readonly KitMeta[]
  errors: readonly FieldError[]
  onChange: (patch: Partial<Draft>) => void
  onCover: (criterion: string, covers: boolean) => void
  onGuard: (guard: string, on: boolean) => void
  onKit: (id: string) => void
}

interface Spec {
  key: keyof Draft & string
  label: string
  hint?: string
  placeholder?: string
  kind?: 'input' | 'textarea' | 'select'
  rows?: number
  type?: 'text' | 'number'
  min?: number
  step?: string | number
  options?: ReadonlyArray<readonly [string, string]>
}

const errorOf = (errors: readonly FieldError[], field: string): string | null => errors.find((row) => row.field === field)?.message ?? null

function Control(props: { spec: Spec; draft: Draft; errors: readonly FieldError[]; onChange: (patch: Partial<Draft>) => void }): React.ReactElement {
  const { spec, draft, errors, onChange } = props
  const error = errorOf(errors, spec.key)
  const described = [spec.hint === undefined ? '' : `${spec.key}-hint`, error === null ? '' : `${spec.key}-error`].filter(Boolean).join(' ')
  const common = {
    id: spec.key,
    name: spec.key,
    'aria-invalid': error !== null,
    'aria-describedby': described === '' ? undefined : described,
  }
  const value = String(draft[spec.key])
  const set = (next: string): void => onChange({ [spec.key]: next })
  return (
    <p className="hc-field">
      <label htmlFor={spec.key}>{spec.label}</label>
      {spec.kind === 'select' ? (
        <select {...common} value={value} onChange={(event) => set(event.target.value)}>
          {spec.options?.map(([optionValue, optionLabel]) => (
            <option key={optionValue} value={optionValue}>
              {optionLabel}
            </option>
          ))}
        </select>
      ) : spec.kind === 'textarea' ? (
        <textarea {...common} rows={spec.rows ?? 2} value={value} onChange={(event) => set(event.target.value)} />
      ) : (
        <input
          {...common}
          type={spec.type ?? 'text'}
          placeholder={spec.placeholder}
          {...(spec.min === undefined ? {} : { min: spec.min })}
          {...(spec.step === undefined ? {} : { step: spec.step })}
          value={value}
          onChange={(event) => set(event.target.value)}
        />
      )}
      {spec.hint === undefined ? null : <small id={`${spec.key}-hint`}>{spec.hint}</small>}
      {error === null ? null : (
        <small className="hc-field-error" id={`${spec.key}-error`} role="alert">
          {error}
        </small>
      )}
    </p>
  )
}

const PROJECT_FIELDS: readonly Spec[] = [
  { key: 'dataDir', label: 'Project data directory', placeholder: '.hill-climb/my-flow', hint: 'Folder with your manifest, holdout, and fixtures (never the packaged sample folder).' },
  { key: 'holdoutPath', label: 'Holdout manifest (optional override)', placeholder: 'holdout.json', hint: 'Defaults to the kit’s holdout file inside the data directory.' },
  { key: 'candidate', label: 'Validation candidate command', placeholder: 'python3 .hill-climb/my-flow/run_flows.py --split dev', hint: 'Writes validation JSONL rows to stdout.' },
  { key: 'holdoutCandidate', label: 'Held-out candidate command', placeholder: 'python3 .hill-climb/my-flow/run_flows.py --split holdout', hint: 'Used only by blind holdout checks.' },
]

const MANUAL_FIELDS: readonly Spec[] = [
  { key: 'check', label: 'Scoring commands, one per line', kind: 'textarea', rows: 3, hint: 'Each prints the score; the engine sums their numbers.' },
  { key: 'score', label: 'Score patterns, one per command (optional except in count mode)', kind: 'textarea', hint: 'A regular expression with one group, like (\\d+) failed.' },
  { key: 'guard', label: 'Regression guards, one per line', kind: 'textarea', hint: 'Each must exit 0 whatever the score does.' },
  { key: 'lock', label: 'Locked check files, one per line', kind: 'textarea', hint: 'A step that edits these is refused.' },
  { key: 'holdout', label: 'Holdout check (cases the climber never sees)' },
  { key: 'preflight', label: 'Preflight command (optional)', hint: 'The worker runs it before init; a nonzero exit stops the activation.' },
  { key: 'name', label: 'Climb name (optional)', hint: 'Defaults to the run’s own id.' },
]

const ALLOWANCE: readonly Spec[] = [
  { key: 'runs', label: 'Runs per score', type: 'number', min: 1, step: 1, hint: 'Median wins; the engine also runs one warm-up.' },
  { key: 'minGain', label: 'Minimum gain that counts', hint: 'A number or a percentage, like 2%.' },
  { key: 'maxSteps', label: 'Max steps', type: 'number', min: 1, step: 1 },
  { key: 'maxHours', label: 'Max hours', type: 'number', min: 0.01, step: 'any' },
]

const SOTA_FIELDS: readonly Spec[] = [
  { key: 'val', label: 'Blind validation command (--val)', placeholder: 'python3 eval_val.py', hint: 'Optional 3-split validation command scored blindly to block Dev overfitting.' },
  {
    key: 'selectOn',
    label: 'Selection split (--select-on)',
    kind: 'select',
    hint: 'Which split decides keep vs undo.',
    options: [
      ['', 'default (dev)'],
      ['dev', 'dev — visible split'],
      ['val', 'val — blind validation split'],
      ['min', 'min — worst of dev and val'],
    ],
  },
  { key: 'holdoutTarget', label: 'Holdout bar (--holdout-target)', type: 'number', step: 'any', hint: 'Required blind holdout score before BAR REACHED fires.' },
  { key: 'holdoutVault', label: 'Holdout vault path (--holdout-vault)', placeholder: '/secure/holdout-vault', hint: 'Out-of-repo directory staged read-only inside an isolated holdout sandbox.' },
  { key: 'holdoutBudget', label: 'Holdout query budget (--holdout-budget)', type: 'number', min: 1, step: 1, hint: 'Hard cap on blind holdout queries to prevent adaptive overfitting.' },
  {
    key: 'statTest',
    label: 'Statistical significance test (--stat-test)',
    kind: 'select',
    hint: 'Require statistically significant per-case gain before keeping.',
    options: [
      ['', 'off'],
      ['bootstrap', 'bootstrap — paired resample test'],
      ['permutation', 'permutation — exact/MC sign-flip test'],
      ['mcnemar', 'mcnemar — binary pass/fail contingency'],
      ['wilcoxon', 'wilcoxon — signed-rank test'],
    ],
  },
  { key: 'alpha', label: 'Significance alpha (--alpha)', type: 'number', min: 0.001, step: 'any', placeholder: '0.05', hint: 'p-value threshold when stat-test is enabled (0 < alpha < 0.5).' },
  { key: 'objectives', label: 'Multi-objective Pareto spec (--objectives)', placeholder: 'accuracy:max,latency_ms:min', hint: 'Comma-separated name:min|max pairs scored by dominated hypervolume.' },
  { key: 'thresholdoutTol', label: 'Thresholdout tolerance (--thresholdout-tol)', type: 'number', min: 0.0001, step: 'any', placeholder: '0.02', hint: 'Gap tolerance before Thresholdout releases noisy holdout score.' },
  { key: 'thresholdoutNoise', label: 'Thresholdout noise scale (--thresholdout-noise)', type: 'number', min: 0, step: 'any', placeholder: '0.01', hint: 'Laplace noise scale for Thresholdout differential privacy (0 disables noise).' },
]

const SOTA_ERROR_FIELDS = new Set([
  'val',
  'selectOn',
  'holdoutTarget',
  'holdoutVault',
  'holdoutBudget',
  'thresholdoutTol',
  'thresholdoutNoise',
  'statTest',
  'alpha',
  'objectives',
])

function hasSotaValues(draft: Draft): boolean {
  return Boolean(
    draft.val.trim() ||
      draft.selectOn ||
      draft.holdoutTarget.trim() ||
      draft.holdoutVault.trim() ||
      draft.holdoutBudget.trim() ||
      draft.thresholdout ||
      draft.thresholdoutTol.trim() ||
      draft.thresholdoutNoise.trim() ||
      draft.statTest ||
      draft.alpha.trim() ||
      draft.raceEarlyStop ||
      draft.autoMinGain ||
      draft.objectives.trim() ||
      draft.preferSimpler,
  )
}

function SotaControls(props: {
  draft: Draft
  errors: readonly FieldError[]
  onChange: (patch: Partial<Draft>) => void
  allowObjectives?: boolean
}): React.ReactElement {
  const { draft, errors, onChange, allowObjectives = true } = props
  const openByDefault = draft.showAdvanced === true || hasSotaValues(draft) || errors.some((e) => SOTA_ERROR_FIELDS.has(e.field))
  const visibleFields = allowObjectives ? SOTA_FIELDS : SOTA_FIELDS.filter((spec) => spec.key !== 'objectives')
  return (
    <details className="hc-disclosure-box" open={openByDefault ? true : undefined} style={{ marginTop: 10 }}>
      <summary>
        <span>Verification &amp; SOTA Controls (3-Split, Vault, Thresholdout, Stat-Test, Pareto, Parsimony)</span>
        <span className="hc-hint">{hasSotaValues(draft) ? 'configured' : 'optional'}</span>
      </summary>
      <div className="hc-grid" style={{ marginTop: 8 }}>
        {visibleFields.map((spec) => (
          <Control key={spec.key} spec={spec} draft={draft} errors={errors} onChange={onChange} />
        ))}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 8 }}>
        <label className="hc-toggle" htmlFor="thresholdout">
          <input id="thresholdout" name="thresholdout" type="checkbox" checked={draft.thresholdout} onChange={(event) => onChange({ thresholdout: event.target.checked })} />
          Thresholdout DP holdout
        </label>
        <label className="hc-toggle" htmlFor="preferSimpler">
          <input id="preferSimpler" name="preferSimpler" type="checkbox" checked={draft.preferSimpler} onChange={(event) => onChange({ preferSimpler: event.target.checked })} />
          Prefer simpler on tie (parsimony)
        </label>
        <label className="hc-toggle" htmlFor="raceEarlyStop">
          <input id="raceEarlyStop" name="raceEarlyStop" type="checkbox" checked={draft.raceEarlyStop} onChange={(event) => onChange({ raceEarlyStop: event.target.checked })} />
          Race early-stop (futility pruning)
        </label>
        <label className="hc-toggle" htmlFor="autoMinGain">
          <input id="autoMinGain" name="autoMinGain" type="checkbox" checked={draft.autoMinGain} onChange={(event) => onChange({ autoMinGain: event.target.checked })} />
          Auto min-gain from baseline noise
        </label>
      </div>
    </details>
  )
}

const SEARCH_FIELDS: readonly Spec[] = [
  { key: 'problemId', label: 'Problem id', hint: 'Lowercase letters, digits, dot, dash or underscore.' },
  { key: 'metric', label: 'Metric name' },
  { key: 'verifier', label: 'Verifier script (verifier.sh)', kind: 'textarea', rows: 4, hint: 'Prints the score for one candidate.' },
  { key: 'baseline', label: 'Starting solution (baseline.py)', kind: 'textarea', rows: 4 },
  { key: 'budget', label: 'Wall-clock budget', hint: 'Like 30m or 2h.' },
  { key: 'parallelSearches', label: 'Parallel searches', type: 'number', min: 1, step: 1, hint: 'Independent searches at once; blank is one.' },
  {
    key: 'agent',
    label: 'Generator',
    kind: 'select',
    hint: 'The coding agent that proposes candidates.',
    options: [
      ['', 'engine default (unstated)'],
      ['claude-code', 'claude-code'],
      ['codex', 'codex'],
      ['pi', 'pi'],
      ['dummy', 'dummy — plumbing check, no model'],
      ['toy', 'toy — plumbing check, no model'],
    ],
  },
  { key: 'model', label: 'Generator model', hint: 'What the generator runs, so the cost line is attributable.' },
  {
    key: 'climber',
    label: 'Climber',
    kind: 'select',
    hint: 'Which search policy runs; the engine snapshots it for a resume.',
    options: [
      ['greedy', 'greedy — one improvement at a time'],
      ['openevolve', 'openevolve — MAP-Elites over a feature grid'],
      ['gepa', 'gepa — reflective search over examples'],
    ],
  },
  {
    key: 'tuner',
    label: 'Tuner',
    kind: 'select',
    hint: 'Optuna needs its extra installed on the worker host.',
    options: [
      ['random', 'random'],
      ['optuna', 'optuna'],
    ],
  },
  { key: 'tuneBudget', label: 'Tuning trials per tuned candidate', type: 'number', min: 0, step: 1 },
  { key: 'features', label: 'MAP-Elites dimensions (openevolve only)', hint: 'Comma separated, 1 to 3 lowercase names.' },
]

export function RigFields(props: RigFieldsProps): React.ReactElement {
  const { outcome, draft, kit, kits, errors, onChange, onCover, onGuard, onKit } = props
  const [pickingKit, setPickingKit] = useState(kit === null)
  useEffect(() => {
    if (kit === null) setPickingKit(true)
  }, [kit])
  const inputs = inputsOf(draft)
  const commands = kit === null ? null : kitCommands(kit, inputs)
  const guards = kit === null ? [] : selectedGuards(draft, kit)
  const generated: Array<[string, string]> =
    kit === null || commands === null
      ? []
      : [
          ['Score', commands.score],
          ...(guards.length === kit.guards.length && guards.length > 1
            ? ([['Guards (all)', commands.allGuards]] as Array<[string, string]>)
            : guards.map((name) => [`Guard · ${name}`, commands.guards[name]] as [string, string])),
          ...(commands.holdout === null ? [] : ([['Holdout', commands.holdout]] as Array<[string, string]>)),
          ['Preflight', commands.preflight],
        ]
  const hasAdvancedError = errors.some((e) => ['dataDir', 'holdoutPath', 'candidate', 'holdoutCandidate', 'guards', 'runs', 'maxSteps', 'maxHours'].includes(e.field) || SOTA_ERROR_FIELDS.has(e.field))

  return (
    <>
      <p className="hc-hint">
        Applies to v{outcome.version} of <code>{outcome.key}</code>. Choose a measurement kit and set the passing bar.
      </p>

      <fieldset className="hc-step">
        <legend>1 · Measurement kit</legend>
        {kit !== null && !pickingKit ? (
          <div className="hc-kit-summary-bar" role="radiogroup" aria-label="Selected measurement kit">
            <label className="hc-kit-summary-selected">
              <input type="radio" name="kit" value={kit.id} checked readOnly />
              <span>
                <strong>{kit.title}</strong>{' '}
                <span className="hc-hint">
                  ({kit.id}) · {kit.metricLabel} ({kit.direction === 'max' ? 'higher' : 'lower'} is better)
                </span>
              </span>
            </label>
            <button type="button" className="hc-btn" onClick={() => setPickingKit(true)}>
              Change kit
            </button>
          </div>
        ) : (
          <div role="radiogroup" aria-label="Measurement kit" className="hc-kits">
            {kits.map((option) => (
              <label key={option.id} className="hc-kit-option">
                <input
                  type="radio"
                  name="kit"
                  value={option.id}
                  checked={draft.kit === option.id}
                  aria-describedby={`kit-${option.id}-hint`}
                  onClick={() => {
                    if (draft.kit === option.id) setPickingKit(false)
                  }}
                  onChange={() => {
                    onKit(option.id)
                    setPickingKit(false)
                  }}
                />
                <span>
                  <strong>{option.title}</strong>
                  <small id={`kit-${option.id}-hint`}>
                    {option.metricLabel} ({option.unit}), {option.direction === 'max' ? 'higher' : 'lower'} is better.
                  </small>
                </span>
              </label>
            ))}
            <label className="hc-kit-option hc-kit-option-wide">
              <input type="radio" name="kit" value="" checked={draft.kit === ''} onChange={() => onKit('')} />
              <span>
                <strong>No kit — configure by hand</strong>
                <small>Keep an existing verifier, or write the commands yourself.</small>
              </span>
            </label>
          </div>
        )}
        {errorOf(errors, 'kit') === null ? null : (
          <p className="hc-field-error" role="alert">
            {errorOf(errors, 'kit')}
          </p>
        )}
        {kit === null ? null : (
          <p className="hc-hint" style={{ margin: '6px 0 0' }}>
            {kit.summary}
          </p>
        )}
      </fieldset>

      {kit !== null ? (
        <>
          <fieldset className="hc-step">
            <legend>2 · Target bar &amp; acceptance checks</legend>
            <div className="hc-grid">
              <Control
                spec={{
                  key: 'target',
                  label: `Target score (${kit.direction === 'max' ? 'minimum passing bar' : 'maximum ceiling'})`,
                  type: 'number',
                  step: 'any',
                  placeholder: KIT_DEFAULTS[kit.id]?.target ?? '',
                  hint: `${kit.metricLabel} (${kit.unit}) · ${kit.direction === 'max' ? 'higher' : 'lower'} is better.`,
                }}
                draft={draft}
                errors={errors}
                onChange={onChange}
              />
              <Control
                spec={{
                  key: 'minGain',
                  label: 'Minimum step gain',
                  hint: 'Noise floor required to keep an edit.',
                }}
                draft={draft}
                errors={errors}
                onChange={onChange}
              />
            </div>
            {outcome.criteria.length > 0 ? (
              <div style={{ marginTop: 8 }}>
                <p className="hc-hint" style={{ margin: '0 0 4px' }}>
                  <strong>Criteria verified when target &amp; all {guards.length} hard guards pass:</strong>
                </p>
                <ul className="hc-criteria-pick">
                  {outcome.criteria.map((criterion) => (
                    <li key={criterion.id}>
                      <label className="hc-radio">
                        <input
                          type="checkbox"
                          name={`covers-${criterion.id}`}
                          checked={draft.covers[criterion.id] === true}
                          onChange={(event) => onCover(criterion.id, event.target.checked)}
                        />
                        <span>
                          <code>{criterion.id}</code> {criterion.then}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                {errorOf(errors, 'covers') === null ? null : (
                  <p className="hc-field-error" role="alert">
                    {errorOf(errors, 'covers')}
                  </p>
                )}
              </div>
            ) : null}
            <p className="hc-hint" style={{ margin: '8px 0 0' }}>
              <strong>Hard guards ({guards.length}/{kit.guards.length} active):</strong> {guards.join(', ')}
            </p>
            <p className="hc-hint" style={{ margin: '4px 0 0' }}>
              <strong>Preflight readiness:</strong> starter suite layout pre-configured at <code>{inputs.dataDir || `.hill-climb/${outcomeSlug(outcome.key)}`}</code> (preflight verifies manifest, blind holdout, and {kit.knownBad.length} known-bad controls before climbing).
            </p>
          </fieldset>

          <details className="hc-disclosure-box" open={hasAdvancedError || draft.showAdvanced === true || hasSotaValues(draft) ? true : undefined}>
            <summary>
              <span>Advanced · project paths, guards, commands &amp; allowance</span>
              <span className="hc-hint">{generated.length} commands</span>
            </summary>
            <div className="hc-row-actions" style={{ justifyContent: 'space-between', alignItems: 'center', margin: '6px 0' }}>
              <p className="hc-hint" style={{ margin: 0 }}>
                Edit paths or runner commands if your repo stores this suite elsewhere.
              </p>
              <button type="button" className="hc-btn" onClick={() => onChange(starterKitInputs(kit, outcome))}>
                Reset starter layout
              </button>
            </div>
            {PROJECT_FIELDS.map((spec) => (
              <Control key={spec.key} spec={spec} draft={draft} errors={errors} onChange={onChange} />
            ))}
            <Control spec={{ key: 'kitRoot', label: 'Kit install directory', hint: `Where the kit tree is copied in the project (default ${DEFAULT_KIT_ROOT}).` }} draft={draft} errors={errors} onChange={onChange} />
            <fieldset className="hc-substep">
              <legend>Guards that must stay true</legend>
              {kit.guards.map((guard) => (
                <label key={guard} className="hc-radio">
                  <input type="checkbox" name={`guard-${guard}`} checked={draft.guards[guard] === true} onChange={(event) => onGuard(guard, event.target.checked)} />
                  <span>
                    {guard}
                    <small>{kit.guardDetails?.[guard] === undefined ? '' : ` ${kit.guardDetails[guard]}`}</small>
                  </span>
                </label>
              ))}
              {errorOf(errors, 'guards') === null ? null : (
                <p className="hc-field-error" role="alert">
                  {errorOf(errors, 'guards')}
                </p>
              )}
            </fieldset>
            <div className="hc-grid" style={{ marginTop: 8 }}>
              {ALLOWANCE.filter((s) => s.key !== 'minGain').map((spec) => (
                <Control key={spec.key} spec={spec} draft={draft} errors={errors} onChange={onChange} />
              ))}
            </div>
            <label className="hc-toggle" htmlFor="paired">
              <input id="paired" name="paired" type="checkbox" checked={draft.paired} onChange={(event) => onChange({ paired: event.target.checked })} />
              Paired measurement
            </label>
            <label className="hc-toggle" htmlFor="hard">
              <input id="hard" name="hard" type="checkbox" checked={draft.hard} onChange={(event) => onChange({ hard: event.target.checked })} />
              Hard stop at limit
            </label>
            <Control
              spec={{
                key: 'after',
                label: 'At the bar',
                kind: 'select',
                options: [
                  ['stop', 'stop'],
                  ['raise', 'raise the bar and continue'],
                ],
              }}
              draft={draft}
              errors={errors}
              onChange={onChange}
            />
            <SotaControls draft={draft} errors={errors} onChange={onChange} allowObjectives={false} />
            <dl className="hc-commands" style={{ marginTop: 8 }}>
              {generated.map(([label, command]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <code>{command}</code>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="hc-budget" aria-label="What this run may spend">
              <h4>What this run may spend</h4>
              <dl>
                {budgetPreview(draft, kit).map((line) => (
                  <div key={line.label} className={line.known ? 'hc-budget-row' : 'hc-budget-row is-unknown'}>
                    <dt>{line.label}</dt>
                    <dd>
                      {line.detail}
                      {line.known ? null : <span className="hc-badge hc-badge-unknown">unknown</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </details>
        </>
      ) : (
        <fieldset className="hc-step">
          <legend>2 · The verifier</legend>
          <div role="group" aria-label="Engine" className="hc-row-actions">
            {(['repo', 'search'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={`hc-chip${draft.engine === option ? ' is-active' : ''}`}
                aria-pressed={draft.engine === option}
                onClick={() => onChange({ engine: option, kit: '' })}
              >
                {option === 'repo' ? 'repo climb' : 'evolutionary search'}
              </button>
            ))}
          </div>
          <Control
            spec={{
              key: 'direction',
              label: 'Better scores are',
              kind: 'select',
              options: [
                ['min', 'lower'],
                ['max', 'higher'],
              ],
            }}
            draft={draft}
            errors={errors}
            onChange={onChange}
          />
          {draft.engine === 'repo' ? (
            <>
              <fieldset className="hc-substep">
                <legend>What the number means</legend>
                {(['numeric', 'failure-count'] as const).map((mode) => (
                  <label key={mode} className="hc-radio">
                    <input
                      type="radio"
                      name="scoreMode"
                      value={mode}
                      checked={draft.scoreMode === mode}
                      onChange={() => onChange({ scoreMode: mode, scoreModeChosen: true })}
                    />
                    <span>
                      {mode === 'numeric' ? 'A required measurement' : 'A count of failures'}
                      <small>
                        {mode === 'numeric'
                          ? ' The check has to print a number; a step that prints none fails instead of scoring 0.'
                          : ' The engine’s existing convention: a pattern that matches nothing counts 0.'}
                      </small>
                    </span>
                  </label>
                ))}
              </fieldset>
              {MANUAL_FIELDS.map((spec) => (
                <Control key={spec.key} spec={spec} draft={draft} errors={errors} onChange={onChange} />
              ))}
            </>
          ) : (
            SEARCH_FIELDS.map((spec) => (
              <Control
                key={spec.key}
                spec={spec.key === 'tuneBudget' ? { ...spec, hint: `Extra trials beyond the candidate’s own scored trial. The ${draft.climber} default is ${tuneDefaultFor(draft.climber).text}.` } : spec}
                draft={draft}
                errors={errors}
                onChange={onChange}
              />
            ))
          )}
        </fieldset>
      )}

      {kit === null && outcome.criteria.length > 0 ? (
        <fieldset className="hc-step">
          <legend>3 · What this verifier covers</legend>
          <p className="hc-hint">The run binds this contract version’s criteria. Tick the ones these checks actually cover.</p>
          <ul className="hc-criteria-pick">
            {outcome.criteria.map((criterion) => (
              <li key={criterion.id}>
                <label className="hc-radio">
                  <input
                    type="checkbox"
                    name={`covers-${criterion.id}`}
                    checked={draft.covers[criterion.id] === true}
                    onChange={(event) => onCover(criterion.id, event.target.checked)}
                  />
                  <span>
                    <code>{criterion.id}</code> {criterion.then}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {errorOf(errors, 'covers') === null ? null : (
            <p className="hc-field-error" role="alert">
              {errorOf(errors, 'covers')}
            </p>
          )}
        </fieldset>
      ) : null}

      {kit === null ? (
        <fieldset className="hc-step">
          <legend>{outcome.criteria.length === 0 ? '3' : '4'} · Target &amp; allowance</legend>
          <div className="hc-grid">
            <Control spec={{ key: 'target', label: 'Target score (the bar)', type: 'number', step: 'any', placeholder: 'e.g. 0.90' }} draft={draft} errors={errors} onChange={onChange} />
            {draft.engine === 'repo'
              ? ALLOWANCE.map((spec) => (
                  <Control key={spec.key} spec={spec} draft={draft} errors={errors} onChange={onChange} />
                ))
              : null}
          </div>
          {draft.engine === 'repo' ? (
            <>
              <label className="hc-toggle" htmlFor="paired">
                <input id="paired" name="paired" type="checkbox" checked={draft.paired} onChange={(event) => onChange({ paired: event.target.checked })} />
                Paired measurement
              </label>
              <p className="hc-hint">Score each step against the incumbent in alternating runs, for checks the machine’s load moves.</p>
              <label className="hc-toggle" htmlFor="hard">
                <input id="hard" name="hard" type="checkbox" checked={draft.hard} onChange={(event) => onChange({ hard: event.target.checked })} />
                Hard stop
              </label>
              <p className="hc-hint">Stop exactly at the step or hour limit. Unchecked, those limits are soft: past them, only steps that still gain are allowed.</p>
              <Control
                spec={{
                  key: 'after',
                  label: 'At the bar',
                  kind: 'select',
                  options: [
                    ['stop', 'stop'],
                    ['raise', 'raise the bar and continue'],
                  ],
                }}
                draft={draft}
                errors={errors}
                onChange={onChange}
              />
              <SotaControls draft={draft} errors={errors} onChange={onChange} />
            </>
          ) : null}
          <div className="hc-budget" aria-label="What this run may spend">
            <h4>What this run may spend</h4>
            <dl>
              {budgetPreview(draft, kit).map((line) => (
                <div key={line.label} className={line.known ? 'hc-budget-row' : 'hc-budget-row is-unknown'}>
                  <dt>{line.label}</dt>
                  <dd>
                    {line.detail}
                    {line.known ? null : <span className="hc-badge hc-badge-unknown">unknown</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </fieldset>
      ) : null}

      {errors.length === 0 ? null : (
        <div className="hc-field-error" role="alert">
          <p>{errors.length === 1 ? 'One field needs attention.' : `${errors.length} fields need attention.`}</p>
          <ul>
            {errors.map((row) => (
              <li key={`${row.field}:${row.message}`}>{row.message}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// The dialog
// ---------------------------------------------------------------------------

export interface Props {
  outcome: Outcome
  engine: Rig['engine']
  onSave: (rig: Rig) => Promise<void>
  onClose: () => void
  /** The verifier already stored for this version, if any: seeded, never reset. */
  existing?: Rig | null
  /** Optional suggested kit id when configuring a brand-new repo verifier (e.g. 'flow-ux' when flows exist). */
  suggestedKit?: string | null
  /** The shipped kit descriptors; override only for a test or a host with its own set. */
  kits?: readonly KitMeta[]
}

export function RigEditor({ outcome, engine, onSave, onClose, existing = null, suggestedKit = null, kits = KITS }: Props): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<Draft>(() => {
    const base = seedDraft(existing, engine)
    if (existing === null && engine === 'repo' && suggestedKit) {
      const kitMatch = kitById(suggestedKit, kits)
      if (kitMatch) return draftForKit(base, kitMatch, outcome)
    }
    return base
  })
  const [errors, setErrors] = useState<readonly FieldError[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const kit = kitById(draft.kit, kits)

  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const change = (patch: Partial<Draft>): void => {
    setDraft((current) => ({ ...current, ...patch }))
    setNotice(null)
  }

  const chooseKit = (id: string): void => {
    const chosen = kitById(id, kits)
    if (id === '' || chosen === null) {
      change({ kit: '' })
      return
    }
    setDraft((current) => draftForKit(current, chosen, outcome))
    setNotice(null)
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const built = buildRig(draft, outcome, existing, kit)
    if (built.rig === null) {
      setErrors(built.errors)
      setNotice('Not saved: a field above needs attention.')
      const first = built.errors[0]
      if (first !== undefined) {
        requestAnimationFrame(() => document.getElementById(first.field)?.focus())
      }
      return
    }
    setErrors([])
    setBusy(true)
    setNotice(null)
    try {
      await onSave(built.rig)
    } catch (reason) {
      setNotice(`Not saved: ${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog ref={ref} className="hill-rig" aria-label={`Configure climb verifier for ${outcome.key}`} onCancel={onClose}>
      <form className="hc-rig-form" onSubmit={(event) => void submit(event)} aria-label={`Verifier for ${outcome.key}`}>
        <div className="hc-rig-body">
          <h2>Configure {outcome.key}</h2>
          <RigFields
            outcome={outcome}
            draft={draft}
            kit={kit}
            kits={kits}
            errors={errors}
            onChange={change}
            onCover={(criterion, covers) => change({ covers: { ...draft.covers, [criterion]: covers } })}
            onGuard={(guard, on) => change({ guards: { ...draft.guards, [guard]: on } })}
            onKit={chooseKit}
          />
          {notice === null ? null : (
            <p className="hc-hint" role="status">
              {notice}
            </p>
          )}
        </div>
        <footer className="hc-rig-footer">
          <span className="hc-hint" style={{ marginRight: 'auto', fontSize: 12 }}>
            {kit
              ? `${kit.title} · target ${draft.direction === 'max' ? '≥' : '≤'} ${draft.target || '—'}${kit.id === 'flow-ux' ? '/10' : ''} (${draft.direction === 'max' ? 'higher' : 'lower'} is better) · ${selectedGuards(draft, kit).length} guards`
              : `${draft.engine === 'repo' ? 'Manual repo verifier' : 'Evolutionary search'} · ${draft.direction === 'max' ? 'higher' : 'lower'} is better`}
          </span>
          <button type="button" className="hc-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="hc-btn hc-btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save verifier'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
