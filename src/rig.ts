// The verifier configuration a dispatch runs with, and its typed schema.
//
// A check command is an engineering decision, not a field of the outcome
// contract, so it is stored per (project, outcome, version, engine) and never
// derived from prose. The schema below is typed against the bridge's own
// `RepoRig` / `SearchRig` interfaces: if the bridge's rig shape changes, this
// file stops compiling rather than drifting silently. The bridge still
// validates semantics (missing_check, missing_holdout, …) when it builds a
// recipe; this layer is about shape and liveness.

import { z } from "zod";
import type { RepoRig, Rig, SearchRig } from "./search-bridge.js";

export type { RepoRig, Rig, SearchRig };

const command = z.string().trim().min(1).max(4000);
const commands = z.array(command).min(1).max(64);
/** The rig's own scope: at least one id, no repeats. Subset membership is checked by the bridge. */
const criterionIds = z
  .array(z.string().trim().min(1).max(96))
  .min(1)
  .max(50)
  .refine((ids) => new Set(ids).size === ids.length, "criterion ids must be unique");

const OBJECTIVE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function parseObjectivesSpec(spec: string): Array<{ name: string; direction: "min" | "max" }> | string {
  const trimmed = spec.trim();
  if (!trimmed) return "objectives cannot be empty";
  const out: Array<{ name: string; direction: "min" | "max" }> = [];
  const seen = new Set<string>();
  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const colon = part.indexOf(":");
    if (colon <= 0) return `invalid objective "${part}"; expected "<name>:max" or "<name>:min"`;
    const name = part.slice(0, colon).trim();
    const dir = part.slice(colon + 1).trim();
    if (!OBJECTIVE_NAME_RE.test(name)) return `invalid objective name "${name}"`;
    if (dir !== "max" && dir !== "min") return `invalid direction "${dir}" for objective "${name}" (expected "max" or "min")`;
    if (seen.has(name)) return `duplicate objective name "${name}"`;
    seen.add(name);
    out.push({ name, direction: dir });
  }
  if (out.length < 2) return "objectives requires at least 2 unique <name>:max|min entries";
  return out;
}

const objectivesSpec = z
  .string()
  .trim()
  .min(3)
  .max(512)
  .refine((val) => typeof parseObjectivesSpec(val) !== "string", {
    message: "objectives must list at least 2 unique <name>:max|min pairs",
  });

const repoRigObject = z.object({
  engine: z.literal("repo"),
  check: commands,
  direction: z.enum(["min", "max"]),
  target: z.number(),
  guard: commands,
  holdout: command,
  lock: commands,
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "climb name must be lowercase letters, digits and dashes, at most 41 characters").optional(),
  score: z.array(command).min(1).max(64).optional(),
  runs: z.number().int().positive().max(1000).optional(),
  minGain: z.string().trim().min(1).max(64).regex(/^(?:\d+(?:\.\d*)?|\.\d+)%?$/, "Minimum gain must be a nonnegative number or percentage").optional(),
  maxSteps: z.number().int().positive().max(100_000).optional(),
  maxHours: z.number().positive().max(8760).optional(),
  after: z.enum(["stop", "raise"]).optional(),
  preflight: command.optional(),
  criterionIds: criterionIds.optional(),
  scoreMode: z.enum(["numeric", "failure-count"]).optional(),
  paired: z.boolean().optional(),
  hard: z.boolean().optional(),
  val: command.optional(),
  selectOn: z.enum(["dev", "val", "min"]).optional(),
  holdoutTarget: z.number().finite().optional(),
  holdoutVault: z.string().trim().min(1).max(1024).optional(),
  holdoutBudget: z.number().int().positive().max(1000).optional(),
  thresholdout: z.boolean().optional(),
  thresholdoutTol: z.number().positive().max(1000).optional(),
  thresholdoutNoise: z.number().nonnegative().max(1000).optional(),
  statTest: z.enum(["bootstrap", "permutation", "mcnemar", "wilcoxon"]).optional(),
  alpha: z.number().gt(0).lt(0.5).optional(),
  raceEarlyStop: z.boolean().optional(),
  autoMinGain: z.boolean().optional(),
  objectives: objectivesSpec.optional(),
  preferSimpler: z.boolean().optional(),
});

const searchRigObject = z.object({
  engine: z.literal("search"),
  problemId: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "problem id must be lowercase [a-z0-9._-]"),
  metric: z.string().trim().min(1).max(200),
  higherIsBetter: z.boolean(),
  target: z.number(),
  verifier: z.string().trim().min(1).max(200_000),
  baseline: z.string().trim().min(1).max(200_000),
  criterionIds: criterionIds.optional(),
  holdout: z.boolean().optional(),
  budget: z.string().trim().min(1).max(32).optional(),
  agent: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  parallelSearches: z.number().int().positive().max(64).optional(),
  runner: z.string().trim().min(1).max(200).optional(),
  // a named climber replaces the legacy greedy run; omitted keeps it
  climber: z
    .object({
      name: z.enum(["greedy", "openevolve", "gepa"]),
      tuner: z.enum(["random", "optuna"]).optional(),
      featureDimensions: z.array(z.string().regex(/^[a-z0-9][a-z0-9_]*$/, "feature dimension names are lowercase words")).min(1).max(3).optional(),
      tuneBudget: z.number().int().nonnegative().max(1000).optional(),
    })
    .optional(),
});

export const repoRigSchema: z.ZodType<RepoRig> = repoRigObject;
export const searchRigSchema: z.ZodType<SearchRig> = searchRigObject;
export const rigSchema: z.ZodType<Rig> = z.discriminatedUnion("engine", [repoRigObject, searchRigObject]);

/** Parse an unknown rig into the bridge's own type, or say exactly what is wrong. */
export function parseRig(value: unknown): Rig {
  return rigSchema.parse(value);
}

export function engineOf(value: unknown): "repo" | "search" | null {
  const parsed = rigSchema.safeParse(value);
  return parsed.success ? parsed.data.engine : null;
}
