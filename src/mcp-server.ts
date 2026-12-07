#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { createRepository, defaultDataDir, openDatabase, type Repository } from "./repository.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { createAutoTracker } from "./auto-track.js";
import {
  checkEngineDrift,
  clearScanCache,
  discoverRepository,
  forgeRepositoryClimb,
  formatSetupText,
  getClimbCard,
  getClimbCompass,
  getClimbList,
  getClimbLog,
  getClimbNotes,
  getClimbStatus,
  getClimbVerdict,
  installEngine,
  readWorktreeBranch,
  resolveRepoDirectory,
  scanProjectClimbs,
  type ScanProjectClimbsOptions,
} from "./repo-ops.js";
import { createTelemetryStore } from "./telemetry-store.js";
import { actionSchema, type Action } from "./actions.js";
import { lintOutcome, lintTree } from "./linter.js";
import { previewPromotion } from "./planning.js";
import { writeMirror } from "./mirror.js";
import { ingestJunitReport, postTestEvidenceBundle } from "./ci-ingest.js";
import { ingestProductionFailure } from "./production-feedback.js";
import { runStudyPreview, runStudyReport } from "./studies.js";
import { engineDir, engineFile, joinPath } from "./engine.js";
import { HillClimbError } from "./errors.js";
import { rigSchema } from "./rig.js";
import { computeInsights } from "./insights.js";
import { ARTIFACT_TEMPLATES, exportShareableReport, generateArtifactFromTemplate, type ArtifactTemplateId } from "./artifacts.js";
import { blueprintActions, listBlueprints, parseMarkdownImport } from "./templates.js";
import { createAutomationEngine, ingestAlert } from "./hooks.js";
import { readWorkspaceImageDataUri, scanDesignKit } from "./design-kit.js";
import { isOpenQuestion, type Contract, type Criterion, type Evidence, type FlowProposalFrameInput, type Outcome, type Snapshot, type Tree } from "./model.js";
import type { HookEvent, SearchHit } from "./repository.js";

const APP_URI = "ui://hillclimb/app.html";
const OUTPUT_LIMIT = 24_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_TEXT = 4000;
const MAX_EVIDENCE_TEXT = 800;

const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const keySchema = z.string().regex(KEY_PATTERN, "keys match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$");

const criterionInputSchema = z.object({
  id: keySchema,
  given: z.string().trim().min(1),
  when: z.string().trim().min(1),
  then: z.string().trim().min(1),
});

const contractInputSchema = z.object({
  title: z.string().trim().min(1),
  story: z.string().trim().min(1),
  criteria: z.array(criterionInputSchema).min(1),
  dependsOn: z.array(keySchema).max(20).default([]),
  rank: z.number().int().nonnegative().default(100),
  recheckDays: z.number().positive().nullable().default(null),
});

const leanContractSchema = z.object({
  title: z.string(),
  story: z.string(),
  criteria: z.array(z.object({ id: z.string(), given: z.string(), when: z.string(), then: z.string() })),
  dependsOn: z.array(z.string()).optional(),
  rank: z.number().optional(),
  recheckDays: z.number().nullable().optional(),
});

const designFrameSchema = z.object({
  title: z.string(),
  key: z.string(),
  criterionId: z.string(),
  kind: z.enum(["html", "image"]).optional(),
  html: z.string().optional(),
  imagePath: z.string().optional(),
  notes: z.string().optional(),
  componentRefs: z.array(z.string()).optional(),
});

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) return argv[i + 1]!;
    if (arg.startsWith("--data-dir=")) return arg.slice("--data-dir=".length);
    if (arg.startsWith("--data_dir=")) return arg.slice("--data_dir=".length);
  }
  return defaultDataDir();
}

function resolveAppHtml(): string {
  const envPath = process.env.HILLCLIMB_APP_HTML;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(envPath ? [envPath] : []),
    join(here, "app.html"),
    join(here, "..", "dist", "app.html"),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      continue;
    }
  }
  return `<!doctype html><html><body><p>Hill Climb UI bundle (dist/app.html) not built yet. Run <code>npm run build</code> in the plugin directory.</p></body></html>`;
}

function cap(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  return `${text.slice(0, OUTPUT_LIMIT)}\n\n[output truncated at ${OUTPUT_LIMIT} characters — narrow the query]`;
}

function windowOf<T>(items: readonly T[], limit: number, offset: number) {
  const total = items.length;
  const start = Math.min(Math.max(offset, 0), total);
  const slice = items.slice(start, start + limit);
  const next = start + slice.length < total ? start + slice.length : null;
  return { total, offset: start, limit, returned: slice.length, hasMore: next !== null, nextOffset: next, items: slice };
}

function bound(text: string, max = MAX_TEXT) {
  const chars = text.length;
  return chars <= max ? { text, chars, truncated: false } : { text: text.slice(0, max), chars, truncated: true };
}

function inboxOf(snapshot: Snapshot) {
  return {
    count: snapshot.inbox,
    pendingChanges: snapshot.changes.filter((change) => change.state === "pending").length,
    openQuestions: snapshot.comments.filter(isOpenQuestion).length,
    pendingFlowChanges: snapshot.flowProposals.filter((proposal) => proposal.state === "pending").length,
  };
}

function outcomeOf(tree: Tree, wanted: string): Outcome {
  const outcome = tree.outcomes.find((row) => row.key === wanted);
  if (outcome === undefined) {
    const known = tree.outcomes.map((row) => row.key);
    throw new Error(
      known.length === 0
        ? "this project has no outcomes yet; create one first"
        : `unknown outcome ${wanted}; this tree has ${known.join(", ")}`,
    );
  }
  return outcome;
}

function isDecision(action: Action): boolean {
  return (
    action.op === "approve_change" ||
    action.op === "reject_change" ||
    action.op === "promote_track" ||
    action.op === "accept_flow_change" ||
    action.op === "reject_flow_change"
  );
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text: cap(text) }] };
}

function jsonResult(data: Record<string, unknown>, textSummary?: string) {
  const text = textSummary ?? JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text: cap(text) }],
    structuredContent: data,
  };
}

function appJsonResult(data: Record<string, unknown>, textSummary = "OK") {
  return {
    content: [{ type: "text" as const, text: cap(textSummary) }],
    structuredContent: data,
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const hint = error instanceof HillClimbError ? error.hint : undefined;
  return {
    content: [{ type: "text" as const, text: hint ? `${message}\n${hint}` : message }],
    isError: true as const,
  };
}

function defaultSessionActor(): string {
  return process.env.ANTIGRAVITY_CONVERSATION_ID || "antigravity-session";
}

export function createHillClimbServer(repo: Repository, runtime: Runtime): McpServer {
  const autoTracker = createAutoTracker(repo);
  createAutomationEngine(repo);
  const projectSettingsOf = (projectId: string) => ({
    autoSyncMirror: repo.getSetting(projectId, "autoSyncMirror") === "true",
    wakeOnAnswer: repo.getSetting(projectId, "wakeOnAnswer") === "true",
    requireApprovalForNewOutcomes: repo.getSetting(projectId, "requireApprovalForNewOutcomes") === "true",
    designKit: repo.getSetting(projectId, "designKit") ?? "",
  });
  const inboxByProjectMap = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const s of repo.projectSummaries()) {
      if (s.inboxCount > 0) out[s.project] = s.inboxCount;
    }
    return out;
  };
  const searchWithClimbs = (
    projectId: string | null,
    query: string,
    opts?: { types?: SearchHit["entityType"][]; limit?: number },
  ): SearchHit[] => {
    const base = repo.search(projectId, query, opts);
    const wantClimbs = !opts?.types || opts.types.length === 0 || opts.types.includes("climb");
    if (!wantClimbs || !projectId) return base;
    const dir = repo.getProject(projectId)?.directory ?? null;
    if (!dir) return base;
    const needle = query.trim().toLowerCase();
    if (!needle) return base;
    const scanned = scanProjectClimbs(dir, { rowLimit: 25, includeNotes: true });
    const extra: SearchHit[] = [];
    for (const c of scanned.climbs) {
      const hay = `${c.name} ${c.goal ?? ""} ${c.notes} ${c.rows.map((r) => `${r.idea ?? ""} ${r.why ?? ""}`).join(" ")}`.toLowerCase();
      const idx = hay.indexOf(needle);
      if (idx === -1) continue;
      extra.push({
        project: projectId,
        entityType: "climb",
        entityId: c.id,
        title: `${c.name} (${c.workerLabel})`,
        snippet: `${c.verdict} · ${c.baseline ?? "—"} -> ${c.best ?? "—"} · ${c.goal ?? ""}`.trim(),
        rank: 0,
      });
    }
    return [...base, ...extra].slice(0, opts?.limit ?? 30);
  };
  const scanAndSync = (projectId: string, opts?: ScanProjectClimbsOptions) => {
    const dir = repo.getProject(projectId)?.directory ?? null;
    const scanned = scanProjectClimbs(dir, opts);
    return autoTracker.syncScannedClimbs(projectId, scanned);
  };
  const pickDefaultProject = (projects: ReturnType<Repository["listProjects"]>): string => {
    const envId = process.env.ANTIGRAVITY_PROJECT_ID;
    if (envId && envId !== "outside-of-project" && projects.some((p) => p.id === envId)) {
      return envId;
    }
    // Prefer a project that already has outcomes (most recently active first) using O(1) SQL metadata
    const summaries = new Map(repo.projectSummaries().map((s) => [s.project, s]));
    let bestPopulated: { id: string; score: number } | null = null;
    for (const p of projects) {
      const meta = summaries.get(p.id);
      if (meta && (meta.outcomeCount > 0 || meta.goalCount > 0)) {
        const lastAt = meta.lastActivityAt ? Date.parse(meta.lastActivityAt) || 0 : 0;
        const score = lastAt > 0 ? lastAt : meta.outcomeCount;
        if (!bestPopulated || score > bestPopulated.score) {
          bestPopulated = { id: p.id, score };
        }
      }
    }
    if (bestPopulated) return bestPopulated.id;
    // Otherwise prefer a project with an actual linked repository directory
    const withDir = projects.find((p) => Boolean(p.directory));
    if (withDir) return withDir.id;
    return projects[0]?.id ?? repo.resolveProjectId();
  };
  const server = new McpServer(
    { name: "hillclimb", version: "0.14.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );
  const INLINE_DECISION_META = { ui: { resourceUri: APP_URI } };
  const ANNOT_READ = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;
  const ANNOT_WRITE_IDEM = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;
  const ANNOT_WRITE_ADD = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  } as const;
  const ANNOT_WRITE_DESTRUCTIVE = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  } as const;
  const ANNOT_WRITE_DEST_IDEM = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  } as const;
  const ANNOT_WRITE_OPEN = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  } as const;
  type ToolAnnot = {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  const slimZod = (schema: z.ZodTypeAny, depth = 0): z.ZodTypeAny => {
    const def = (schema as unknown as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
    if (!def) return schema;
    switch (def.type) {
      case "default":
      case "optional":
        return slimZod(def.innerType as z.ZodTypeAny, depth).optional();
      case "nullable":
        return slimZod(def.innerType as z.ZodTypeAny, depth).nullable();
      case "string":
        return z.string();
      case "number":
        return z.number();
      case "boolean":
        return z.boolean();
      case "enum": {
        const entries = def.entries as Record<string, string> | undefined;
        const vals = entries ? Object.values(entries) : [];
        return vals.length > 0 ? z.enum(vals as [string, ...string[]]) : schema;
      }
      case "array":
        return z.array(slimZod(def.element as z.ZodTypeAny, depth));
      case "object": {
        if (depth >= 1) return z.unknown();
        const rawShape = typeof def.shape === "function" ? (def.shape as () => Record<string, z.ZodTypeAny>)() : (def.shape as Record<string, z.ZodTypeAny> | undefined);
        if (!rawShape) return z.unknown();
        const next: Record<string, z.ZodTypeAny> = {};
        for (const [k, v] of Object.entries(rawShape)) next[k] = slimZod(v, depth + 1);
        return z.object(next);
      }
      case "record":
      case "union":
        return z.unknown();
      default:
        return schema;
    }
  };
  const slimShape = (shape: z.ZodRawShape): Record<string, z.ZodTypeAny> => {
    const out: Record<string, z.ZodTypeAny> = {};
    for (const [k, v] of Object.entries(shape)) out[k] = slimZod(v as z.ZodTypeAny, 0);
    return out;
  };
  const APP_INPUT = z.looseObject({});
  const registerModelTool = <S extends z.ZodRawShape>(
    name: string,
    config: { title?: string; description: string; annotations: ToolAnnot; inputSchema: S; _meta?: Record<string, unknown> },
    handler: (input: z.infer<z.ZodObject<S>>) => Promise<ReturnType<typeof textResult> | ReturnType<typeof jsonResult> | ReturnType<typeof errorResult>>,
  ) => {
    const strict = z.object(config.inputSchema);
    server.registerTool(
      name,
      { ...config, inputSchema: slimShape(config.inputSchema) },
      async (raw: unknown) => {
        try {
          return await handler(strict.parse(raw ?? {}));
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  };
  const registerInlineAppTool = <S extends z.ZodRawShape>(
    name: string,
    config: { title?: string; description: string; annotations: ToolAnnot; inputSchema: S; _meta: Record<string, unknown> },
    handler: (input: z.infer<z.ZodObject<S>>) => Promise<ReturnType<typeof textResult> | ReturnType<typeof jsonResult> | ReturnType<typeof errorResult>>,
  ) => {
    const strict = z.object(config.inputSchema);
    registerAppTool(
      server,
      name,
      { ...config, inputSchema: slimShape(config.inputSchema) },
      async (raw: unknown) => {
        try {
          return await handler(strict.parse(raw ?? {}));
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  };
  const registerUiAppTool = <S extends z.ZodRawShape>(
    name: string,
    config: { description: string; annotations: ToolAnnot; inputSchema: S; _meta: Record<string, unknown> },
    handler: (input: z.infer<z.ZodObject<S>>) => Promise<ReturnType<typeof appJsonResult> | ReturnType<typeof errorResult>>,
  ) => {
    const strict = z.object(config.inputSchema);
    registerAppTool(
      server,
      name,
      { description: "UI", annotations: config.annotations, inputSchema: APP_INPUT, _meta: config._meta },
      async (raw: unknown) => {
        try {
          return await handler(strict.parse(raw ?? {}));
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  };

  // -------------------------------------------------------------------------
  // MCP App UI Resource
  // -------------------------------------------------------------------------

  registerAppResource(
    server,
    "Hill Climb Workspace",
    APP_URI,
    {
      title: "Hill Climb",
      description: "Interactive Hill Climb workspace: outcome map & outline, inbox approvals, roadmap, flows, live score charts, and verifier editor.",
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: resolveAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    }),
  );

  // -------------------------------------------------------------------------
  // UI Entrypoint Tool (aux_pane + global + inline)
  // -------------------------------------------------------------------------

  registerInlineAppTool(
    "hillclimb_open",
    {
      annotations: ANNOT_WRITE_IDEM,
      title: "Hill Climb",
      description: "Open UI.",
      inputSchema: {
        projectId: z.string().optional(),
        page: z.enum(["tree", "climbs", "inbox", "roadmap", "flows", "insights", "reports"]).optional(),
        outcomeKey: z.string().optional(),
        track: z.string().optional(),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Hill Climb" },
            { type: "global", title: "Hill Climb" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const projects = repo.listProjects();
        const chosen = args.projectId
          ? repo.resolveProjectId(args.projectId)
          : pickDefaultProject(projects);
        const track = args.track ?? "main";
        const repoClimbs = scanAndSync(chosen, { force: true, rowLimit: 120, includeNotes: args.page === "climbs" });
        const tree = repo.view(chosen, track);
        const inboxCount = repo.inboxCountTotal();
        const defaultPage = args.page ?? (tree.outcomes.length === 0 && repoClimbs.climbs.length > 0 ? "climbs" : "tree");
        const payload = {
          projects,
          projectId: chosen,
          page: defaultPage,
          outcomeKey: args.outcomeKey ?? null,
          track,
          tree,
          repoClimbs,
          inboxCount,
          inboxByProject: inboxByProjectMap(),
          views: repo.listViews(chosen),
          scopes: repo.listScopes(chosen),
          settings: projectSettingsOf(chosen),
        };
        const summary = `Opened Hill Climb for project "${chosen}" (${tree.outcomes.length} outcomes, ${repoClimbs.climbs.length} repo climb(s), ${tree.next.length} ready next, ${tree.inbox} inbox item(s)).`;
        return appJsonResult(payload, summary);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Repo Engine Tools (model-visible)
  // -------------------------------------------------------------------------

  registerModelTool(
    "hillclimb_setup",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Install engine/kits.",
      inputSchema: {
        directory: z.string().min(1).max(1024).optional(),
      },
    },
    async ({ directory }) => {
      try {
        const dir = resolveRepoDirectory(directory);
        const result = installEngine(dir);
        return textResult(formatSetupText(result, dir));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_status",
    {
      annotations: ANNOT_READ,
      description: "Climb score/verdict.",
      inputSchema: {
        name: z.string().min(1).max(64).optional(),
        directory: z.string().min(1).max(1024).optional(),
        last: z.number().int().min(0).max(200).optional(),
        format: z.enum(["compact", "full"]).default("compact"),
      },
    },
    async ({ name, directory, last, format }) => {
      try {
        const dir = resolveRepoDirectory(directory);
        const rowCount = last ?? (format === "full" ? 15 : 10);
        try {
          const res = getClimbStatus(dir, name, rowCount);
          if (format === "full") {
            return jsonResult(
              { directory: dir, engine: res.engine, engineDrift: res.engineDrift, behindBase: res.behindBase, ...res.summary },
              res.textWithNext,
            );
          }
          const { recent: _recent, ...compactSummary } = res.summary;
          return jsonResult(
            {
              directory: dir,
              engine: res.engine,
              engineDrift: res.engineDrift,
              behindBase: res.behindBase,
              ...compactSummary,
              recentCount: res.summary.recent.length,
            },
            res.textWithNext,
          );
        } catch (err) {
          if (name === undefined && err instanceof HillClimbError && err.code === "ambiguous_climb") {
            const list = getClimbList(dir);
            const branch = readWorktreeBranch(dir);
            const drift = checkEngineDrift(dir);
            const header = `Multiple climbs in ${dir}${branch ? ` (branch: ${branch})` : ""}. Pass \`name\` to hillclimb_status for one climb's full trail:\n`;
            const driftNote = drift.status === "diverged" && drift.hint ? `\n\n${drift.hint}` : "";
            return jsonResult(
              {
                directory: dir,
                multiple: true,
                branch,
                engineDrift: drift.status,
                climbs: list.climbs,
                prepared: list.prepared,
                next: "Pass `name` to hillclimb_status for one climb's full score, trail, and verdict.",
              },
              `${header}${list.text}${driftNote}`,
            );
          }
          throw err;
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_card",
    {
      annotations: ANNOT_READ,
      description: "Climb card/notes.",
      inputSchema: {
        name: z.string().min(1).max(64).optional(),
        directory: z.string().min(1).max(1024).optional(),
      },
    },
    async ({ name, directory }) => {
      try {
        const dir = resolveRepoDirectory(directory);
        const res = getClimbCard(dir, name);
        return jsonResult(res.data, res.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_list",
    {
      annotations: ANNOT_READ,
      description: "List climbs.",
      inputSchema: {
        directory: z.string().min(1).max(1024).optional(),
        includeWorktrees: z.boolean().default(true),
        includeRows: z.boolean().default(false),
        includeNotes: z.boolean().default(false),
      },
    },
    async ({ directory, includeWorktrees, includeRows, includeNotes }) => {
      try {
        const dir = resolveRepoDirectory(directory);
        if (includeWorktrees) {
          const scanned = scanProjectClimbs(dir, {
            rowLimit: includeRows ? 50 : 0,
            includeNotes,
          });
          const text =
            scanned.climbs.length === 0
              ? `No climbs in ${dir} (checked ${scanned.worktreesScanned} linked worktree(s)).`
              : scanned.climbs
                  .map((c) =>
                    c.status === "active"
                      ? `${c.name} (${c.isMainCheckout ? "main" : c.worktreeName}): ${c.baseline} -> ${c.best} (${c.direction}), ${c.steps} steps [${c.verdict}]`
                      : `${c.name} (${c.isMainCheckout ? "main" : c.worktreeName}): preparing (${c.preparedFiles} staged files, awaiting climb.py init)`,
                  )
                  .join("\n");
          const payload =
            includeRows || includeNotes
              ? (scanned as unknown as Record<string, unknown>)
              : ({
                  ...scanned,
                  climbs: scanned.climbs.map(({ rows: _rows, notes: _notes, ...rest }) => rest),
                } as unknown as Record<string, unknown>);
          return jsonResult(payload, text);
        }
        const res = getClimbList(dir);
        return jsonResult({ directory: dir, climbs: res.climbs, prepared: res.prepared }, res.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_log",
    {
      annotations: ANNOT_READ,
      description: "Climb log rows.",
      inputSchema: {
        mode: z.enum(["log", "notes", "verdict"]).default("log"),
        name: z.string().min(1).max(64).optional(),
        directory: z.string().min(1).max(1024).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async ({ mode, name, directory, limit }) => {
      try {
        const dir = resolveRepoDirectory(directory);
        if (mode === "notes") return textResult(getClimbNotes(dir, name));
        if (mode === "verdict") return textResult(getClimbVerdict(dir, name));
        const res = getClimbLog(dir, name, limit ?? 40);
        return jsonResult({ name: res.name, rows: res.rows }, res.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Outer Loop: Projects, Contract Tree, Workflow Tools (model-visible)
  // -------------------------------------------------------------------------

  registerModelTool(
    "hillclimb_projects",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "List/add projects.",
      inputSchema: {
        registerDirectory: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
      },
    },
    async ({ registerDirectory, id, name }) => {
      try {
        if (registerDirectory) {
          const registered = repo.registerProject({ id, name, directory: registerDirectory });
          return jsonResult({ registered, projects: repo.listProjects() });
        }
        return jsonResult({ projects: repo.listProjects() });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_tree",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Read/sync tree.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: z.string().optional(),
        track: z.string().optional(),
        tag: z.string().optional(),
        scope: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        evidenceLimit: z.number().int().min(1).max(MAX_LIMIT).default(20),
        commentLimit: z.number().int().min(1).max(MAX_LIMIT).default(20),
      },
    },
    async ({ projectId, directory, key, track, tag, scope, limit, offset, evidenceLimit, commentLimit }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const trackName = track ?? "main";
        scanAndSync(pid);
        const s = repo.view(pid, trackName);
        if (key && !s.outcomes.some((o) => o.key === key)) {
          throw new Error("Unknown outcome " + key);
        }
        if (key) {
          const allPlans = s.plans.filter((p) => p.key === key);
          const allEvidence = s.evidence.filter((e) => e.key === key && e.track === trackName);
          const allComments = s.comments.filter((c) => c.key === key);
          const plans = allPlans.slice(-5).map((p) => ({
            ...p,
            body: bound(p.body, MAX_TEXT).text,
            bodyTruncated: p.body.length > MAX_TEXT,
          }));
          const evidence = allEvidence.slice(-evidenceLimit).map((e) => ({
            ...e,
            text: bound(e.text, MAX_EVIDENCE_TEXT).text,
            textTruncated: e.text.length > MAX_EVIDENCE_TEXT,
          }));
          const comments = allComments.slice(-commentLimit).map((c) => ({
            ...c,
            text: bound(c.text, MAX_EVIDENCE_TEXT).text,
            textTruncated: c.text.length > MAX_EVIDENCE_TEXT,
          }));
          return jsonResult({
            projectId: pid,
            track: trackName,
            contract: s.outcomes.find((o) => o.key === key),
            rank: s.ranked.find((o) => o.key === key),
            plans,
            evidence,
            comments,
            counts: { plans: allPlans.length, evidence: allEvidence.length, comments: allComments.length },
            inbox: s.inbox,
          });
        }
        const scopeKeys = scope ? repo.resolveScopeOutcomeKeys(pid, scope, s) : null;
        const rankedAll = s.ranked
          .filter((r) => (!scopeKeys || scopeKeys.has(r.key)) && (!tag || (r.tags ?? []).includes(tag)))
          .map(({ key: k, signal, blockedBy, claim, availability, availabilityReason, tags, sectionNumber }) => ({
            key: k,
            signal,
            blockedBy,
            claim,
            availability,
            availabilityReason,
            tags,
            sectionNumber,
          }));
        const page = windowOf(rankedAll, limit, offset);
        const allowedNext = new Set(rankedAll.map((r) => r.key));
        return jsonResult({
          projectId: pid,
          track: trackName,
          goals: s.goals,
          ranked: page.items,
          pagination: {
            total: page.total,
            offset: page.offset,
            limit: page.limit,
            hasMore: page.hasMore,
            nextOffset: page.nextOffset,
          },
          next: s.next.filter((k) => allowedNext.has(k)),
          inbox: s.inbox,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_next_outcomes",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Rank outcomes.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        track: z.string().optional(),
        scope: z.string().optional(),
        tag: z.string().optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
        offset: z.number().int().min(0).default(0),
        includeContract: z.boolean().default(false),
        includeBlocked: z.boolean().default(false),
      },
    },
    async ({ projectId, directory, track, scope, tag, limit, offset, includeContract, includeBlocked }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const trackName = track ?? "main";
        scanAndSync(pid);
        const snapshot = repo.view(pid, trackName);
        const activeScope = scope ?? repo.listScopes(pid).find((s) => s.active)?.name ?? null;
        const scopeKeys = activeScope ? repo.resolveScopeOutcomeKeys(pid, activeScope, snapshot) : null;
        const outcomeByKey = new Map(snapshot.outcomes.map((row) => [row.key, row]));
        const rankByKey = new Map(snapshot.ranked.map((row) => [row.key, row]));
        const matchesFilter = (wanted: string) => {
          if (scopeKeys && !scopeKeys.has(wanted)) return false;
          if (tag && !(rankByKey.get(wanted)?.tags ?? []).includes(tag)) return false;
          return true;
        };
        const formatRow = (wanted: string) => {
          const rank = rankByKey.get(wanted);
          const outcome = outcomeByKey.get(wanted);
          return {
            key: wanted,
            title: outcome?.title ?? wanted,
            goalKey: outcome?.goalKey ?? null,
            sectionNumber: rank?.sectionNumber ?? "",
            version: outcome?.version ?? null,
            signal: rank?.signal ?? "unverified",
            availability: rank?.availability ?? "active",
            availabilityReason: rank?.availabilityReason ?? null,
            deferredUntil: rank?.deferredUntil ?? null,
            tags: rank?.tags ?? [],
            blockedBy: rank?.blockedBy ?? [],
            claim: rank?.claim ?? null,
            ...(includeContract && outcome
              ? { story: outcome.story, criteria: outcome.criteria, dependsOn: outcome.dependsOn }
              : {}),
          };
        };
        const rows = snapshot.next.filter(matchesFilter).map(formatRow);
        const counts: Record<string, number> = {};
        for (const rank of snapshot.ranked) counts[rank.signal] = (counts[rank.signal] ?? 0) + 1;
        const blocked = includeBlocked
          ? snapshot.ranked
              .filter(
                (r) =>
                  matchesFilter(r.key) &&
                  r.signal !== "verified" &&
                  (r.blockedBy.length > 0 || (r.availability ?? "active") !== "active"),
              )
              .map((r) => formatRow(r.key))
          : undefined;
        return jsonResult({
          projectId: pid,
          track: trackName,
          activeScope,
          queue: windowOf(rows, limit, offset),
          ...(includeBlocked ? { blocked: windowOf(blocked ?? [], limit, 0) } : {}),
          outcomeCount: snapshot.outcomes.length,
          bySignal: counts,
          inbox: inboxOf(snapshot),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_outcome",
    {
      annotations: ANNOT_READ,
      description: "Read outcome.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        track: z.string().optional(),
        evidenceLimit: z.number().default(10),
        evidenceOffset: z.number().default(0),
        commentLimit: z.number().default(10),
        commentOffset: z.number().default(0),
        planChars: z.number().default(MAX_TEXT),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory, { readOnly: true });
        const trackName = input.track ?? "main";
        const tree = repo.read(pid);
        const outcome = outcomeOf(tree, input.key);
        const snapshot = repo.view(pid, trackName);
        const rank = snapshot.ranked.find((row) => row.key === input.key);
        const evidence = tree.evidence
          .filter((row) => row.key === input.key && row.track === trackName)
          .map((row) => ({
            id: row.id,
            version: row.version,
            kind: row.kind,
            criterionIds: row.criterionIds,
            source: row.source,
            created: row.created,
            text: bound(row.text, MAX_EVIDENCE_TEXT),
            ...(row.attachments && row.attachments.length > 0 ? { attachments: row.attachments } : {}),
          }));
        const comments = tree.comments
          .filter((row) => row.key === input.key)
          .map((row) => ({
            id: row.id,
            parentId: row.parentId,
            text: bound(row.text, MAX_EVIDENCE_TEXT),
            options: row.options,
            answer: row.answer,
            created: row.created,
          }));
        const plans = tree.plans.filter((row) => row.key === input.key);
        const latest = plans.reduce<(typeof plans)[number] | null>(
          (best, row) => (best === null || row.version > best.version ? row : best),
          null,
        );
        const linkedFlows = tree.flows.flatMap((flow) =>
          flow.frames
            .map((frame, frameIndex) => ({ flow, frame, frameIndex }))
            .filter(({ frame }) => frame.key === input.key)
            .map(({ flow, frame, frameIndex }) => ({
              flowName: flow.name,
              folder: flow.folder ?? null,
              designKit: flow.designKit ?? repo.getSetting(pid, "designKit") ?? null,
              frameIndex,
              title: frame.title,
              criterionId: frame.criterionId,
              kind: frame.kind ?? "html",
              version: frame.version ?? 1,
              imagePath: frame.imagePath ?? null,
              viewport: frame.viewport ?? null,
              notes: frame.notes ?? null,
              driftDetected: Boolean(frame.driftDetected),
              openAgentPins: frame.pins.filter((p) => !p.resolved && (p.forAgents ?? true)),
            })),
        );
        let linkedClimb: Record<string, unknown> | null = null;
        const linkInfo = autoTracker.linkedClimbForOutcome(pid, input.key);
        if (linkInfo) {
          try {
            const st = getClimbStatus(linkInfo.directory, linkInfo.climbName, 0);
            const outcomeUpdatedMs = Date.parse(outcome.updated);
            const checkLockedMs = st.lastRelockMs ?? st.cardStartedMs;
            const contractCheckDrift =
              outcome.version > 1 &&
              Number.isFinite(outcomeUpdatedMs) &&
              checkLockedMs !== null &&
              outcomeUpdatedMs > checkLockedMs
                ? `Outcome ${outcome.key} was updated to v${outcome.version} after climb "${st.summary.name}" locked its check. Verify whether locked check/guards need updating via: climb.py relock --why "aligned with ${outcome.key} v${outcome.version}"`
                : null;
            linkedClimb = {
              name: st.summary.name,
              directory: linkInfo.directory,
              branch: st.summary.branch,
              baseline: st.summary.baseline,
              best: st.summary.best,
              target: st.summary.target,
              steps: st.summary.steps,
              kept: st.summary.kept,
              verdict: st.summary.verdict,
              engineDrift: st.engineDrift,
              ...(st.behindBase > 0 ? { behindBase: st.behindBase } : {}),
              ...(st.summary.holdoutWarning ? { holdoutWarning: st.summary.holdoutWarning } : {}),
              ...(st.summary.lowTransferWarning ? { lowTransferWarning: st.summary.lowTransferWarning } : {}),
              ...(st.summary.holdoutCheckpointWarning ? { holdoutCheckpointWarning: st.summary.holdoutCheckpointWarning } : {}),
              ...(st.summary.probeWarning ? { probeWarning: st.summary.probeWarning } : {}),
              ...(st.summary.relockCount > 0 ? { relockCount: st.summary.relockCount } : {}),
              ...(st.summary.thrashWarning ? { thrashWarning: st.summary.thrashWarning } : {}),
              ...(st.summary.stallWarning ? { stallWarning: st.summary.stallWarning } : {}),
              ...(st.summary.notesWarning ? { notesWarning: st.summary.notesWarning } : {}),
              ...(contractCheckDrift ? { contractCheckDrift } : {}),
            };
          } catch {
            // ignore missing/archived climb directory
          }
        }
        return jsonResult({
          projectId: pid,
          track: trackName,
          key: outcome.key,
          version: outcome.version,
          sectionNumber: rank?.sectionNumber ?? "",
          availability: rank?.availability ?? "active",
          availabilityReason: rank?.availabilityReason ?? null,
          deferredUntil: rank?.deferredUntil ?? null,
          tags: rank?.tags ?? [],
          contract: {
            title: outcome.title,
            story: outcome.story,
            criteria: outcome.criteria,
            dependsOn: outcome.dependsOn,
            rank: outcome.rank,
            recheckDays: outcome.recheckDays,
            tags: outcome.tags ?? [],
          },
          goalChain: rank?.ancestors.map((goal) => ({ key: goal.key, title: goal.title, brief: goal.brief })) ?? [],
          signal: rank?.signal ?? "unverified",
          blockedBy: rank?.blockedBy ?? [],
          claim: rank?.claim ?? null,
          plan: latest === null ? null : { version: latest.version, created: latest.created, body: bound(latest.body, input.planChars) },
          planVersions: plans.map((row) => row.version).sort((a, b) => a - b),
          evidence: windowOf(evidence, input.evidenceLimit, input.evidenceOffset),
          comments: windowOf(comments, input.commentLimit, input.commentOffset),
          linkedFlows,
          ...(linkedClimb ? { linkedClimb } : {}),
          pendingChange: snapshot.changes.filter((change) => change.key === input.key && change.state === "pending").at(-1) ?? null,
          pendingFlowProposals: snapshot.flowProposals.filter(
            (p) => p.state === "pending" && (p.frame?.key === input.key || (p.frames ?? []).some((f) => f.key === input.key)),
          ),
          inbox: inboxOf(snapshot),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  function assertEvidenceNotOverfit(
    pid: string,
    tree: ReturnType<Repository["read"]>,
    ev: { key: string; kind: string; criterionIds: string[]; text: string },
  ): string | undefined {
    if (ev.kind !== "confirms") return undefined;
    const outcome = tree.outcomes.find((o) => o.key === ev.key);
    const linked = autoTracker.linkedClimbForOutcome(pid, ev.key);
    if (!outcome || !linked) return undefined;
    try {
      const st = getClimbStatus(linked.directory, linked.climbName, 0).summary;
      if (st.holdoutWarning) {
        const targetedCriteria =
          ev.criterionIds.length > 0
            ? outcome.criteria.filter((c) => ev.criterionIds.includes(c.id))
            : outcome.criteria;
        const holdoutMentioned =
          /\b(?:holdout|unseen|generaliz)/i.test(ev.text) ||
          targetedCriteria.some((c) => /\b(?:holdout|unseen|generaliz)/i.test(`${c.given} ${c.when} ${c.then}`));
        if (holdoutMentioned && st.holdoutGain !== null && st.holdoutGain <= 1e-9) {
          throw new Error(
            `Cannot record confirms evidence for a holdout criterion on ${ev.key}: ${st.holdoutWarning}`,
          );
        }
        if (holdoutMentioned) {
          return st.holdoutWarning;
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Cannot record confirms evidence")) {
        throw err;
      }
      // ignore unreadable climb directory
    }
    return undefined;
  }

  registerModelTool(
    "hillclimb_act",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Apply actions.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        action: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
        actions: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).optional(),
      },
    },
    async ({ projectId, directory, action, actions }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const rawList = actions ?? (action !== undefined ? [action] : []);
        if (rawList.length === 0) {
          throw new Error("Pass `action` or a non-empty `actions` array.");
        }
        const requireApproval = repo.getSetting(pid, "requireApprovalForNewOutcomes") === "true";
        const parsedList = rawList.map((item) => {
          const raw = typeof item === "string" ? JSON.parse(item) : item;
          const parsed = actionSchema.parse(raw);
          if (isDecision(parsed)) {
            throw new HillClimbError("Review this decision in the Hill Climb UI inbox (human confirmation required).", {
              code: "human_decision_required",
              hint: "Call hillclimb_open with page='inbox', 'flows', or 'roadmap' so the user can review and confirm.",
            });
          }
          if (requireApproval && parsed.op === "create_outcome") {
            throw new HillClimbError("This project requires human approval for new outcomes.", {
              code: "approval_required_for_new_outcome",
              hint: "Use op='propose_outcome' instead so the user can approve it in the Inbox.",
            });
          }
          return parsed;
        });
        if (parsedList.some((p) => p.op === "add_evidence")) {
          const currentTree = repo.read(pid);
          for (const parsed of parsedList) {
            if (parsed.op === "add_evidence") {
              assertEvidenceNotOverfit(pid, currentTree, {
                key: parsed.key,
                kind: parsed.kind,
                criterionIds: parsed.criterionIds ?? [],
                text: parsed.text,
              });
            }
          }
        }
        const meta = { actor: defaultSessionActor(), via: "mcp" as const };
        if (parsedList.length === 1) {
          repo.act(pid, parsedList[0]!, meta);
        } else {
          repo.actBatch(pid, parsedList, meta);
        }
        const view = repo.view(pid);
        const createdKeys = new Set(
          parsedList
            .filter((p): p is Extract<Action, { op: "create_goal" | "create_outcome" }> => p.op === "create_goal" || p.op === "create_outcome")
            .map((p) => p.key),
        );
        return jsonResult({
          ok: true,
          projectId: pid,
          applied: parsedList.length,
          inbox: view.inbox,
          ...(createdKeys.size > 0
            ? { lint: lintTree(view).findings.filter((f) => createdKeys.has(f.itemKey)) }
            : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerInlineAppTool(
    "hillclimb_propose_change",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Propose edit.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        goalKey: keySchema.optional(),
        contract: leanContractSchema,
      },
      _meta: INLINE_DECISION_META,
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const tree = repo.read(pid);
        const existing = tree.outcomes.find((row) => row.key === input.key) ?? null;
        const parsedContract = contractInputSchema.parse(input.contract);
        const contract: Contract = {
          title: parsedContract.title,
          story: parsedContract.story,
          criteria: parsedContract.criteria as Criterion[],
          dependsOn: parsedContract.dependsOn,
          rank: parsedContract.rank,
          recheckDays: parsedContract.recheckDays,
        };
        const actor = defaultSessionActor();
        if (input.goalKey !== undefined && existing === null) {
          repo.act(
            pid,
            { op: "propose_outcome", key: input.key, goalKey: input.goalKey, contract, threadId: actor },
            { actor, via: "mcp" },
          );
        } else {
          const outcome = outcomeOf(tree, input.key);
          repo.act(
            pid,
            { op: "propose_change", key: input.key, version: outcome.version, contract, threadId: actor },
            { actor, via: "mcp" },
          );
        }
        const after = repo.view(pid, "main");
        const pending = after.changes.filter((change) => change.key === input.key && change.state === "pending").at(-1) ?? null;
        const lintFindings = lintOutcome(
          {
            key: input.key,
            goalKey: input.goalKey ?? existing?.goalKey ?? "ROOT",
            ...contract,
          },
          tree.outcomes,
        );
        const lintErrors = lintFindings.filter((f) => f.severity === "error").length;
        const lintWarnings = lintFindings.filter((f) => f.severity === "warning").length;
        const lintNote =
          lintErrors > 0
            ? ` Note: proposed contract has ${lintErrors} rubric lint error(s) (${lintFindings
                .filter((f) => f.severity === "error")
                .map((f) => f.checkCode)
                .join(", ")}) — review \`lint.findings\`.`
            : "";
        return jsonResult({
          projectId: pid,
          proposed: pending?.id ?? null,
          key: input.key,
          baseVersion: existing?.version ?? 0,
          state: pending?.state ?? "unknown",
          approved: false,
          lint: {
            passed: lintErrors === 0,
            errorCount: lintErrors,
            warningCount: lintWarnings,
            findings: lintFindings.slice(0, 10),
          },
          next: `Rendered an inline Approve/Reject decision card in this thread (and synced to Decisions). Stop calling tools and yield to the user now so the inline card stays visible; nothing changes until the user approves.${lintNote}`,
          inbox: inboxOf(after),
          ...(pending
            ? {
                inlineDecision: {
                  kind: "change" as const,
                  projectId: pid,
                  change: pending,
                  currentOutcome: existing,
                },
              }
            : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_lint_tree",
    {
      annotations: ANNOT_READ,
      description: "Lint tree.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema.optional(),
        limit: z.number().default(DEFAULT_LIMIT),
        offset: z.number().default(0),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory, { readOnly: true });
        const tree = repo.read(pid);
        const outcomes = input.key === undefined ? tree.outcomes : [outcomeOf(tree, input.key)];
        const version = outcomes.reduce<number | null>(
          (best, row) => (best === null || row.version > best ? row.version : best),
          null,
        );
        const result = lintTree({
          goals: tree.goals,
          outcomes,
          ...(version !== null ? { contractVersion: version } : {}),
        });
        const findings = result.findings.map((finding) => ({
          id: finding.id,
          itemKey: finding.itemKey,
          itemType: finding.itemType,
          criterionId: finding.criterionId ?? null,
          checkCode: finding.checkCode,
          checkTitle: finding.checkTitle,
          severity: finding.severity,
          now: finding.now,
          issue: finding.issue,
          proposed: finding.proposed,
          movesTo: finding.movesTo,
        }));
        return jsonResult({
          projectId: pid,
          passed: result.passed,
          errorCount: result.errorCount,
          warningCount: result.warningCount,
          contractVersion: version,
          scope: input.key ?? "tree",
          findings: windowOf(findings, input.limit, input.offset),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_claim",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Claim outcome.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        hours: z.number().default(4),
        threadId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const holder = input.threadId ?? defaultSessionActor();
        outcomeOf(repo.read(pid), input.key);
        repo.act(pid, { op: "claim_outcome", key: input.key, threadId: holder, hours: input.hours });
        const after = repo.view(pid, "main");
        const rank = after.ranked.find((r) => r.key === input.key);
        return jsonResult({ projectId: pid, key: input.key, claim: rank?.claim ?? null, inbox: inboxOf(after) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_release",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Release claim.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        threadId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const holder = input.threadId ?? defaultSessionActor();
        outcomeOf(repo.read(pid), input.key);
        repo.act(pid, { op: "release_outcome", key: input.key, threadId: holder });
        const after = repo.view(pid, "main");
        const rank = after.ranked.find((r) => r.key === input.key);
        let belowTargetNotice: string | undefined;
        if (rank && rank.signal !== "verified" && rank.signal !== "recheck") {
          const linked = autoTracker.linkedClimbForOutcome(pid, input.key);
          if (linked) {
            try {
              const st = getClimbStatus(linked.directory, linked.climbName, 0).summary;
              if (st.target !== null && st.verdict !== "bar-reached") {
                belowTargetNotice =
                  `Outcome ${input.key} is still ${rank.signal} and linked climb "${st.name}" is below target (${st.best} vs ${st.target}). ` +
                  "Humans own abandoning --target: before stopping or merging below the bar, complete a fresh-context Skeptic Audit and post an inline hillclimb_comment(options=[...]) decision card.";
              }
            } catch {
              // ignore unreadable climb directory
            }
          }
        }
        return jsonResult({
          projectId: pid,
          key: input.key,
          claim: rank?.claim ?? null,
          ...(belowTargetNotice ? { belowTargetNotice } : {}),
          inbox: inboxOf(after),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_plan_write",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Write plan.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        body: z.string().trim().min(1),
        version: z.number().int().positive().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const tree = repo.read(pid);
        outcomeOf(tree, input.key);
        const plans = tree.plans.filter((row) => row.key === input.key);
        const latest = plans.reduce<(typeof plans)[number] | null>(
          (best, row) => (best === null || row.version > best.version ? row : best),
          null,
        );
        const action: Action =
          latest === null
            ? { op: "write_plan", key: input.key, body: input.body }
            : { op: "revise_plan", key: input.key, version: input.version ?? latest.version, body: input.body };
        repo.act(pid, action);
        const after = repo.view(pid, "main");
        const written = after.plans
          .filter((row) => row.key === input.key)
          .reduce<(typeof after.plans)[number] | null>((best, row) => (best === null || row.version > best.version ? row : best), null);
        return jsonResult({
          projectId: pid,
          key: input.key,
          planVersion: written?.version ?? null,
          created: written?.created ?? null,
          chars: input.body.length,
          inbox: inboxOf(after),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerInlineAppTool(
    "hillclimb_comment",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Post comment.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema.optional(),
        text: z.string().optional(),
        options: z.array(z.string()).default([]),
        parentId: z.string().nullable().default(null),
        planVersion: z.number().nullable().optional(),
        answer: z.object({ id: z.string(), answer: z.string() }).optional(),
      },
      _meta: INLINE_DECISION_META,
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const actor = defaultSessionActor();
        if (input.answer !== undefined) {
          repo.act(pid, { op: "answer", id: input.answer.id, answer: input.answer.answer }, { actor, via: "mcp" });
          const after = repo.view(pid, "main");
          const answered = after.comments.find((c) => c.id === input.answer?.id) ?? null;
          const outcomeTitle = answered ? (after.outcomes.find((o) => o.key === answered.key)?.title ?? answered.key) : "";
          return jsonResult({
            projectId: pid,
            answered: input.answer.id,
            key: answered?.key ?? null,
            answer: answered?.answer ?? null,
            inbox: inboxOf(after),
            ...(answered
              ? {
                  inlineDecision: {
                    kind: "question" as const,
                    projectId: pid,
                    comment: answered,
                    outcomeTitle,
                  },
                }
              : {}),
          });
        }
        if (input.key === undefined || input.text === undefined) {
          throw new Error("pass either `answer: {id, answer}`, or `key` and `text` to post a comment");
        }
        const outcome = outcomeOf(repo.read(pid), input.key);
        repo.act(
          pid,
          {
            op: "comment",
            key: input.key,
            text: input.text,
            options: input.options,
            parentId: input.parentId,
            planVersion: input.planVersion ?? null,
            threadId: input.options.length > 0 ? actor : null,
          },
          { actor, via: "mcp" },
        );
        const after = repo.view(pid, "main");
        const posted = after.comments.filter((c) => c.key === input.key).at(-1) ?? null;
        return jsonResult({
          projectId: pid,
          comment: posted?.id ?? null,
          key: input.key,
          isQuestion: input.options.length > 0,
          ...(input.options.length > 0
            ? {
                next: "Rendered an inline multiple-choice question card in this thread (and synced to Decisions). Stop calling tools and yield to the user now so the inline card stays visible.",
              }
            : {}),
          inbox: inboxOf(after),
          ...(posted
            ? {
                inlineDecision: {
                  kind: "question" as const,
                  projectId: pid,
                  comment: posted,
                  outcomeTitle: outcome.title,
                },
              }
            : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_inbox",
    {
      annotations: ANNOT_READ,
      description: "Pending inbox.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema.optional(),
        limit: z.number().default(DEFAULT_LIMIT),
        offset: z.number().default(0),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory, { readOnly: true });
        const snapshot = repo.view(pid, "main");
        const inScope = (wanted: string) => input.key === undefined || wanted === input.key;
        const changes = snapshot.changes
          .filter((change) => change.state === "pending" && inScope(change.key))
          .map((change) => {
            const outcome = snapshot.outcomes.find((row) => row.key === change.key);
            return {
              id: change.id,
              key: change.key,
              baseVersion: change.baseVersion,
              currentVersion: outcome?.version ?? null,
              title: change.proposed.title,
              created: change.created,
              review: "approve_change / reject_change are confirmed by a person in the Hill Climb UI",
            };
          });
        const questions = snapshot.comments
          .filter((comment) => isOpenQuestion(comment) && inScope(comment.key))
          .map((comment) => ({
            id: comment.id,
            key: comment.key,
            parentId: comment.parentId,
            text: bound(comment.text, MAX_EVIDENCE_TEXT),
            options: comment.options,
            created: comment.created,
          }));
        const flowProposals = snapshot.flowProposals
          .filter(
            (proposal) =>
              proposal.state === "pending" &&
              (input.key === undefined ||
                proposal.frame?.key === input.key ||
                (proposal.frames ?? []).some((f) => f.key === input.key)),
          )
          .map((proposal) => ({
            id: proposal.id,
            kind: proposal.kind,
            flowName: proposal.flowName,
            frameIndex: proposal.frameIndex,
            basedOnVersion: proposal.basedOnVersion,
            selfGrade: proposal.selfGrade ?? null,
            ref: proposal.ref ?? null,
            note: proposal.note ?? null,
            created: proposal.created,
            review: "accept_flow_change / reject_flow_change are confirmed by a person in the Hill Climb UI",
          }));
        return jsonResult({
          projectId: pid,
          scope: input.key ?? "project",
          inbox: inboxOf(snapshot),
          changes: windowOf(changes, input.limit, input.offset),
          questions: windowOf(questions, input.limit, input.offset),
          flowProposals: windowOf(flowProposals, input.limit, input.offset),
          next: windowOf(snapshot.next, input.limit, input.offset),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_add_evidence",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Add evidence.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        kind: z.enum(["confirms", "denies", "note"]),
        criterionIds: z.array(keySchema).default([]),
        text: z.string().trim().min(1),
        source: z.string().trim().min(1),
        attachments: z.array(z.object({ label: z.string(), path: z.string(), mimeType: z.string().optional() })).optional(),
        track: z.string().optional(),
        version: z.number().int().positive().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const trackName = input.track ?? "main";
        const tree = repo.read(pid);
        const outcome = outcomeOf(tree, input.key);
        const version = input.version ?? outcome.version;
        if (version !== outcome.version) {
          throw new Error(`evidence for ${input.key} v${version} is not evidence for v${outcome.version}`);
        }
        const known = outcome.criteria.map((c) => c.id);
        const unknown = input.criterionIds.filter((id) => !known.includes(id));
        if (unknown.length > 0) {
          throw new Error(`criterion ${unknown.join(", ")} is not in ${input.key} v${outcome.version}`);
        }
        if (new Set(input.criterionIds).size !== input.criterionIds.length) {
          throw new Error("duplicate criterion ids in evidence");
        }
        if (!tree.tracks.some((row) => row.name === trackName)) {
          throw new Error(`unknown track ${trackName}`);
        }
        const overfitWarning = assertEvidenceNotOverfit(pid, tree, {
          key: input.key,
          kind: input.kind,
          criterionIds: input.criterionIds,
          text: input.text,
        });
        const parsedAttachments = input.attachments
          ? input.attachments.map((a) => ({
              label: String(a.label ?? "Attachment"),
              path: String(a.path ?? ""),
              ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}),
            }))
          : undefined;
        repo.act(
          pid,
          {
            op: "add_evidence",
            key: input.key,
            version,
            kind: input.kind,
            criterionIds: input.criterionIds,
            text: input.text,
            source: input.source,
            ...(parsedAttachments ? { attachments: parsedAttachments } : {}),
            track: trackName,
          },
          { actor: defaultSessionActor(), via: "mcp" },
        );
        const after = repo.view(pid, trackName);
        return jsonResult({
          projectId: pid,
          key: input.key,
          version,
          kind: input.kind,
          criterionIds: input.criterionIds,
          track: trackName,
          signal: after.ranked.find((r) => r.key === input.key)?.signal ?? "unverified",
          evidence: after.evidence.filter((row) => row.key === input.key).at(-1)?.id ?? null,
          ...(overfitWarning ? { overfitWarning } : {}),
          inbox: inboxOf(after),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_set_status",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Set status.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        status: z.enum(["verified", "broken"]),
        evidenceIds: z.array(z.string().trim().min(1)).default([]),
        criterionIds: z.array(keySchema).default([]),
        text: z.string().trim().min(1).optional(),
        source: z.string().trim().min(1).optional(),
        track: z.string().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const trackName = input.track ?? "main";
        const tree = repo.read(pid);
        const outcome = outcomeOf(tree, input.key);
        const snapshot = repo.view(pid, trackName);
        const signal = snapshot.ranked.find((r) => r.key === input.key)?.signal ?? "unverified";
        const criteria = outcome.criteria.map((c) => c.id);
        const actor = defaultSessionActor();

        if (input.status === "verified") {
          if (signal !== "verified" && signal !== "recheck") {
            throw new Error(`${input.key} derives ${signal} at v${outcome.version}, not verified; record criterion-bound confirms evidence first.`);
          }
          if (input.evidenceIds.length === 0) {
            throw new Error("name the confirming evidence ids this status rests on (evidenceIds)");
          }
          const cited = input.evidenceIds.map((id) => {
            const row = tree.evidence.find((e) => e.id === id && e.key === input.key);
            if (!row) throw new Error(`no evidence ${id} on ${input.key}`);
            return row as Evidence;
          });
          for (const row of cited) {
            if (row.version !== outcome.version) throw new Error(`evidence ${row.id} is for v${row.version}, not v${outcome.version}`);
            if (row.kind !== "confirms") throw new Error(`evidence ${row.id} is a ${row.kind}, not a confirms`);
            if (row.track !== trackName) throw new Error(`evidence ${row.id} is on track ${row.track}, not ${trackName}`);
          }
          const covered = new Set<string>();
          for (const row of cited) {
            if (row.criterionIds.length === 0) criteria.forEach((id) => covered.add(id));
            else row.criterionIds.forEach((id) => covered.add(id));
          }
          const uncovered = criteria.filter((id) => !covered.has(id));
          if (uncovered.length > 0) {
            throw new Error(`the cited evidence still lacks ${uncovered.join(", ")}`);
          }
          repo.act(pid, {
            op: "add_evidence",
            key: input.key,
            version: outcome.version,
            kind: "note",
            criterionIds: [],
            text: `Status verified recorded at v${outcome.version} on ${cited.map((r) => r.id).join(", ")}.`,
            source: `status:verified:${actor}`,
            track: trackName,
          });
          const after = repo.view(pid, trackName);
          return jsonResult({
            projectId: pid,
            key: input.key,
            status: "verified",
            recorded: "note",
            restsOn: cited.map((r) => r.id),
            criteria,
            signal: after.ranked.find((r) => r.key === input.key)?.signal ?? "unverified",
            inbox: inboxOf(after),
          });
        }

        if (!input.text) throw new Error("say what broke: pass `text` describing the failing evidence");
        const criterionIds = input.criterionIds.length > 0 ? input.criterionIds : criteria;
        const unknown = criterionIds.filter((id) => !criteria.includes(id));
        if (unknown.length > 0) throw new Error(`criterion ${unknown.join(", ")} is not in ${input.key} v${outcome.version}`);
        repo.act(pid, {
          op: "add_evidence",
          key: input.key,
          version: outcome.version,
          kind: "denies",
          criterionIds,
          text: input.text,
          source: input.source ?? `status:broken:${actor}`,
          track: trackName,
        });
        const after = repo.view(pid, trackName);
        return jsonResult({
          projectId: pid,
          key: input.key,
          status: "broken",
          recorded: "denies",
          criterionIds,
          signal: after.ranked.find((r) => r.key === input.key)?.signal ?? "unverified",
          inbox: inboxOf(after),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_sync",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Sync mirror.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
      },
    },
    async ({ projectId, directory }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const target = directory ?? repo.getProject(pid)?.directory;
        if (!target) {
          throw new HillClimbError(`Project ${pid} has no registered directory; pass directory.`, { code: "missing_directory" });
        }
        const result = await writeMirror(target, repo.view(pid), {
          artifacts: repo.listArtifacts(pid),
          scannedClimbs: scanProjectClimbs(target, { rowLimit: 10, includeNotes: true }),
        });
        return jsonResult({ projectId: pid, ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Verifier Rigs, Dispatch, Live Search & Receipts (model-visible)
  // -------------------------------------------------------------------------

  registerModelTool(
    "hillclimb_rig",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Read/save rig.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        engine: z.enum(["repo", "search"]),
        rig: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async ({ projectId, directory, key, engine, rig }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        if (rig) {
          const parsedRig = rigSchema.parse(rig);
          if (parsedRig.engine !== engine) {
            throw new HillClimbError(
              `rig.engine (${parsedRig.engine}) does not match engine (${engine})`,
              { code: "engine_mismatch" },
            );
          }
          const outcome = outcomeOf(repo.read(pid), key);
          const saved = runtime.saveRig(pid, key, outcome.version, parsedRig);
          return jsonResult({ projectId: pid, key, saved, rig: runtime.getRig(pid, key, engine) });
        }
        return jsonResult({ projectId: pid, key, engine, rig: runtime.getRig(pid, key, engine) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_search_start",
    {
      annotations: ANNOT_WRITE_OPEN,
      description: "Start search.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        engine: z.enum(["repo", "search"]).default("search"),
        track: z.string().optional(),
      },
    },
    async ({ projectId, directory, key, engine, track }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const trackName = track ?? "main";
        const result = await runtime.dispatch(pid, key, engine, trackName, { directory });
        return jsonResult({
          projectId: pid,
          key,
          track: trackName,
          engine,
          ...result,
          next: "Read progress with hillclimb_search_status; collect verified proof with hillclimb_search_summit.",
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_search_status",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Search status.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        track: z.string().optional(),
        rowsLimit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
        rowsOffset: z.number().int().min(0).default(0),
      },
    },
    async ({ projectId, directory, key, track, rowsLimit, rowsOffset }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const trackName = track ?? "main";
        scanAndSync(pid);
        const snapshot = repo.view(pid, trackName);
        outcomeOf(repo.read(pid), key);
        const live = await runtime.live(pid, key, trackName);
        const worker = runtime.run(pid, key, trackName);
        return jsonResult({
          projectId: pid,
          key,
          track: trackName,
          worker,
          signal: snapshot.ranked.find((r) => r.key === key)?.signal ?? "unverified",
          engine: live.engine,
          baseline: live.baseline,
          best: live.best,
          target: live.target,
          remaining: live.best === null || live.target === null ? null : Number((live.best - live.target).toFixed(6)),
          holdout: live.holdout,
          search: live.search ?? null,
          elite: live.elite ?? [],
          rows: windowOf(live.rows, rowsLimit, rowsOffset),
          inbox: inboxOf(snapshot),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_search_summit",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Reconcile run.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        key: keySchema,
        track: z.string().optional(),
      },
    },
    async ({ projectId, directory, key, track }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const trackName = track ?? "main";
        const outcome = outcomeOf(repo.read(pid), key);
        const report = await runtime.reconcile(pid);
        const run = runtime.run(pid, key, trackName);
        if (!run) throw new Error(`no run has been dispatched for ${key} on track ${trackName}`);
        if (run.state === "superseded") throw new Error(`run ${run.runId} was superseded: ${run.lastError ?? ""}`);
        if (run.state === "failed") throw new Error(`run ${run.runId} failed: ${run.lastError ?? ""}`);
        const booked = runtime.receipts(run.runId);
        const applied = [...booked].reverse().find((r) => r.state === "applied");
        const refused = booked.find((r) => r.state === "refused");
        if (!applied) {
          if (refused) throw new Error(`run ${run.runId} wrote receipt ${refused.id}, refused: ${refused.refusal ?? "unknown"}`);
          throw new Error(`no verified receipt yet for run ${run.runId} (state: ${run.state}).`);
        }
        const tree = repo.read(pid);
        const evidenceId = applied.evidenceId ?? applied.id;
        const persisted = tree.evidence.find((e) => e.id === evidenceId);
        if (!persisted) throw new Error(`receipt ${applied.id} marked applied but evidence ${evidenceId} missing from ledger`);
        if (persisted.version !== outcome.version) {
          throw new Error(`receipt ${applied.id} proved v${persisted.version}, but contract is now v${outcome.version}`);
        }
        const after = repo.view(pid, trackName);
        const criteria = outcome.criteria.map((c) => c.id);
        const uncovered = criteria.filter((id) => !persisted.criterionIds.includes(id));
        return jsonResult({
          projectId: pid,
          key,
          track: trackName,
          run,
          reconciled: report,
          receipt: {
            id: applied.id,
            evidenceId,
            kind: persisted.kind,
            criterionIds: persisted.criterionIds,
            source: persisted.source,
            created: persisted.created,
            text: bound(persisted.text, MAX_EVIDENCE_TEXT),
          },
          signal: after.ranked.find((r) => r.key === key)?.signal ?? "unverified",
          uncoveredCriteria: uncovered,
          inbox: inboxOf(after),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // CI Evidence & Equal-Budget Studies (model-visible)
  // -------------------------------------------------------------------------

  registerModelTool(
    "hillclimb_ingest_junit",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Ingest JUnit.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        report: z.string(),
        format: z.enum(["auto", "junit", "json", "text"]).default("auto"),
        source: z.string().optional(),
        track: z.string().optional(),
        prefixes: z.string().optional(),
        contractFrozenAt: z.string().optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
        apply: z.boolean().default(false),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const res = ingestJunitReport(repo, {
          project: pid,
          report: input.report,
          directory: input.directory ?? repo.getProject(pid)?.directory ?? process.cwd(),
          format: input.format,
          source: input.source,
          track: input.track,
          prefixes: input.prefixes,
          contractFrozenAt: input.contractFrozenAt,
          limit: input.limit,
          apply: input.apply,
        });
        return jsonResult({ exitCode: res.exitCode, ...res.payload });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_post_test_evidence",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Post CI bundle.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        bundle: z.string(),
        track: z.string().optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
        apply: z.boolean().default(false),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const res = postTestEvidenceBundle(repo, {
          project: pid,
          bundle: input.bundle,
          directory: input.directory ?? repo.getProject(pid)?.directory ?? process.cwd(),
          track: input.track,
          limit: input.limit,
          apply: input.apply,
        });
        return jsonResult({ exitCode: res.exitCode, ...res.payload });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_ingest_failure",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Ingest failure.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        outcomeKey: z.string(),
        criterionIds: z.array(z.string()).optional(),
        traceId: z.string(),
        title: z.string(),
        expectedBehavior: z.string(),
        actualError: z.string(),
        input: z.unknown().optional(),
        severity: z.enum(["critical", "error", "warning"]).optional(),
        source: z.string().optional(),
        track: z.string().optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const res = ingestProductionFailure(repo, {
          project: pid,
          directory: input.directory,
          outcomeKey: input.outcomeKey,
          criterionIds: input.criterionIds,
          traceId: input.traceId,
          title: input.title,
          expectedBehavior: input.expectedBehavior,
          actualError: input.actualError,
          input: input.input ?? {},
          severity: input.severity,
          source: input.source,
          track: input.track,
        });
        return jsonResult(
          res as unknown as Record<string, unknown>,
          `Ingested failure ${input.traceId} -> ${res.fixturePath} (denies ${input.outcomeKey}).`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_study_preview",
    {
      annotations: ANNOT_READ,
      description: "Preview study.",
      inputSchema: {
        spec: z.string().optional(),
        directory: z.string().optional(),
        candidates: z.number().int().min(1).optional(),
        verifierRepeat: z.number().int().min(1).max(100).optional(),
        trialAllowance: z.number().int().min(0).optional(),
        repeats: z.number().int().min(1).max(1000).optional(),
        budget: z.string().optional(),
      },
    },
    async (input) => {
      try {
        const res = await runStudyPreview({
          spec: input.spec,
          dir: input.directory,
          candidates: input.candidates,
          verifierRepeat: input.verifierRepeat,
          trialAllowance: input.trialAllowance,
          repeats: input.repeats,
          budget: input.budget,
        });
        return jsonResult(res.preview as unknown as Record<string, unknown>, res.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_study_report",
    {
      annotations: ANNOT_READ,
      description: "Study report.",
      inputSchema: {
        directory: z.string().optional(),
        artifact: z.string().optional(),
        study: z.string().optional(),
        run: z.string().optional(),
        problem: z.string().optional(),
        control: z.string().optional(),
        noiseFloor: z.number().optional(),
      },
    },
    async (input) => {
      try {
        const res = await runStudyReport({
          dir: input.directory,
          artifact: input.artifact,
          study: input.study,
          run: input.run,
          problem: input.problem,
          control: input.control,
          noiseFloor: input.noiseFloor,
        });
        return jsonResult(res.report as unknown as Record<string, unknown>, res.text);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Search, Insights, Artifacts & Blueprints/Import (model-visible)
  // -------------------------------------------------------------------------

  registerModelTool(
    "hillclimb_search",
    {
      annotations: ANNOT_READ,
      description: "Search data.",
      inputSchema: {
        query: z.string().trim().min(1),
        projectId: z.string().optional(),
        directory: z.string().optional(),
        types: z.array(z.enum(["goal", "outcome", "plan", "evidence", "comment", "flow", "artifact", "climb"])).optional(),
        limit: z.number().int().min(1).max(100).default(25),
      },
    },
    async ({ query, projectId, directory, types, limit }) => {
      try {
        const pid = projectId || directory ? repo.resolveProjectId(projectId, directory, { readOnly: true }) : null;
        const hits = searchWithClimbs(pid, query, { types, limit });
        const summary =
          hits.length === 0
            ? `No matches for "${query}".`
            : hits.map((h) => `[${h.entityType}] ${h.entityId} — ${h.title}: ${h.snippet}`).join("\n");
        return jsonResult({ query, projectId: pid, count: hits.length, hits }, summary);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_insights",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Read insights.",
      inputSchema: {
        projectId: z.string().optional(),
        directory: z.string().optional(),
        days: z.number().int().min(1).max(365).default(30),
        track: z.string().optional(),
        memoryQuery: z.string().optional(),
      },
    },
    async ({ projectId, directory, days, track, memoryQuery }) => {
      try {
        const pid = repo.resolveProjectId(projectId, directory);
        const projDir = repo.getProject(pid)?.directory ?? null;
        let scanned = projDir ? scanAndSync(pid, { force: true }) : null;
        if (!scanned && directory) {
          const fallbackDir = resolve(directory);
          const rawScanned = scanProjectClimbs(fallbackDir, { force: true, rowLimit: 120, includeNotes: false });
          autoTracker.syncTelemetryAndMemory(pid, rawScanned.climbs);
          scanned = { ...rawScanned, autoTrackClimbs: false, climbs: rawScanned.climbs.map((c) => ({ ...c, outcomeKey: null })) };
        }
        const insights = computeInsights(repo, pid, {
          days,
          track: track ?? "main",
          scannedClimbs: scanned,
          memoryQuery,
        });
        const memEntries = insights.transferMemory ?? [];
        const memNote = memEntries.length > 0 ? `, ${memEntries.length} transfer memory entr${memEntries.length === 1 ? "y" : "ies"}` : "";
        const summaryLines = [
          `Insights (${pid}, ${days}d): ${insights.totals.verifiedRatePct}% verified (${insights.totals.bySignal.verified}/${insights.totals.outcomes}), streak ${insights.streakDays}d, climbs ${insights.climbs.keptSteps}/${insights.climbs.totalSteps} kept (${insights.climbs.holdoutChecksRun} holdouts${memNote}).`,
        ];
        if (memEntries.length > 0) {
          summaryLines.push("Transfer memory:");
          for (const entry of memEntries.slice(0, 10)) {
            const verdict = entry.transferredWell ? "GOOD" : "OVERFIT";
            const dStr = entry.devDelta >= 0 ? `+${entry.devDelta}` : String(entry.devDelta);
            const hStr = entry.holdoutDelta >= 0 ? `+${entry.holdoutDelta}` : String(entry.holdoutDelta);
            summaryLines.push(
              `  - ${entry.climbName} #${entry.step} [${verdict} ${Math.round(entry.transferRatio * 100)}%] dev ${dStr}, holdout ${hStr}: ${entry.idea}`,
            );
          }
        }
        return jsonResult(insights as unknown as Record<string, unknown>, summaryLines.join("\n"));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_artifact",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Artifacts.",
      inputSchema: {
        mode: z.enum(["list", "get", "save", "generate", "export", "delete"]).default("list"),
        projectId: z.string().optional(),
        directory: z.string().optional(),
        id: z.string().optional(),
        folder: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        template: z.enum(["weekly-update", "release-readiness", "climb-experiment-report", "compliance-audit", "postmortem"]).optional(),
        releaseName: z.string().optional(),
        format: z.enum(["html", "markdown"]).optional(),
        scope: z.string().optional(),
        locked: z.boolean().optional(),
        save: z.boolean().default(true),
        citations: z.array(z.string()).optional(),
      },
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const dir = repo.getProject(pid)?.directory ?? null;
        if (input.mode === "list") {
          const artifacts = repo.listArtifacts(pid, input.folder).map(({ history: _h, body, ...rest }) => ({
            ...rest,
            chars: body.length,
          }));
          return jsonResult({ projectId: pid, templates: ARTIFACT_TEMPLATES, artifacts });
        }
        if (input.mode === "get") {
          if (!input.id) throw new Error("Pass `id` for mode='get'.");
          const artifact = repo.getArtifact(pid, input.id);
          if (!artifact) throw new Error(`Unknown artifact "${input.id}".`);
          return jsonResult({ projectId: pid, artifact }, artifact.body);
        }
        if (input.mode === "delete") {
          if (!input.id) throw new Error("Pass `id` for mode='delete'.");
          return jsonResult({ projectId: pid, deleted: repo.deleteArtifact(pid, input.id) });
        }
        if (input.mode === "save") {
          const saved = repo.saveArtifact(pid, {
            id: input.id,
            folder: input.folder,
            title: input.title ?? "Untitled report",
            body: input.body ?? "",
            citations: input.citations,
            locked: input.locked,
            actor: defaultSessionActor(),
          });
          return jsonResult({ projectId: pid, artifact: saved }, `Saved artifact "${saved.title}" (${saved.id} v${saved.version}).`);
        }
        const scanned = dir ? scanProjectClimbs(dir, { rowLimit: 25, includeNotes: false }) : null;
        if (input.mode === "export") {
          const exported = exportShareableReport(repo, pid, {
            format: input.format ?? "html",
            releaseName: input.releaseName,
            scope: input.scope,
            scannedClimbs: scanned,
          });
          return jsonResult(
            exported as unknown as Record<string, unknown>,
            `Exported ${exported.format} snapshot "${exported.filename}" (${exported.outcomesIncluded} outcomes, ${exported.content.length} chars).`,
          );
        }
        const gen = generateArtifactFromTemplate(repo, pid, {
          template: (input.template ?? "weekly-update") as ArtifactTemplateId,
          title: input.title,
          folder: input.folder,
          releaseName: input.releaseName,
          scannedClimbs: scanned,
          actor: defaultSessionActor(),
          save: input.save,
        });
        return jsonResult({ projectId: pid, ...gen }, gen.body);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_import",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Import goals.",
      inputSchema: {
        mode: z.enum(["blueprints", "blueprint", "markdown"]).default("blueprints"),
        projectId: z.string().optional(),
        directory: z.string().optional(),
        blueprintId: z.string().optional(),
        markdown: z.string().optional(),
        goalKey: z.string().optional(),
        prefix: z.string().optional(),
        tags: z.array(z.string()).optional(),
        asProposals: z.boolean().default(false),
        apply: z.boolean().default(false),
      },
    },
    async (input) => {
      try {
        if (input.mode === "blueprints") {
          return jsonResult({ blueprints: listBlueprints() });
        }
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const existingTree = repo.read(pid);
        const existingKeys = new Set([
          ...existingTree.goals.map((g) => g.key),
          ...existingTree.outcomes.map((o) => o.key),
        ]);
        const requireApproval = repo.getSetting(pid, "requireApprovalForNewOutcomes") === "true";
        const asProposals = input.asProposals || requireApproval;
        let actions: Action[] = [];
        let lint: ReturnType<typeof lintTree>;
        if (input.mode === "blueprint") {
          if (!input.blueprintId) throw new Error("Pass `blueprintId` for mode='blueprint'.");
          const built = blueprintActions(input.blueprintId, { asProposals, keyPrefix: input.prefix, existingKeys });
          actions = built.actions;
          lint = built.lint;
        } else {
          if (!input.markdown?.trim()) throw new Error("Pass `markdown` for mode='markdown'.");
          const parsed = parseMarkdownImport(input.markdown, {
            goalKey: input.goalKey,
            prefix: input.prefix,
            asProposals,
            existingKeys,
            tags: input.tags,
          });
          actions = parsed.actions;
          lint = parsed.lint;
        }
        if (input.apply && actions.length > 0) {
          repo.actBatch(pid, actions, { actor: defaultSessionActor(), via: "mcp" });
        }
        return jsonResult({
          projectId: pid,
          applied: input.apply ? actions.length : 0,
          actionCount: actions.length,
          asProposals,
          lint: { passed: lint.passed, errorCount: lint.errorCount, warningCount: lint.warningCount, findings: lint.findings.slice(0, 20) },
          actions: input.apply ? undefined : actions,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerInlineAppTool(
    "hillclimb_design",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Design/filmstrip.",
      inputSchema: {
        mode: z.enum(["kit", "propose", "inspect", "resolve_pin", "sync_filmstrip"]).default("kit"),
        projectId: z.string().optional(),
        directory: z.string().optional(),
        componentQuery: z.string().optional(),
        readComponent: z.string().optional(),
        flowName: z.string().optional(),
        folder: z.string().optional(),
        designKit: z.string().optional(),
        kind: z.enum(["new_flow", "new_step", "change"]).optional(),
        frameIndex: z.number().optional(),
        basedOnVersion: z.number().optional(),
        frame: designFrameSchema.optional(),
        frames: z.array(designFrameSchema).optional(),
        componentRefs: z.array(z.string()).optional(),
        selfGrade: z.string().optional(),
        ref: z.string().optional(),
        note: z.string().optional(),
        pinId: z.string().optional(),
        pinIndex: z.number().optional(),
        resolved: z.boolean().default(true),
        resolvedBy: z.string().optional(),
        tracePath: z.string().optional(),
        judgeJsonPath: z.string().optional(),
        outcomeKey: z.string().optional(),
        criterionId: z.string().optional(),
        climbName: z.string().optional(),
        step: z.number().optional(),
        score: z.number().optional(),
      },
      _meta: INLINE_DECISION_META,
    },
    async (input) => {
      try {
        const pid = repo.resolveProjectId(input.projectId, input.directory);
        const dir = input.directory ?? repo.getProject(pid)?.directory ?? null;
        const actor = defaultSessionActor();

        const hydrateFrameImage = <T extends { kind?: string; imagePath?: string | null }>(fr: T): T => {
          if (fr.imagePath && !fr.imagePath.startsWith("data:image/")) {
            const dataUri = readWorkspaceImageDataUri(dir, fr.imagePath);
            if (dataUri) return { ...fr, kind: "image", imagePath: dataUri };
          }
          return fr;
        };

        if (input.mode === "kit") {
          if (!dir) {
            throw new HillClimbError("No workspace directory linked to this project.", {
              code: "missing_directory",
              hint: "Pass `directory` or link a repository in Hill Climb so we can scan its UI components and CSS tokens.",
            });
          }
          const scan = scanDesignKit(dir, {
            componentQuery: input.componentQuery,
            readComponent: input.readComponent,
          });
          const savedKit = repo.getSetting(pid, "designKit") || scan.designDocs[0]?.path || null;
          if (!repo.getSetting(pid, "designKit") && scan.designDocs[0]?.path) {
            repo.setSetting(pid, "designKit", scan.designDocs[0].path);
          }
          const kitLines: string[] = [
            `Design kit in ${dir}: ${scan.components.length} UI component(s), ${Object.keys(scan.tokens).length} CSS token(s)${scan.tailwindDetected ? ", Tailwind detected" : ""}${savedKit ? `, kit: ${savedKit}` : ""}.`,
          ];
          if (scan.designDocs.length > 0) {
            kitLines.push(
              "",
              "Design docs:",
              ...scan.designDocs.map((d) => `- ${d.path}: ${d.excerpt.slice(0, 260).replace(/\s+/g, " ")}`),
            );
          }
          if (scan.components.length > 0) {
            kitLines.push(
              "",
              "UI components:",
              ...scan.components.map(
                (c) =>
                  `- ${c.name} (${c.path})${c.exports.length > 0 ? ` [exports: ${c.exports.join(", ")}]` : ""}${c.propsHint.length > 0 ? ` props: ${c.propsHint.join(", ")}` : ""}`,
              ),
            );
          }
          if (scan.tokenStyleBlock) {
            kitLines.push("", "CSS tokens (paste into mockup <style>):", scan.tokenStyleBlock);
          }
          if (scan.componentSnippet) {
            kitLines.push(
              "",
              `Component source (${scan.componentSnippet.path}${scan.componentSnippet.truncated ? ", truncated" : ""}):`,
              scan.componentSnippet.content,
            );
          }
          return jsonResult(
            {
              projectId: pid,
              savedDesignKit: savedKit,
              ...scan,
              inlineDecision: {
                kind: "design_kit" as const,
                projectId: pid,
                projectDirectory: dir,
                designKit: savedKit,
                tokenCount: Object.keys(scan.tokens).length,
                tailwindDetected: scan.tailwindDetected,
                componentCount: scan.components.length,
                components: scan.components.slice(0, 10).map((c) => ({ name: c.name, path: c.path })),
              },
            },
            cap(kitLines.join("\n")),
          );
        }

        if (input.mode === "resolve_pin") {
          if (!input.flowName) throw new Error("Pass `flowName` for mode='resolve_pin'.");
          const frameIdx = input.frameIndex ?? 0;
          repo.act(
            pid,
            {
              op: "resolve_pin",
              name: input.flowName,
              frame: frameIdx,
              ...(input.pinId ? { pinId: input.pinId } : {}),
              ...(input.pinIndex !== undefined ? { pinIndex: input.pinIndex } : {}),
              resolved: input.resolved,
              resolvedBy: input.resolvedBy ?? actor,
            },
            { actor, via: "mcp" },
          );
          const after = repo.view(pid, "main");
          const flow = after.flows.find((f) => f.name === input.flowName) ?? null;
          return jsonResult({
            ok: true,
            projectId: pid,
            flowName: input.flowName,
            frameIndex: frameIdx,
            resolved: input.resolved,
            ...(flow
              ? {
                  inlineDecision: {
                    kind: "flow_inspect" as const,
                    projectId: pid,
                    projectDirectory: dir,
                    flow: { ...flow, frames: flow.frames.map(hydrateFrameImage) },
                    note: `${input.resolved ? "Resolved" : "Reopened"} visual pin on "${flow.name}" (frame ${frameIdx + 1}).`,
                  },
                }
              : {}),
          });
        }

        if (input.mode === "inspect") {
          const snap = repo.view(pid, "main");
          if (!input.flowName) {
            const summary = snap.flows.map((f) => ({
              name: f.name,
              folder: f.folder ?? null,
              designKit: f.designKit ?? null,
              frameCount: f.frames.length,
              openAgentPins: f.frames.reduce((s, fr) => s + fr.pins.filter((p) => !p.resolved && (p.forAgents ?? true)).length, 0),
              pendingProposals: snap.flowProposals.filter((p) => p.state === "pending" && p.flowName === f.name).length,
            }));
            return jsonResult({ projectId: pid, flows: summary });
          }
          const flow = snap.flows.find((f) => f.name === input.flowName);
          if (!flow) throw new Error(`Unknown flow "${input.flowName}".`);
          const openPins = flow.frames.flatMap((fr, frameIndex) =>
            fr.pins
              .map((pin, pinIndex) => ({ frameIndex, frameTitle: fr.title, pinIndex, pin }))
              .filter(({ pin }) => !pin.resolved),
          );
          return jsonResult({
            projectId: pid,
            flow: {
              ...flow,
              frames: flow.frames.map((fr, idx) => ({
                frameIndex: idx,
                title: fr.title,
                key: fr.key,
                criterionId: fr.criterionId,
                kind: fr.kind ?? "html",
                version: fr.version ?? 1,
                componentRefs: fr.componentRefs ?? [],
                notes: fr.notes ?? null,
                driftDetected: Boolean(fr.driftDetected),
                openPins: fr.pins.filter((p) => !p.resolved),
              })),
            },
            openPinCount: openPins.length,
            inlineDecision: {
              kind: "flow_inspect" as const,
              projectId: pid,
              projectDirectory: dir,
              flow: { ...flow, frames: flow.frames.map(hydrateFrameImage) },
            },
          });
        }

        if (input.mode === "sync_filmstrip") {
          const readContainedJson = (relPath: string | undefined): Record<string, unknown> | null => {
            if (!relPath?.trim()) return null;
            if (!dir) throw new Error("Workspace directory required to read tracePath / judgeJsonPath.");
            const baseReal = realpathSync(dir);
            const target = resolve(baseReal, relPath.trim());
            const targetReal = realpathSync(target);
            if (targetReal !== baseReal && !targetReal.startsWith(`${baseReal}/`)) {
              throw new Error(`Path escapes workspace root: ${relPath}`);
            }
            const parsed: unknown = JSON.parse(readFileSync(targetReal, "utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error(`${relPath} must contain a JSON object.`);
            }
            return parsed as Record<string, unknown>;
          };

          const trace = readContainedJson(input.tracePath);
          const judge = readContainedJson(input.judgeJsonPath);
          const flowName = (
            input.flowName?.trim() ||
            (typeof trace?.flow === "string" ? trace.flow.trim() : "")
          );
          if (!flowName) throw new Error("Pass `flowName` (or `tracePath` with a `flow` field) for mode='sync_filmstrip'.");

          const treeNow = repo.read(pid);
          const defaultKey = input.outcomeKey?.trim() || treeNow.outcomes[0]?.key || "";
          const outcomeObj = treeNow.outcomes.find((o) => o.key === defaultKey);
          const defaultCrit = input.criterionId?.trim() || outcomeObj?.criteria[0]?.id || "";
          if (!defaultKey || !defaultCrit) {
            throw new Error("Pass `outcomeKey` and `criterionId` (or create an outcome first) so filmstrip frames bind to a contract criterion.");
          }

          const judgeIssues = Array.isArray(judge?.frame_issues)
            ? (judge!.frame_issues as Array<Record<string, unknown>>)
            : [];
          const scoreVal =
            typeof input.score === "number"
              ? input.score
              : typeof judge?.score === "number"
                ? (judge.score as number)
                : typeof trace?.visual_score === "number"
                  ? (trace.visual_score as number)
                  : null;
          const refTag =
            input.ref?.trim() ||
            [
              input.climbName ? `climb:${input.climbName}` : "flow-ux",
              input.step !== undefined ? `step:${input.step}` : null,
              scoreVal !== null ? `score:${scoreVal}` : null,
            ]
              .filter(Boolean)
              .join(" ");

          const traceFrames = Array.isArray(trace?.frames) ? (trace!.frames as Array<Record<string, unknown>>) : [];
          const explicitFrames = Array.isArray(input.frames) ? (input.frames as Array<Record<string, unknown>>) : [];
          const sourceFrames: Array<Record<string, unknown>> = explicitFrames.length > 0 ? explicitFrames : traceFrames;
          if (sourceFrames.length === 0) {
            throw new Error("sync_filmstrip requires `frames` or a `tracePath` containing a non-empty `frames` array.");
          }

          const judgeAxes =
            judge?.axes && typeof judge.axes === "object" && !Array.isArray(judge.axes)
              ? (judge.axes as Record<string, unknown>)
              : null;
          const axesSummary = judgeAxes
            ? (["clarity", "continuity", "trust", "craft", "story_alignment"] as const)
                .map((k) => {
                  const v = judgeAxes[k];
                  return typeof v === "number" && Number.isFinite(v)
                    ? `${k === "story_alignment" ? "story" : k}:${v}`
                    : null;
                })
                .filter(Boolean)
                .join(",")
            : "";

          const traceSummary = trace
            ? [
                scoreVal !== null ? `score=${scoreVal}/10` : null,
                axesSummary ? `axes=${axesSummary}` : null,
                trace.completed !== undefined ? `completed=${String(trace.completed)}` : null,
                typeof trace.backtracks === "number" && trace.backtracks > 0 ? `backtracks=${trace.backtracks}` : null,
                typeof trace.dead_ends === "number" && trace.dead_ends > 0 ? `dead_ends=${trace.dead_ends}` : null,
                typeof trace.repro_video === "string" && trace.repro_video.trim()
                  ? `video=${trace.repro_video.trim()}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : [scoreVal !== null ? `score=${scoreVal}/10` : null, axesSummary ? `axes=${axesSummary}` : null]
                .filter(Boolean)
                .join(" · ");

          const normalizedFrames = sourceFrames.map((raw, idx) => {
            const imgPath = String(raw.imagePath ?? raw.image ?? "").trim();
            const hydratedImg = imgPath ? (readWorkspaceImageDataUri(dir, imgPath) ?? imgPath) : null;
            const kindVal = hydratedImg && !raw.html ? ("image" as const) : ("html" as const);
            const title = String(raw.title ?? `Step ${typeof raw.step === "number" ? raw.step : idx + 1}`).trim();
            const actionText = typeof raw.action === "string" && raw.action.trim() ? raw.action.trim() : "";
            const settleText = typeof raw.settle_ms === "number" ? `${Math.round(raw.settle_ms)}ms settle` : "";
            const frameNoteParts = [
              typeof raw.notes === "string" && raw.notes.trim() ? raw.notes.trim() : "",
              typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : "",
              actionText ? `Action: ${actionText}` : "",
              settleText,
              idx === 0 && traceSummary ? traceSummary : "",
            ].filter(Boolean);

            const autoPins: Array<{ x: number; y: number; text: string; kind?: "point" | "step"; forAgents?: boolean }> = [];
            const click = raw.click as { x?: unknown; y?: unknown } | undefined;
            if (
              click &&
              typeof click.x === "number" &&
              typeof click.y === "number" &&
              click.x >= 0 &&
              click.x <= 1 &&
              click.y >= 0 &&
              click.y <= 1
            ) {
              autoPins.push({
                x: click.x,
                y: click.y,
                kind: "step",
                forAgents: false,
                text: `[click] Step ${idx + 1}${actionText ? `: ${actionText}` : ""}`,
              });
            }
            for (const iss of judgeIssues) {
              const fIdx = Number(iss.frame ?? 1) - 1;
              if (fIdx !== idx) continue;
              const ix = Number(iss.x ?? 0.5);
              const iy = Number(iss.y ?? 0.5);
              const itext = String(iss.text ?? "").trim();
              if (!itext || !Number.isFinite(ix) || !Number.isFinite(iy)) continue;
              const sev = String(iss.severity ?? "medium").toUpperCase();
              const cat = typeof iss.category === "string" && iss.category.trim() ? `·${iss.category.trim().toLowerCase()}` : "";
              autoPins.push({
                x: Math.max(0, Math.min(1, ix)),
                y: Math.max(0, Math.min(1, iy)),
                kind: "point",
                forAgents: true,
                text: `[judge:${sev}${cat}] ${itext}`,
              });
            }

            const vp = (raw.viewport ?? trace?.viewport) as { width?: number; height?: number } | undefined;
            return {
              title,
              key: typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : defaultKey,
              criterionId: typeof raw.criterionId === "string" && raw.criterionId.trim() ? raw.criterionId.trim() : defaultCrit,
              kind: kindVal,
              html: kindVal === "html" ? String(raw.html ?? "") : "",
              ...(hydratedImg ? { imagePath: hydratedImg } : {}),
              ...(vp && typeof vp.width === "number" && typeof vp.height === "number"
                ? { viewport: { width: vp.width, height: vp.height } }
                : {}),
              ...(frameNoteParts.length > 0 ? { notes: frameNoteParts.join(" · ") } : {}),
              autoPins,
            };
          });

          repo.act(
            pid,
            {
              op: "sync_flow_filmstrip",
              flowName,
              folder: input.folder?.trim() || "Flow Climbs",
              ...(input.designKit?.trim() ? { designKit: input.designKit.trim() } : {}),
              ref: refTag,
              frames: normalizedFrames,
            },
            { actor, via: "mcp" },
          );

          const after = repo.view(pid, "main");
          const syncedFlow = after.flows.find((f) => f.name === flowName) ?? null;
          const totalAutoPins = normalizedFrames.reduce((sum, f) => sum + f.autoPins.length, 0);
          return jsonResult(
            {
              ok: true,
              projectId: pid,
              flowName,
              frameCount: normalizedFrames.length,
              version: syncedFlow?.frames[0]?.version ?? 1,
              autoPinsPlaced: totalAutoPins,
              ref: refTag,
              ...(syncedFlow
                ? {
                    inlineDecision: {
                      kind: "flow_inspect" as const,
                      projectId: pid,
                      projectDirectory: dir,
                      flow: { ...syncedFlow, frames: syncedFlow.frames.map(hydrateFrameImage) },
                      note: `Synced ${normalizedFrames.length} filmstrip frame(s) (${refTag}) with ${totalAutoPins} click/judge pin(s). Open Flows to scrub Before/After versions or drop human feedback pins.`,
                    },
                  }
                : {}),
            },
            `Synced visual flow filmstrip "${flowName}" (${normalizedFrames.length} frames, v${syncedFlow?.frames[0]?.version ?? 1}, ${totalAutoPins} click/judge pins).`,
          );
        }

        // mode === "propose"
        if (!input.flowName?.trim()) throw new Error("Pass `flowName` for mode='propose'.");
        const existingTree = repo.read(pid);
        const existingFlow = existingTree.flows.find((f) => f.name === input.flowName!.trim()) ?? null;
        const resolvedKind = input.kind ?? (existingFlow ? (input.frameIndex !== undefined ? "change" : "new_step") : "new_flow");
        const normalizeRaw = (raw: Record<string, unknown>): FlowProposalFrameInput => {
          const rawImg = typeof raw.imagePath === "string" ? raw.imagePath.trim() : "";
          const encodedImg = rawImg ? (readWorkspaceImageDataUri(dir, rawImg) ?? rawImg) : null;
          const kindVal = raw.kind === "image" || (encodedImg && !raw.html) ? "image" : "html";
          return {
            title: String(raw.title ?? ""),
            key: String(raw.key ?? ""),
            criterionId: String(raw.criterionId ?? ""),
            kind: kindVal,
            html: kindVal === "html" ? String(raw.html ?? "") : "",
            ...(encodedImg ? { imagePath: encodedImg } : {}),
            ...(raw.viewport && typeof raw.viewport === "object"
              ? { viewport: raw.viewport as { width: number; height: number } }
              : {}),
            ...(typeof raw.notes === "string" && raw.notes.trim() ? { notes: raw.notes.trim() } : {}),
            ...(Array.isArray(raw.componentRefs)
              ? { componentRefs: raw.componentRefs.map(String) }
              : input.componentRefs && input.componentRefs.length > 0
                ? { componentRefs: input.componentRefs }
                : {}),
          };
        };

        const frameObj = input.frame ? normalizeRaw(input.frame) : null;
        const framesList = input.frames ? input.frames.map(normalizeRaw) : null;
        const savedKit = input.designKit ?? repo.getSetting(pid, "designKit") ?? undefined;
        const frameIdx =
          resolvedKind === "change"
            ? (input.frameIndex ?? 0)
            : input.frameIndex !== undefined
              ? input.frameIndex
              : null;
        const curFrame =
          resolvedKind === "change" && existingFlow && frameIdx !== null
            ? (existingFlow.frames[frameIdx] ?? null)
            : null;

        repo.act(
          pid,
          {
            op: "propose_flow_change",
            kind: resolvedKind,
            flowName: input.flowName.trim(),
            ...(input.folder ? { folder: input.folder } : {}),
            ...(savedKit ? { designKit: savedKit } : {}),
            frameIndex: frameIdx,
            basedOnVersion: input.basedOnVersion ?? (curFrame ? (curFrame.version ?? 1) : null),
            frame: frameObj,
            frames: framesList,
            ...(input.componentRefs && input.componentRefs.length > 0 ? { componentRefs: input.componentRefs } : {}),
            selfGrade: input.selfGrade ?? null,
            ref: input.ref ?? null,
            note: input.note ?? null,
            threadId: actor,
          },
          { actor, via: "mcp" },
        );

        const after = repo.view(pid, "main");
        const pending =
          after.flowProposals.filter((p) => p.flowName === input.flowName!.trim() && p.state === "pending").at(-1) ?? null;

        return jsonResult({
          projectId: pid,
          proposed: pending?.id ?? null,
          flowName: input.flowName.trim(),
          kind: resolvedKind,
          state: pending?.state ?? "unknown",
          approved: false,
          next: "Rendered an interactive visual design review card inline in this thread (and synced to Flows & Decisions). Stop calling tools and yield to the user now so the inline card stays visible until the user clicks Accept or Send back.",
          inbox: inboxOf(after),
          ...(pending
            ? {
                inlineDecision: {
                  kind: "flow_proposal" as const,
                  projectId: pid,
                  projectDirectory: dir,
                  proposal: pending,
                  currentFrame: curFrame ? hydrateFrameImage(curFrame) : null,
                },
              }
            : {}),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // App-Only UI RPC Tools (hidden from model; callable only by MCP App)
  // -------------------------------------------------------------------------

  const APP_ONLY = { ui: { visibility: ["app"] as ("app" | "model")[] } };

  registerAppTool(
    server,
    "app_projects",
    { description: "Projects", annotations: ANNOT_READ, _meta: APP_ONLY },
    async () => {
      try {
        const projects = repo.listProjects();
        const inboxCount = repo.inboxCountTotal();
        return appJsonResult(
          { projects, inboxCount, inboxByProject: inboxByProjectMap() },
          `${projects.length} project(s), ${inboxCount} inbox item(s)`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_register_project",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Register",
      inputSchema: {
        id: z.string().optional(),
        name: z.string().optional(),
        directory: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ id, name, directory }) => {
      try {
        const project = repo.registerProject({ id, name, directory: directory ?? null });
        return appJsonResult({ project, projects: repo.listProjects() }, `Registered project ${project.id}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_tree",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Tree",
      inputSchema: { projectId: z.string(), track: z.string().optional(), force: z.boolean().optional() },
      _meta: APP_ONLY,
    },
    async ({ projectId, track, force }) => {
      try {
        const repoClimbs = scanAndSync(projectId, { force });
        const tree = repo.view(projectId, track ?? "main");
        const inboxCount = repo.inboxCountTotal();
        return appJsonResult(
          {
            tree,
            repoClimbs,
            inboxCount,
            inboxByProject: inboxByProjectMap(),
            views: repo.listViews(projectId),
            scopes: repo.listScopes(projectId),
            settings: projectSettingsOf(projectId),
          },
          `Tree ${projectId} (${tree.outcomes.length} outcomes, ${repoClimbs.climbs.length} climb(s), ${inboxCount} inbox)`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_repo_climbs",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Climbs",
      inputSchema: {
        projectId: z.string(),
        force: z.boolean().optional(),
        upgradeEngine: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, force, upgradeEngine }) => {
      try {
        if (upgradeEngine) {
          const dir = repo.getProject(projectId)?.directory ?? null;
          if (!dir) throw new Error("Project has no linked local repository directory.");
          installEngine(dir);
        }
        const repoClimbs = scanAndSync(projectId, { force: force ?? true });
        return appJsonResult(
          repoClimbs as unknown as Record<string, unknown>,
          upgradeEngine
            ? `Upgraded climb.py engine and refreshed ${repoClimbs.climbs.length} climb(s) in ${projectId}`
            : `${repoClimbs.climbs.length} climb(s) in ${projectId}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_set_auto_track",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Auto-track",
      inputSchema: { projectId: z.string(), enabled: z.boolean(), track: z.string().optional() },
      _meta: APP_ONLY,
    },
    async ({ projectId, enabled, track }) => {
      try {
        autoTracker.setAutoTrackEnabled(projectId, enabled);
        const repoClimbs = scanAndSync(projectId);
        const tree = repo.view(projectId, track ?? "main");
        const inboxCount = repo.inboxCountTotal();
        return appJsonResult(
          { ok: true, autoTrackClimbs: enabled, tree, repoClimbs, inboxCount },
          `Auto-track ${enabled ? "enabled" : "disabled"} for ${projectId}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_track_climb",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Track",
      inputSchema: { projectId: z.string(), climbId: z.string(), track: z.string().optional() },
      _meta: APP_ONLY,
    },
    async ({ projectId, climbId, track }) => {
      try {
        const dir = repo.getProject(projectId)?.directory ?? null;
        const scanned = scanProjectClimbs(dir);
        const target = scanned.climbs.find((c) => c.id === climbId || c.name === climbId);
        if (!target) {
          throw new Error(`Climb "${climbId}" was not found in this project.`);
        }
        const outcomeKey = autoTracker.trackClimb(projectId, target, { autoCreated: false });
        const repoClimbs = autoTracker.syncScannedClimbs(projectId, scanned);
        const tree = repo.view(projectId, track ?? "main");
        const inboxCount = repo.inboxCountTotal();
        return appJsonResult(
          { ok: true, outcomeKey, tree, repoClimbs, inboxCount },
          `Tracked climb ${climbId} as ${outcomeKey}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_act",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Act",
      inputSchema: {
        projectId: z.string(),
        action: z.record(z.string(), z.unknown()),
        confirmed: z.boolean().optional(),
        track: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, action, confirmed, track }) => {
      try {
        const parsed = actionSchema.parse(action);
        if (isDecision(parsed) && confirmed !== true) {
          throw new Error("Human confirmation required before approving/rejecting a contract change, flow change, or promoting a track.");
        }
        repo.act(projectId, parsed, { actor: "human", via: "ui" });
        const tree = repo.view(projectId, track ?? "main");
        const inboxCount = repo.inboxCountTotal();
        return appJsonResult(
          { ok: true, tree, inboxCount, inboxByProject: inboxByProjectMap() },
          `Applied ${parsed.op} on ${projectId}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_preview",
    {
      annotations: ANNOT_READ,
      description: "Preview",
      inputSchema: { projectId: z.string(), name: z.string(), keys: z.array(z.string()) },
      _meta: APP_ONLY,
    },
    async ({ projectId, name, keys }) => {
      try {
        const preview = previewPromotion(repo.read(projectId), name, keys);
        const rows = preview.outcomes.map((p) => ({
          key: p.key,
          ready: p.readiness === "proven",
          from: p.live ?? "missing",
          to: p.track ?? "missing",
        }));
        return appJsonResult(
          { rows, summary: preview.summary, canApply: preview.canApply, reason: preview.reason },
          `Promotion preview: ${preview.summary.proven}/${preview.summary.total} proven`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_get_rig",
    {
      annotations: ANNOT_READ,
      description: "Rig",
      inputSchema: { projectId: z.string(), key: z.string(), engine: z.enum(["repo", "search"]) },
      _meta: APP_ONLY,
    },
    async ({ projectId, key, engine }) => {
      try {
        const rig = runtime.getRig(projectId, key, engine);
        return appJsonResult({ rig }, rig ? `Rig loaded for ${key} (${engine})` : `No ${engine} rig for ${key}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_save_rig",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Save rig",
      inputSchema: {
        projectId: z.string(),
        key: z.string(),
        version: z.number().int().positive(),
        rig: z.record(z.string(), z.unknown()),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, key, version, rig }) => {
      try {
        const parsedRig = rigSchema.parse(rig);
        const saved = runtime.saveRig(projectId, key, version, parsedRig);
        return appJsonResult({ ok: true, saved }, `Saved ${parsedRig.engine} rig for ${key} v${version}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_dispatch",
    {
      annotations: ANNOT_WRITE_OPEN,
      description: "Dispatch",
      inputSchema: {
        projectId: z.string(),
        key: z.string(),
        engine: z.enum(["repo", "search"]),
        track: z.string().default("main"),
        deferWorkerLaunch: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, key, engine, track, deferWorkerLaunch }) => {
      try {
        const result = await runtime.dispatch(projectId, key, engine, track, { deferWorkerLaunch });
        return appJsonResult(result as unknown as Record<string, unknown>, `Dispatched ${result.runId} for ${key}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_attach_worker",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Attach",
      inputSchema: { runId: z.string(), conversationId: z.string() },
      _meta: APP_ONLY,
    },
    async ({ runId, conversationId }) => {
      try {
        const run = runtime.attachWorker(runId, conversationId);
        return appJsonResult({ ok: true, run }, `Attached ${conversationId} to ${runId}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_live",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Live",
      inputSchema: { projectId: z.string(), key: z.string(), track: z.string().default("main") },
      _meta: APP_ONLY,
    },
    async ({ projectId, key, track }) => {
      try {
        const live = await runtime.live(projectId, key, track);
        if (live.engine === null) {
          const dir = repo.getProject(projectId)?.directory ?? null;
          const fallback = autoTracker.liveForOutcome(projectId, key, dir);
          if (fallback) {
            return appJsonResult(fallback as unknown as Record<string, unknown>, `Live fallback for ${key}`);
          }
        }
        return appJsonResult(live as unknown as Record<string, unknown>, `Live status for ${key}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_reconcile",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Reconcile",
      inputSchema: { projectId: z.string().optional() },
      _meta: APP_ONLY,
    },
    async ({ projectId }) => {
      try {
        const report = await runtime.reconcile(projectId);
        return appJsonResult(
          report as unknown as Record<string, unknown>,
          `Reconciled ${report.scanned} run(s): ${report.applied} applied`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_sync",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Sync",
      inputSchema: { projectId: z.string() },
      _meta: APP_ONLY,
    },
    async ({ projectId }) => {
      try {
        const dir = repo.getProject(projectId)?.directory;
        if (!dir) throw new Error(`Project ${projectId} has no registered workspace directory.`);
        const res = await writeMirror(dir, repo.view(projectId), {
          artifacts: repo.listArtifacts(projectId),
          scannedClimbs: scanProjectClimbs(dir, { rowLimit: 10, includeNotes: true }),
        });
        return appJsonResult(res, `Synced ${res.files} files to ${res.root}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_lint",
    {
      annotations: ANNOT_READ,
      description: "Lint",
      inputSchema: { projectId: z.string() },
      _meta: APP_ONLY,
    },
    async ({ projectId }) => {
      try {
        const result = lintTree(repo.read(projectId));
        return appJsonResult(
          result as unknown as Record<string, unknown>,
          `Lint ${result.passed ? "passed" : "failed"} (${result.errorCount} errors, ${result.warningCount} warnings)`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_search",
    {
      annotations: ANNOT_READ,
      description: "Search",
      inputSchema: { projectId: z.string().optional(), query: z.string(), limit: z.number().optional() },
      _meta: APP_ONLY,
    },
    async ({ projectId, query, limit }) => {
      try {
        const hits = searchWithClimbs(projectId ?? null, query, { limit: limit ?? 25 });
        return appJsonResult({ hits }, `${hits.length} hit(s)`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_insights",
    {
      annotations: ANNOT_WRITE_IDEM,
      description: "Insights",
      inputSchema: {
        projectId: z.string(),
        days: z.number().optional(),
        track: z.string().optional(),
        memoryQuery: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, days, track, memoryQuery }) => {
      try {
        const dir = repo.getProject(projectId)?.directory ?? null;
        const scanned = dir ? scanAndSync(projectId, { force: true }) : null;
        const insights = computeInsights(repo, projectId, {
          days: days ?? 30,
          track: track ?? "main",
          scannedClimbs: scanned,
          memoryQuery,
        });
        return appJsonResult(insights as unknown as Record<string, unknown>, `Insights ${projectId}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_artifacts",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Artifacts",
      inputSchema: {
        projectId: z.string(),
        mode: z.enum(["list", "save", "generate", "export", "delete"]),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, mode, payload }) => {
      try {
        const p = payload ?? {};
        const dir = repo.getProject(projectId)?.directory ?? null;
        if (mode === "list") {
          return appJsonResult({ templates: ARTIFACT_TEMPLATES, artifacts: repo.listArtifacts(projectId) }, "Artifacts loaded");
        }
        if (mode === "delete") {
          repo.deleteArtifact(projectId, String(p.id ?? ""));
          return appJsonResult({ artifacts: repo.listArtifacts(projectId) }, "Artifact deleted");
        }
        if (mode === "save") {
          const saved = repo.saveArtifact(projectId, {
            id: typeof p.id === "string" ? p.id : undefined,
            folder: typeof p.folder === "string" ? p.folder : undefined,
            title: String(p.title ?? "Untitled"),
            body: String(p.body ?? ""),
            locked: typeof p.locked === "boolean" ? p.locked : undefined,
            allowUnlock: true,
            citations: Array.isArray(p.citations) ? p.citations.map(String) : undefined,
            actor: "human",
          });
          return appJsonResult({ artifact: saved, artifacts: repo.listArtifacts(projectId) }, `Saved ${saved.title}`);
        }
        const scanned = dir ? scanProjectClimbs(dir, { rowLimit: 25, includeNotes: false }) : null;
        if (mode === "export") {
          const exported = exportShareableReport(repo, projectId, {
            format: p.format === "markdown" ? "markdown" : "html",
            track: typeof p.track === "string" ? p.track : "main",
            releaseName: typeof p.releaseName === "string" ? p.releaseName : undefined,
            scope: typeof p.scope === "string" ? p.scope : undefined,
            scannedClimbs: scanned,
          });
          return appJsonResult(exported as unknown as Record<string, unknown>, `Exported ${exported.filename}`);
        }
        const gen = generateArtifactFromTemplate(repo, projectId, {
          template: (typeof p.template === "string" ? p.template : "weekly-update") as ArtifactTemplateId,
          title: typeof p.title === "string" ? p.title : undefined,
          folder: typeof p.folder === "string" ? p.folder : undefined,
          releaseName: typeof p.releaseName === "string" ? p.releaseName : undefined,
          scannedClimbs: scanned,
          actor: "human",
          save: true,
        });
        return appJsonResult({ artifact: gen.saved, artifacts: repo.listArtifacts(projectId) }, `Generated ${gen.title}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_views_scopes",
    {
      annotations: ANNOT_WRITE_DESTRUCTIVE,
      description: "Settings",
      inputSchema: {
        projectId: z.string(),
        mode: z.enum(["list", "save_view", "delete_view", "save_scope", "delete_scope", "set_setting", "save_hook", "delete_hook"]),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, mode, payload }) => {
      try {
        const p = payload ?? {};
        if (mode === "save_view") {
          repo.saveView(projectId, {
            id: typeof p.id === "string" ? p.id : undefined,
            name: String(p.name ?? ""),
            filter: (p.filter ?? {}) as Record<string, unknown>,
          });
        } else if (mode === "delete_view") {
          repo.deleteView(projectId, String(p.id ?? ""));
        } else if (mode === "save_scope") {
          repo.saveScope(projectId, {
            id: typeof p.id === "string" ? p.id : undefined,
            name: String(p.name ?? ""),
            owner: typeof p.owner === "string" ? p.owner : null,
            releaseName: typeof p.releaseName === "string" ? p.releaseName : null,
            goalKeys: Array.isArray(p.goalKeys) ? p.goalKeys.map(String) : [],
            tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
            active: Boolean(p.active),
          });
        } else if (mode === "delete_scope") {
          repo.deleteScope(projectId, String(p.id ?? ""));
        } else if (mode === "set_setting") {
          repo.setSetting(projectId, String(p.key ?? ""), String(p.value ?? ""));
        } else if (mode === "save_hook") {
          repo.saveHook(projectId, {
            id: typeof p.id === "string" ? p.id : undefined,
            event: (typeof p.event === "string" ? p.event : "*") as HookEvent,
            targetType: (p.targetType === "webhook" || p.targetType === "notify" ? p.targetType : "shell"),
            target: String(p.target ?? ""),
            enabled: p.enabled !== false,
            secret: typeof p.secret === "string" ? p.secret : null,
          });
        } else if (mode === "delete_hook") {
          repo.deleteHook(projectId, String(p.id ?? ""));
        }
        return appJsonResult(
          {
            views: repo.listViews(projectId),
            scopes: repo.listScopes(projectId),
            hooks: repo.listHooks(projectId),
            settings: projectSettingsOf(projectId),
          },
          `Updated ${mode}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_import",
    {
      annotations: ANNOT_WRITE_ADD,
      description: "Import",
      inputSchema: {
        projectId: z.string(),
        mode: z.enum(["blueprints", "preview", "apply"]),
        payload: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, mode, payload }) => {
      try {
        if (mode === "blueprints") {
          return appJsonResult({ blueprints: listBlueprints() }, "Blueprints loaded");
        }
        const p = payload ?? {};
        const existingTree = repo.read(projectId);
        const existingKeys = new Set([
          ...existingTree.goals.map((g) => g.key),
          ...existingTree.outcomes.map((o) => o.key),
        ]);
        const asProposals = Boolean(p.asProposals);
        const built =
          typeof p.blueprintId === "string" && p.blueprintId.trim() !== ""
            ? blueprintActions(p.blueprintId, {
                asProposals,
                keyPrefix: typeof p.prefix === "string" ? p.prefix : undefined,
                existingKeys,
              })
            : parseMarkdownImport(String(p.markdown ?? ""), {
                goalKey: typeof p.goalKey === "string" ? p.goalKey : undefined,
                prefix: typeof p.prefix === "string" ? p.prefix : undefined,
                asProposals,
                existingKeys,
              });
        if (mode === "apply" && built.actions.length > 0) {
          repo.actBatch(projectId, built.actions, { actor: "human", via: "ui" });
        }
        return appJsonResult(
          {
            applied: mode === "apply" ? built.actions.length : 0,
            actionCount: built.actions.length,
            lint: built.lint,
            tree: mode === "apply" ? repo.view(projectId, typeof p.track === "string" ? p.track : "main") : undefined,
            inboxCount: repo.inboxCountTotal(),
            inboxByProject: inboxByProjectMap(),
          },
          `${mode} ${built.actions.length} action(s)`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_decision_state",
    {
      annotations: ANNOT_READ,
      description: "Decision",
      inputSchema: {
        projectId: z.string(),
        kind: z.enum(["change", "question", "flow_proposal", "flow_inspect"]),
        id: z.string(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, kind, id }) => {
      try {
        const tree = repo.read(projectId);
        const dir = repo.getProject(projectId)?.directory ?? null;
        if (kind === "change") {
          const change = tree.changes.find((c) => c.id === id) ?? null;
          const currentOutcome = change ? (tree.outcomes.find((o) => o.key === change.key) ?? null) : null;
          return appJsonResult({ change, currentOutcome }, change ? `Change ${id}: ${change.state}` : `Change ${id} not found`);
        }
        if (kind === "flow_proposal") {
          const proposal = (tree.flowProposals ?? []).find((p) => p.id === id) ?? null;
          const flow = proposal ? tree.flows.find((f) => f.name === proposal.flowName) : null;
          const currentFrame =
            proposal && proposal.kind === "change" && proposal.frameIndex !== null
              ? (flow?.frames[proposal.frameIndex] ?? null)
              : null;
          return appJsonResult(
            { proposal, currentFrame },
            proposal ? `Flow proposal ${id}: ${proposal.state}` : `Flow proposal ${id} not found`,
          );
        }
        if (kind === "flow_inspect") {
          const flow = tree.flows.find((f) => f.name === id) ?? null;
          if (!flow) return appJsonResult({ flow: null }, `Flow ${id} not found`);
          const hydrated = {
            ...flow,
            frames: flow.frames.map((fr) => {
              if (fr.imagePath && !fr.imagePath.startsWith("data:image/")) {
                const uri = readWorkspaceImageDataUri(dir, fr.imagePath);
                if (uri) return { ...fr, kind: "image" as const, imagePath: uri };
              }
              return fr;
            }),
          };
          return appJsonResult({ flow: hydrated }, `Flow ${id}`);
        }
        const comment = tree.comments.find((c) => c.id === id) ?? null;
        return appJsonResult({ comment }, comment ? `Comment ${id}` : `Comment ${id} not found`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_read_image",
    {
      annotations: ANNOT_READ,
      description: "Image",
      inputSchema: {
        projectId: z.string(),
        path: z.string(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, path }) => {
      try {
        const dir = repo.getProject(projectId)?.directory ?? null;
        const dataUri = readWorkspaceImageDataUri(dir, path);
        return appJsonResult({ dataUri }, dataUri ? "Loaded image" : "Image not found or outside workspace");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_next",
    {
      annotations: ANNOT_READ,
      description: "Next compass.",
      inputSchema: {
        name: z.string().optional(),
        directory: z.string().optional(),
        projectId: z.string().optional(),
      },
    },
    async ({ name, directory, projectId }) => {
      try {
        const pid = projectId || directory ? repo.resolveProjectId(projectId, directory, { readOnly: true }) : null;
        const projDir = pid ? repo.getProject(pid)?.directory ?? null : null;
        const dir = resolveRepoDirectory(directory ?? projDir ?? undefined);
        const compass = getClimbCompass(dir, name);
        let matchedMemory: Array<{ climbName: string; step: number; idea: string; transferRatio: number; transferredWell: boolean }> = [];
        try {
          if (pid && repo.getProject(pid)) {
            const store = createTelemetryStore(repo.db);
            const q = compass.top_failure_clusters[0]?.error_class ?? compass.worst_slice?.slice ?? undefined;
            matchedMemory = store
              .queryTransferMemory(pid, q)
              .slice(0, 4)
              .map((m) => ({
                climbName: m.climbName,
                step: m.step,
                idea: m.idea,
                transferRatio: m.transferRatio,
                transferredWell: m.transferredWell,
              }));
          }
        } catch {
          // optional memory enrichment
        }
        const payload = { directory: dir, ...compass, matchedMemory };
        const lines = [
          `Compass [${compass.name}] ${compass.phase.toUpperCase()} -> ${compass.action}`,
          compass.headline,
          `Next: ${compass.next_command}`,
        ];
        if (matchedMemory.length > 0) {
          lines.push(
            `Memory: ${matchedMemory.map((m) => `${m.climbName}#${m.step}[${m.transferredWell ? "GOOD" : "OVERFIT"} ${Math.round(m.transferRatio * 100)}%] ${m.idea}`).join(" | ")}`,
          );
        }
        return jsonResult(payload as unknown as Record<string, unknown>, lines.join("\n"));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerModelTool(
    "hillclimb_forge",
    {
      annotations: ANNOT_WRITE_DEST_IDEM,
      description: "Discover/forge.",
      inputSchema: {
        mode: z.enum(["discover", "forge"]).default("discover"),
        projectId: z.string().optional(),
        name: z.string().optional(),
        kind: z.enum(["auto", "code", "perf", "agent", "prompt", "rag", "api", "ui"]).optional(),
        goal: z.string().optional(),
        dataset: z.string().optional(),
        groupKey: z.string().optional(),
        candidate: z.string().optional(),
        vault: z.string().optional(),
        apply: z.boolean().optional(),
        directory: z.string().optional(),
      },
    },
    async ({ mode, projectId, name, kind, goal, dataset, groupKey, candidate, vault, apply, directory }) => {
      try {
        const projDir = projectId ? repo.getProject(projectId)?.directory ?? null : null;
        const dir = resolveRepoDirectory(directory ?? projDir ?? undefined);
        if (mode === "discover") {
          const info = discoverRepository(dir);
          const summary = `Discovered ${info.languages.join(", ")} (${info.guards.length} guard(s), ${info.datasets.length} dataset(s), ${info.blueprints.length} blueprint(s); recommended: ${info.recommended_kind}).`;
          return jsonResult(info as unknown as Record<string, unknown>, summary);
        }
        const climbName = (name ?? "climb-1").trim();
        const forged = forgeRepositoryClimb(dir, {
          name: climbName,
          kind,
          goal,
          dataset,
          groupKey,
          candidate,
          vault,
          apply: Boolean(apply),
        });
        const sc = forged.split_counts;
        const summary = `${forged.applied ? "Forged" : "Preview"} ${forged.name} (${forged.title}): dev=${sc.dev}/val=${sc.val}/holdout=${sc.holdout}, leaked_groups=${sc.leaked_groups}. Init: ${forged.init_command}`;
        return jsonResult(forged as unknown as Record<string, unknown>, summary);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerUiAppTool(
    "app_climb_steer",
    {
      annotations: ANNOT_WRITE_OPEN,
      description: "Steer",
      inputSchema: {
        projectId: z.string(),
        climbName: z.string().optional(),
        action: z.enum([
          "pareto_select",
          "archive_checkout",
          "race_graft",
          "race_promote",
          "race_run",
          "ablate",
          "attest",
          "verify_invariants",
          "preflight_adversarial",
          "check_invariance",
        ]),
        target: z.string().optional(),
        secondary: z.string().optional(),
        directory: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ projectId, climbName, action, target, secondary, directory }) => {
      try {
        const name = (climbName ?? "").trim();
        if (action !== "verify_invariants" && action !== "check_invariance" && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) {
          throw new Error(`Invalid climb name: ${climbName ?? ""}`);
        }
        const projDir = repo.getProject(projectId)?.directory ?? null;
        if (!projDir) throw new Error(`Project ${projectId} has no registered repository directory.`);
        const normDir = (p: string): string => {
          const abs = resolve(p);
          try {
            return realpathSync(abs);
          } catch {
            return abs;
          }
        };
        const scanned = scanProjectClimbs(projDir, { force: true });
        const allowedDirs = new Set<string>([normDir(projDir), ...scanned.climbs.map((c) => normDir(c.directory))]);
        const targetDir = directory ? normDir(directory) : normDir(projDir);
        if (!allowedDirs.has(targetDir)) {
          throw new Error("Target directory is outside this project's linked checkouts.");
        }
        const safeToken = (val: string | undefined, label: string): string => {
          const s = (val ?? "").trim();
          if (!s || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(s)) {
            throw new Error(`Invalid ${label}: ${val ?? ""}`);
          }
          return s;
        };
        const climbScript = existsSync(engineFile(targetDir, "climb.py"))
          ? engineFile(targetDir, "climb.py")
          : resolve(dirname(fileURLToPath(import.meta.url)), "..", "assets", "engine", "climb.py");
        const invScript = existsSync(joinPath(engineDir(targetDir), "hc", "invariants.py"))
          ? joinPath(engineDir(targetDir), "hc", "invariants.py")
          : resolve(dirname(fileURLToPath(import.meta.url)), "..", "assets", "engine", "hc", "invariants.py");
        let argv: string[];
        if (action === "pareto_select") {
          argv = ["-B", climbScript, "pareto", "select", safeToken(target, "frontier step"), "--name", name];
        } else if (action === "archive_checkout") {
          argv = ["-B", climbScript, "archive", "checkout", safeToken(target, "archive cell"), "--name", name];
        } else if (action === "race_graft") {
          argv = ["-B", climbScript, "race", "graft", safeToken(target, "lane A"), safeToken(secondary, "lane B"), "--name", name, "--json"];
        } else if (action === "race_promote") {
          argv = ["-B", climbScript, "race", "promote", safeToken(target, "lane"), "--name", name];
        } else if (action === "race_run") {
          argv = ["-B", climbScript, "race", "run", "--all", "--auto-graft", "--name", name, "--json"];
        } else if (action === "ablate") {
          argv = ["-B", climbScript, "ablate", name, ...(target === "apply" ? ["--apply"] : []), "--json"];
        } else if (action === "attest") {
          argv = ["-B", climbScript, "attest", name, "--json"];
        } else if (action === "preflight_adversarial") {
          argv = ["-B", climbScript, "preflight-adversarial", "--name", name, "--json"];
        } else if (action === "check_invariance") {
          const casesRel = (target ?? "").trim();
          const candCmd = (secondary ?? "").trim();
          if (!casesRel || !candCmd) {
            throw new Error("check_invariance requires target (cases JSON path) and secondary (candidate cmd).");
          }
          const resolvedCases = normDir(resolve(targetDir, casesRel));
          if (resolvedCases !== targetDir && !resolvedCases.startsWith(targetDir + "/")) {
            throw new Error("Cases path must remain inside the target repository.");
          }
          argv = ["-B", climbScript, "check-invariance", "--cases", resolvedCases, "--cmd", candCmd, "--json"];
        } else {
          argv = ["-B", invScript, "--verify", "--live-conformance", "--json"];
        }
        let out = "";
        let okExec = true;
        try {
          out = execFileSync("python3", argv, {
            cwd: targetDir,
            encoding: "utf8",
            timeout: 60_000,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
          }).trim();
        } catch (execErr) {
          const errStdout =
            execErr && typeof execErr === "object" && "stdout" in execErr && typeof (execErr as { stdout?: unknown }).stdout === "string"
              ? (execErr as { stdout: string }).stdout.trim()
              : "";
          if (
            (action === "preflight_adversarial" || action === "check_invariance" || action === "verify_invariants") &&
            errStdout.startsWith("{")
          ) {
            out = errStdout;
            okExec = false;
          } else {
            throw execErr;
          }
        }
        clearScanCache(projDir);
        const repoClimbs = scanAndSync(projectId, { force: true });
        let summaryLine = out.split(/\r?\n/).find((l: string) => l.trim().length > 0) ?? `${action} completed`;
        if (
          action === "race_graft" ||
          action === "race_run" ||
          action === "ablate" ||
          action === "attest" ||
          action === "verify_invariants" ||
          action === "preflight_adversarial" ||
          action === "check_invariance"
        ) {
          try {
            const parsed = JSON.parse(out) as Record<string, unknown>;
            if (action === "race_graft") {
              const lane = String(parsed.lane ?? "graft");
              const score = parsed.score !== undefined ? String(parsed.score) : "n/a";
              const beats = parsed.beats_best === true ? "beats best" : "checked";
              summaryLine = `Grafted ${lane}: score ${score} (${beats})`;
            } else if (action === "race_run") {
              const lanes = Array.isArray(parsed.lanes) ? parsed.lanes : [];
              const winners = lanes.filter((l) => (l as Record<string, unknown>).beats_best === true).length;
              summaryLine = `Scored ${lanes.length} lane(s) in ${String(parsed.wall_seconds ?? "?")}s (${winners} winner${winners === 1 ? "" : "s"})`;
            } else if (action === "ablate") {
              const prunable = Array.isArray(parsed.prunable_files) ? parsed.prunable_files : [];
              summaryLine =
                prunable.length > 0
                  ? `Ablation found ${prunable.length} prunable bloat file(s) (${String(parsed.total_prunable_lines ?? 0)}L)${parsed.applied ? " — reverted in tree" : ""}`
                  : `Ablation clean: 0 bloat files across ${String(parsed.files_tested ?? 0)} tested`;
            } else if (action === "attest") {
              const sha = typeof parsed.commit_sha === "string" ? parsed.commit_sha.slice(0, 7) : "?";
              const clean = parsed.strict_audit_clean === true ? "clean" : `findings=${String(parsed.audit_findings_count ?? "?")}`;
              summaryLine = `Signed attestation (${sha}, ${clean})`;
            } else if (action === "preflight_adversarial") {
              const hardened = parsed.hardened === true;
              const exploits = Array.isArray(parsed.exploits_found) ? parsed.exploits_found.length : 0;
              okExec = hardened;
              summaryLine = hardened
                ? `Adversarial preflight HARDENED (${String(parsed.probes_run ?? 6)} probes)`
                : `Adversarial preflight VULNERABLE (${exploits} exploit(s))`;
            } else if (action === "check_invariance") {
              const inv = parsed.invariant === true;
              okExec = inv;
              summaryLine = `Metamorphic invariance ${inv ? "INVARIANT" : "BRITTLE"} (base=${String(parsed.base_accuracy ?? "?")}, pert=${String(parsed.perturbed_accuracy ?? "?")})`;
            } else {
              const ok = parsed.verified === true;
              okExec = ok;
              const states = String(parsed.states_explored ?? "?");
              const live = parsed.live_conformance as { passed?: boolean; checks_run?: number } | undefined;
              const liveText = live ? `, live ${live.passed ? "passed" : "FAILED"} (${live.checks_run ?? 0} checks)` : "";
              summaryLine = `Invariants ${ok ? "verified" : "FAILED"} (${states} BFS states${liveText})`;
            }
          } catch {
            // keep non-JSON fallback line
          }
        }
        return appJsonResult(
          { ok: okExec, action, message: summaryLine.slice(0, 240), output: out.slice(0, 8000), repoClimbs },
          `${action}: ${summaryLine.slice(0, 160)}`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

function isMainEntrypoint(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return resolve(fileURLToPath(metaUrl)) === resolve(process.argv[1]);
  }
}

const isEntrypoint = isMainEntrypoint(import.meta.url);
if (isEntrypoint) {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const db = openDatabase(dataDir);
  const repo = createRepository(db);
  const runtime = createRuntime(repo, { automatic: true });
  const server = createHillClimbServer(repo, runtime);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    runtime.stop();
    repo.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(transport);
}
