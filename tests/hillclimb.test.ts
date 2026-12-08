import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createRepository, openDatabase } from "../src/repository.js";
import { conversationServiceGuardReason, createRuntime } from "../src/runtime.js";
import { buildOutcomeContract, createAutoTracker } from "../src/auto-track.js";
import { clearScanCache, discoverRepository, forgeRepositoryClimb, getClimbCard, getClimbCompass, getClimbList, getClimbStatus, getClimbVerdict, installEngine, redactSecrets, scanProjectClimbs } from "../src/repo-ops.js";
import { parseBestBreakdown } from "../src/state.js";
import { actionSchema } from "../src/actions.js";
import { lintTree } from "../src/linter.js";
import { writeMirror } from "../src/mirror.js";
import { ingestJunitReport, postTestEvidenceBundle } from "../src/ci-ingest.js";
import { buildStudyReport, localStudyIO, runStudyPreview } from "../src/studies.js";
import { read as bridgeRead, recipe as bridgeRecipe } from "../src/search-bridge.js";
import { computeInsights } from "../src/insights.js";
import { exportShareableReport, generateArtifactFromTemplate } from "../src/artifacts.js";
import { blueprintActions, listBlueprints, parseMarkdownImport } from "../src/templates.js";
import { createAutomationEngine, ingestAlert } from "../src/hooks.js";
import { createTelemetryStore } from "../src/telemetry-store.js";
import { ingestProductionFailure } from "../src/production-feedback.js";
import { startLoopbackServer } from "../src/http-server.js";
import { buildRig, draftForKit, emptyDraft, kitById, seedDraft, validateDraft } from "../src/ui/RigEditor.js";
import { repoRigSchema } from "../src/rig.js";
import { layoutTree, pendingProposedOutcomesByGoal } from "../src/ui/TreeView.js";
import { readWorkspaceImageDataUri, scanDesignKit } from "../src/design-kit.js";
import type { Outcome } from "../src/model.js";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, "app.py"), "def value():\n    return 2\n", "utf8");
  execFileSync("git", ["add", "app.py"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

describe("Hill Climb Antigravity plugin", () => {
  it("installs engine + 5 benchmark kits and matches climb.py status byte-for-byte on score line", () => {
    const repoDir = tempDir("hc-parity-");
    try {
      initGitRepo(repoDir);
      const installed = installEngine(repoDir);
      assert.ok(existsSync(join(repoDir, ".hill-climb", "engine", "climb.py")));
      assert.ok(existsSync(join(repoDir, ".hill-climb", "engine", "judge.py")));
      assert.ok(existsSync(join(repoDir, ".hill-climb", "kits", "preflight.py")));
      assert.ok(existsSync(join(repoDir, ".hill-climb", "kits", "correctness", "kit.json")));
      assert.ok(existsSync(join(repoDir, ".hill-climb", "kits", "tuning", "kit.json")));
      assert.ok(installed.exclude && readFileSync(installed.exclude, "utf8").includes("/.hill-climb/"));

      writeFileSync(
        join(repoDir, "check.py"),
        "import app\nprint(app.value())\n",
        "utf8",
      );
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      execFileSync(
        "python3",
        [
          climbPy,
          "init",
          "demo",
          "--goal",
          "reduce value to zero",
          "--check",
          "python3 -B check.py",
          "--direction",
          "min",
          "--target",
          "0",
          "--lock",
          "check.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      writeFileSync(join(repoDir, "app.py"), "def value():\n    return 1\n", "utf8");
      execFileSync("python3", [climbPy, "try", "halve the value"], { cwd: repoDir, encoding: "utf8" });

      const pyStatus = execFileSync("python3", [climbPy, "status", "demo"], { cwd: repoDir, encoding: "utf8" });
      const tsStatus = getClimbStatus(repoDir, "demo");
      const pyScoreLine = pyStatus.split("\n").find((l) => l.startsWith("Score:"));
      const tsScoreLine = tsStatus.text.split("\n").find((l) => l.startsWith("Score:"));
      assert.equal(tsScoreLine, pyScoreLine);
      assert.equal(tsStatus.summary.baseline, 2);
      assert.equal(tsStatus.summary.best, 1);
      assert.equal(tsStatus.summary.kept, 1);
      assert.equal(getClimbVerdict(repoDir, "demo"), "CLIMBING");
      assert.equal(getClimbCard(repoDir, "demo").data.name, "demo");
      assert.equal(getClimbList(repoDir).climbs.length, 1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("manages contract trees, 22-rule linting, mirror sync, CI evidence ingestion, and study preview", async () => {
    const workDir = tempDir("hc-core-");
    const dataDir = tempDir("hc-data-");
    try {
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      const proj = repo.registerProject({ id: "demo-proj", name: "Demo", directory: workDir });
      assert.equal(proj.id, "demo-proj");

      repo.act("demo-proj", {
        op: "create_goal",
        key: "G-1",
        parentGoalKey: null,
        title: "Invoices always reconcile cleanly",
        brief: "Every invoice total matches the sum of its line items to the cent.",
        rank: 10,
      });
      repo.act("demo-proj", {
        op: "create_outcome",
        key: "HC-1",
        goalKey: "G-1",
        contract: {
          title: "Invoice totals round deterministically",
          story: "Billing clerks see invoice totals that match line-item sums without penny drift.",
          criteria: [
            {
              id: "ac1",
              given: "an invoice with fractional tax line items",
              when: "the invoice total is computed",
              then: "the total equals the rounded sum of line items",
            },
          ],
          dependsOn: [],
          rank: 10,
          recheckDays: null,
        },
      });

      const lint = lintTree(repo.read("demo-proj"));
      assert.equal(typeof lint.passed, "boolean");

      const mirror = await writeMirror(workDir, repo.view("demo-proj"));
      assert.ok(mirror.files >= 4);
      assert.ok(existsSync(join(workDir, ".hillclimb", "INDEX.md")));
      assert.ok(existsSync(join(workDir, ".hillclimb", "tree.json")));

      // CI JUnit ingestion dry-run + atomic apply + idempotent retry
      const junitPath = join(workDir, "junit.xml");
      writeFileSync(
        junitPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="billing" tests="1" failures="0">
  <testcase classname="billing" name="HC-1@1#ac1 rounds invoice totals" time="0.01"/>
</testsuite>`,
        "utf8",
      );
      const dry = ingestJunitReport(repo, {
        project: "demo-proj",
        report: junitPath,
        directory: workDir,
        source: "ci://run/1",
        apply: false,
      });
      assert.equal(dry.exitCode, 0);
      assert.equal(dry.payload.wouldWrite, 1);
      assert.equal(dry.payload.applied, 0);

      const applied = ingestJunitReport(repo, {
        project: "demo-proj",
        report: junitPath,
        directory: workDir,
        source: "ci://run/1",
        apply: true,
      });
      assert.equal(applied.exitCode, 0);
      assert.equal(applied.payload.applied, 1);
      assert.equal(repo.view("demo-proj").ranked.find((r) => r.key === "HC-1")?.signal, "verified");

      // Idempotent second run writes 0 new records
      const repeat = ingestJunitReport(repo, {
        project: "demo-proj",
        report: junitPath,
        directory: workDir,
        source: "ci://run/1",
        apply: true,
      });
      assert.equal(repeat.payload.applied, 0);
      assert.equal(repeat.payload.alreadyRecorded, 1);

      // Equal-budget study preview
      writeFileSync(
        join(workDir, "self-study.yaml"),
        `name: self-study
budget: 10m
repeats: 2
problems:
  - knapsack
experiments:
  greedy:
    climber: greedy
  openevolve:
    climber: openevolve
`,
        "utf8",
      );
      const preview = await runStudyPreview({ dir: workDir, spec: "self-study.yaml" });
      assert.equal(preview.preview.schema, "hillclimb.study.preview.v1");
      assert.equal(preview.preview.jobs.length, 4);

      db.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("saves verifier rig, dispatches local run with marker/receipt.py, and exposes full MCP + MCP App protocol over stdio", async () => {
    const repoDir = tempDir("hc-mcp-repo-");
    const dataDir = tempDir("hc-mcp-data-");
    try {
      initGitRepo(repoDir);
      const transport = new StdioClientTransport({
        command: "node",
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" },
      });
      const client = new Client({ name: "hillclimb-test-client", version: "1.0.0" });
      await client.connect(transport);

      try {
        // 1. Verify MCP tools & MCP App metadata
        const tools = await client.listTools();
        const openTool = tools.tools.find((t) => t.name === "hillclimb_open");
        assert.ok(openTool, "hillclimb_open tool must be registered");
        const meta = openTool._meta as Record<string, unknown>;
        assert.equal((meta.ui as { resourceUri?: string })?.resourceUri, "ui://hillclimb/app.html");
        const entrypoints = (meta["com.google.antigravity/ui"] as { entrypoints?: Array<{ type: string }> })?.entrypoints;
        assert.deepEqual(
          entrypoints?.map((e) => e.type),
          ["aux_pane", "global"],
        );

        const appTreeTool = tools.tools.find((t) => t.name === "app_tree");
        assert.ok(appTreeTool, "app_tree app-only tool must be registered");
        assert.deepEqual(((appTreeTool._meta as Record<string, unknown>)?.ui as { visibility?: string[] })?.visibility, ["app"]);

        // 2. Verify MCP App UI HTML resource
        const res = await client.readResource({ uri: "ui://hillclimb/app.html" });
        assert.equal(res.contents.length, 1);
        const content = res.contents[0] as { mimeType?: string; text?: string };
        assert.equal(content.mimeType, "text/html;profile=mcp-app");
        assert.ok((content.text?.length ?? 0) > 50_000, "bundled React app HTML should be non-trivial");
        assert.ok((content.text?.length ?? 0) < 10 * 1024 * 1024, "HTML must be under 10 MiB limit");

        // 3. Call hillclimb_open with empty args (as entrypoint launch does)
        const opened = await client.callTool({ name: "hillclimb_open", arguments: {} });
        assert.ok(!opened.isError);
        assert.ok(opened.structuredContent);

        // 4. Register project, create goal/outcome, test human gate on approve_change
        await client.callTool({
          name: "hillclimb_projects",
          arguments: { registerDirectory: repoDir, id: "mcp-repo", name: "MCP Repo" },
        });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "mcp-repo",
            action: JSON.stringify({
              op: "create_goal",
              key: "G-MCP",
              parentGoalKey: null,
              title: "Queries stay fast under load",
              brief: "P95 latency stays below 50ms.",
              rank: 1,
            }),
          },
        });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "mcp-repo",
            action: JSON.stringify({
              op: "create_outcome",
              key: "HC-10",
              goalKey: "G-MCP",
              contract: {
                title: "Search responds under 50ms",
                story: "Users get instant search results.",
                criteria: [
                  {
                    id: "ac1",
                    given: "an indexed catalog",
                    when: "a user queries by prefix",
                    then: "results return in under 50ms",
                  },
                ],
                dependsOn: [],
                rank: 1,
                recheckDays: null,
              },
            }),
          },
        });
        const proposed = await client.callTool({
          name: "hillclimb_propose_change",
          arguments: {
            projectId: "mcp-repo",
            key: "HC-10",
            contract: {
              title: "Search responds under 40ms",
              story: "Users get instant search results.",
              criteria: [
                {
                  id: "ac1",
                  given: "an indexed catalog",
                  when: "a user queries by prefix",
                  then: "results return in under 40ms",
                },
              ],
            },
          },
        });
        const changeId = (proposed.structuredContent as { proposed: string }).proposed;
        assert.ok(changeId);

        // Model hillclimb_act MUST refuse approve_change
        const refused = await client.callTool({
          name: "hillclimb_act",
          arguments: { projectId: "mcp-repo", action: JSON.stringify({ op: "approve_change", id: changeId }) },
        });
        assert.equal(refused.isError, true);

        // App-only app_act without confirmed=true MUST refuse approve_change
        const refusedUnconfirmed = await client.callTool({
          name: "app_act",
          arguments: { projectId: "mcp-repo", action: { op: "approve_change", id: changeId } },
        });
        assert.equal(refusedUnconfirmed.isError, true);

        // App-only app_act with confirmed=true MUST succeed
        const approved = await client.callTool({
          name: "app_act",
          arguments: { projectId: "mcp-repo", action: { op: "approve_change", id: changeId }, confirmed: true },
        });
        assert.ok(!approved.isError);

        // 5. Save a repo rig and dispatch a local run
        const rigSave = await client.callTool({
          name: "hillclimb_rig",
          arguments: {
            projectId: "mcp-repo",
            key: "HC-10",
            engine: "repo",
            rig: {
              engine: "repo",
              check: ["python3 bench.py"],
              direction: "min",
              target: 40,
              guard: ["pytest -q"],
              holdout: "python3 holdout.py",
              lock: ["bench.py", "holdout.py"],
              criterionIds: ["ac1"],
            },
          },
        });
        assert.ok(!rigSave.isError);

        const started = await client.callTool({
          name: "hillclimb_search_start",
          arguments: { projectId: "mcp-repo", key: "HC-10", engine: "repo" },
        });
        assert.ok(!started.isError);
        const runInfo = started.structuredContent as { runId: string; directory: string };
        assert.ok(runInfo.runId.startsWith("run_"));
        assert.ok(existsSync(join(repoDir, ".hill-climb", "engine", "climb.py")));
        assert.ok(existsSync(join(repoDir, ".hill-climb", "bridge", `${runInfo.runId}.json`)));
        assert.ok(existsSync(join(repoDir, ".hill-climb", "bridge", "receipt.py")));

        // 6. Verify CLI wrapper works cleanly
        const cli = spawnSync(join(PLUGIN_ROOT, "bin", "hillclimb"), ["tree", "--project", "mcp-repo", "--data-dir", dataDir], {
          encoding: "utf8",
        });
        assert.equal(cli.status, 0);
        const parsedTree = JSON.parse(cli.stdout) as { outcomes: Array<{ key: string; version: number }> };
        assert.equal(parsedTree.outcomes[0]?.version, 2);

        // 7. Verify create_goal accepts omitted or empty-string parentGoalKey and app_repo_climbs works
        for (const variant of [
          { op: "create_goal", key: "G-OMIT", title: "Omitted parent", brief: "Root goal", rank: 2 },
          { op: "create_goal", key: "G-EMPTY", parentGoalKey: "", title: "Empty parent", brief: "Root goal", rank: 3 },
        ]) {
          const parsed = actionSchema.parse(variant);
          assert.equal("parentGoalKey" in parsed && parsed.parentGoalKey, null);
          const actRes = await client.callTool({
            name: "hillclimb_act",
            arguments: { projectId: "mcp-repo", action: JSON.stringify(variant) },
          });
          assert.ok(!actRes.isError, `Expected create_goal variant ${variant.key} to succeed`);
        }

        // 8. Verify scanProjectClimbs detects active & prepared climbs across linked git worktrees
        const wtDir = tempDir("hc-wt-");
        try {
          execFileSync("git", ["worktree", "add", "-q", "-b", "wt-climb-branch", wtDir], { cwd: repoDir });
          installEngine(wtDir);
          execFileSync("mkdir", ["-p", join(wtDir, ".hill-climb", "unit-count-recall", "raw")]);
          writeFileSync(join(wtDir, ".hill-climb", "unit-count-recall", "raw", "sample.txt"), "data", "utf8");
          const scanned = scanProjectClimbs(repoDir);
          assert.ok(scanned.worktreesScanned >= 1);
          const prep = scanned.climbs.find((c) => c.name === "unit-count-recall");
          assert.ok(prep, "prepared climb in linked worktree must be discovered");
          assert.equal(prep.status, "prepared");
          assert.equal(prep.isMainCheckout, false);
          assert.equal(prep.preparedFiles, 1);

          // 9. Verify auto-tracking is ON by default via app_tree and app_live
          const treeRes = await client.callTool({ name: "app_tree", arguments: { projectId: "mcp-repo" } });
          assert.ok(!treeRes.isError);
          const treePayload = treeRes.structuredContent as {
            tree: { outcomes: Array<{ key: string }>; ranked: Array<{ key: string; signal: string; claim: unknown }> };
            repoClimbs: { autoTrackClimbs: boolean; climbs: Array<{ name: string; outcomeKey: string | null }> };
          };
          assert.equal(treePayload.repoClimbs.autoTrackClimbs, true);
          const trackedClimb = treePayload.repoClimbs.climbs.find((c) => c.name === "unit-count-recall");
          assert.equal(trackedClimb?.outcomeKey, "UNIT-COUNT-RECALL");
          const trackedRank = treePayload.tree.ranked.find((r) => r.key === "UNIT-COUNT-RECALL");
          assert.ok(trackedRank, "prepared climb must auto-populate Outcomes tab");
          assert.equal(trackedRank.signal, "unverified");
          assert.ok(trackedRank.claim, "live climb must hold an active claim");

          const liveRes = await client.callTool({
            name: "app_live",
            arguments: { projectId: "mcp-repo", key: "UNIT-COUNT-RECALL" },
          });
          assert.ok(!liveRes.isError);
          const livePayload = liveRes.structuredContent as { engine: string | null; worker?: { phase: string } };
          assert.equal(livePayload.engine, "repo");
          assert.equal(livePayload.worker?.phase, "preparing");
        } finally {
          rmSync(wtDir, { recursive: true, force: true });
        }
      } finally {
        await client.close();
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("auto-tracks active climb.py runs into Outcomes, records verifier evidence on target reach, and respects toggle + archived opt-in", () => {
    const repoDir = tempDir("hc-auto-repo-");
    const dataDir = tempDir("hc-auto-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      writeFileSync(join(repoDir, "check.py"), "import app\nprint(app.value())\n", "utf8");
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      execFileSync(
        "python3",
        [
          climbPy,
          "init",
          "latency-drop",
          "--goal",
          "Drop value to zero",
          "--check",
          "python3 -B check.py",
          "--direction",
          "min",
          "--target",
          "0",
          "--lock",
          "check.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "auto-proj", name: "Auto", directory: repoDir });
      const tracker = createAutoTracker(repo);

      assert.equal(tracker.isAutoTrackEnabled("auto-proj"), true);

      // Baseline measured -> auto-tracked as unverified with note evidence (never fake-verified)
      const first = tracker.syncScannedClimbs("auto-proj", scanProjectClimbs(repoDir));
      assert.equal(first.climbs[0]?.outcomeKey, "LATENCY-DROP");
      let view = repo.view("auto-proj");
      assert.equal(view.ranked.find((r) => r.key === "LATENCY-DROP")?.signal, "unverified");
      assert.equal(view.evidence.filter((e) => e.key === "LATENCY-DROP").length, 1);

      // Idempotent second sync writes zero duplicate evidence
      tracker.syncScannedClimbs("auto-proj", scanProjectClimbs(repoDir));
      assert.equal(repo.view("auto-proj").evidence.filter((e) => e.key === "LATENCY-DROP").length, 1);

      // Climb hits target 0 -> verifier confirms evidence is recorded and signal becomes verified
      writeFileSync(join(repoDir, "app.py"), "def value():\n    return 0\n", "utf8");
      execFileSync("python3", [climbPy, "try", "reach zero"], { cwd: repoDir, encoding: "utf8" });

      tracker.syncScannedClimbs("auto-proj", scanProjectClimbs(repoDir, { force: true }));
      view = repo.view("auto-proj");
      assert.equal(view.ranked.find((r) => r.key === "LATENCY-DROP")?.signal, "verified");
      assert.equal(view.ranked.find((r) => r.key === "LATENCY-DROP")?.claim, null);

      const live = tracker.liveForOutcome("auto-proj", "LATENCY-DROP", repoDir);
      assert.equal(live?.engine, "repo");
      assert.equal(live?.baseline, 2);
      assert.equal(live?.best, 0);
      assert.equal(live?.target, 0);
      // Includes baseline root row + chained step-1 row
      assert.equal(live?.rows.length, 2);
      assert.equal(live?.rows[0]?.id, "baseline");
      assert.equal(live?.rows[1]?.parent, "baseline");
      // Holdout must be numeric score or null, never a raw shell command
      assert.equal(live?.holdout, null);

      // Disabling auto-track prevents new climbs from being auto-added while preserving existing outcomes
      tracker.setAutoTrackEnabled("auto-proj", false);
      const synthetic = {
        ...scanProjectClimbs(repoDir),
        climbs: [
          ...scanProjectClimbs(repoDir).climbs,
          {
            ...scanProjectClimbs(repoDir).climbs[0]!,
            id: "synthetic:archived-run",
            name: "old-archived-run",
            origin: "archived" as const,
            isLive: false,
          },
          {
            ...scanProjectClimbs(repoDir).climbs[0]!,
            id: "synthetic:new-run",
            name: "new-run-when-off",
            origin: "checkout" as const,
          },
        ],
      };
      const syncedOff = tracker.syncScannedClimbs("auto-proj", synthetic);
      assert.equal(syncedOff.autoTrackClimbs, false);
      assert.equal(syncedOff.climbs.find((c) => c.name === "old-archived-run")?.outcomeKey, null);
      assert.equal(syncedOff.climbs.find((c) => c.name === "new-run-when-off")?.outcomeKey, null);
      assert.equal(syncedOff.climbs.find((c) => c.name === "latency-drop")?.outcomeKey, "LATENCY-DROP");

      // Manual opt-in still tracks any archived/untracked climb on demand
      const manualKey = tracker.trackClimb(
        "auto-proj",
        synthetic.climbs.find((c) => c.name === "old-archived-run")!,
      );
      assert.equal(manualKey, "OLD-ARCHIVED-RUN");
      assert.ok(repo.view("auto-proj").outcomes.some((o) => o.key === "OLD-ARCHIVED-RUN"));

      // Moved/orphaned fixture folder with stale card.json (name != folder) & raised target mismatch
      execFileSync("mkdir", ["-p", join(repoDir, ".hill-climb", "latency-bench")]);
      const origCard = JSON.parse(readFileSync(join(repoDir, ".hill-climb", "latency-drop", "card.json"), "utf8")) as Record<string, unknown>;
      // Simulate stale leftover card.json in renamed fixture directory (no log.jsonl)
      writeFileSync(
        join(repoDir, ".hill-climb", "latency-bench", "card.json"),
        JSON.stringify({ ...origCard, best: { score: 2, commit: "abc", step: 0 } }),
        "utf8",
      );
      // Ignore __pycache__, dot-dirs, and bytecode-only directories inside .hill-climb/
      execFileSync("mkdir", ["-p", join(repoDir, ".hill-climb", "__pycache__"), join(repoDir, ".hill-climb", ".pytest_cache"), join(repoDir, ".hill-climb", "empty-dir")]);
      writeFileSync(join(repoDir, ".hill-climb", "__pycache__", "check.cpython-312.pyc"), "bytecode", "utf8");
      writeFileSync(join(repoDir, ".hill-climb", ".pytest_cache", "README.md"), "cache", "utf8");

      // Simulate `climb.py raise` changing numeric target without updating target_text
      writeFileSync(
        join(repoDir, ".hill-climb", "latency-drop", "card.json"),
        JSON.stringify({ ...origCard, target: -1, target_text: "0", check: ["SEARCH_AUTH_TOKEN=super-secret python3 -B check.py"] }),
        "utf8",
      );
      clearScanCache(repoDir);
      const rescanned = scanProjectClimbs(repoDir, { force: true });
      assert.equal(rescanned.climbs.length, 1, "renamed fixture folder and cache dirs must not appear as climbs");
      assert.equal(rescanned.climbs[0]?.name, "latency-drop");
      assert.equal(rescanned.climbs[0]?.target, -1);
      assert.equal(rescanned.climbs[0]?.targetText, null, "stale target_text must not override raised numeric target");
      assert.equal(rescanned.climbs[0]?.check[0], "SEARCH_AUTH_TOKEN=<redacted> python3 -B check.py");
      assert.equal(redactSecrets("API_KEY=abc123 Bearer tok_1234567890"), "API_KEY=<redacted> Bearer <redacted>");

      db.close();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("M1 regressions: no phantom main-checkout claims, legacy DB migration/sanitization, bestCommit, CLI boolean flags, and ConversationService safeguard", () => {
    const repoDir = tempDir("hc-m1-repo-");
    const dataDir = tempDir("hc-m1-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      writeFileSync(join(repoDir, "check.py"), "import app\nprint(app.value())\n", "utf8");
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      execFileSync(
        "python3",
        [
          climbPy,
          "init",
          "main-climb",
          "--goal",
          "Drop value to zero",
          "--check",
          "SEARCH_AUTH_TOKEN=topsecret123 python3 -B check.py",
          "--direction",
          "min",
          "--target",
          "0",
          "--lock",
          "check.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // 1. Card redacts inline secrets
      const card = getClimbCard(repoDir, "main-climb");
      assert.ok(!card.text.includes("topsecret123"), "card text must redact secrets");
      assert.ok(!JSON.stringify(card.data).includes("topsecret123"), "card data must redact secrets");

      // 2. Legacy v0 DB migration backfills hc_tree_meta and redacts stored secrets without bumping outcome.version
      const db = openDatabase(dataDir);
      db.exec("CREATE TABLE IF NOT EXISTS hc_trees(project TEXT PRIMARY KEY, body TEXT NOT NULL)");
      db.exec("PRAGMA user_version = 0;");
      const legacyTree = {
        charter: "",
        goals: [{ key: "G-1", parentGoalKey: null, title: "Goal", brief: "Brief", rank: 1, created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z" }],
        outcomes: [{
          key: "LEGACY-1",
          goalKey: "G-1",
          version: 1,
          title: "Legacy outcome",
          story: "Uses SEARCH_AUTH_TOKEN=legacy-secret-xyz",
          criteria: [{ id: "c1", given: "g", when: "API_KEY=leak999 run", then: "passes" }],
          dependsOn: [],
          rank: 1,
          recheckDays: null,
          created: "2026-01-01T00:00:00Z",
          updated: "2026-01-01T00:00:00Z",
        }],
        changes: [],
        evidence: [],
        claims: [],
        plans: [],
        comments: [{ id: "q1", key: "LEGACY-1", parentId: null, text: "Open question?", options: ["A", "B"], answer: null, created: "2026-01-01T00:00:00Z" }],
        tracks: [{ name: "main", description: "", created: "2026-01-01T00:00:00Z" }],
        releases: [],
        flows: [],
        activity: [],
      };
      db.prepare("INSERT INTO hc_trees(project, body) VALUES(?, ?)").run("legacy-proj", JSON.stringify(legacyTree));

      const repo = createRepository(db);
      const migrated = repo.read("legacy-proj");
      assert.equal(migrated.outcomes[0]?.version, 1, "migration must preserve outcome.version");
      assert.ok(!migrated.outcomes[0]!.story.includes("legacy-secret-xyz"));
      assert.ok(!migrated.outcomes[0]!.criteria[0]!.when.includes("leak999"));
      assert.equal(repo.inboxCountTotal(), 1, "O(1) inboxCountTotal must reflect backfilled open question");
      assert.ok(repo.projectSummaries().some((s) => s.project === "legacy-proj" && s.outcomeCount === 1));

      // 3. Auto-tracking a main-checkout climb NEVER phantom-claims it to 'main checkout'
      repo.registerProject({ id: "main-proj", name: "Main Proj", directory: repoDir });
      const tracker = createAutoTracker(repo);
      const scanned = scanProjectClimbs(repoDir, { force: true });
      assert.ok(scanned.climbs[0]?.bestCommit, "bestCommit must be populated from card.best.commit");
      tracker.syncScannedClimbs("main-proj", scanned);
      const view = repo.view("main-proj");
      const ranked = view.ranked.find((r) => r.key === "MAIN-CLIMB");
      assert.equal(ranked?.claim, null, "main checkout climb must NOT create phantom 4h auto-claim");
      assert.ok(view.next.includes("MAIN-CLIMB"), "unclaimed main checkout outcome must remain in next queue");
      assert.ok(
        view.evidence.some((e) => e.key === "MAIN-CLIMB" && e.source.includes(`@${scanned.climbs[0]!.bestCommit!.slice(0, 7)}`)),
        "auto-tracked evidence source must include @<commit>",
      );

      // 4. O(n) redaction performance sanity check on 100k chars
      const big = `API_KEY=${"x".repeat(50_000)} ${"a".repeat(50_000)}`;
      const t0 = performance.now();
      const redactedBig = redactSecrets(big);
      const dt = performance.now() - t0;
      assert.ok(redactedBig.includes("API_KEY=<redacted>"));
      assert.ok(dt < 100, `Expected O(n) redaction <100ms, got ${dt.toFixed(2)}ms`);

      // 5. CLI boolean flags (--json) do not swallow positional JSON args
      repo.close();
      const cliRes = spawnSync(
        "node",
        [
          join(PLUGIN_ROOT, "dist", "cli.mjs"),
          "act",
          "--project",
          "main-proj",
          "--data-dir",
          dataDir,
          "--json",
          JSON.stringify({ op: "create_goal", key: "G-CLI", title: "CLI Goal", brief: "Test boolean flag", rank: 5 }),
        ],
        { encoding: "utf8" },
      );
      assert.equal(cliRes.status, 0, `CLI act with --json failed: ${cliRes.stderr}`);
      assert.equal(JSON.parse(cliRes.stdout).ok, true);

      // 6. ConversationService safeguard blocks env, option, test harnesses, and tempdirs
      const prevDisable = process.env.HILLCLIMB_DISABLE_CONVERSATION_SERVICE;
      try {
        process.env.HILLCLIMB_DISABLE_CONVERSATION_SERVICE = "1";
        assert.equal(
          conversationServiceGuardReason({ directory: "/opt/real-project", disableConversationService: false }),
          "disabled_by_env",
        );
        delete process.env.HILLCLIMB_DISABLE_CONVERSATION_SERVICE;
        assert.equal(
          conversationServiceGuardReason({ directory: "/opt/real-project", disableConversationService: true }),
          "disabled_by_option",
        );
        assert.equal(
          conversationServiceGuardReason({ directory: repoDir, disableConversationService: false }),
          "blocked_test_harness",
        );
      } finally {
        if (prevDisable === undefined) delete process.env.HILLCLIMB_DISABLE_CONVERSATION_SERVICE;
        else process.env.HILLCLIMB_DISABLE_CONVERSATION_SERVICE = prevDisable;
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("M2 regressions: slim tools/list, compact hillclimb_list, bounded hillclimb_tree, batch hillclimb_act, app_act track preservation, and RigEditor kit round-trip", async () => {
    const repoDir = tempDir("hc-m2-repo-");
    const dataDir = tempDir("hc-m2-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      writeFileSync(join(repoDir, "check.py"), "import app\nprint(app.value())\n", "utf8");
      execFileSync(
        "python3",
        [
          join(repoDir, ".hill-climb", "engine", "climb.py"),
          "init",
          "perf-climb",
          "--goal",
          "Reduce score",
          "--check",
          "python3 -B check.py",
          "--direction",
          "min",
          "--target",
          "0",
          "--lock",
          "check.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      writeFileSync(join(repoDir, ".hill-climb", "perf-climb", "notes.md"), "N".repeat(8000), "utf8");

      const transport = new StdioClientTransport({
        command: "node",
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: "",
          ANTIGRAVITY_CSRF_TOKEN: "",
          HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1",
        },
      });
      const client = new Client({ name: "hillclimb-m2-test", version: "1.0.0" });
      await client.connect(transport);

      try {
        // 1. tools/list schema size significantly reduced from v0.3.1 baseline (39,566 B)
        const tools = await client.listTools();
        const toolsBytes = Buffer.byteLength(JSON.stringify(tools.tools), "utf8");
        assert.ok(toolsBytes < 30_000, `Expected slimmed tools/list < 30KB, got ${toolsBytes} bytes`);

        // 2. Compact hillclimb_list omits rows/notes by default, includeRows restores them
        const compactList = await client.callTool({ name: "hillclimb_list", arguments: { directory: repoDir } });
        assert.ok(!compactList.isError);
        const compactPayload = compactList.structuredContent as { climbs: Array<Record<string, unknown>> };
        assert.equal(compactPayload.climbs.length, 1);
        assert.equal("rows" in compactPayload.climbs[0]!, false);
        assert.equal("notes" in compactPayload.climbs[0]!, false);

        const fullList = await client.callTool({
          name: "hillclimb_list",
          arguments: { directory: repoDir, includeRows: true, includeNotes: true },
        });
        const fullPayload = fullList.structuredContent as { climbs: Array<{ rows?: unknown[]; notes?: string }> };
        assert.ok((fullPayload.climbs[0]?.rows?.length ?? 0) >= 1);
        assert.ok((fullPayload.climbs[0]?.notes?.length ?? 0) > 1000);

        // 3. Atomic batch hillclimb_act + decision rejection
        await client.callTool({
          name: "hillclimb_projects",
          arguments: { registerDirectory: repoDir, id: "m2-proj", name: "M2" },
        });
        const batchRes = await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "m2-proj",
            actions: [
              { op: "create_goal", key: "G-M2", parentGoalKey: null, title: "Fast API", brief: "Keep latency low", rank: 1 },
              {
                op: "create_outcome",
                key: "HC-BASE",
                goalKey: "G-M2",
                contract: {
                  title: "Base outcome",
                  story: "Story base",
                  criteria: [{ id: "c1", given: "g", when: "w", then: "t" }],
                  dependsOn: [],
                  rank: 1,
                  recheckDays: null,
                },
              },
              {
                op: "create_outcome",
                key: "HC-DEP",
                goalKey: "G-M2",
                contract: {
                  title: "Dependent outcome",
                  story: "Story dep",
                  criteria: [{ id: "c1", given: "g", when: "w", then: "t" }],
                  dependsOn: ["HC-BASE"],
                  rank: 2,
                  recheckDays: null,
                },
              },
              { op: "create_track", name: "staging", description: "Staging track" },
            ],
          },
        });
        assert.ok(!batchRes.isError);
        assert.equal((batchRes.structuredContent as { applied: number }).applied, 4);

        // 4. hillclimb_next_outcomes supports includeContract + includeBlocked
        const nextRes = await client.callTool({
          name: "hillclimb_next_outcomes",
          arguments: { projectId: "m2-proj", includeContract: true, includeBlocked: true },
        });
        assert.ok(!nextRes.isError);
        const nextData = nextRes.structuredContent as {
          queue: { items: Array<{ key: string; criteria?: unknown[] }> };
          blocked?: { items: Array<{ key: string; blockedBy: string[] }> };
        };
        const baseItem = nextData.queue.items.find((i) => i.key === "HC-BASE");
        assert.ok(baseItem?.criteria && baseItem.criteria.length === 1, "includeContract must inline criteria");
        assert.ok(
          nextData.blocked?.items.some((b) => b.key === "HC-DEP" && b.blockedBy.includes("HC-BASE")),
          "includeBlocked must surface blocked outcomes",
        );

        // 5. hillclimb_tree pagination + app_tree concise text summary + app_act preserves non-main track & returns inboxCount
        const treePage = await client.callTool({
          name: "hillclimb_tree",
          arguments: { projectId: "m2-proj", limit: 1, offset: 0 },
        });
        const treePageData = treePage.structuredContent as { ranked: unknown[]; pagination: { hasMore: boolean; total: number } };
        assert.equal(treePageData.ranked.length, 1);
        assert.equal(treePageData.pagination.hasMore, true);

        const appTree = await client.callTool({ name: "app_tree", arguments: { projectId: "m2-proj", track: "staging" } });
        const appTreeText = (appTree.content as Array<{ text?: string }>)[0]?.text ?? "";
        assert.ok(appTreeText.length < 500, `app_tree text must be concise summary, got ${appTreeText.length} chars`);

        const appActRes = await client.callTool({
          name: "app_act",
          arguments: {
            projectId: "m2-proj",
            track: "staging",
            action: {
              op: "add_evidence",
              key: "HC-BASE",
              version: 1,
              kind: "confirms",
              criterionIds: ["c1"],
              text: "Verified on staging",
              source: "test://staging",
              track: "staging",
            },
          },
        });
        assert.ok(!appActRes.isError);
        const appActData = appActRes.structuredContent as {
          tree: { ranked: Array<{ key: string; signal: string }> };
          inboxCount: number;
        };
        assert.equal(
          appActData.tree.ranked.find((r) => r.key === "HC-BASE")?.signal,
          "verified",
          "app_act must return snapshot on the requested non-main track",
        );
        assert.equal(typeof appActData.inboxCount, "number");

        // Runtime Zod validation still enforced on slimmed app_act & hillclimb_rig schemas
        const badRig = await client.callTool({
          name: "hillclimb_rig",
          arguments: { projectId: "m2-proj", key: "HC-BASE", engine: "repo", rig: { engine: "repo", check: [] } },
        });
        assert.equal(badRig.isError, true, "hillclimb_rig must still reject invalid rig via rigSchema");
      } finally {
        await client.close();
      }

      // 6. RigEditor single-pass --all-guards, MIN_GAIN (.5 / .5%), and kit round-trip via seedDraft
      const kit = kitById("correctness")!;
      const outcome: Outcome = {
        key: "HC-KIT",
        goalKey: "G-1",
        version: 1,
        title: "Kit outcome",
        story: "Story",
        criteria: [{ id: "c1", given: "g", when: "w", then: "t" }],
        dependsOn: [],
        rank: 1,
        recheckDays: null,
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
      };
      let draft = draftForKit(emptyDraft("repo"), kit);
      draft = {
        ...draft,
        covers: { c1: true },
        target: "100",
        minGain: ".5%",
        dataDir: "eval-data",
        candidate: "python3 run_val.py",
        holdoutCandidate: "python3 run_holdout.py",
      };
      assert.deepEqual(validateDraft(draft, outcome, kit, null), []);
      const built = buildRig(draft, outcome, null, kit);
      assert.equal(built.errors.length, 0);
      assert.ok(built.rig && built.rig.engine === "repo");
      assert.equal(built.rig.guard.length, 1, "all kit guards selected must emit single-pass --all-guards");
      assert.ok(built.rig.guard[0]!.includes("--all-guards"));

      const seeded = seedDraft(built.rig, "repo");
      assert.equal(seeded.kit, "correctness", "seedDraft must recover kit id from saved rig");
      assert.equal(seeded.dataDir, "eval-data");
      assert.equal(seeded.candidate, "python3 run_val.py");
      assert.equal(seeded.holdoutCandidate, "python3 run_holdout.py");
      assert.equal(Object.values(seeded.guards).every(Boolean), true);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("M3/M4 regressions: Python --lock ., \\r scores, judge.py braces, zero __pycache__ in all 5 kits, and scrubbed CI helpers", () => {
    const repoDir = tempDir("hc-m3-repo-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      // 1. \r progress bar before bare score + --lock . handling
      writeFileSync(join(repoDir, "check.py"), "import sys, app\nsys.stdout.write('50%\\r' + str(app.value()) + '\\n')\n", "utf8");
      execFileSync(
        "python3",
        [climbPy, "init", "cr-test", "--goal", "Zero", "--check", "python3 check.py", "--direction", "min", "--target", "0", "--lock", "check.py"],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.equal(getClimbStatus(repoDir, "cr-test").summary.baseline, 2);

      // 2. All 6 benchmark kits pass preflight without generating __pycache__
      for (const kitId of ["correctness", "latency-cost", "retrieval", "agent-outcomes", "tuning", "flow-ux"]) {
        const res = spawnSync("python3", [join(PLUGIN_ROOT, "assets", "kits", "preflight.py"), "preflight", "--kit", kitId], {
          encoding: "utf8",
        });
        assert.equal(res.status, 0, `preflight failed for ${kitId}: ${res.stderr}`);
      }
      assert.equal(existsSync(join(PLUGIN_ROOT, "assets", "kits", "__pycache__")), false, "preflight must not emit __pycache__");

      // 3. CI helper scrubbed of non-standard external wrapper CLI references
      const ciScript = readFileSync(join(PLUGIN_ROOT, "assets", "ci", "hillclimb-evidence.mjs"), "utf8");
      assert.doesNotMatch(ciScript, /\bbb\s+hillclimb\b/, "CI script must use standalone hillclimb CLI");
      assert.doesNotMatch(ciScript, /\bBB_PROJECT_ID\b/, "CI script must use HILLCLIMB_PROJECT_ID");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("v0.5.0 Phase 1 & 2: SQLite v2 migration, availability, tags, saved views/scopes, proposals, Flows v2, FTS5 search, insights, artifacts & mirror", async () => {
    const workDir = tempDir("hc-v05-work-");
    const dataDir = tempDir("hc-v05-data-");
    try {
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      const userVer = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      assert.equal(userVer, 3, "SQLite schema must migrate to user_version = 3");
      repo.registerProject({ id: "v05", name: "V05 App", directory: workDir });

      // 1. Goals (update_goal + cycle rejection), sectionNumber, tags, propose_outcome -> approve_change
      repo.act(
        "v05",
        {
          op: "create_goal",
          key: "G-ROOT",
          parentGoalKey: null,
          title: "Checkout works reliably",
          brief: "Buyers complete purchases without retries failing.",
          rank: 10,
          tags: ["checkout"],
        },
        { actor: "human", via: "ui" },
      );
      repo.act(
        "v05",
        {
          op: "create_goal",
          key: "G-SUB",
          parentGoalKey: "G-ROOT",
          title: "Payments stay idempotent",
          brief: "Duplicate submissions never double charge.",
          rank: 20,
        },
        { actor: "human", via: "ui" },
      );
      repo.act("v05", { op: "update_goal", key: "G-SUB", title: "Payments stay strictly idempotent", rank: 15 });
      assert.throws(
        () => repo.act("v05", { op: "update_goal", key: "G-ROOT", parentGoalKey: "G-SUB" }),
        /cycle/i,
      );

      // Propose new outcome (kind: "create") -> inbox -> approve creates outcome v1
      repo.act(
        "v05",
        {
          op: "propose_outcome",
          key: "PAY-1",
          goalKey: "G-SUB",
          contract: {
            title: "Retried charge executes once",
            story: "Buyers who double-click submit are charged once.",
            criteria: [
              { id: "c1", given: "same idempotency key", when: "POST repeats", then: "returns original charge id" },
            ],
            dependsOn: [],
            rank: 10,
            recheckDays: 14,
            tags: ["billing", "p0"],
          },
        },
        { actor: "agent-a", via: "mcp" },
      );
      let snap = repo.view("v05");
      assert.equal(snap.outcomes.length, 0, "proposed outcome must not exist until approved");
      assert.equal(snap.inbox, 1);
      const createProposalId = snap.changes[0]!.id;
      assert.equal(snap.changes[0]!.kind, "create");
      repo.act("v05", { op: "approve_change", id: createProposalId }, { actor: "human", via: "ui" });
      snap = repo.view("v05");
      assert.equal(snap.outcomes.length, 1);
      assert.equal(snap.ranked[0]?.sectionNumber, "1.1.1");
      assert.deepEqual(snap.outcomes[0]?.tags, ["billing", "p0"]);

      // 2. Availability: blocked & deferred excluded from next and refused by claim_outcome; expired deferred auto-reopens
      repo.act("v05", {
        op: "set_outcome_availability",
        key: "PAY-1",
        availability: "blocked",
        reason: "Waiting on Stripe test keys",
      });
      snap = repo.view("v05");
      assert.deepEqual(snap.next, []);
      assert.throws(() => repo.act("v05", { op: "claim_outcome", key: "PAY-1", threadId: "t1", hours: 2 }), /blocked/i);

      repo.act("v05", {
        op: "set_outcome_availability",
        key: "PAY-1",
        availability: "deferred",
        reason: "Wait for Q4",
        deferredUntil: "2099-01-01T00:00:00Z",
      });
      assert.deepEqual(repo.view("v05").next, []);

      // Expired deferredUntil automatically reopens in next
      repo.act("v05", {
        op: "set_outcome_availability",
        key: "PAY-1",
        availability: "deferred",
        deferredUntil: "2020-01-01T00:00:00Z",
      });
      assert.deepEqual(repo.view("v05").next, ["PAY-1"]);
      repo.act("v05", { op: "set_outcome_availability", key: "PAY-1", availability: "active" });

      // 3. Tags, Saved Views, Focus Scopes, Plan-version comments, Evidence attachments, Revise release
      repo.act("v05", { op: "set_tags", key: "PAY-1", tags: ["billing", "stripe"] });
      const savedView = repo.saveView("v05", { name: "Billing P0", filter: { tags: ["billing"], signals: ["unverified"] } });
      assert.equal(repo.listViews("v05").length, 1);
      assert.equal(savedView.name, "Billing P0");

      repo.act("v05", { op: "create_release", name: "R1", scenario: "baseline", date: "2026-12-01", keys: ["PAY-1"] });
      repo.act("v05", { op: "revise_release", name: "R1", scenario: "baseline", date: "2026-12-15", keys: ["PAY-1"] });
      assert.equal(repo.read("v05").releases[0]?.date, "2026-12-15");

      const scope = repo.saveScope("v05", {
        name: "R1 Focus",
        releaseName: "R1",
        goalKeys: [],
        tags: [],
        active: true,
      });
      const scopeKeys = repo.resolveScopeOutcomeKeys("v05", scope.name);
      assert.ok(scopeKeys?.has("PAY-1"));

      repo.act("v05", { op: "write_plan", key: "PAY-1", body: "Step 1: Add key check" }, { actor: "agent-a", via: "mcp" });
      repo.act("v05", { op: "revise_plan", key: "PAY-1", version: 1, body: "Step 1: Add key check\nStep 2: Add DB unique index" });
      repo.act("v05", { op: "comment", key: "PAY-1", text: "Looks great on v2", options: [], parentId: null, planVersion: 2 });
      assert.equal(repo.read("v05").comments[0]?.planVersion, 2);

      repo.act(
        "v05",
        {
          op: "add_evidence",
          key: "PAY-1",
          version: 1,
          kind: "confirms",
          criterionIds: ["c1"],
          text: "Stripe idempotency suite passed 12/12",
          source: "ci://run/88",
          attachments: [{ label: "trace", path: "artifacts/trace.json", mimeType: "application/json" }],
          track: "main",
        },
        { actor: "ci-bot", via: "ci" },
      );
      assert.equal(repo.view("v05").ranked[0]?.signal, "verified");
      assert.equal(repo.read("v05").evidence[0]?.attachments?.[0]?.label, "trace");
      assert.equal(repo.read("v05").evidence[0]?.actor, "ci-bot");

      // 4. Flows v2: folders, designKit, pins (forAgents/rect/resolve_pin), propose_flow_change -> accept -> version history -> restore -> drift
      repo.act("v05", {
        op: "create_flow",
        name: "Checkout Flow",
        folder: "Payments",
        designKit: "Clean SaaS",
        frames: [
          {
            title: "Submit Order",
            key: "PAY-1",
            criterionId: "c1",
            kind: "html",
            html: "<main><button>Pay $10</button></main>",
            viewport: { width: 1440, height: 900 },
            notes: "Initial checkout screen",
          },
        ],
      });
      repo.act("v05", {
        op: "pin",
        name: "Checkout Flow",
        frame: 0,
        x: 0.5,
        y: 0.5,
        text: "Disable button while submitting",
        kind: "rect",
        geometry: { w: 0.2, h: 0.1 },
        selector: "button.pay",
        forAgents: true,
      });
      repo.act("v05", { op: "resolve_pin", name: "Checkout Flow", frame: 0, pinIndex: 0, resolved: true });
      assert.equal(repo.read("v05").flows[0]?.frames[0]?.pins[0]?.resolved, true);

      repo.act("v05", {
        op: "propose_flow_change",
        kind: "change",
        flowName: "Checkout Flow",
        frameIndex: 0,
        basedOnVersion: 1,
        frame: {
          title: "Submit Order (loading)",
          key: "PAY-1",
          criterionId: "c1",
          kind: "html",
          html: "<main><button disabled>Processing...</button></main>",
        },
        selfGrade: "pass",
        ref: "PR #99",
        note: "Shows disabled spinner during POST",
      });
      // Plain plan review note does NOT open an inbox decision; only the pending flow proposal counts (1)
      assert.equal(repo.view("v05").inbox, 1);

      // Regression: replying to an answered question NEVER reopens Decisions
      repo.act(
        "v05",
        { op: "comment", key: "PAY-1", text: "Which SSO mode?", options: ["Per-user SSO", "Shared"], parentId: null },
        { actor: "agent-a", via: "mcp" },
      );
      const qId = repo.read("v05").comments.at(-1)!.id;
      assert.equal(repo.view("v05").inbox, 2);
      repo.act("v05", { op: "answer", id: qId, answer: "Per-user SSO" }, { actor: "human", via: "ui" });
      assert.equal(repo.view("v05").inbox, 1);
      repo.act(
        "v05",
        { op: "comment", key: "PAY-1", text: "Every team member gets their own SSO", options: [], parentId: qId },
        { actor: "human", via: "ui" },
      );
      assert.equal(repo.view("v05").inbox, 1, "plain reply to an answered question must not reopen inbox");
      const flowPropId = repo.read("v05").flowProposals![0]!.id;
      repo.act("v05", { op: "accept_flow_change", id: flowPropId, reviewNote: "Ship it" }, { actor: "human", via: "ui" });
      let flowFrame = repo.read("v05").flows[0]!.frames[0]!;
      assert.equal(flowFrame.version, 2);
      assert.equal(flowFrame.history?.length, 1);
      assert.equal(flowFrame.title, "Submit Order (loading)");

      repo.act("v05", { op: "restore_frame_version", flowName: "Checkout Flow", frameIndex: 0, version: 1 });
      flowFrame = repo.read("v05").flows[0]!.frames[0]!;
      assert.equal(flowFrame.version, 3);
      assert.equal(flowFrame.title, "Submit Order");

      repo.act("v05", { op: "set_frame_drift", flowName: "Checkout Flow", frameIndex: 0, driftDetected: true, driftNote: "Button color drifted" });
      assert.equal(repo.read("v05").flows[0]!.frames[0]!.driftDetected, true);

      // 5. FTS5 search, Insights, Artifacts (templates + locks + HTML export), and Upgraded Mirror
      const hits = repo.search("v05", "idempotency");
      assert.ok(hits.length >= 2, `expected FTS5 search hits, got ${hits.length}`);

      const insights = computeInsights(repo, "v05", { days: 30, track: "main" });
      assert.equal(insights.totals.bySignal.verified, 1);
      assert.equal(insights.totals.verifiedRatePct, 100);
      assert.ok(insights.byActor.some((a) => a.actor === "ci-bot" && a.via === "ci"));

      const gen = generateArtifactFromTemplate(repo, "v05", { template: "weekly-update", save: true });
      assert.ok(gen.saved);
      assert.ok(gen.body.includes("PAY-1"));
      repo.saveArtifact("v05", { id: gen.saved!.id, title: gen.saved!.title, body: gen.body, locked: true });
      assert.throws(
        () => repo.saveArtifact("v05", { id: gen.saved!.id, title: "Overwrite", body: "Blocked" }),
        /locked/i,
      );

      const exportedHtml = exportShareableReport(repo, "v05", { format: "html" });
      assert.ok(exportedHtml.content.includes("<!doctype html>"));
      assert.ok(exportedHtml.content.includes("PAY-1"));
      const exportedMd = exportShareableReport(repo, "v05", { format: "markdown" });
      assert.ok(exportedMd.content.includes("PAY-1"));

      const mirror = await writeMirror(workDir, repo.view("v05"), { artifacts: repo.listArtifacts("v05") });
      assert.ok(existsSync(join(mirror.root, "flows", "checkout-flow.md")));
      assert.ok(existsSync(join(mirror.root, "reports", `${gen.saved!.id}.md`)));
      repo.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.5.0 Phase 3: blueprints, Markdown import, automation hooks, ingestAlert, loopback REST server & MCP tool contracts", async () => {
    const workDir = tempDir("hc-v05-p3-work-");
    const dataDir = tempDir("hc-v05-p3-data-");
    const markerFile = join(workDir, "hook-fired.txt");
    try {
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "p3", name: "Phase3", directory: workDir });

      // 1. Blueprints & Markdown importer with 22-rule lint
      assert.ok(listBlueprints().length >= 5);
      const bp = blueprintActions("saas-api");
      assert.ok(bp.actions.length >= 3);
      repo.actBatch("p3", bp.actions, { actor: "human", via: "ui" });
      assert.ok(repo.read("p3").outcomes.some((o) => o.key === "API-IDEMPOTENCY"));

      const md = parseMarkdownImport(
        "# Reliability\n\n## Fast responses\n- As a user, I want pages fast.\n- Given cold cache, when requesting home, then responds under 200ms.\n",
        { asProposals: true },
      );
      assert.ok(md.actions.some((a) => a.op === "propose_outcome"));

      // 2. Automation engine: autoSyncMirror + shell hook fired by ingestAlert -> outcome.broken
      const auto = createAutomationEngine(repo);
      repo.setSetting("p3", "autoSyncMirror", "true");
      repo.saveHook("p3", {
        event: "outcome.broken",
        targetType: "shell",
        target: `printf '%s' "$HILLCLIMB_EVENT" > '${markerFile.replace(/'/g, "'\\''")}'`,
        enabled: true,
      });

      // Confirm outcome first so an incoming production alert flips it verified -> broken
      repo.act("p3", {
        op: "add_evidence",
        key: "API-IDEMPOTENCY",
        version: 1,
        kind: "confirms",
        criterionIds: ["ac1", "ac2"],
        text: "Initial idempotency integration tests passed",
        source: "ci://initial-pass",
        track: "main",
      });
      assert.equal(repo.view("p3").ranked.find((r) => r.key === "API-IDEMPOTENCY")?.signal, "verified");

      const alert = ingestAlert(repo, {
        project: "p3",
        key: "API-IDEMPOTENCY",
        message: "Duplicate charges detected in prod telemetry",
        source: "pagerduty:inc-77",
      });
      assert.equal(alert.signal, "broken");

      // Wait briefly for async debounced mirror & shell hook completion
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (!existsSync(markerFile) || !existsSync(join(workDir, ".hillclimb", "INDEX.md")))) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(existsSync(markerFile), true, "outcome.broken shell hook must have fired");
      assert.equal(readFileSync(markerFile, "utf8"), "outcome.broken");
      assert.equal(existsSync(join(workDir, ".hillclimb", "INDEX.md")), true, "autoSyncMirror must sync .hillclimb/");
      auto.stop();

      // 3. Opt-in Loopback REST server (127.0.0.1, Bearer auth, human gate)
      const token = "test-loopback-secret-token-1234";
      const srv = await startLoopbackServer(repo, { port: 0, token });
      try {
        assert.ok(srv.url.startsWith("http://127.0.0.1:"));
        const unauth = await fetch(`${srv.url}/api/v1/projects`);
        assert.equal(unauth.status, 401, "REST API must reject unauthenticated requests");

        const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
        const health = await fetch(`${srv.url}/api/v1/health`, { headers });
        assert.equal(health.status, 200);

        const searchRes = await fetch(`${srv.url}/api/v1/projects/p3/search?q=idempotency`, { headers });
        assert.equal(searchRes.status, 200);
        const searchBody = (await searchRes.json()) as { hits: unknown[] };
        assert.ok(searchBody.hits.length >= 1);

        const forbidden = await fetch(`${srv.url}/api/v1/projects/p3/act`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: { op: "accept_flow_change", id: "fp-1" } }),
        });
        assert.equal(forbidden.status, 403, "REST API must enforce human confirmation gate on flow/contract decisions");
      } finally {
        await srv.close();
      }
      repo.close();

      // 4. End-to-end MCP server checks: 33 tools, new tools callable, requireApprovalForNewOutcomes policy
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: { ...process.env, HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1" },
      });
      const client = new Client({ name: "v05-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        const names = new Set(listed.tools.map((t) => t.name));
        for (const expected of ["hillclimb_search", "hillclimb_insights", "hillclimb_artifact", "hillclimb_import"]) {
          assert.ok(names.has(expected), `missing MCP tool ${expected}`);
        }
        const searchTool = await client.callTool({
          name: "hillclimb_search",
          arguments: { projectId: "p3", query: "idempotency" },
        });
        assert.ok(!searchTool.isError);
        const searchData = searchTool.structuredContent as { count: number };
        assert.ok(searchData.count >= 1);

        const insightsTool = await client.callTool({
          name: "hillclimb_insights",
          arguments: { projectId: "p3", days: 30 },
        });
        assert.ok(!insightsTool.isError);

        const artTool = await client.callTool({
          name: "hillclimb_artifact",
          arguments: { mode: "export", projectId: "p3", format: "html" },
        });
        assert.ok(!artTool.isError);
        assert.ok(String((artTool.structuredContent as { content: string }).content).includes("API-IDEMPOTENCY"));

        const impTool = await client.callTool({
          name: "hillclimb_import",
          arguments: { mode: "blueprints" },
        });
        assert.ok(!impTool.isError);
        assert.ok(((impTool.structuredContent as { blueprints: unknown[] }).blueprints).length >= 5);

        // Enforce human gate on accept_flow_change via MCP
        const refusedFlow = await client.callTool({
          name: "hillclimb_act",
          arguments: { projectId: "p3", action: { op: "accept_flow_change", id: "fp-none" } },
        });
        assert.equal(refusedFlow.isError, true, "hillclimb_act must refuse accept_flow_change");

        // v0.5.2: Inline chat decision cards on hillclimb_propose_change & hillclimb_comment + app_decision_state sync
        const proposeToolMeta = listed.tools.find((t) => t.name === "hillclimb_propose_change")?._meta as
          | { ui?: { resourceUri?: string }; "com.google.antigravity/ui"?: unknown }
          | undefined;
        assert.equal(proposeToolMeta?.ui?.resourceUri, "ui://hillclimb/app.html");
        assert.equal(proposeToolMeta?.["com.google.antigravity/ui"], undefined, "propose_change must render inline, not steal aux_pane");

        const commentToolMeta = listed.tools.find((t) => t.name === "hillclimb_comment")?._meta as
          | { ui?: { resourceUri?: string }; "com.google.antigravity/ui"?: unknown }
          | undefined;
        assert.equal(commentToolMeta?.ui?.resourceUri, "ui://hillclimb/app.html");
        assert.equal(commentToolMeta?.["com.google.antigravity/ui"], undefined, "comment must render inline, not steal aux_pane");

        // Propose brand-new outcome inline via goalKey
        const newProposal = await client.callTool({
          name: "hillclimb_propose_change",
          arguments: {
            projectId: "p3",
            key: "INLINE-NEW",
            goalKey: "G-API",
            contract: {
              title: "Rate limit returns Retry-After header",
              story: "Clients back off cleanly when throttled.",
              criteria: [
                { id: "ac1", given: "a client exceeding quota", when: "receiving 429", then: "Retry-After header is set" },
              ],
            },
          },
        });
        assert.ok(!newProposal.isError);
        const newPropData = newProposal.structuredContent as {
          proposed: string;
          inlineDecision?: { kind: string; change: { id: string; kind?: string; state: string } };
        };
        assert.equal(newPropData.inlineDecision?.kind, "change");
        assert.equal(newPropData.inlineDecision?.change.kind, "create");
        assert.equal(newPropData.inlineDecision?.change.state, "pending");

        // Post inline multiple-choice question
        const qRes = await client.callTool({
          name: "hillclimb_comment",
          arguments: {
            projectId: "p3",
            key: "API-IDEMPOTENCY",
            text: "TTL for stored idempotency keys?",
            options: ["24 hours", "7 days"],
          },
        });
        assert.ok(!qRes.isError);
        const qData = qRes.structuredContent as {
          comment: string;
          inlineDecision?: { kind: string; comment: { id: string; options: string[]; answer: string | null }; outcomeTitle: string };
        };
        assert.equal(qData.inlineDecision?.kind, "question");
        assert.deepEqual(qData.inlineDecision?.comment.options, ["24 hours", "7 days"]);
        assert.equal(qData.inlineDecision?.comment.answer, null);

        // Live sync via app_decision_state before & after app_act
        const beforeState = await client.callTool({
          name: "app_decision_state",
          arguments: { projectId: "p3", kind: "change", id: newPropData.proposed },
        });
        assert.equal((beforeState.structuredContent as { change: { state: string } }).change.state, "pending");

        await client.callTool({
          name: "app_act",
          arguments: { projectId: "p3", action: { op: "approve_change", id: newPropData.proposed }, confirmed: true },
        });
        const afterState = await client.callTool({
          name: "app_decision_state",
          arguments: { projectId: "p3", kind: "change", id: newPropData.proposed },
        });
        assert.equal((afterState.structuredContent as { change: { state: string } }).change.state, "approved");

        await client.callTool({
          name: "app_act",
          arguments: { projectId: "p3", action: { op: "answer", id: qData.comment, answer: "24 hours" }, confirmed: true },
        });
        const afterQ = await client.callTool({
          name: "app_decision_state",
          arguments: { projectId: "p3", kind: "question", id: qData.comment },
        });
        assert.equal((afterQ.structuredContent as { comment: { answer: string } }).comment.answer, "24 hours");
      } finally {
        await client.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.6.0 Design with Agents: UI kit scanner, safe image loading, and inline hillclimb_design loop", async () => {
    const workDir = tempDir("hc-v06-work-");
    const dataDir = tempDir("hc-v06-data-");
    const outsideDir = tempDir("hc-v06-outside-");
    try {
      // Seed realistic frontend project with DESIGN.md, CSS tokens, React components, and a PNG screenshot
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(workDir, "src", "components"), { recursive: true });
      mkdirSync(join(workDir, "screenshots"), { recursive: true });
      writeFileSync(join(workDir, "DESIGN.md"), "# Brand System\nCalm light palette, 10px radius.\n", "utf8");
      writeFileSync(
        join(workDir, "src", "tokens.css"),
        ":root {\n  --brand-primary: #2563eb;\n  --surface-bg: #ffffff;\n  --radius-md: 10px;\n}\n",
        "utf8",
      );
      writeFileSync(
        join(workDir, "src", "components", "PayButton.tsx"),
        `import "./tokens.css";\nexport interface PayButtonProps { label: string; disabled?: boolean; }\nexport function PayButton({ label, disabled }: PayButtonProps) {\n  return <button className="btn-primary" disabled={disabled}>{label}</button>;\n}\n`,
        "utf8",
      );
      // 1x1 transparent PNG
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      writeFileSync(join(workDir, "screenshots", "checkout.png"), tinyPng);
      writeFileSync(join(outsideDir, "secret.png"), tinyPng);

      // 1. Direct scanner & safe workspace image checks
      const kit = scanDesignKit(workDir, { readComponent: "src/components/PayButton.tsx" });
      assert.equal(kit.designDocs[0]?.path, "DESIGN.md");
      assert.equal(kit.tokens["--brand-primary"], "#2563eb");
      assert.ok(kit.tokenStyleBlock.includes("--brand-primary: #2563eb;"));
      assert.ok(kit.components.some((c) => c.name === "PayButton" && c.path === "src/components/PayButton.tsx"));
      assert.ok(kit.componentSnippet?.content.includes("btn-primary"));

      const okUri = readWorkspaceImageDataUri(workDir, "screenshots/checkout.png");
      assert.ok(okUri?.startsWith("data:image/png;base64,"));
      const escaped = readWorkspaceImageDataUri(workDir, `../${outsideDir.split("/").pop()}/secret.png`);
      assert.equal(escaped, null, "must reject path traversal outside workspace");

      // 2. Seed DB project & outcome
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "design-demo", name: "DesignDemo", directory: workDir });
      repo.act("design-demo", { op: "create_goal", key: "G-UX", title: "Calm checkout", brief: "Fast one-click pay", parentGoalKey: null, rank: 1 });
      repo.act("design-demo", {
        op: "create_outcome",
        key: "UX-PAY",
        goalKey: "G-UX",
        contract: {
          title: "Pay button shows clear loading state",
          story: "Buyers see immediate feedback while payment submits.",
          criteria: [{ id: "c1", given: "buyer clicks Pay", when: "charge is submitting", then: "PayButton disables with spinner" }],
          dependsOn: [],
          rank: 1,
          recheckDays: null,
        },
      });
      repo.close();

      // 3. End-to-end MCP hillclimb_design + app_decision_state + app_read_image
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: { ...process.env, HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1" },
      });
      const client = new Client({ name: "v06-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        const designTool = listed.tools.find((t) => t.name === "hillclimb_design");
        const designMeta = designTool?._meta as
          | { ui?: { resourceUri?: string }; "com.google.antigravity/ui"?: unknown }
          | undefined;
        assert.equal(designMeta?.ui?.resourceUri, "ui://hillclimb/app.html");
        assert.equal(designMeta?.["com.google.antigravity/ui"], undefined, "hillclimb_design must render inline, not steal aux_pane");

        // Regression v0.6.1: frames/frame/contract must expose explicit object properties (not bare z.record) so tool callers serialize nested frames
        const designProps = (designTool?.inputSchema as { properties?: Record<string, { properties?: Record<string, unknown>; items?: { properties?: Record<string, unknown> } }> })?.properties;
        assert.ok(designProps?.frame?.properties?.html, "hillclimb_design.frame must declare explicit properties");
        assert.ok(designProps?.frames?.items?.properties?.html, "hillclimb_design.frames[] must declare explicit properties");
        const proposeProps = (listed.tools.find((t) => t.name === "hillclimb_propose_change")?.inputSchema as { properties?: Record<string, { properties?: Record<string, unknown> }> })?.properties;
        assert.ok(proposeProps?.contract?.properties?.criteria, "hillclimb_propose_change.contract must declare explicit properties");

        // mode="kit" (verify text content ALSO carries components, CSS tokens, and readComponent source for the LLM!)
        const kitRes = await client.callTool({
          name: "hillclimb_design",
          arguments: { mode: "kit", projectId: "design-demo", componentQuery: "Pay", readComponent: "src/components/PayButton.tsx" },
        });
        assert.ok(!kitRes.isError);
        const kitText = ((kitRes.content as Array<{ type: string; text?: string }>)?.[0]?.text) ?? "";
        assert.ok(kitText.includes("PayButton"), "kit text response must list discovered components for the agent");
        assert.ok(kitText.includes("--brand-primary: #2563eb"), "kit text response must include CSS tokenStyleBlock");
        assert.ok(kitText.includes("btn-primary"), "kit text response must include readComponent source snippet");
        const kitData = kitRes.structuredContent as {
          inlineDecision?: { kind: string; componentCount: number; tokenCount: number };
        };
        assert.equal(kitData.inlineDecision?.kind, "design_kit");
        assert.equal(kitData.inlineDecision?.componentCount, 1);
        assert.ok((kitData.inlineDecision?.tokenCount ?? 0) >= 3);

        // mode="propose" (new_flow with HTML + local PNG screenshot auto-hydration + componentRefs)
        const propRes = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "propose",
            projectId: "design-demo",
            flowName: "Checkout Flow",
            componentRefs: ["src/components/PayButton.tsx"],
            note: "Uses PayButton and live CSS tokens",
            frames: [
              {
                title: "Idle pay state",
                key: "UX-PAY",
                criterionId: "c1",
                kind: "html",
                html: "<main><button>Pay $49</button></main>",
              },
              {
                title: "Captured checkout screenshot",
                key: "UX-PAY",
                criterionId: "c1",
                kind: "image",
                imagePath: "screenshots/checkout.png",
              },
            ],
          },
        });
        assert.ok(!propRes.isError);
        const propData = propRes.structuredContent as {
          proposed: string;
          inlineDecision?: {
            kind: string;
            proposal: { id: string; state: string; componentRefs?: string[]; frames?: Array<{ imagePath?: string | null }> };
          };
        };
        assert.equal(propData.inlineDecision?.kind, "flow_proposal");
        assert.equal(propData.inlineDecision?.proposal.state, "pending");
        assert.deepEqual(propData.inlineDecision?.proposal.componentRefs, ["src/components/PayButton.tsx"]);
        assert.ok(
          propData.inlineDecision?.proposal.frames?.[1]?.imagePath?.startsWith("data:image/png;base64,"),
          "workspace screenshot must be auto-hydrated to data URI for isolated iframe",
        );

        // Accept flow via app_act, then verify app_decision_state + mode="inspect" + pin + mode="resolve_pin"
        await client.callTool({
          name: "app_act",
          arguments: { projectId: "design-demo", action: { op: "accept_flow_change", id: propData.proposed }, confirmed: true },
        });
        const syncedProp = await client.callTool({
          name: "app_decision_state",
          arguments: { projectId: "design-demo", kind: "flow_proposal", id: propData.proposed },
        });
        assert.equal((syncedProp.structuredContent as { proposal: { state: string } }).proposal.state, "accepted");

        await client.callTool({
          name: "app_act",
          arguments: {
            projectId: "design-demo",
            action: {
              op: "pin",
              name: "Checkout Flow",
              frame: 0,
              x: 0.4,
              y: 0.6,
              kind: "rect",
              geometry: { w: 0.25, h: 0.12 },
              text: "Increase button padding",
              forAgents: true,
            },
            confirmed: true,
          },
        });

        const inspRes = await client.callTool({
          name: "hillclimb_design",
          arguments: { mode: "inspect", projectId: "design-demo", flowName: "Checkout Flow" },
        });
        assert.ok(!inspRes.isError);
        const inspData = inspRes.structuredContent as { openPinCount: number; inlineDecision?: { kind: string } };
        assert.equal(inspData.openPinCount, 1);
        assert.equal(inspData.inlineDecision?.kind, "flow_inspect");

        const resPin = await client.callTool({
          name: "hillclimb_design",
          arguments: { mode: "resolve_pin", projectId: "design-demo", flowName: "Checkout Flow", frameIndex: 0, pinIndex: 0, resolved: true },
        });
        assert.ok(!resPin.isError);

        const syncedFlow = await client.callTool({
          name: "app_decision_state",
          arguments: { projectId: "design-demo", kind: "flow_inspect", id: "Checkout Flow" },
        });
        assert.equal((syncedFlow.structuredContent as { flow: { frames: Array<{ pins: Array<{ resolved?: boolean }> }> } }).flow.frames[0]?.pins[0]?.resolved, true);

        // app_read_image works for valid workspace file and returns null outside workspace
        const readOk = await client.callTool({
          name: "app_read_image",
          arguments: { projectId: "design-demo", path: "screenshots/checkout.png" },
        });
        assert.ok(String((readOk.structuredContent as { dataUri: string | null }).dataUri).startsWith("data:image/png;base64,"));
        const readBad = await client.callTool({
          name: "app_read_image",
          arguments: { projectId: "design-demo", path: "../escape.png" },
        });
        assert.equal((readBad.structuredContent as { dataUri: string | null }).dataUri, null);

        // UX-PROPOSED-TREE (v0.6.2): pending propose_outcome appears ghosted under its target goal, and clears upon approval
        await client.callTool({
          name: "hillclimb_propose_change",
          arguments: {
            projectId: "design-demo",
            key: "UX-GHOST-1",
            goalKey: "G-UX",
            contract: {
              title: "Ghost proposal row appears inline",
              story: "As a reviewer, I want proposed outcomes visible under their goal, so that context is clear.",
              criteria: [{ id: "c1", given: "pending create", when: "viewing Goals", then: "dashed ghost row renders" }],
            },
          },
        });
        const beforeApprove = await client.callTool({ name: "app_tree", arguments: { projectId: "design-demo" } });
        const snapBefore = (beforeApprove.structuredContent as { tree: import("../src/model.js").Snapshot }).tree;
        const groupedBefore = pendingProposedOutcomesByGoal(snapBefore.changes, new Set(snapBefore.goals.map((g) => g.key)));
        assert.equal(groupedBefore.total, 1);
        assert.equal(groupedBefore.byGoal.get("G-UX")?.[0]?.key, "UX-GHOST-1");
        const layoutBefore = layoutTree(snapBefore.goals, snapBefore.outcomes, snapBefore.changes);
        assert.ok(
          layoutBefore.nodes.some((n) => n.kind === "proposed-outcome" && n.displayKey === "UX-GHOST-1" && n.goalKey === "G-UX"),
          "layoutTree must place pending propose_outcome as a ghosted node under its target goal",
        );

        const ghostChangeId = groupedBefore.byGoal.get("G-UX")![0]!.id;
        await client.callTool({
          name: "app_act",
          arguments: { projectId: "design-demo", action: { op: "approve_change", id: ghostChangeId }, confirmed: true },
        });
        const afterApprove = await client.callTool({ name: "app_tree", arguments: { projectId: "design-demo" } });
        const snapAfter = (afterApprove.structuredContent as { tree: import("../src/model.js").Snapshot }).tree;
        assert.equal(pendingProposedOutcomesByGoal(snapAfter.changes).total, 0);
        const layoutAfter = layoutTree(snapAfter.goals, snapAfter.outcomes, snapAfter.changes);
        assert.ok(!layoutAfter.nodes.some((n) => n.kind === "proposed-outcome"));
        assert.ok(layoutAfter.nodes.some((n) => n.kind === "outcome" && n.key === "UX-GHOST-1"));
      } finally {
        await client.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("v0.6.3 agent ergonomics: clean auto-track lint, multi-climb status resolution, inline last-call hints, and holdout hygiene", async () => {
    const repoDir = tempDir("hc-v063-repo-");
    const dataDir = tempDir("hc-v063-data-");
    try {
      initGitRepo(repoDir);
      const { mkdirSync } = await import("node:fs");

      // 1. Auto-track contracts pass 22-rule lintTree with 0 errors and 0 warnings even for messy goals & raw check commands
      const db = openDatabase(join(dataDir, "lint-auto.db"));
      try {
        const repo = createRepository(db);
        repo.registerProject({ id: "auto-lint", name: "Auto Lint", directory: repoDir });
        const tracker = createAutoTracker(repo);
        const makeClimb = (overrides: Partial<import("../src/repo-ops.js").ScannedClimb>): import("../src/repo-ops.js").ScannedClimb => ({
          id: `${repoDir}::${overrides.name ?? "demo"}`,
          name: "demo",
          status: "active",
          origin: "checkout",
          isLive: false,
          directory: repoDir,
          worktreeName: "main",
          workerLabel: "main checkout",
          isMainCheckout: true,
          conversationId: null,
          branch: "climb/demo",
          goal: "Checkout throughput stays above 120 req/s",
          direction: "max",
          baseline: 0.55,
          best: 0.62,
          target: 0.85,
          targetText: "0.85",
          steps: 3,
          kept: 1,
          undone: 2,
          sinceGain: 1,
          verdict: "climbing",
          sparkline: "▁█",
          check: ["SEARCH_AUTH_TOKEN=secret .venv/bin/python scripts/eval_bench.py --split dev --json-out out.json"],
          guards: ["pytest -q tests/test_core.py"],
          holdout: ".venv/bin/python scripts/eval_bench.py --split holdout",
          locked: ["scripts/eval_bench.py"],
          scoreMode: null,
          rows: [],
          notes: null,
          bestCommit: null,
          preparedFiles: 0,
          preparedSampleFiles: [],
          updatedAt: new Date().toISOString(),
          ...overrides,
        });

        const cleanContract = buildOutcomeContract(makeClimb({ name: "checkout-speed", goal: "Checkout throughput stays above 120 req/s" }));
        assert.equal(cleanContract.title, "Checkout throughput stays above 120 req/s");

        tracker.syncScannedClimbs("auto-lint", {
          projectDirectory: repoDir,
          engineInstalled: true,
          engineDrift: "current",
          worktreesScanned: 1,
          currentCount: 4,
          archivedCount: 0,
          warnings: [],
          climbs: [
            makeClimb({ name: "checkout-speed", goal: "Checkout throughput stays above 120 req/s" }),
            makeClimb({ name: "messy-eval", goal: "Fix slow build in scripts/eval.py --timeout=200ms (2025-01-01)" }),
            makeClimb({ name: "bug-regression", goal: "Bug: no longer crashes with 500 on checkout" }),
            makeClimb({ name: "fix-slow-queries", status: "prepared", goal: null, baseline: null, best: null, target: null, targetText: null, steps: 0, kept: 0, undone: 0, preparedFiles: 2 }),
          ],
        });

        const snap = repo.view("auto-lint", "main");
        const lint = lintTree(snap);
        assert.equal(lint.errorCount, 0, `Expected 0 lint errors on auto-tracked climbs, got: ${JSON.stringify(lint.findings)}`);
        assert.equal(lint.warningCount, 0, `Expected 0 lint warnings on auto-tracked climbs, got: ${JSON.stringify(lint.findings)}`);
        assert.equal(lint.passed, true);
      } finally {
        db.close();
      }

      // 2. Multi-climb hillclimb_status: summarizes on main, auto-resolves checked-out climb/<name> branch
      const writeFakeClimb = (name: string, baseline: number, best: number, target: number) => {
        const dir = join(repoDir, ".hill-climb", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "card.json"),
          JSON.stringify({
            name,
            goal: `${name} metric meets target`,
            branch: `climb/${name}`,
            base: "main",
            check: ["echo 1"],
            direction: "max",
            baseline,
            best: { score: best, step: 1 },
            target,
          }),
          "utf8",
        );
        writeFileSync(
          join(dir, "log.jsonl"),
          `${JSON.stringify({ kind: "baseline", score: baseline, time: "2026-11-27T10:00:00Z" })}\n${JSON.stringify({ kind: "step", step: 1, result: "kept", score: best, idea: "first gain", time: "2026-11-27T10:05:00Z" })}\n`,
          "utf8",
        );
      };
      writeFakeClimb("alpha", 0.4, 0.55, 0.8);
      writeFakeClimb("beta", 0.5, 0.72, 0.9);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v063-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        // On main with 2 climbs: hillclimb_status without name succeeds with compact overview instead of throwing
        const multiRes = await client.callTool({
          name: "hillclimb_status",
          arguments: { directory: repoDir },
        });
        assert.ok(!multiRes.isError, `Expected non-error multi-climb status, got: ${JSON.stringify(multiRes)}`);
        const multiData = multiRes.structuredContent as { multiple?: boolean; branch?: string; climbs?: Array<{ name: string }> };
        assert.equal(multiData.multiple, true);
        assert.equal(multiData.branch, "main");
        assert.deepEqual((multiData.climbs ?? []).map((c) => c.name).sort(), ["alpha", "beta"]);

        // Switch to climb/beta branch: hillclimb_status and hillclimb_card without name auto-resolve beta!
        execFileSync("git", ["checkout", "-q", "-b", "climb/beta"], { cwd: repoDir });
        const branchStatus = await client.callTool({
          name: "hillclimb_status",
          arguments: { directory: repoDir },
        });
        assert.ok(!branchStatus.isError, `Expected branch-resolved status, got: ${JSON.stringify(branchStatus)}`);
        assert.equal((branchStatus.structuredContent as { name?: string; best?: number }).name, "beta");
        assert.equal((branchStatus.structuredContent as { best?: number }).best, 0.72);

        const branchCard = await client.callTool({
          name: "hillclimb_card",
          arguments: { directory: repoDir },
        });
        assert.ok(!branchCard.isError);
        assert.equal((branchCard.structuredContent as { name?: string }).name, "beta");

        // 3. Inline-card tools return explicit "Stop calling tools and yield" next hint
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "ergo-demo",
            action: { op: "create_goal", key: "G-ERGO", parentGoalKey: null, title: "Agents stay reliable", brief: "Keep agent UX frictionless." },
          },
        });
        const propRes = await client.callTool({
          name: "hillclimb_propose_change",
          arguments: {
            projectId: "ergo-demo",
            key: "ERGO-1",
            goalKey: "G-ERGO",
            contract: {
              title: "Inline cards stay visible",
              story: "As a user, I want inline decision cards to stay visible, so that I can approve right in chat.",
              criteria: [{ id: "ac1", given: "a proposal", when: "the agent yields", then: "the inline card remains visible" }],
            },
          },
        });
        assert.match(String((propRes.structuredContent as { next?: string }).next), /Stop calling tools and yield/i);

        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "ergo-demo",
            action: {
              op: "create_outcome",
              key: "ERGO-Q",
              goalKey: "G-ERGO",
              contract: {
                title: "Questions stay visible inline",
                story: "As a user, I want question cards to stay visible, so that I can click an option.",
                criteria: [{ id: "ac1", given: "a question", when: "the agent yields", then: "the option card stays visible" }],
              },
            },
          },
        });
        const qRes = await client.callTool({
          name: "hillclimb_comment",
          arguments: {
            projectId: "ergo-demo",
            key: "ERGO-Q",
            text: "Pick a strategy",
            options: ["Fast", "Thorough"],
          },
        });
        assert.match(String((qRes.structuredContent as { next?: string }).next), /Stop calling tools and yield/i);

        const designRes = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "propose",
            projectId: "ergo-demo",
            flowName: "Ergo Flow",
            frames: [{ title: "Step 1", key: "ERGO-Q", criterionId: "ac1", html: "<div>Preview</div>" }],
          },
        });
        assert.match(String((designRes.structuredContent as { next?: string }).next), /Stop calling tools and yield/i);
      } finally {
        await client.close();
      }

      // 4. Rules & docs document inline-card last-call rule and blind holdout hygiene
      const rulesMd = readFileSync(join(PLUGIN_ROOT, "rules", "AGENTS.md"), "utf8");
      const skillMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "SKILL.md"), "utf8");
      const checksMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "references", "checks.md"), "utf8");
      assert.match(rulesMd, /FINAL tool step/i);
      assert.match(rulesMd, /holdout/i);
      assert.match(skillMd, /FINAL tool call/i);
      assert.match(skillMd, /only the aggregate score/i);
      assert.match(checksMd, /Holdout hygiene/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.6.4 inner-loop ergonomics: climb.py branch auto-resolution, stdout-first failure headline, graceful holdout init failure, starter notes.md, and engine-drift warning", async () => {
    const repoDir = tempDir("hc-v064-repo-");
    const dataDir = tempDir("hc-v064-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");

      writeFileSync(
        join(repoDir, "check_metric.py"),
        [
          "import sys, app",
          "mode = sys.argv[1] if len(sys.argv) > 1 else 'dev'",
          "if mode == 'holdout':",
          "    print('INFRA_INVALID: valid=3/4 invalid=[case_x]')",
          "    print('0.0000')",
          "    print('2026-11-27 12:01:00 INFO noisy stderr log line', file=sys.stderr)",
          "    sys.exit(2)",
          "val = app.value()",
          "if val < 0:",
          "    print('INFRA_INVALID: valid=4/5 invalid=[case_b]')",
          "    print('0.0000')",
          "    for i in range(8):",
          "        print(f'2026-11-27 12:28:0{i} INFO HTTP Request: GET https://example.test/item/{i}', file=sys.stderr)",
          "    sys.exit(2)",
          "print(val)",
        ].join("\n") + "\n",
        "utf8",
      );
      execFileSync("git", ["add", "check_metric.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "add check_metric"], { cwd: repoDir });

      // 1. Initialize first climb on climb/first, then return to main and init second climb with failing holdout
      execFileSync(
        "python3",
        [
          climbPy, "init", "first",
          "--goal", "lower value on first",
          "--check", "python3 -B check_metric.py dev",
          "--direction", "min",
          "--target", "0",
          "--lock", "check_metric.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      execFileSync("git", ["switch", "-q", "main"], { cwd: repoDir });
      const initSecondOut = execFileSync(
        "python3",
        [
          climbPy, "init", "second",
          "--goal", "lower value on second",
          "--check", "python3 -B check_metric.py dev",
          "--holdout", "python3 -B check_metric.py holdout",
          "--direction", "min",
          "--target", "0",
          "--lock", "check_metric.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      // Graceful holdout init failure: exit 0, warns with stdout-first headline, gives recovery command, seeds notes.md
      assert.match(initSecondOut, /Warning: holdout baseline failed \(check exited 2: INFRA_INVALID: valid=3\/4 invalid=\[case_x\]/);
      assert.match(initSecondOut, /climb\.py holdout second --why baseline/);
      assert.ok(existsSync(join(repoDir, ".hill-climb", "second", "notes.md")), "init should seed starter notes.md");

      // 2. Checked out on climb/second in a 2-climb repo: climb.py status and climb.py try auto-resolve WITHOUT --name!
      const pyStatusOut = execFileSync("python3", [climbPy, "status"], { cwd: repoDir, encoding: "utf8" });
      assert.match(pyStatusOut, /^Climb second on climb\/second:/);
      assert.match(pyStatusOut, /Holdout baseline missing — do not inspect holdout files; run: climb\.py holdout second --why baseline/);

      // Trigger a failing step (val = -1) with stdout INFRA_INVALID + noisy stderr logs
      writeFileSync(join(repoDir, "app.py"), "def value():\n    return -1\n", "utf8");
      const tryOut = execFileSync("python3", [climbPy, "try", "trigger infra error"], { cwd: repoDir, encoding: "utf8" });
      assert.match(tryOut, /step 1 broke/);
      assert.match(tryOut, /check exited 2: INFRA_INVALID: valid=4\/5 invalid=\[case_b\]/);

      // Verify log.jsonl and TS getClimbStatus capture the real stdout INFRA_INVALID headline, not noisy stderr
      const statusNow = getClimbStatus(repoDir);
      assert.equal(statusNow.summary.name, "second");
      assert.equal(statusNow.engineDrift, "current");
      assert.match(statusNow.text, /Holdout baseline missing/);
      assert.match(statusNow.text, /INFRA_INVALID: valid=4\/5 invalid=\[case_b\]/);
      assert.doesNotMatch(statusNow.text, /HTTP Request: GET/);

      // 3. Engine drift detection: locally modifying climb.py triggers engineDrift === "diverged"
      const origEngine = readFileSync(climbPy, "utf8");
      writeFileSync(climbPy, `${origEngine}\n# local drift test\n`, "utf8");
      const drifted = getClimbStatus(repoDir);
      assert.equal(drifted.engineDrift, "diverged");
      assert.match(drifted.textWithNext, /differs from the bundled Hill Climb plugin engine/);
      assert.doesNotMatch(drifted.text, /differs from the bundled Hill Climb plugin engine/, "raw status text stays parity-clean");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.7.0 anti-excuse & holdout-transfer guardrails: review plateau/skeptic gates, overfit warnings, holdout-regression confirms block, and early-release notice", async () => {
    const repoDir = tempDir("hc-v070-repo-");
    const dataDir = tempDir("hc-v070-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");

      writeFileSync(join(repoDir, "app.py"), "def dev_score():\n    return 0.50\ndef holdout_score():\n    return 0.60\n", "utf8");
      writeFileSync(
        join(repoDir, "check_transfer.py"),
        "import sys, app\nprint(app.holdout_score() if len(sys.argv) > 1 and sys.argv[1] == 'holdout' else app.dev_score())\n",
        "utf8",
      );
      execFileSync("git", ["add", "app.py", "check_transfer.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed dev and holdout scores"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "email-cov",
          "--goal", "Reach 0.75 verified email coverage",
          "--check", "python3 -B check_transfer.py dev",
          "--holdout", "python3 -B check_transfer.py holdout",
          "--direction", "max",
          "--target", "0.75",
          "--lock", "check_transfer.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // Step 1 (kept): dev 0.50 -> 0.65, holdout stays flat at 0.60
      writeFileSync(join(repoDir, "app.py"), "def dev_score():\n    return 0.65\ndef holdout_score():\n    return 0.60\n", "utf8");
      execFileSync("python3", [climbPy, "try", "improve dev to 0.65"], { cwd: repoDir, encoding: "utf8" });

      // Step 2 (undone): sinceGain = 1 (nowhere near PLATEAU = 5)
      writeFileSync(join(repoDir, "app.py"), "def dev_score():\n    return 0.64\ndef holdout_score():\n    return 0.60\n", "utf8");
      execFileSync("python3", [climbPy, "try", "small regression"], { cwd: repoDir, encoding: "utf8" });

      // 1. Premature review before PLATEAU is refused!
      const earlyRev = spawnSync("python3", [climbPy, "review", "Physical ceiling reached, requires paid vendor API key"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.notEqual(earlyRev.status, 0);
      assert.match(earlyRev.stderr, /Too early for a blocker review/);

      // 2. Ceiling / vendor excuse with --force but without --skeptic is STILL refused!
      const noSkeptic = spawnSync("python3", [climbPy, "review", "--force", "Physical ceiling reached, requires paid vendor API key"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.notEqual(noSkeptic.status, 0);
      assert.match(noSkeptic.stderr, /without an independent first-principles audit/);

      // 3. Ceiling / vendor excuse with substantive --skeptic succeeds and reminds about human approval below target!
      const withSkeptic = execFileSync(
        "python3",
        [
          climbPy, "review", "--force",
          "Physical ceiling after exhausting local pipeline fixes",
          "--skeptic", "Fresh skeptic subagent audited raw queries, raw uncached API responses, and official docs across 5 missed cases",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(withSkeptic, /Review logged after step 2/);
      assert.match(withSkeptic, /Humans own abandoning --target/);

      // 4. Flat holdout (dev +0.15, holdout +0.00) triggers OVERFIT WARNING in climb.py holdout, climb.py status, and TS getClimbStatus
      const flatHoldout = execFileSync("python3", [climbPy, "holdout", "--why", "final"], { cwd: repoDir, encoding: "utf8" });
      assert.match(flatHoldout, /Holdout 0\.6 -> 0\.6 \(\+0\), visible 0\.5 -> 0\.65 \(\+0\.15\)/);
      assert.match(flatHoldout, /OVERFIT WARNING: visible improved 0\.5 -> 0\.65 \(\+0\.15\) while holdout stayed flat \(zero transfer\) 0\.6 -> 0\.6 \(\+0\)/);

      const statusFlat = getClimbStatus(repoDir);
      assert.equal(statusFlat.summary.holdoutGain, 0);
      assert.match(statusFlat.summary.holdoutWarning ?? "", /OVERFIT WARNING/);
      assert.match(statusFlat.text, /OVERFIT WARNING/);

      // 5. MCP integration: hillclimb_add_evidence warns on flat holdout, blocks on regressed holdout, and hillclimb_release warns when below target
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v070-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.callTool({ name: "hillclimb_projects", arguments: { id: "v070", name: "V070", registerDirectory: repoDir } });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "v070",
            action: { op: "create_goal", key: "CLIMBS", parentGoalKey: null, title: "Tracked climbs", brief: "Tracked repo climbs." },
          },
        });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "v070",
            action: {
              op: "create_outcome",
              key: "EMAIL-COV",
              goalKey: "CLIMBS",
              contract: {
                title: "Verified email coverage reaches target",
                story: "As a rep, I want verified corporate emails on admitted accounts, so that outreach reaches buyers.",
                criteria: [
                  { id: "ac1", given: "dev corpus", when: "evaluated", then: "reaches 0.75" },
                  { id: "ac2", given: "unseen holdout corpus", when: "evaluated after climb", then: "holdout generalizes without regressing" },
                ],
              },
            },
          },
        });
        // Trigger auto-track link between email-cov climb and EMAIL-COV outcome
        await client.callTool({ name: "app_tree", arguments: { projectId: "v070", force: true } });

        // Flat zero-transfer holdout (OVERFIT WARNING) -> hard-refuses confirms on holdout criterion via both tools!
        const flatEv = await client.callTool({
          name: "hillclimb_add_evidence",
          arguments: {
            projectId: "v070",
            key: "EMAIL-COV",
            kind: "confirms",
            criterionIds: ["ac2"],
            text: "Holdout measured 0.60 vs 0.60 baseline",
            source: "climb.py:email-cov",
          },
        });
        assert.equal(flatEv.isError, true, "Zero-transfer OVERFIT WARNING must block confirms on holdout criterion");
        assert.match(String((flatEv.content as Array<{ text?: string }>)[0]?.text ?? ""), /Cannot record confirms evidence for a holdout criterion/);
        const flatAct = await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "v070",
            action: {
              op: "add_evidence",
              key: "EMAIL-COV",
              version: 1,
              kind: "confirms",
              criterionIds: ["ac2"],
              track: "main",
              text: "Holdout measured 0.60 vs 0.60 baseline",
              source: "climb.py:email-cov",
            },
          },
        });
        assert.equal(flatAct.isError, true, "hillclimb_act must enforce the same holdout overfit guard");

        // Claim and release while still unverified & below target -> belowTargetNotice
        await client.callTool({ name: "hillclimb_claim", arguments: { projectId: "v070", key: "EMAIL-COV" } });
        const rel = await client.callTool({ name: "hillclimb_release", arguments: { projectId: "v070", key: "EMAIL-COV" } });
        assert.ok(!rel.isError);
        assert.match(String((rel.structuredContent as { belowTargetNotice?: string }).belowTargetNotice ?? ""), /Humans own abandoning --target/);

        // Regressed holdout (0.60 -> 0.52 while dev improved 0.50 -> 0.68) -> hard-refuses confirms on holdout criterion!
        writeFileSync(join(repoDir, "app.py"), "def dev_score():\n    return 0.68\ndef holdout_score():\n    return 0.52\n", "utf8");
        execFileSync("python3", [climbPy, "try", "overfit dev while regressing holdout"], { cwd: repoDir, encoding: "utf8" });
        const regHoldout = execFileSync("python3", [climbPy, "holdout", "--why", "recheck"], { cwd: repoDir, encoding: "utf8" });
        assert.match(regHoldout, /OVERFIT WARNING:.*holdout regressed 0\.6 -> 0\.52 \(-0\.08\)/);

        const regEv = await client.callTool({
          name: "hillclimb_add_evidence",
          arguments: {
            projectId: "v070",
            key: "EMAIL-COV",
            kind: "confirms",
            criterionIds: ["ac2"],
            text: "Holdout check completed",
            source: "climb.py:email-cov",
          },
        });
        assert.equal(regEv.isError, true, "Regressed holdout must block confirms on holdout criterion");
        const regErrText = (regEv.content as Array<{ text?: string }>)[0]?.text ?? "";
        assert.match(regErrText, /Cannot record confirms evidence for a holdout criterion/);
      } finally {
        await client.close();
      }

      // 6. Verify rules & docs encode the Skeptic Audit, untrusted notes, and human bar-abandonment rules
      const rulesMd = readFileSync(join(PLUGIN_ROOT, "rules", "AGENTS.md"), "utf8");
      const skillMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "SKILL.md"), "utf8");
      const climbingMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "references", "climbing.md"), "utf8");
      assert.match(rulesMd, /Skeptic gate/i);
      assert.match(rulesMd, /Humans own abandoning a bar/i);
      assert.match(skillMd, /Skeptic Audit/i);
      assert.match(skillMd, /OVERFIT WARNING/i);
      assert.match(climbingMd, /Never declare your own ceiling/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.7.1 live-field upgrades: propose_change lint, contract-vs-check drift, de-noised auto-track, behind-base warning, fast-fail guards, near-miss variance, and UI engine upgrade", async () => {
    const repoDir = tempDir("hc-v071-repo-");
    const dataDir = tempDir("hc-v071-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      const markerPath = join(dataDir, "check-ran-marker");

      writeFileSync(join(repoDir, "app.py"), "def score():\n    return 0.50\ndef guard_ok():\n    return True\n", "utf8");
      writeFileSync(
        join(repoDir, "check_v071.py"),
        `import pathlib, app\npathlib.Path(${JSON.stringify(markerPath)}).write_text("ran")\nprint(app.score())\n`,
        "utf8",
      );
      writeFileSync(join(repoDir, "guard_v071.py"), "import sys, app\nsys.exit(0 if app.guard_ok() else 1)\n", "utf8");
      execFileSync("git", ["add", "app.py", "check_v071.py", "guard_v071.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed v071 check and guard"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "cov-climb",
          "--goal", "Reach 0.80 coverage",
          "--check", "python3 -B check_v071.py",
          "--guard", "python3 -B guard_v071.py",
          "--direction", "max",
          "--target", "0.80",
          "--min-gain", "0.020",
          "--lock", "check_v071.py",
          "--lock", "guard_v071.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // 1. Fast-fail --guards-first: broken guard undoes BEFORE running check!
      rmSync(markerPath, { force: true });
      writeFileSync(join(repoDir, "app.py"), "def score():\n    return 0.90\ndef guard_ok():\n    return False\n", "utf8");
      const preFail = execFileSync("python3", [climbPy, "try", "--guards-first", "broken guard edit"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(preFail, /pre-check guard failed/);
      assert.ok(!existsSync(markerPath), "slow check must not execute when pre-check guard fails");

      // 2. Near-miss variance signal: 0.505 > 0.50 but +0.005 < min_gain 0.020
      writeFileSync(join(repoDir, "app.py"), "def score():\n    return 0.505\ndef guard_ok():\n    return True\n", "utf8");
      const nearMiss = execFileSync("python3", [climbPy, "try", "tiny improvement"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(nearMiss, /below min_gain \(\+0\.005 < 0\.02/);

      // 3. Advance main by 1 commit so climb/cov-climb is 1 commit behind main -> behindBase warning!
      execFileSync("git", ["switch", "-q", "main"], { cwd: repoDir });
      writeFileSync(join(repoDir, "README.txt"), "main moved ahead\n", "utf8");
      execFileSync("git", ["add", "README.txt"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "advance main"], { cwd: repoDir });
      execFileSync("git", ["switch", "-q", "climb/cov-climb"], { cwd: repoDir });

      const pySt = execFileSync("python3", [climbPy, "status"], { cwd: repoDir, encoding: "utf8" });
      assert.match(pySt, /Branch warning: climb\/cov-climb is 1 commit behind main/);
      const tsSt = getClimbStatus(repoDir);
      assert.equal(tsSt.behindBase, 1);
      assert.match(tsSt.textWithNext, /Branch warning: climb\/cov-climb is 1 commit behind main/);

      // Drift local engine to verify UI + outcome drift detection + one-click upgrade
      const origClimb = readFileSync(climbPy, "utf8");
      writeFileSync(climbPy, `${origClimb}\n# outdated local fork\n`, "utf8");

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v071-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.callTool({ name: "hillclimb_projects", arguments: { id: "v071", name: "V071", registerDirectory: repoDir } });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "v071",
            action: { op: "create_goal", key: "CLIMBS", parentGoalKey: null, title: "Tracked climbs", brief: "Tracked repo climbs." },
          },
        });
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "v071",
            action: {
              op: "create_outcome",
              key: "COV-CLIMB",
              goalKey: "CLIMBS",
              contract: {
                title: "Coverage reaches target",
                story: "As a maintainer, I want coverage to reach 80%, so that regressions are caught.",
                criteria: [{ id: "ac1", given: "dev suite", when: "evaluated", then: "coverage reaches 0.80" }],
              },
            },
          },
        });

        // Initial sync links cov-climb -> COV-CLIMB and writes 1 baseline/update note
        await client.callTool({ name: "app_tree", arguments: { projectId: "v071", force: true } });
        const out1 = (await client.callTool({ name: "hillclimb_outcome", arguments: { projectId: "v071", key: "COV-CLIMB" } })).structuredContent as {
          evidence: { total: number };
          linkedClimb?: { engineDrift?: string; behindBase?: number; contractCheckDrift?: string };
        };
        const evCountBefore = out1.evidence.total;
        assert.equal(out1.linkedClimb?.engineDrift, "diverged");
        assert.equal(out1.linkedClimb?.behindBase, 1);

        // 4. Another flat undone step must NOT add a duplicate note to evidence ledger!
        writeFileSync(join(repoDir, "app.py"), "def score():\n    return 0.49\ndef guard_ok():\n    return True\n", "utf8");
        execFileSync("python3", [climbPy, "try", "flat regression"], { cwd: repoDir, encoding: "utf8" });
        await client.callTool({ name: "app_tree", arguments: { projectId: "v071", force: true } });
        const out2 = (await client.callTool({ name: "hillclimb_outcome", arguments: { projectId: "v071", key: "COV-CLIMB" } })).structuredContent as {
          evidence: { total: number };
        };
        assert.equal(out2.evidence.total, evCountBefore, "undone flat step should not spam redundant note evidence");

        // Kept step MUST add a note!
        writeFileSync(join(repoDir, "app.py"), "def score():\n    return 0.65\ndef guard_ok():\n    return True\n", "utf8");
        execFileSync("python3", [climbPy, "try", "real gain to 0.65"], { cwd: repoDir, encoding: "utf8" });
        await client.callTool({ name: "app_tree", arguments: { projectId: "v071", force: true } });
        const out3 = (await client.callTool({ name: "hillclimb_outcome", arguments: { projectId: "v071", key: "COV-CLIMB" } })).structuredContent as {
          evidence: { total: number };
        };
        assert.equal(out3.evidence.total, evCountBefore + 1, "kept win must record progress note");

        // 5. propose_change runs 22-rule lintOutcome (catches O2 missing ", so that ...")
        const badProp = (await client.callTool({
          name: "hillclimb_propose_change",
          arguments: {
            projectId: "v071",
            key: "COV-CLIMB",
            contract: {
              title: "Coverage reaches target with fallback",
              story: "As a maintainer, I want coverage to reach 80% with fallback.",
              criteria: [{ id: "ac1", given: "dev suite", when: "evaluated", then: "coverage reaches 0.80" }],
            },
          },
        })).structuredContent as { proposed?: string; lint?: { passed: boolean; errorCount: number; findings: Array<{ checkCode: string }> } };
        assert.equal(badProp.lint?.passed, false);
        assert.equal(badProp.lint?.errorCount, 1);
        assert.equal(badProp.lint?.findings[0]?.checkCode, "O2");

        // Approve v2 -> hillclimb_outcome surfaces contractCheckDrift (reminding about relock)!
        await client.callTool({
          name: "app_act",
          arguments: { projectId: "v071", action: { op: "approve_change", id: badProp.proposed! }, confirmed: true },
        });
        const outV2 = (await client.callTool({ name: "hillclimb_outcome", arguments: { projectId: "v071", key: "COV-CLIMB" } })).structuredContent as {
          version: number;
          linkedClimb?: { contractCheckDrift?: string };
        };
        assert.equal(outV2.version, 2);
        assert.match(outV2.linkedClimb?.contractCheckDrift ?? "", /updated to v2.*climb\.py relock/);

        // 6. UI one-click engine upgrade via app_repo_climbs(upgradeEngine: true) restores engineDrift === "current"
        const beforeUp = (await client.callTool({ name: "app_repo_climbs", arguments: { projectId: "v071", force: true } })).structuredContent as {
          engineDrift?: string;
        };
        assert.equal(beforeUp.engineDrift, "diverged");
        const afterUp = (await client.callTool({
          name: "app_repo_climbs",
          arguments: { projectId: "v071", force: true, upgradeEngine: true },
        })).structuredContent as { engineDrift?: string };
        assert.equal(afterUp.engineDrift, "current");
      } finally {
        await client.close();
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.8.0 plateau-breaker engine & MCP diagnostics: --probe fast slice, ZERO-CASE-CHANGE & CANCEL-OUT diffs, bundled-diff warning, THRASH vs STALL, stale notes.md, and compaction-proof card", async () => {
    const repoDir = tempDir("hc-v080-repo-");
    const dataDir = tempDir("hc-v080-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      const markerPath = join(dataDir, "full-check-ran");

      writeFileSync(
        join(repoDir, "solver.py"),
        "CASE_A = 0.50\nCASE_B = 0.80\nPROBE_OK = True\n",
        "utf8",
      );
      writeFileSync(
        join(repoDir, "probe_slice.py"),
        "import sys, solver\nsys.exit(0 if solver.PROBE_OK else 1)\n",
        "utf8",
      );
      writeFileSync(
        join(repoDir, "check_cases.py"),
        [
          "import pathlib, solver",
          `pathlib.Path(${JSON.stringify(markerPath)}).write_text("ran")`,
          'print(f"SUMMARY alpha={solver.CASE_A:.3f} beta={solver.CASE_B:.3f}")',
          'print(f"{(solver.CASE_A + solver.CASE_B) / 2:.4f}")',
        ].join("\n") + "\n",
        "utf8",
      );
      execFileSync("git", ["add", "solver.py", "probe_slice.py", "check_cases.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed v080 multi-case check and probe"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "plateau-demo",
          "--goal", "Reach 0.85 multi-case mean",
          "--check", "python3 -B check_cases.py",
          "--probe", "python3 -B probe_slice.py",
          "--direction", "max",
          "--target", "0.85",
          "--min-gain", "0.010",
          "--lock", "check_cases.py",
          "--lock", "probe_slice.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // 1. Structured starter notes.md + Probe recorded in card.json / getClimbCard
      const notesPath = join(repoDir, ".hill-climb", "plateau-demo", "notes.md");
      const starterNotes = readFileSync(notesPath, "utf8");
      assert.match(starterNotes, /Remaining Misses \(Pareto\)/);
      assert.match(starterNotes, /Dead Ends \(Do Not Retry Unchanged\)/);
      const initCard = getClimbCard(repoDir, "plateau-demo");
      assert.equal(initCard.data.probe, "python3 -B probe_slice.py");
      assert.match(initCard.text, /Probe\s+python3 -B probe_slice\.py/);

      // 2. Fast inner-inner --probe fails BEFORE full check runs!
      rmSync(markerPath, { force: true });
      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.90\nCASE_B = 0.90\nPROBE_OK = False\n", "utf8");
      const probeFail = execFileSync("python3", [climbPy, "try", "parser domain proof attempt 1"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(probeFail, /pre-check probe failed/);
      assert.ok(!existsSync(markerPath), "full check must not run when fast --probe fails");

      // 3. ZERO-CASE-CHANGE + BUNDLED DIFF WARNING (>150 changed lines during stall)
      const filler = Array.from({ length: 165 }, (_, i) => `# comment line ${i}`).join("\n");
      writeFileSync(join(repoDir, "solver.py"), `CASE_A = 0.50\nCASE_B = 0.80\nPROBE_OK = True\n${filler}\n`, "utf8");
      const zeroChange = execFileSync("python3", [climbPy, "try", "parser domain proof calibration threshold"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(zeroChange, /ZERO-CASE-CHANGE/);
      assert.match(zeroChange, /BUNDLED DIFF WARNING/);

      // 4. CANCEL-OUT / TRADE-OFF + THRASH DETECTED (3rd consecutive repetitive undone step) + Notes warning!
      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.70\nCASE_B = 0.60\nPROBE_OK = True\n", "utf8");
      const cancelOut = execFileSync("python3", [climbPy, "try", "parser domain proof fallback tuning"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(cancelOut, /CANCEL-OUT \/ TRADE-OFF/);
      assert.match(cancelOut, /alpha 0\.5 -> 0\.7 \(\+0\.2\)/);
      assert.match(cancelOut, /beta 0\.8 -> 0\.6 \(-0\.2\)/);
      assert.match(cancelOut, /THRASH DETECTED/);
      assert.match(cancelOut, /Notes warning: notes\.md has not been updated in 3 step\(s\)/);

      // Verify status, TS summary, card, and MCP outcome all mirror thrashWarning & notesWarning
      const pyStatus = execFileSync("python3", [climbPy, "status"], { cwd: repoDir, encoding: "utf8" });
      assert.match(pyStatus, /THRASH DETECTED/);
      assert.match(pyStatus, /Notes warning/);

      const tsStatus = getClimbStatus(repoDir, "plateau-demo");
      assert.match(tsStatus.summary.thrashWarning ?? "", /THRASH DETECTED/);
      assert.equal(tsStatus.summary.stallWarning, null, "thrash supersedes generic stall");
      assert.equal(tsStatus.summary.notesStaleSteps, 3);
      assert.match(tsStatus.summary.notesWarning ?? "", /Notes warning/);
      assert.match(tsStatus.text, /THRASH DETECTED/);

      const cardAfterStall = getClimbCard(repoDir, "plateau-demo");
      assert.match(cardAfterStall.data.thrashWarning ?? "", /THRASH DETECTED/);
      assert.match(cardAfterStall.data.notesWarning ?? "", /Notes warning/);
      assert.match(cardAfterStall.text, /THRASH DETECTED/);

      // Verify hillclimb_outcome surfaces thrashWarning & notesWarning on linkedClimb
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v080-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.callTool({ name: "hillclimb_projects", arguments: { id: "v080", name: "V080", registerDirectory: repoDir } });
        await client.callTool({ name: "app_tree", arguments: { projectId: "v080", force: true } });
        const out = (await client.callTool({
          name: "hillclimb_outcome",
          arguments: { projectId: "v080", key: "PLATEAU-DEMO" },
        })).structuredContent as { linkedClimb?: { thrashWarning?: string; notesWarning?: string } };
        assert.match(out.linkedClimb?.thrashWarning ?? "", /THRASH DETECTED/);
        assert.match(out.linkedClimb?.notesWarning ?? "", /Notes warning/);
      } finally {
        await client.close();
      }

      // 5. Updating notes.md clears notesWarning; 3 orthogonal undone steps emit STALL (not THRASH)
      writeFileSync(
        notesPath,
        "# plateau-demo notes\n\n## Remaining Misses (Pareto)\n| Bucket | Count |\n| --- | --- |\n| alpha | 1 |\n\n## Dead Ends\n- parser domain proof\n",
        "utf8",
      );
      // Force one kept step so bestStep resets, then try 3 orthogonal undone edits
      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.65\nCASE_B = 0.80\nPROBE_OK = True\n", "utf8");
      const kept = execFileSync("python3", [climbPy, "try", "unlock alpha registry lookup"], { cwd: repoDir, encoding: "utf8" });
      assert.match(kept, /kept/);
      // Refresh notes mtime AFTER kept step
      writeFileSync(
        notesPath,
        "# plateau-demo notes\n\n## Remaining Misses (Pareto)\n- alpha: 0.65, beta: 0.80\n## Dead Ends\n- parser domain proof\n",
        "utf8",
      );

      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.65\nCASE_B = 0.79\nPROBE_OK = True\n", "utf8");
      execFileSync("python3", [climbPy, "try", "vectorize matrix transpose kernel"], { cwd: repoDir, encoding: "utf8" });
      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.64\nCASE_B = 0.80\nPROBE_OK = True\n", "utf8");
      execFileSync("python3", [climbPy, "try", "compress telemetry sqlite wal"], { cwd: repoDir, encoding: "utf8" });
      writeFileSync(join(repoDir, "solver.py"), "CASE_A = 0.65\nCASE_B = 0.78\nPROBE_OK = True\n", "utf8");
      const stallOut = execFileSync("python3", [climbPy, "try", "prefetch graphql schema fragments"], { cwd: repoDir, encoding: "utf8" });
      assert.match(stallOut, /STALL: 3 steps without gain/);
      assert.doesNotMatch(stallOut, /THRASH DETECTED/);

      // 6. Verify plugin rules & skill docs encode v0.8.0 plateau-breaker discipline
      const agentsMd = readFileSync(join(PLUGIN_ROOT, "rules", "AGENTS.md"), "utf8");
      const skillMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "SKILL.md"), "utf8");
      const climbingMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "references", "climbing.md"), "utf8");
      assert.match(agentsMd, /--probe/);
      assert.match(agentsMd, /THRASH DETECTED/);
      assert.match(skillMd, /Parallel Orthogonal Tournament/);
      assert.match(climbingMd, /Breaking through plateaus/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.9.0 generalized win-audit & generalization gates: --holdout-every checkpoints, HOLDOUT CHECKPOINT DUE, relock Anti-Goodhart ledger, check-noise, and climb.py audit case-ID leak scanner", async () => {
    const repoDir = tempDir("hc-v090-repo-");
    const dataDir = tempDir("hc-v090-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      const noiseCounter = join(dataDir, "noise-counter.txt");

      writeFileSync(
        join(repoDir, "engine.py"),
        'DEV_A = 0.50\nDEV_B = 0.50\nHOLDOUT = 0.50\nSPECIAL = []\nPREEXISTING = "catalog_feature"\n',
        "utf8",
      );
      writeFileSync(
        join(repoDir, "check_dev.py"),
        [
          "import pathlib, engine",
          `cp = pathlib.Path(${JSON.stringify(noiseCounter)})`,
          "jitter = 0.0",
          "if cp.exists():",
          "    n = int(cp.read_text().strip() or '0')",
          "    cp.write_text(str(n + 1))",
          "    jitter = [0.0, 0.04, -0.02][n % 3]",
          "a = engine.DEV_A + jitter",
          'print(f"CASES widget_case_a={a:.3f} widget_case_b={engine.DEV_B:.3f} catalog_feature=0.900")',
          'print("  pillar_signal            0.8000  (bar >= 0.55)  [PASS]")',
          'print(f"{(a + engine.DEV_B) / 2:.4f}")',
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(
        join(repoDir, "check_holdout.py"),
        "import engine\nprint(f'{engine.HOLDOUT:.4f}')\n",
        "utf8",
      );
      execFileSync("git", ["add", "engine.py", "check_dev.py", "check_holdout.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed v090 dev and holdout checks"], { cwd: repoDir });

      // 1. --holdout-every 2 auto-runs blind holdout checkpoint after 2 kept wins and catches mid-climb OVERFIT!
      execFileSync(
        "python3",
        [
          climbPy, "init", "win-audit",
          "--goal", "Reach 0.90 without overfitting",
          "--check", "python3 -B check_dev.py",
          "--holdout", "python3 -B check_holdout.py",
          "--holdout-every", "2",
          "--direction", "max",
          "--target", "0.90",
          "--min-gain", "0.010",
          "--lock", "check_dev.py",
          "--lock", "check_holdout.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.equal(getClimbCard(repoDir, "win-audit").data.holdoutEvery, 2);

      // Clean deterministic check-noise
      const detNoise = execFileSync("python3", [climbPy, "check-noise", "--runs", "3"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(detNoise, /DETERMINISTIC: 0 spread/);

      // Enable artificial nondeterminism -> check-noise catches spread + jittering sub-metric!
      writeFileSync(noiseCounter, "0", "utf8");
      const noisyOut = execFileSync("python3", [climbPy, "check-noise", "--runs", "3"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(noisyOut, /NOISE WARNING/);
      assert.match(noisyOut, /Jittering sub-metrics: widget_case_a/);
      rmSync(noiseCounter, { force: true });

      // Step 1 (kept, dev=0.55, holdout still 0.50 -> 1 kept since holdout, no checkpoint yet)
      writeFileSync(join(repoDir, "engine.py"), "DEV_A = 0.60\nDEV_B = 0.50\nHOLDOUT = 0.50\nSPECIAL = []\n", "utf8");
      const s1 = execFileSync("python3", [climbPy, "try", "improve dev case a"], { cwd: repoDir, encoding: "utf8" });
      assert.match(s1, /kept/);
      assert.doesNotMatch(s1, /Holdout checkpoint:/);

      // Step 2 (kept, dev=0.60, holdout still 0.50 -> auto-checkpoint fires + OVERFIT WARNING!)
      writeFileSync(join(repoDir, "engine.py"), "DEV_A = 0.70\nDEV_B = 0.50\nHOLDOUT = 0.50\nSPECIAL = []\n", "utf8");
      const s2 = execFileSync("python3", [climbPy, "try", "overfit dev only"], { cwd: repoDir, encoding: "utf8" });
      assert.match(s2, /Holdout checkpoint: 0\.5 -> 0\.5 \(\+0\)/);
      assert.match(s2, /OVERFIT WARNING/);

      // 2. Relock records diff ledger + prints Anti-Goodhart checklist
      const checkContent = readFileSync(join(repoDir, "check_dev.py"), "utf8");
      writeFileSync(join(repoDir, "check_dev.py"), `${checkContent}# enforced qualifier\n`, "utf8");
      const relockOut = execFileSync("python3", [climbPy, "relock", "--why", "enforce v2 qualifier"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(relockOut, /Relock Anti-Goodhart Checklist:/);
      assert.match(relockOut, /1 locked file\(s\)/);
      assert.equal(getClimbStatus(repoDir, "win-audit").summary.relockCount, 1);

      // 3. Auto-extracted case-ID leak scan: hardcoding "widget_case_a" in engine.py is caught by `climb.py audit`,
      // while [PASS] summary pillar names ("pillar_signal") and pre-existing codebase terms ("catalog_feature") are NOT false positives!
      writeFileSync(
        join(repoDir, "engine.py"),
        'DEV_A = 0.80\nDEV_B = 0.60\nHOLDOUT = 0.70\nSPECIAL = ["widget_case_a", "pillar_signal", "catalog_feature"]\n',
        "utf8",
      );
      const s3 = execFileSync("python3", [climbPy, "try", "special case widget"], { cwd: repoDir, encoding: "utf8" });
      assert.match(s3, /kept/);

      const auditJson = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as {
        case_id_leaks: Array<{ file: string; identifier: string }>;
        relocks: Array<{ files: string[]; why: string }>;
        findings: string[];
      };
      assert.equal(auditJson.case_id_leaks.length, 1);
      assert.equal(auditJson.case_id_leaks[0]?.file, "engine.py");
      assert.equal(auditJson.case_id_leaks[0]?.identifier, "widget_case_a");
      assert.equal(auditJson.relocks.length, 1);
      assert.deepEqual(auditJson.relocks[0]?.files, ["check_dev.py"]);

      // Verify exact-window transfer_ratio when first holdout ran mid-climb (not at Step 0)
      execFileSync("python3", [climbPy, "holdout", "--why", "mid-check"], { cwd: repoDir, encoding: "utf8" });
      const logPathWin = join(repoDir, ".hill-climb", "win-audit", "log.jsonl");
      const rawLogWin = readFileSync(logPathWin, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      // Remove the initial Step-0 baseline holdout so the remaining window is [visible 0.60->0.70 (+0.10), holdout 0.50->0.70 (+0.20) => ratio 2.0]
      let droppedFirstH = false;
      const midOnly = rawLogWin.filter((r) => {
        if (!droppedFirstH && r.kind === "holdout") {
          droppedFirstH = true;
          return false;
        }
        return true;
      });
      writeFileSync(logPathWin, `${midOnly.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      const midWindowAudit = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as { transfer_ratio: number | null };
      assert.equal(midWindowAudit.transfer_ratio, 2.0);

      // --strict must fail non-zero when case-ID leak exists!
      let strictFailed = false;
      try {
        execFileSync("python3", [climbPy, "audit", "--strict"], { cwd: repoDir, encoding: "utf8" });
      } catch {
        strictFailed = true;
      }
      assert.ok(strictFailed, "climb.py audit --strict must fail on case-ID leak");

      // 4. Standard climb without --holdout-every emits HOLDOUT CHECKPOINT DUE after 3 kept wins across CLI, TS, and MCP!
      execFileSync("git", ["switch", "-q", "main"], { cwd: repoDir });
      execFileSync(
        "python3",
        [
          climbPy, "init", "manual-cp",
          "--goal", "Reach 0.90",
          "--check", "python3 -B check_dev.py",
          "--holdout", "python3 -B check_holdout.py",
          "--direction", "max",
          "--target", "0.90",
          "--min-gain", "0.010",
          "--lock", "check_dev.py",
          "--lock", "check_holdout.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      for (const [stepIdx, val] of [[1, 0.56], [2, 0.62], [3, 0.68]] as const) {
        writeFileSync(join(repoDir, "engine.py"), `DEV_A = ${val}\nDEV_B = ${val}\nHOLDOUT = ${val}\nSPECIAL = []\n`, "utf8");
        const out = execFileSync("python3", [climbPy, "try", `general improvement ${stepIdx}`], {
          cwd: repoDir,
          encoding: "utf8",
        });
        if (stepIdx === 3) assert.match(out, /HOLDOUT CHECKPOINT DUE: 3 kept step\(s\)/);
      }
      const tsManual = getClimbStatus(repoDir, "manual-cp");
      assert.equal(tsManual.summary.keptSinceHoldout, 3);
      assert.match(tsManual.summary.holdoutCheckpointWarning ?? "", /HOLDOUT CHECKPOINT DUE/);
      assert.match(getClimbCard(repoDir, "manual-cp").text, /HOLDOUT CHECKPOINT DUE/);

      // Clean audit on manual-cp has 0 case-ID leaks!
      const cleanAudit = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "manual-cp", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as { case_id_leaks: unknown[]; kept_since_holdout: number };
      assert.equal(cleanAudit.case_id_leaks.length, 0);
      assert.equal(cleanAudit.kept_since_holdout, 3);

      // Verify MCP hillclimb_outcome surfaces holdoutCheckpointWarning
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v090-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.callTool({ name: "hillclimb_projects", arguments: { id: "v090", name: "V090", registerDirectory: repoDir } });
        await client.callTool({ name: "app_tree", arguments: { projectId: "v090", force: true } });
        const out = (await client.callTool({
          name: "hillclimb_outcome",
          arguments: { projectId: "v090", key: "MANUAL-CP" },
        })).structuredContent as { linkedClimb?: { holdoutCheckpointWarning?: string; relockCount?: number } };
        assert.match(out.linkedClimb?.holdoutCheckpointWarning ?? "", /HOLDOUT CHECKPOINT DUE/);
      } finally {
        await client.close();
      }

      // 5. Verify generalized rules & docs
      const agentsMd = readFileSync(join(PLUGIN_ROOT, "rules", "AGENTS.md"), "utf8");
      const skillMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "SKILL.md"), "utf8");
      const checksMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "references", "checks.md"), "utf8");
      const climbingMd = readFileSync(join(PLUGIN_ROOT, "skills", "hill-climb", "references", "climbing.md"), "utf8");
      assert.match(agentsMd, /Adversarial Win Audit/);
      assert.match(agentsMd, /check-noise/);
      assert.match(skillMd, /"\$CLIMB" audit/);
      assert.match(checksMd, /Anti-Goodhart/);
      assert.match(climbingMd, /Auditing wins/i);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.10.0 Climbs Live Cockpit: running.json heartbeat, parseBestBreakdown, rich scanProjectClimbs & app_repo_climbs payloads, and bundled UI", async () => {
    const repoDir = tempDir("hc-v010-repo-");
    const dataDir = tempDir("hc-v010-data-");
    try {
      // 1. Format-agnostic parseBestBreakdown handles inline key=val(n/m), tabular [PASS]/[FAIL], and redacts secrets
      const rawBest = [
        "SUMMARY composite=0.7800 | pass=18/20 | token=ghp_supersecret1234567890",
        "  recall_rate              0.8500  (bar >= 0.70)  [PASS]",
        "  precision_rate           0.6200  (bar >= 0.75)  [FAIL]",
        "METRICS latency_score=0.910(19/20) edge_cases=0.700(7/10)",
        "0.7800",
      ].join("\n");
      const parsed = parseBestBreakdown(rawBest);
      assert.ok(parsed, "parseBestBreakdown must return breakdown");
      assert.match(parsed.summaryLine ?? "", /composite=0\.7800/);
      assert.doesNotMatch(parsed.summaryLine ?? "", /ghp_supersecret/, "must redact secrets in breakdown summary");
      const recall = parsed.metrics.find((m) => m.key === "recall_rate");
      const precision = parsed.metrics.find((m) => m.key === "precision_rate");
      const latency = parsed.metrics.find((m) => m.key === "latency_score");
      assert.equal(recall?.status, "pass");
      assert.equal(recall?.target, "bar >= 0.70");
      assert.equal(precision?.status, "fail");
      assert.equal(latency?.raw, "0.910(19/20)");

      // 2. Real git repo with climb: probe, holdout-every, cancel-out discard, relock, review with skeptic, running.json heartbeat
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      writeFileSync(join(repoDir, "solver.py"), "A = 0.50\nB = 0.50\nH = 0.50\n", "utf8");
      writeFileSync(
        join(repoDir, "check_dev.py"),
        [
          "import solver",
          'sa = "PASS" if solver.A >= 0.70 else "FAIL"',
          'sb = "PASS" if solver.B >= 0.70 else "FAIL"',
          'print(f"SUMMARY mean={(solver.A + solver.B)/2:.4f} | buckets=2")',
          'print(f"  bucket_alpha             {solver.A:.4f}  (bar >= 0.70)  [{sa}]")',
          'print(f"  bucket_beta              {solver.B:.4f}  (bar >= 0.70)  [{sb}]")',
          'print(f"{(solver.A + solver.B) / 2:.4f}")',
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(repoDir, "check_holdout.py"), "import solver\nprint(f'{solver.H:.4f}')\n", "utf8");
      writeFileSync(join(repoDir, "probe.py"), "print('probe ok')\n", "utf8");
      execFileSync("git", ["add", "solver.py", "check_dev.py", "check_holdout.py", "probe.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed cockpit repo"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "cockpit-demo",
          "--goal", "Raise composite quality to 0.85",
          "--check", "python3 -B check_dev.py",
          "--probe", "python3 -B probe.py",
          "--holdout", "python3 -B check_holdout.py",
          "--holdout-every", "2",
          "--direction", "max",
          "--target", "0.85",
          "--min-gain", "0.01",
          "--lock", "check_dev.py",
          "--lock", "check_holdout.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // Step 1: kept win
      writeFileSync(join(repoDir, "solver.py"), "A = 0.72\nB = 0.54\nH = 0.62\n", "utf8");
      execFileSync("python3", [climbPy, "try", "improve alpha matcher"], { cwd: repoDir, encoding: "utf8" });

      // Step 2: discarded cancel-out (A up, B down, same mean)
      writeFileSync(join(repoDir, "solver.py"), "A = 0.78\nB = 0.48\nH = 0.62\n", "utf8");
      execFileSync("python3", [climbPy, "try", "aggressive alpha weight"], { cwd: repoDir, encoding: "utf8" });

      // Relock + skeptic-audited review
      writeFileSync(join(repoDir, "check_dev.py"), readFileSync(join(repoDir, "check_dev.py"), "utf8") + "# tightened\n", "utf8");
      execFileSync("python3", [climbPy, "relock", "--why", "tighten precision guard"], { cwd: repoDir, encoding: "utf8" });
      execFileSync(
        "python3",
        [climbPy, "review", "beta misses need fallback parser", "--force", "--skeptic", "Inspected 3 raw beta misses: parser drops trailing tokens"],
        { cwd: repoDir, encoding: "utf8" },
      );

      // Step 3: second kept win triggers automatic holdout checkpoint
      writeFileSync(join(repoDir, "solver.py"), "A = 0.76\nB = 0.72\nH = 0.74\n", "utf8");
      execFileSync("python3", [climbPy, "try", "fix trailing token parser"], { cwd: repoDir, encoding: "utf8" });

      // Confirm climb.py cleaned up running.json upon exit
      const runningPath = join(repoDir, ".hill-climb", "cockpit-demo", "running.json");
      assert.equal(existsSync(runningPath), false, "climb.py must remove running.json on completion");

      // Dead PID in running.json must be ignored
      writeFileSync(
        runningPath,
        JSON.stringify({ kind: "try", phase: "check", step: 4, idea: "stale crash", started_at: Date.now() / 1000 - 12, pid: 999999 }),
        "utf8",
      );
      clearScanCache();
      let scan = scanProjectClimbs(repoDir, { rowLimit: 40, includeNotes: true });
      assert.equal(scan.climbs.length, 1);
      assert.equal(scan.climbs[0]?.running, null, "dead PID heartbeat must be ignored");

      // Live PID (process.pid) in running.json must surface running state + isLive=true
      writeFileSync(
        runningPath,
        JSON.stringify({ kind: "try", phase: "probe", step: 4, idea: "test fast slice candidate", started_at: Date.now() / 1000 - 5, pid: process.pid }),
        "utf8",
      );
      clearScanCache();
      scan = scanProjectClimbs(repoDir, { rowLimit: 40, includeNotes: true });
      const c = scan.climbs[0]!;
      assert.equal(c.isLive, true);
      assert.equal(c.running?.phase, "probe");
      assert.equal(c.running?.step, 4);
      assert.equal(c.running?.idea, "test fast slice candidate");
      assert.equal(c.probe, "python3 -B probe.py");
      assert.equal(c.holdoutEvery, 2);
      assert.equal(c.relockCount, 1);
      assert.equal(c.hasBestOutput, true);
      assert.equal(c.hasLastOutput, true);
      assert.ok(typeof c.transferRatio === "number" && c.transferRatio > 0.8, `expected positive transferRatio, got ${c.transferRatio}`);
      assert.ok((c.breakdown?.metrics.length ?? 0) >= 2, "breakdown must expose parsed best.txt metrics");
      assert.ok(c.rows.some((r) => r.kind === "review" && r.skeptic?.includes("trailing tokens")), "review row must expose skeptic evidence");
      assert.ok(c.rows.some((r) => r.kind === "relock" && r.files?.includes("check_dev.py")), "relock row must expose changed locked files");
      assert.ok(c.rows.some((r) => r.kind === "step" && typeof r.seconds === "number" && typeof r.diffLines === "number"), "step rows must expose duration and diffLines");

      // 3. End-to-end MCP app_repo_climbs returns the full cockpit payload
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs")],
        env: { ...process.env, HILLCLIMB_DATA_DIR: dataDir },
      });
      const client = new Client({ name: "v010-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.callTool({ name: "hillclimb_projects", arguments: { id: "v010", name: "V010", registerDirectory: repoDir } });
        const uiRes = (await client.callTool({
          name: "app_repo_climbs",
          arguments: { projectId: "v010" },
        })).structuredContent as { climbs: Array<{ running?: { phase: string } | null; breakdown?: { metrics: unknown[] } | null; transferRatio?: number | null }> };
        assert.equal(uiRes.climbs[0]?.running?.phase, "probe");
        assert.ok((uiRes.climbs[0]?.breakdown?.metrics.length ?? 0) >= 2);
        assert.ok((uiRes.climbs[0]?.transferRatio ?? 0) > 0.8);
      } finally {
        await client.close();
      }

      // 4. Built UI bundle includes the Climbs Live Cockpit surfaces
      const appHtml = readFileSync(join(PLUGIN_ROOT, "dist", "app.html"), "utf8");
      assert.match(appHtml, /Latest score breakdown/);
      assert.match(appHtml, /Skeptic-audited/);
      assert.match(appHtml, /Check lock/);
      assert.match(appHtml, /Running blind holdout check/);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.10.2 generalization & hygiene guardrails: LOW TRANSFER WARNING, always-on mega-bundled diff warning, slow-check probe tip, and mid-climb budget --probe / --holdout-every", () => {
    const repoDir = tempDir("hc-v0102-repo-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");

      writeFileSync(join(repoDir, "model.py"), "DEV = 0.50\nHOLDOUT = 0.50\n", "utf8");
      writeFileSync(join(repoDir, "check_dev.py"), "import model\nprint(f'{model.DEV:.4f}')\n", "utf8");
      writeFileSync(join(repoDir, "check_holdout.py"), "import model\nprint(f'{model.HOLDOUT:.4f}')\n", "utf8");
      writeFileSync(join(repoDir, "fast_probe.py"), "print('ok')\n", "utf8");
      execFileSync("git", ["add", "model.py", "check_dev.py", "check_holdout.py", "fast_probe.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed v0102 climb"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "transfer-guard",
          "--goal", "Reach 0.90 with strong holdout transfer",
          "--check", "python3 -B check_dev.py",
          "--holdout", "python3 -B check_holdout.py",
          "--direction", "max",
          "--target", "0.90",
          "--min-gain", "0.01",
          "--lock", "check_dev.py",
          "--lock", "check_holdout.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // 1. Always-on mega-bundled diff warning on a KEPT step (>=250 changed lines, not in a stall!)
      const filler = Array.from({ length: 260 }, (_, i) => `RULE_${i} = ${i}`).join("\n");
      writeFileSync(join(repoDir, "model.py"), `DEV = 0.70\nHOLDOUT = 0.53\n${filler}\n`, "utf8");
      const tryOut = execFileSync("python3", [climbPy, "try", "mega-bundled narrow heuristic pack"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(tryOut, /kept/);
      assert.match(tryOut, /BUNDLED DIFF WARNING: kept step touched \d+ lines/);

      // 2. Low-transfer warning (<30% transfer on material visible gain: +0.03 holdout vs +0.20 visible => 15%)
      const holdoutOut = execFileSync("python3", [climbPy, "holdout", "--why", "mid-check"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(holdoutOut, /LOW TRANSFER WARNING: only 15% of visible gain/);

      // 3. Inject slow check runtimes (>=120s average across baseline + step 1) to verify Probe tip across CLI, audit, TS status/card/scan
      const logPath = join(repoDir, ".hill-climb", "transfer-guard", "log.jsonl");
      const patchedLog = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.kind === "baseline" || row.kind === "step") row.seconds = 180;
          return JSON.stringify(row);
        });
      writeFileSync(logPath, `${patchedLog.join("\n")}\n`, "utf8");

      const pyStatus = execFileSync("python3", [climbPy, "status"], { cwd: repoDir, encoding: "utf8" });
      assert.match(pyStatus, /LOW TRANSFER WARNING: only 15%/);
      assert.match(pyStatus, /Probe tip: checks average ~3\.0 min with no --probe configured/);

      const auditJson = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as {
        low_transfer_warning: string | null;
        probe_warning: string | null;
        bundled_kept_steps: number;
        median_kept_diff_lines: number | null;
        findings: string[];
        clean: boolean;
      };
      assert.match(auditJson.low_transfer_warning ?? "", /LOW TRANSFER WARNING: only 15%/);
      assert.match(auditJson.probe_warning ?? "", /Probe tip:/);
      assert.equal(auditJson.bundled_kept_steps, 1);
      assert.ok((auditJson.median_kept_diff_lines ?? 0) >= 250);
      assert.equal(auditJson.clean, false);
      assert.ok(auditJson.findings.some((f) => f.includes("LOW TRANSFER WARNING")));
      assert.ok(auditJson.findings.some((f) => f.includes("Bundled diffs:")));
      assert.ok(auditJson.findings.some((f) => f.includes("Probe tip:")));

      // TS status, card, and scanProjectClimbs mirror Python warnings identically
      clearScanCache();
      const tsStatus = getClimbStatus(repoDir, "transfer-guard");
      assert.equal(tsStatus.summary.holdoutWarning, null, "positive holdout must not trigger OVERFIT WARNING");
      assert.match(tsStatus.summary.lowTransferWarning ?? "", /LOW TRANSFER WARNING: only 15%/);
      assert.match(tsStatus.summary.probeWarning ?? "", /Probe tip:/);
      assert.equal(tsStatus.summary.bundledKeptSteps, 1);
      assert.match(tsStatus.text, /LOW TRANSFER WARNING/);
      assert.match(tsStatus.text, /Probe tip:/);

      const tsCard = getClimbCard(repoDir, "transfer-guard");
      assert.match(tsCard.data.lowTransferWarning ?? "", /LOW TRANSFER WARNING/);
      assert.match(tsCard.data.probeWarning ?? "", /Probe tip:/);

      const scanned = scanProjectClimbs(repoDir, { force: true });
      assert.match(scanned.climbs[0]?.health?.lowTransferWarning ?? "", /LOW TRANSFER WARNING/);
      assert.match(scanned.climbs[0]?.health?.probeWarning ?? "", /Probe tip:/);

      // 4. Mid-climb `climb.py budget --probe ... --holdout-every 2` updates card without relocking & clears Probe tip
      const budgetOut = execFileSync(
        "python3",
        [climbPy, "budget", "--probe", "python3 -B fast_probe.py", "--holdout-every", "2"],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(budgetOut, /probe=python3 -B fast_probe\.py/);
      assert.match(budgetOut, /holdout_every=2/);
      clearScanCache();
      const afterBudget = getClimbStatus(repoDir, "transfer-guard");
      assert.equal(afterBudget.summary.probeWarning, null, "setting --probe mid-climb must clear Probe tip");
      assert.equal(afterBudget.summary.holdoutEvery, 2);

      // 5. Two kept steps after mid-climb `budget --holdout-every 2` auto-trigger holdout checkpoint & healthy transfer clears LOW TRANSFER WARNING
      writeFileSync(join(repoDir, "model.py"), `DEV = 0.72\nHOLDOUT = 0.65\n${filler}\n`, "utf8");
      execFileSync("python3", [climbPy, "try", "generalizable cross-category fix 1"], { cwd: repoDir, encoding: "utf8" });
      writeFileSync(join(repoDir, "model.py"), `DEV = 0.74\nHOLDOUT = 0.70\n${filler}\n`, "utf8");
      const autoCpOut = execFileSync("python3", [climbPy, "try", "generalizable cross-category fix 2"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(autoCpOut, /Holdout checkpoint:/, "mid-climb budget --holdout-every 2 must auto-run checkpoint");
      assert.doesNotMatch(autoCpOut, /LOW TRANSFER WARNING/);
      clearScanCache();
      const healthy = getClimbStatus(repoDir, "transfer-guard");
      assert.equal(healthy.summary.lowTransferWarning, null, "strong holdout transfer (83%) must clear LOW TRANSFER WARNING");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("v0.11.0 cross-category generalization audit & flow-ux visual user-story climb: strict transfer/bloat gate, flow-ux kit, judge.py --mode filmstrip, and hillclimb_design sync_filmstrip", async () => {
    const repoDir = tempDir("hc-v011-repo-");
    const dataDir = tempDir("hc-v011-data-");
    const binDir = tempDir("hc-v011-bin-");
    try {
      const { chmodSync, mkdirSync } = await import("node:fs");

      // 1. Strict transfer + narrow-heuristic bloat gate in climb.py audit --strict
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      const judgePy = join(repoDir, ".hill-climb", "engine", "judge.py");
      assert.ok(existsSync(join(repoDir, ".hill-climb", "kits", "flow-ux", "kit.json")), "installEngine must bundle flow-ux kit");

      writeFileSync(join(repoDir, "classifier.py"), "import re\nDEV = 0.50\nHOLDOUT = 0.50\n", "utf8");
      writeFileSync(join(repoDir, "check_dev.py"), "import classifier\nprint(f'{classifier.DEV:.4f}')\n", "utf8");
      writeFileSync(join(repoDir, "check_ho.py"), "import classifier\nprint(f'{classifier.HOLDOUT:.4f}')\n", "utf8");
      execFileSync("git", ["add", "classifier.py", "check_dev.py", "check_ho.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed v011 generalization repo"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          climbPy, "init", "gen-audit",
          "--goal", "Reach 0.90 across unseen categories",
          "--check", "python3 -B check_dev.py",
          "--holdout", "python3 -B check_ho.py",
          "--direction", "max",
          "--target", "0.90",
          "--min-gain", "0.01",
          "--lock", "check_dev.py",
          "--lock", "check_ho.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // Add 14 narrow regex rules that boost Dev +0.20 while Holdout moves only +0.03 (15% transfer)
      const regexSpam = Array.from({ length: 14 }, (_, i) => `PAT_${i} = re.compile(r"narrow_rule_${i}")`).join("\n");
      writeFileSync(join(repoDir, "classifier.py"), `import re\nDEV = 0.70\nHOLDOUT = 0.53\n${regexSpam}\n`, "utf8");
      execFileSync("python3", [climbPy, "try", "stack narrow category regexes"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("python3", [climbPy, "holdout", "--why", "mid-check"], { cwd: repoDir, encoding: "utf8" });

      const audit = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as {
        added_regexes: number;
        low_transfer_warning: string | null;
        heuristic_bloat_warning: string | null;
        findings: string[];
      };
      assert.ok(audit.added_regexes >= 14, `expected >=14 added_regexes, got ${audit.added_regexes}`);
      assert.match(audit.low_transfer_warning ?? "", /LOW TRANSFER WARNING/);
      assert.match(audit.heuristic_bloat_warning ?? "", /NARROW HEURISTIC BLOAT WARNING/);

      // --strict must FAIL on low-transfer + heuristic bloat unless --allow-low-transfer is passed!
      let strictBlocked = false;
      try {
        execFileSync("python3", [climbPy, "audit", "--strict"], { cwd: repoDir, encoding: "utf8" });
      } catch {
        strictBlocked = true;
      }
      assert.equal(strictBlocked, true, "climb.py audit --strict must fail on low-transfer / narrow-heuristic bloat");
      const allowedOut = execFileSync("python3", [climbPy, "audit", "--strict", "--allow-low-transfer"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.match(allowedOut, /NARROW HEURISTIC BLOAT WARNING/);

      // 2. RigEditor flow-ux kit registration + round-trip
      const flowKit = kitById("flow-ux");
      assert.ok(flowKit, "flow-ux must be registered in RigEditor KITS");
      assert.equal(flowKit.direction, "max");
      assert.equal(flowKit.guards.length, 6);
      const outcome: Outcome = {
        key: "UX-ONBOARD",
        goalKey: "G-UX",
        version: 1,
        title: "First-time user completes onboarding cleanly",
        story: "As a new user, I create a project without dead ends or confusing copy.",
        criteria: [{ id: "c1", given: "empty account", when: "user creates project", then: "workspace opens cleanly" }],
        dependsOn: [],
        rank: 1,
        recheckDays: null,
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
      };
      const flowDraft = {
        ...draftForKit(emptyDraft("repo"), flowKit),
        covers: { c1: true },
        target: "8.5",
        minGain: "0.4",
        dataDir: ".hill-climb/flow-ux-data",
        candidate: "python3 run_flow_ux.py --split dev",
        holdoutCandidate: "python3 run_flow_ux.py --split holdout",
      };
      assert.deepEqual(validateDraft(flowDraft, outcome, flowKit, null), []);
      const builtFlowRig = buildRig(flowDraft, outcome, null, flowKit);
      assert.equal(builtFlowRig.errors.length, 0);
      assert.equal(seedDraft(builtFlowRig.rig!, "repo").kit, "flow-ux");

      // 3. judge.py --mode filmstrip --trace ... --out-json ... with mock judge CLI
      const framesDir = join(repoDir, "flow-frames");
      mkdirSync(framesDir, { recursive: true });
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      writeFileSync(join(framesDir, "step_01.png"), tinyPng);
      writeFileSync(join(framesDir, "step_02.png"), tinyPng);
      const tracePath = join(framesDir, "trace.json");
      writeFileSync(
        tracePath,
        JSON.stringify({
          flow: "Onboarding First Project",
          story: "Create first project cleanly",
          completed: true,
          outcome: "workspace_ready",
          steps: 2,
          optimal_steps: 2,
          backtracks: 0,
          dead_ends: 0,
          viewport: { width: 1280, height: 800 },
          frames: [
            { step: 1, title: "Empty dashboard", image: "flow-frames/step_01.png", action: "Click Create Project", click: { x: 0.5, y: 0.52 }, settle_ms: 210 },
            { step: 2, title: "Workspace ready", image: "flow-frames/step_02.png", action: "Submit name", click: { x: 0.62, y: 0.71 }, settle_ms: 420 },
          ],
        }),
        "utf8",
      );

      // Mock `claude` executable returning structured filmstrip JSON with axes & frame_issues
      const mockClaude = join(binDir, "claude");
      writeFileSync(
        mockClaude,
        `#!/usr/bin/env python3
import json, sys
prompt = sys.stdin.read()
assert "Step 1:" in prompt and "Step 2:" in prompt, "filmstrip prompt must enumerate ordered steps"
assert "Onboarding First Project" in prompt, "filmstrip prompt must embed trace summary"
print(json.dumps({
  "score": 8.4,
  "axes": {"clarity": 8.6, "continuity": 8.5, "trust": 8.0, "craft": 8.2, "story_alignment": 8.7},
  "worst": "Secondary badge contrast is slightly faint on Step 1.",
  "fix": "Darken the secondary status badge text on the empty dashboard.",
  "frame_issues": [
    {"frame": 1, "x": 0.72, "y": 0.18, "severity": "medium", "text": "Secondary badge text contrast is faint"}
  ]
}))
`,
        "utf8",
      );
      chmodSync(mockClaude, 0o755);

      const judgeOutJson = join(framesDir, "judge.json");
      const judgeNotes = join(framesDir, "judge-notes.md");
      const judgeScoreOut = execFileSync(
        "python3",
        [
          judgePy,
          "--mode", "filmstrip",
          "--rubric", join(repoDir, ".hill-climb", "kits", "flow-ux", "rubric.md"),
          "--candidate", join(framesDir, "step_01.png"),
          "--candidate", join(framesDir, "step_02.png"),
          "--trace", tracePath,
          "--panel", "claude",
          "--rounds", "2",
          "--notes", judgeNotes,
          "--out-json", judgeOutJson,
        ],
        { cwd: repoDir, encoding: "utf8", env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` } },
      ).trim();
      assert.equal(judgeScoreOut, "8.4");
      const judgeParsed = JSON.parse(readFileSync(judgeOutJson, "utf8")) as {
        mode: string;
        score: number;
        axes: Record<string, number>;
        frame_issues: Array<{ frame: number; x: number; y: number; severity: string; text: string }>;
      };
      assert.equal(judgeParsed.mode, "filmstrip");
      assert.equal(judgeParsed.axes.clarity, 8.6);
      assert.equal(judgeParsed.frame_issues.length, 1);
      assert.equal(judgeParsed.frame_issues[0]?.frame, 1);

      // 4. End-to-end MCP hillclimb_design(mode="sync_filmstrip"): v1 -> human pin -> v2 preserves human pin & Before/After history
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "ux-proj", name: "UX Demo", directory: repoDir });
      repo.act("ux-proj", { op: "create_goal", key: "G-UX", title: "Intuitive UX", brief: "Zero confusion", parentGoalKey: null, rank: 1 });
      repo.act("ux-proj", {
        op: "create_outcome",
        key: "UX-ONBOARD",
        goalKey: "G-UX",
        contract: {
          title: outcome.title,
          story: outcome.story,
          criteria: outcome.criteria,
          dependsOn: [],
          rank: 1,
          recheckDays: null,
        },
      });
      repo.close();

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: { ...process.env, HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1" },
      });
      const client = new Client({ name: "v011-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        // v1 sync
        const sync1 = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "sync_filmstrip",
            projectId: "ux-proj",
            flowName: "Onboarding First Project",
            outcomeKey: "UX-ONBOARD",
            criterionId: "c1",
            climbName: "onboarding-ux",
            step: 1,
            tracePath: "flow-frames/trace.json",
            judgeJsonPath: "flow-frames/judge.json",
          },
        });
        assert.ok(!sync1.isError, `sync_filmstrip v1 failed: ${JSON.stringify(sync1)}`);
        const s1Data = sync1.structuredContent as {
          version: number;
          frameCount: number;
          autoPinsPlaced: number;
          inlineDecision?: { kind: string; flow: { frames: Array<{ imagePath?: string; pins: Array<{ text: string }> }> } };
        };
        assert.equal(s1Data.version, 1);
        assert.equal(s1Data.frameCount, 2);
        assert.equal(s1Data.autoPinsPlaced, 3, "2 click pins + 1 judge pin");
        assert.ok(s1Data.inlineDecision?.flow.frames[0]?.imagePath?.startsWith("data:image/png;base64,"));

        // Human drops a custom pin on frame 0
        await client.callTool({
          name: "hillclimb_act",
          arguments: {
            projectId: "ux-proj",
            action: {
              op: "pin",
              name: "Onboarding First Project",
              frame: 0,
              x: 0.25,
              y: 0.3,
              text: "Make primary CTA copy say Create first workspace",
              forAgents: true,
            },
          },
        });

        // v2 sync preserves human pin and archives v1 into frame.history for Before/After comparison
        const sync2 = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "sync_filmstrip",
            projectId: "ux-proj",
            flowName: "Onboarding First Project",
            outcomeKey: "UX-ONBOARD",
            criterionId: "c1",
            climbName: "onboarding-ux",
            step: 2,
            score: 9.1,
            tracePath: "flow-frames/trace.json",
          },
        });
        assert.ok(!sync2.isError);
        const s2Data = sync2.structuredContent as {
          version: number;
          inlineDecision?: { flow: { frames: Array<{ version: number; history?: unknown[]; pins: Array<{ text: string }> }> } };
        };
        assert.equal(s2Data.version, 2);
        const f0 = s2Data.inlineDecision?.flow.frames[0];
        assert.equal(f0?.history?.length, 1, "v1 must be saved in history for Before/After compare");
        assert.ok(
          f0?.pins.some((p) => p.text.includes("Create first workspace")),
          "human-drawn pin must be preserved across filmstrip refreshes",
        );
        assert.ok(
          !f0?.pins.some((p) => p.text.startsWith("[judge:")),
          "stale automated judge pin must clear when refreshed without judge issues",
        );

        // Path traversal must be rejected
        const escaped = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "sync_filmstrip",
            projectId: "ux-proj",
            flowName: "Escape",
            tracePath: "../outside.json",
          },
        });
        assert.equal(escaped.isError, true, "sync_filmstrip must reject workspace-escaping tracePath");
      } finally {
        await client.close();
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("blocks low-transfer auto-verify, pre-fills guided flow-ux RigEditor defaults, and skips compiled dist/ bundles in climb.py audit", () => {
    const repoDir = tempDir("hc-v0111-");
    const dataDir = tempDir("hc-v0111-data-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");

      // 1. Verify climb.py audit ignores compiled dist/ bundle regexes
      writeFileSync(join(repoDir, "check.py"), "import app\nprint(app.value())\n", "utf8");
      execFileSync(
        "python3",
        [
          climbPy,
          "init",
          "bundle-audit",
          "--goal",
          "lift score to 10",
          "--check",
          "python3 -B check.py",
          "--direction",
          "max",
          "--target",
          "10",
          "--lock",
          "check.py",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      writeFileSync(join(repoDir, "app.py"), "def value():\n    return 10\n", "utf8");
      execFileSync("mkdir", ["-p", join(repoDir, "dist")]);
      writeFileSync(
        join(repoDir, "dist", "app.html"),
        Array.from({ length: 20 }, (_, i) => `const r${i} = new RegExp("pattern_${i}");`).join("\n") + "\n",
        "utf8",
      );
      execFileSync("python3", [climbPy, "try", "hit target with compiled bundle"], { cwd: repoDir, encoding: "utf8" });
      const auditOut = execFileSync("python3", [climbPy, "audit", "bundle-audit", "--strict"], {
        cwd: repoDir,
        encoding: "utf8",
      });
      assert.ok(auditOut.includes("0 regexes"), `Expected compiled dist/ regexes to be skipped, got:\n${auditOut}`);

      // 2. Verify auto-track refuses to mark an outcome green verified when lowTransferWarning is active
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "honest-proj", name: "Honest", directory: repoDir });
      const tracker = createAutoTracker(repo);
      const scanned = scanProjectClimbs(repoDir, { force: true });
      const lowTransferScan = {
        ...scanned,
        climbs: scanned.climbs.map((c) => ({
          ...c,
          verdict: "bar-reached" as const,
          holdout: "python3 -B check.py --holdout",
          holdoutGain: 0.03,
          transferRatio: 0.16,
          health: {
            stallWarning: null,
            thrashWarning: null,
            notesWarning: null,
            probeWarning: null,
            branchWarning: null,
            holdoutCheckpointWarning: null,
            overfitWarning: null,
            lowTransferWarning: "LOW TRANSFER WARNING: only 16% of visible gain transferred to blind holdout.",
          },
        })),
      };
      const synced = tracker.syncScannedClimbs("honest-proj", lowTransferScan);
      const key = synced.climbs[0]!.outcomeKey;
      const view = repo.view("honest-proj");
      assert.equal(
        view.ranked.find((r) => r.key === key)?.signal,
        "unverified",
        "Low-transfer bar-reached climb must NOT auto-verify outcome to green verified",
      );
      const ev = view.evidence.filter((e) => e.key === key);
      assert.ok(
        ev.some((e) => e.kind === "note" && /NOT auto-verified|LOW TRANSFER/i.test(e.text)),
        "Must record caution note evidence explaining why auto-verify was blocked",
      );
      db.close();

      // 3. Verify RigEditor draftForKit pre-fills starter defaults & covers for flow-ux without guessing CLI commands
      const flowKit = kitById("flow-ux");
      assert.ok(flowKit, "flow-ux kit must be bundled");
      const sampleOutcome: Outcome = {
        key: "CHECKOUT-UX",
        goalKey: "G-1",
        version: 1,
        title: "First-time buyer completes checkout",
        story: "As a buyer, I finish checkout cleanly.",
        criteria: [{ id: "c1", given: "a full cart", when: "paying", then: "confirmation displays cleanly" }],
        dependsOn: [],
        rank: 1,
        recheckDays: null,
        availability: "active",
        availabilityReason: null,
        deferredUntil: null,
        tags: [],
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
      };
      const prefilled = draftForKit(emptyDraft("repo"), flowKit, sampleOutcome);
      assert.equal(prefilled.target, "8.0");
      assert.equal(prefilled.minGain, "0.15");
      assert.equal(prefilled.dataDir, ".hill-climb/checkout-ux");
      assert.equal(prefilled.covers["c1"], true);
      const built = buildRig(prefilled, sampleOutcome, null, flowKit);
      assert.equal(built.errors.length, 0, `Prefilled flow-ux draft must save cleanly: ${JSON.stringify(built.errors)}`);
      assert.ok(built.rig && built.rig.engine === "repo");

      // Switching kits must replace previous kit's starter defaults (never carry stale 8.0 / run_flows.py)
      const corrKit = kitById("correctness");
      assert.ok(corrKit, "correctness kit must be bundled");
      const switched = draftForKit(prefilled, corrKit, sampleOutcome);
      assert.equal(switched.target, "10");
      assert.equal(switched.minGain, "1");
      assert.ok(switched.candidate.includes("run_eval.py"), `Expected switched candidate to use run_eval.py, got ${switched.candidate}`);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("v0.11.2 flow-ux exploratory taxonomy, capture.py helper (auth/video/@N overlays), categorized judge pins, and sync_filmstrip video notes", async () => {
    const repoDir = tempDir("hc-v0112-");
    const dataDir = tempDir("hc-v0112-data-");
    const binDir = tempDir("hc-v0112-bin-");
    try {
      initGitRepo(repoDir);
      installEngine(repoDir);

      // 1. Verify issue-taxonomy.md and capture.py are installed automatically by installEngine
      const taxonomyPath = join(repoDir, ".hill-climb", "kits", "flow-ux", "issue-taxonomy.md");
      const capturePath = join(repoDir, ".hill-climb", "kits", "flow-ux", "capture.py");
      assert.ok(existsSync(taxonomyPath), "installEngine must bundle flow-ux/issue-taxonomy.md");
      assert.ok(existsSync(capturePath), "installEngine must bundle flow-ux/capture.py");
      const taxText = readFileSync(taxonomyPath, "utf8");
      assert.ok(taxText.includes("8-Point Exploration Checklist") && taxText.includes("State lost on refresh"));

      // 2. Verify capture.py CLI help and FlowSession trace + context_options + video retention/cleanup (zero __pycache__)
      const helpOut = execFileSync("python3", [capturePath, "--help"], { cwd: repoDir, encoding: "utf8" });
      assert.ok(helpOut.includes("auth"), "capture.py CLI must expose auth subcommand");

      const pyProbe = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location("capture", ${JSON.stringify(capturePath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

repo = pathlib.Path(${JSON.stringify(repoDir)})
auth_file = repo / ".hill-climb" / "auth-state.json"
auth_file.write_text(json.dumps({"cookies": [], "origins": []}))

out_dir = repo / "flow-frames"
sess = mod.FlowSession(
    "checkout-flow", "Finish checkout", "first-time buyer", 2, "order_confirmed",
    {"width": 1280, "height": 800}, out_dir, workspace_root=repo, record_video=True, video_on_failure=True
)
opts = sess.context_options(storage_state=auth_file)
assert opts["storage_state"] == str(auth_file)
assert "record_video_dir" in opts

class FakePage:
    def screenshot(self, path):
        pathlib.Path(path).write_bytes(
            bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf00000201010085d221320000000049454e44ae426082")
        )
    def evaluate(self, js):
        if "__hc_flow_ux_overlay" in js and "refs" in js:
            return [{"ref": "@1", "role": "button", "name": "Pay now", "x": 0.5, "y": 0.8}]
        return {"overflow_px": 0, "overlap_count": 0, "a11y_critical": 0}

p = FakePage()
fr = sess.snap(p, p, "Checkout", "Click @1 Pay now", click={"x": 0.5, "y": 0.8}, settle_ms=210, annotate=True)
assert fr["refs"][0]["ref"] == "@1"
sess.completed = False
sess.dead_ends = 1

# Simulate failure video retention via finalize_video
vid_tmp = out_dir / "_video_tmp" / "raw.webm"
vid_tmp.parent.mkdir(parents=True, exist_ok=True)
vid_tmp.write_bytes(b"WEBM_MOCK")
class FakeVideo:
    def path(self): return str(vid_tmp)
class FakeCtx:
    def close(self): pass
p.video = FakeVideo()
rel_vid = sess.finalize_video(p, FakeCtx())
assert rel_vid == "flow-frames/repro.webm", f"unexpected video path: {rel_vid}"
assert (out_dir / "repro.webm").exists()
trace_file = sess.save_trace()
print(trace_file)
`,
        ],
        { cwd: repoDir, encoding: "utf8" },
      ).trim();
      assert.ok(existsSync(pyProbe));
      assert.equal(existsSync(join(repoDir, ".hill-climb", "kits", "flow-ux", "__pycache__")), false);

      // 3. Verify judge.py --mode filmstrip preserves category + refs + repro_video
      const fakeJudge = join(binDir, "claude");
      writeFileSync(
        fakeJudge,
        `#!/usr/bin/env python3
import json, sys
prompt = sys.stdin.read()
assert "@1" in prompt, "trace refs must reach filmstrip judge prompt"
assert "repro.webm" in prompt, "repro_video must reach filmstrip judge prompt"
print(json.dumps({
  "score": 6.4,
  "axes": {"clarity": 7.0, "continuity": 6.0, "trust": 6.5, "craft": 7.0, "story_alignment": 5.5},
  "worst": "Pay button @1 failed to submit on first click.",
  "fix": "Ensure @1 submits cleanly and displays confirmation.",
  "frame_issues": [{"frame": 1, "x": 0.5, "y": 0.8, "severity": "high", "category": "functional", "text": "Control @1 dead-clicks"}]
}))
`,
        { encoding: "utf8", mode: 0o755 },
      );
      const judgeOut = join(repoDir, "flow-frames", "judge.json");
      execFileSync(
        "python3",
        [
          join(repoDir, ".hill-climb", "engine", "judge.py"),
          "--mode", "filmstrip",
          "--panel", "claude",
          "--rounds", "1",
          "--rubric", join(repoDir, ".hill-climb", "kits", "flow-ux", "rubric.md"),
          "--candidate", join(repoDir, "flow-frames", "step_01.png"),
          "--trace", join(repoDir, "flow-frames", "trace.json"),
          "--out-json", judgeOut,
        ],
        { cwd: repoDir, encoding: "utf8", env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` } },
      );
      const parsedJudge = JSON.parse(readFileSync(judgeOut, "utf8")) as { frame_issues: Array<{ category?: string; severity: string }> };
      assert.equal(parsedJudge.frame_issues[0]?.category, "functional");

      // 4. Verify hillclimb_design(mode="sync_filmstrip") emits categorized judge pin + repro video telemetry
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "v0112-proj", name: "UX v0.11.2", directory: repoDir });
      repo.act("v0112-proj", { op: "create_goal", key: "G-1", parentGoalKey: null, title: "Smooth checkout", brief: "Zero dead clicks", rank: 1 });
      repo.act("v0112-proj", {
        op: "create_outcome",
        key: "UX-PAY",
        goalKey: "G-1",
        contract: {
          title: "Pay CTA works cleanly",
          story: "Buyer finishes payment cleanly.",
          criteria: [{ id: "c1", given: "cart", when: "click Pay", then: "confirmed" }],
          dependsOn: [],
          rank: 1,
          recheckDays: null,
        },
      });
      repo.close();

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(PLUGIN_ROOT, "dist", "mcp-server.mjs"), "--data-dir", dataDir],
        env: { ...process.env, HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1" },
      });
      const client = new Client({ name: "v0112-test-client", version: "1.0.0" });
      await client.connect(transport);
      try {
        const synced = await client.callTool({
          name: "hillclimb_design",
          arguments: {
            mode: "sync_filmstrip",
            projectId: "v0112-proj",
            flowName: "Checkout Pay",
            outcomeKey: "UX-PAY",
            criterionId: "c1",
            climbName: "checkout-ux",
            step: 1,
            tracePath: "flow-frames/trace.json",
            judgeJsonPath: "flow-frames/judge.json",
          },
        });
        assert.ok(!synced.isError, `sync_filmstrip failed: ${JSON.stringify(synced)}`);
        const sc = synced.structuredContent as {
          inlineDecision?: { flow: { frames: Array<{ notes?: string; pins: Array<{ text: string }> }> } };
        };
        const f0 = sc.inlineDecision?.flow.frames[0];
        assert.ok(f0?.notes?.includes("video=flow-frames/repro.webm"), `Expected video note, got: ${f0?.notes}`);
        assert.ok(
          f0?.pins.some((p) => p.text.startsWith("[judge:HIGH·functional]")),
          `Expected categorized judge pin, got: ${JSON.stringify(f0?.pins)}`,
        );
      } finally {
        await client.close();
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("climb.py race parallel fan-out: isolated worktrees, APFS/reflink CoW clone + holdout exclusion, true concurrent scoring, serial 3-way promotion, and hidden from scanProjectClimbs", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { mkdirSync, lstatSync } = await import("node:fs");
    const execFileAsync = promisify(execFile);

    const repoDir = tempDir("hc-race-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });

      writeFileSync(join(repoDir, ".gitignore"), ".venv/\n.data/\n", "utf8");
      writeFileSync(join(repoDir, "alpha.py"), "VALUE = 1\n", "utf8");
      writeFileSync(join(repoDir, "beta.py"), "BONUS = 0\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

      // Gitignored local toolchain + writable data dir containing a secret holdout file
      mkdirSync(join(repoDir, ".venv", "bin"), { recursive: true });
      writeFileSync(join(repoDir, ".venv", "bin", "marker"), "venv-ok", "utf8");
      mkdirSync(join(repoDir, ".data"), { recursive: true });
      writeFileSync(join(repoDir, ".data", "cache.txt"), "base-cache", "utf8");
      writeFileSync(join(repoDir, ".data", "secret_holdout.json"), "{\"blind\":true}", "utf8");

      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");

      // Check script uses Path(__file__).resolve().parents[1] (just like Verse!) so symlink bugs would read main instead of worktree
      writeFileSync(
        join(repoDir, ".hill-climb", "score_race.py"),
        `#!/usr/bin/env python3
import pathlib, sys, time
root = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
import alpha, beta
# Verify .data is writable & isolated per lane
(root / ".data" / "lane_write.txt").write_text(str(alpha.VALUE + beta.BONUS))
if "--slow" in sys.argv:
    time.sleep(0.5)
extra = 2 if (root / "extra.py").is_file() else 0
print(f"alpha={alpha.VALUE} beta={beta.BONUS} extra={extra}")
print(alpha.VALUE + beta.BONUS + extra)
`,
        "utf8",
      );

      execFileSync(
        "python3",
        [
          climbPy, "init", "speed",
          "--goal", "Raise combined alpha+beta score",
          "--check", "python3 .hill-climb/score_race.py --slow",
          "--direction", "max",
          "--target", "10",
          "--lock", ".hill-climb/score_race.py",
          "--here",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      // Save default race hydration via budget
      const budgetOut = execFileSync(
        "python3",
        [climbPy, "budget", "speed", "--race-clone", ".data", "--race-exclude", "*holdout*"],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(budgetOut, /race_clone=\.data/);
      assert.match(budgetOut, /race_exclude=\*holdout\*/);

      // Start 3 parallel lanes
      const startOut = execFileSync(
        "python3",
        [climbPy, "race", "start", "lane-a", "lane-b", "lane-c", "--name", "speed"],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(startOut, /Started 3 parallel race lane\(s\)/);

      const wtA = join(repoDir, ".hill-climb", ".lanes", "speed", "lane-a");
      const wtB = join(repoDir, ".hill-climb", ".lanes", "speed", "lane-b");
      const wtC = join(repoDir, ".hill-climb", ".lanes", "speed", "lane-c");
      assert.ok(existsSync(wtA) && existsSync(wtB) && existsSync(wtC));

      // Verify .hill-climb/score_race.py is COPIED (not symlinked!), .venv is symlinked, .data cloned, holdout pruned
      assert.equal(lstatSync(join(wtA, ".hill-climb", "score_race.py")).isSymbolicLink(), false);
      assert.equal(lstatSync(join(wtA, ".venv")).isSymbolicLink(), true);
      assert.equal(lstatSync(join(wtA, ".data")).isSymbolicLink(), false);
      assert.ok(existsSync(join(wtA, ".data", "cache.txt")));
      assert.equal(existsSync(join(wtA, ".data", "secret_holdout.json")), false, "holdout file must be pruned from lane clone");
      assert.ok(existsSync(join(repoDir, ".data", "secret_holdout.json")), "main checkout holdout file must remain intact");

      // Verify scanProjectClimbs hides internal .hill-climb/.lanes/* worktrees
      clearScanCache(repoDir);
      const scanned = scanProjectClimbs(repoDir, { force: true });
      assert.equal(scanned.climbs.length, 1, "race lanes must not appear as duplicate climbs");

      // Edit all 3 lanes independently (lane-a loses, lane-b wins with a NEW untracked file, lane-c is an orthogonal 2nd win!)
      writeFileSync(join(wtA, "alpha.py"), "VALUE = 0\n", "utf8");
      writeFileSync(join(wtB, "alpha.py"), "VALUE = 5\n", "utf8");
      writeFileSync(join(wtB, "extra.py"), "EXTRA = 2\n", "utf8");
      writeFileSync(join(wtC, "beta.py"), "BONUS = 3\n", "utf8");

      // Run all 3 lane checks TRULY IN PARALLEL (must not block on global lock!)
      const [resA, resB, resC] = await Promise.all([
        execFileAsync("python3", [climbPy, "race", "check", "lane-a", "bad alpha drop", "--name", "speed"], { cwd: wtA, encoding: "utf8" }),
        execFileAsync("python3", [climbPy, "race", "check", "lane-b", "raise alpha + add extra.py", "--name", "speed"], { cwd: wtB, encoding: "utf8" }),
        execFileAsync("python3", [climbPy, "race", "check", "lane-c", "raise beta orthogonally", "--name", "speed"], { cwd: wtC, encoding: "utf8" }),
      ]);
      assert.match(resA.stdout, /lane lane-a NO GAIN/);
      assert.match(resB.stdout, /lane lane-b WINNER\s+7/);
      assert.match(resC.stdout, /lane lane-c WINNER\s+4/);

      // Main repo must still be completely untouched at baseline=1
      assert.equal(readFileSync(join(repoDir, "alpha.py"), "utf8"), "VALUE = 1\n");
      assert.equal(existsSync(join(repoDir, "extra.py")), false);

      // Leaderboard ranks lane-b (7) #1, lane-c (4) #2, lane-a (0) #3
      const statusJson = JSON.parse(
        execFileSync("python3", [climbPy, "race", "status", "speed", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as { best: number; lanes: Array<{ lane: string; score: number; effective_status: string; beats_current_best: boolean }> };
      assert.equal(statusJson.best, 1);
      assert.equal(statusJson.lanes[0]?.lane, "lane-b");
      assert.equal(statusJson.lanes[0]?.score, 7);
      assert.equal(statusJson.lanes[0]?.beats_current_best, true);

      // Promote lane-b serially via canonical try -> commits score 7 (including new extra.py) and cleans lane-b worktree
      const promB = execFileSync("python3", [climbPy, "race", "promote", "lane-b", "--name", "speed"], { cwd: repoDir, encoding: "utf8" });
      assert.match(promB, /step 1 kept\s+7/);
      assert.ok(existsSync(join(repoDir, "extra.py")), "newly added file from lane-b must be promoted");
      assert.equal(existsSync(wtB), false, "promoted lane-b worktree should be cleaned up");

      // Stack orthogonal lane-c on top via 3-way apply -> commits combined score 10 (BAR REACHED!)
      const promC = execFileSync("python3", [climbPy, "race", "promote", "lane-c", "--name", "speed"], { cwd: repoDir, encoding: "utf8" });
      assert.match(promC, /step 2 kept\s+10/);
      assert.match(promC, /BAR REACHED/);

      // Clean remaining lanes
      const cleanOut = execFileSync("python3", [climbPy, "race", "clean", "--all", "--name", "speed"], { cwd: repoDir, encoding: "utf8" });
      assert.match(cleanOut, /Cleaned 3 race lane/);
      assert.equal(existsSync(wtA), false);
      assert.equal(existsSync(wtC), false);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("Move-37 generalization introspection: holdout plateau / Dev saturation, widening Dev-Holdout gap, legacy monolith LOC/regex accretion, and --fix --accept-drop", () => {
    const repoDir = tempDir("hc-introspect-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });

      // Pre-existing heavy monolith file (5,100 LOC + 160 regexes BEFORE the climb starts!)
      const regexLines = Array.from({ length: 160 }, (_, i) => `PAT_${i} = re.compile(r"legacy_${i}")`).join("\n");
      const fillerLines = Array.from({ length: 5000 }, (_, i) => `X_${i} = ${i}`).join("\n");
      writeFileSync(
        join(repoDir, "engine.py"),
        `import re\nDEV_SCORE = 0.75\nHO_SCORE = 0.66\n${regexLines}\n${fillerLines}\n`,
        "utf8",
      );
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "initial monolith"], { cwd: repoDir });

      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      writeFileSync(
        join(repoDir, ".hill-climb", "check_split.py"),
        `#!/usr/bin/env python3
import pathlib, sys
root = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
import engine
print(engine.HO_SCORE if "--holdout" in sys.argv else engine.DEV_SCORE)
`,
        "utf8",
      );

      execFileSync(
        "python3",
        [
          climbPy, "init", "gen",
          "--goal", "Generalize across unseen domains",
          "--check", "python3 -B .hill-climb/check_split.py",
          "--holdout", "python3 -B .hill-climb/check_split.py --holdout",
          "--direction", "max",
          "--target", "0.85",
          "--min-gain", "0.005",
          "--lock", ".hill-climb/check_split.py",
          "--here",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      const updateScores = (dev: number, ho: number) => {
        const cur = readFileSync(join(repoDir, "engine.py"), "utf8");
        writeFileSync(
          join(repoDir, "engine.py"),
          cur.replace(/DEV_SCORE = [0-9.]+/, `DEV_SCORE = ${dev}`).replace(/HO_SCORE = [0-9.]+/, `HO_SCORE = ${ho}`),
          "utf8",
        );
      };

      // Step 1: Early genuine win (Dev 0.75->0.77 [+0.02], Holdout 0.66->0.678 [+0.018] = 90% transfer!)
      updateScores(0.77, 0.678);
      execFileSync("python3", [climbPy, "try", "step 1 genuine cross-domain fix"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("python3", [climbPy, "holdout", "--why", "cp1 early win"], { cwd: repoDir, encoding: "utf8" });

      // Step 2: Dev climbs +0.04 more (0.77->0.81), Holdout stalls (+0.001 -> 0.679 = 2.5% incremental transfer, gap widens 0.09 -> 0.131!)
      updateScores(0.81, 0.679);
      execFileSync("python3", [climbPy, "try", "step 2 dev-only tweak"], { cwd: repoDir, encoding: "utf8" });
      execFileSync("python3", [climbPy, "holdout", "--why", "cp2 post-plateau"], { cwd: repoDir, encoding: "utf8" });

      // Audit JSON must flag Holdout Plateau, Gap Widening, Legacy Heuristic Accretion, and emit Move-37 diagnostics
      const auditJson = JSON.parse(
        execFileSync("python3", [climbPy, "audit", "gen", "--json"], { cwd: repoDir, encoding: "utf8" }),
      ) as {
        holdout_plateau_warning: string | null;
        gap_widening_warning: string | null;
        legacy_accretion_warning: string | null;
        codebase_density: { touched_prod_total_lines: number; touched_prod_total_regexes: number };
        introspection_actions: string[];
        holdout_trajectory: Array<{ index: number; gap: number }>;
      };
      assert.match(auditJson.holdout_plateau_warning ?? "", /HOLDOUT PLATEAU \/ DEV SATURATION WARNING/);
      assert.match(auditJson.gap_widening_warning ?? "", /DEV-HOLDOUT GAP WIDENING WARNING/);
      assert.match(auditJson.legacy_accretion_warning ?? "", /LEGACY HEURISTIC ACCRETION WARNING/);
      assert.ok(auditJson.codebase_density.touched_prod_total_lines >= 5000);
      assert.ok(auditJson.codebase_density.touched_prod_total_regexes >= 160);
      assert.equal(auditJson.introspection_actions.length, 3);
      assert.match(auditJson.introspection_actions[0] ?? "", /Ablate legacy Dev privilege in engine\.py/);
      assert.equal(auditJson.holdout_trajectory.length, 3);

      // Strict audit blocks on holdout plateau unless human signs off with --allow-low-transfer
      let strictBlocked = false;
      try {
        execFileSync("python3", [climbPy, "audit", "gen", "--strict"], { cwd: repoDir, encoding: "utf8" });
      } catch {
        strictBlocked = true;
      }
      assert.equal(strictBlocked, true, "audit --strict must block on HOLDOUT PLATEAU / DEV SATURATION");

      // TS parity: getClimbStatus & scanProjectClimbs surface both new warnings
      const tsStatus = getClimbStatus(repoDir, "gen");
      assert.match(tsStatus.text, /HOLDOUT PLATEAU \/ DEV SATURATION WARNING/);
      assert.match(tsStatus.text, /DEV-HOLDOUT GAP WIDENING WARNING/);
      clearScanCache(repoDir);
      const scanned = scanProjectClimbs(repoDir, { force: true });
      assert.match(scanned.climbs[0]?.health?.holdoutPlateauWarning ?? "", /HOLDOUT PLATEAU/);
      assert.match(scanned.climbs[0]?.health?.gapWideningWarning ?? "", /DEV-HOLDOUT GAP WIDENING/);

      // Human-approved anti-exploit --fix --accept-drop commits honestly with accepted_drop logged
      updateScores(0.805, 0.679);
      const dropOut = execFileSync(
        "python3",
        [climbPy, "try", "--fix", "--accept-drop", "human-approved anti-exploit removal"],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(dropOut, /step 3 kept\s+0\.805.*human-approved anti-exploit drop/);
      const logLines = readFileSync(join(repoDir, ".hill-climb", "gen", "log.jsonl"), "utf8").trim().split("\n");
      const lastEntry = JSON.parse(logLines[logLines.length - 1]!) as { accepted_drop?: boolean; score?: number };
      assert.equal(lastEntry.accepted_drop, true);
      assert.equal(lastEntry.score, 0.805);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("3-split anti-overfit (--val + --select-on val|min) and --holdout-target gate across try, race, audit, and TS state", () => {
    const repoDir = tempDir("hc-3split-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });

      writeFileSync(
        join(repoDir, "model.py"),
        "DEV_SCORE = 0.80\nVAL_SCORE = 0.68\nHO_SCORE = 0.68\n",
        "utf8",
      );
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init 3-split model"], { cwd: repoDir });

      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      writeFileSync(
        join(repoDir, ".hill-climb", "score3.py"),
        `#!/usr/bin/env python3
import pathlib, sys
root = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
import model
if "--holdout" in sys.argv:
    print(model.HO_SCORE)
elif "--val" in sys.argv:
    print(model.VAL_SCORE)
else:
    print(f"dev_case_1={model.DEV_SCORE}")
    print(model.DEV_SCORE)
`,
        "utf8",
      );

      // 1. Init 3-split climb selecting on --select-on min with --holdout-target 0.78 and --holdout-once
      const initOut = execFileSync(
        "python3",
        [
          climbPy, "init", "gen3",
          "--goal", "Close dev-holdout gap using 3-split min(dev, val) selection",
          "--check", "python3 -B .hill-climb/score3.py",
          "--val", "python3 -B .hill-climb/score3.py --val",
          "--select-on", "min",
          "--holdout", "python3 -B .hill-climb/score3.py --holdout",
          "--holdout-once",
          "--holdout-target", "0.78",
          "--direction", "max",
          "--target", "0.76",
          "--lock", ".hill-climb/score3.py",
          "--here",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.match(initOut, /Baseline 0\.68 \(max\) \[select=min \| dev=0\.8, val=0\.68\]/);

      const setScores = (targetDir: string, dev: number, val: number, ho: number) => {
        writeFileSync(
          join(targetDir, "model.py"),
          `DEV_SCORE = ${dev}\nVAL_SCORE = ${val}\nHO_SCORE = ${ho}\n`,
          "utf8",
        );
      };

      // 2. Dev-only hack (+0.08 Dev, +0.00 Val) MUST be auto-discarded under --select-on min!
      setScores(repoDir, 0.88, 0.68, 0.68);
      const hackOut = execFileSync("python3", [climbPy, "try", "dev-only overfit hack"], { cwd: repoDir, encoding: "utf8" });
      assert.match(hackOut, /step 1 undone\s+0\.68 \(best 0\.68\) \[select=min \| dev=0\.88, val=0\.68\]/);
      // Verify blind val output never leaked into last.txt (last.txt holds only dev check output)
      const lastTxt = readFileSync(join(repoDir, ".hill-climb", "gen3", "last.txt"), "utf8");
      assert.match(lastTxt, /dev_case_1=0\.88/);
      assert.doesNotMatch(lastTxt, /--val/);

      // 3. Unseen-domain win (Dev dips slightly 0.80 -> 0.79, Val jumps 0.68 -> 0.77 -> min=0.77 >= 0.76 target!)
      //    MUST be KEPT, AND must NOT claim BAR REACHED yet because --holdout-target 0.78 is not yet met!
      setScores(repoDir, 0.79, 0.77, 0.79);
      const genWinOut = execFileSync("python3", [climbPy, "try", "generalized compiler win"], { cwd: repoDir, encoding: "utf8" });
      assert.match(genWinOut, /step 2 kept\s+0\.77 \(was 0\.68, start 0\.68\) \[select=min \| dev=0\.79, val=0\.77\]/);
      assert.match(genWinOut, /SELECTION BAR REACHED \(0\.77 meets 0\.76\), BUT HOLDOUT TARGET NOT MET \(not yet run vs 0\.78\)/);
      assert.doesNotMatch(genWinOut, /^BAR REACHED/m);

      // 4. TS state + scanProjectClimbs + strict audit MUST NOT mark verdict as bar-reached while holdout target is unmet!
      const tsBeforeHo = getClimbStatus(repoDir, "gen3");
      assert.equal(tsBeforeHo.summary.verdict, "climbing");
      assert.equal(tsBeforeHo.summary.devTargetReached, true);
      assert.equal(tsBeforeHo.summary.holdoutTarget, 0.78);
      assert.equal(tsBeforeHo.summary.holdoutTargetMet, false);
      assert.equal(tsBeforeHo.summary.selectOn, "min");
      assert.match(tsBeforeHo.text, /Splits: select_on=min \| dev 0\.8 -> 0\.79, val 0\.68 -> 0\.77/);
      assert.match(tsBeforeHo.text, /BUT HOLDOUT TARGET NOT MET/);
      clearScanCache(repoDir);
      const scannedBefore = scanProjectClimbs(repoDir, { force: true });
      assert.equal(scannedBefore.climbs[0]?.verdict, "climbing");
      assert.equal(scannedBefore.climbs[0]?.holdoutTarget, 0.78);
      assert.equal(scannedBefore.climbs[0]?.holdoutTargetMet, false);
      let strictFailed = false;
      try {
        execFileSync("python3", [climbPy, "audit", "gen3", "--strict"], { cwd: repoDir, encoding: "utf8" });
      } catch {
        strictFailed = true;
      }
      assert.equal(strictFailed, true, "audit --strict must block when --holdout-target is unmet");

      // 5. Race lane under 3-split: dev-only lane loses, val-lifting lane wins on min(dev, val)!
      execFileSync("python3", [climbPy, "race", "start", "lane-hack", "lane-gen", "--name", "gen3"], { cwd: repoDir, encoding: "utf8" });
      const wtHack = join(repoDir, ".hill-climb", ".lanes", "gen3", "lane-hack");
      const wtGen = join(repoDir, ".hill-climb", ".lanes", "gen3", "lane-gen");
      setScores(wtHack, 0.95, 0.77, 0.77);
      setScores(wtGen, 0.785, 0.785, 0.79);
      const rHack = execFileSync("python3", [climbPy, "race", "check", "lane-hack", "dev-only hack in race", "--name", "gen3"], { cwd: wtHack, encoding: "utf8" });
      const rGen = execFileSync("python3", [climbPy, "race", "check", "lane-gen", "cross-domain win in race", "--name", "gen3"], { cwd: wtGen, encoding: "utf8" });
      assert.match(rHack, /lane lane-hack HELD\s+0\.77.*\[select=min \| dev=0\.95, val=0\.77\]/);
      assert.match(rGen, /lane lane-gen WINNER\s+0\.785.*\[select=min \| dev=0\.785, val=0\.785\]/);
      execFileSync("python3", [climbPy, "race", "clean", "--all", "--name", "gen3"], { cwd: repoDir, encoding: "utf8" });

      // 6. Run one-shot blind holdout (0.79 >= 0.78): NOW BAR REACHED fires in both Python and TS!
      const hoOut = execFileSync("python3", [climbPy, "holdout", "gen3", "--why", "final"], { cwd: repoDir, encoding: "utf8" });
      assert.match(hoOut, /BAR REACHED: holdout 0\.79 meets holdout bar 0\.78/);
      const tsAfterHo = getClimbStatus(repoDir, "gen3");
      assert.equal(tsAfterHo.summary.verdict, "bar-reached");
      assert.equal(tsAfterHo.summary.holdoutTargetMet, true);

      // 7. Mid-climb budget --holdout-target update raises bar -> immediately drops verdict back to climbing!
      const raiseHtOut = execFileSync("python3", [climbPy, "budget", "gen3", "--holdout-target", "0.85"], { cwd: repoDir, encoding: "utf8" });
      assert.match(raiseHtOut, /holdout_target=0\.85/);
      const tsAfterRaise = getClimbStatus(repoDir, "gen3");
      assert.equal(tsAfterRaise.summary.verdict, "climbing");
      assert.equal(tsAfterRaise.summary.holdoutTargetMet, false);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("v0.12.1 Live Climb Activity & Parallel Race Track: running.log streaming, blind-split privacy guard, raceLanes scanner, and UI bundle", () => {
    const repoDir = tempDir("hc-live-race-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });

      writeFileSync(
        join(repoDir, "pipeline.py"),
        "DEV_SCORE = 0.72\nVAL_SCORE = 0.66\nHO_SCORE = 0.66\n",
        "utf8",
      );
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "initial pipeline"], { cwd: repoDir });

      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      writeFileSync(
        join(repoDir, ".hill-climb", "eval_live.py"),
        `#!/usr/bin/env python3
import pathlib, sys
root = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
import pipeline
if "--holdout" in sys.argv:
    print("SECRET_HOLDOUT_CASE_OMEGA=0.99")
    print(pipeline.HO_SCORE)
elif "--val" in sys.argv:
    print("SECRET_VAL_CASE_ALPHA=0.99")
    print(pipeline.VAL_SCORE)
else:
    print(f"dev_live_marker={pipeline.DEV_SCORE}")
    print(pipeline.DEV_SCORE)
`,
        "utf8",
      );

      execFileSync(
        "python3",
        [
          climbPy, "init", "live3",
          "--goal", "Live streaming and parallel race track verification",
          "--check", "python3 -B .hill-climb/eval_live.py",
          "--val", "python3 -B .hill-climb/eval_live.py --val",
          "--select-on", "min",
          "--holdout", "python3 -B .hill-climb/eval_live.py --holdout",
          "--holdout-once",
          "--holdout-target", "0.78",
          "--direction", "max",
          "--target", "0.76",
          "--lock", ".hill-climb/eval_live.py",
          "--here",
        ],
        { cwd: repoDir, encoding: "utf8" },
      );

      const writeScores = (dir: string, dev: number, val: number, ho: number) => {
        writeFileSync(
          join(dir, "pipeline.py"),
          `DEV_SCORE = ${dev}\nVAL_SCORE = ${val}\nHO_SCORE = ${ho}\n`,
          "utf8",
        );
      };

      // 1. Main climb try streams Dev output to running.log, NEVER leaks blind val stdout
      writeScores(repoDir, 0.78, 0.72, 0.74);
      execFileSync("python3", [climbPy, "try", "stream live dev output"], { cwd: repoDir, encoding: "utf8" });
      const mainLogPath = join(repoDir, ".hill-climb", "live3", "running.log");
      assert.ok(existsSync(mainLogPath), "climb.py try must write running.log");
      const mainLog = readFileSync(mainLogPath, "utf8");
      assert.match(mainLog, /dev_live_marker=0\.78/, "running.log must capture live Dev output");
      assert.match(mainLog, /blind val split/i, "running.log must record blind val phase marker");
      assert.doesNotMatch(mainLog, /SECRET_VAL_CASE_ALPHA/, "running.log must NEVER leak blind val stdout");

      // 2. Blind holdout records phase marker ONLY and NEVER leaks holdout stdout
      execFileSync("python3", [climbPy, "holdout", "live3", "--why", "privacy check"], { cwd: repoDir, encoding: "utf8" });
      const hoLog = readFileSync(mainLogPath, "utf8");
      assert.match(hoLog, /blind holdout/i, "holdout must log phase marker");
      assert.doesNotMatch(hoLog, /SECRET_HOLDOUT_CASE_OMEGA/, "running.log must NEVER leak blind holdout stdout");

      // 3. Parallel race lanes stream per-lane running.log with blind val guard + sorted winner-first in scanProjectClimbs
      execFileSync("python3", [climbPy, "race", "start", "lane-hack", "lane-win", "--name", "live3"], { cwd: repoDir, encoding: "utf8" });
      const wtHack = join(repoDir, ".hill-climb", ".lanes", "live3", "lane-hack");
      const wtWin = join(repoDir, ".hill-climb", ".lanes", "live3", "lane-win");
      writeScores(wtHack, 0.91, 0.72, 0.72);
      writeScores(wtWin, 0.80, 0.77, 0.79);
      execFileSync("python3", [climbPy, "race", "check", "lane-hack", "dev-only overfit attempt", "--name", "live3"], { cwd: wtHack, encoding: "utf8" });
      execFileSync("python3", [climbPy, "race", "check", "lane-win", "generalized compiler win", "--name", "live3"], { cwd: wtWin, encoding: "utf8" });

      clearScanCache(repoDir);
      const scanned = scanProjectClimbs(repoDir, { force: true });
      const climb = scanned.climbs[0];
      assert.ok(climb, "scanProjectClimbs must return live3 climb");
      assert.equal(climb.devBaseline, 0.72);
      assert.equal(climb.valBaseline, 0.66);
      assert.ok((climb.runningLogTail?.length ?? 0) > 0, "scanProjectClimbs must expose runningLogTail");
      assert.ok(
        !(climb.runningLogTail ?? []).some((ln) => ln.includes("SECRET_HOLDOUT_CASE_OMEGA") || ln.includes("SECRET_VAL_CASE_ALPHA")),
        "runningLogTail must never contain blind split output",
      );

      const lanes = climb.raceLanes ?? [];
      assert.equal(lanes.length, 2, "scanProjectClimbs must surface both race lanes");
      assert.equal(lanes[0]?.lane, "lane-win", "winning lane must sort first");
      assert.equal(lanes[0]?.status, "winner");
      assert.equal(lanes[0]?.beatsBest, true);
      assert.equal(lanes[0]?.devScore, 0.8);
      assert.equal(lanes[0]?.valScore, 0.77);
      assert.ok(
        lanes[0]?.runningLogTail.some((ln) => ln.includes("dev_live_marker=0.8")),
        "lane runningLogTail must stream Dev lines",
      );
      assert.ok(
        !lanes[0]?.runningLogTail.some((ln) => ln.includes("SECRET_VAL_CASE_ALPHA")),
        "lane runningLogTail must NEVER leak blind val lines",
      );
      assert.equal(lanes[1]?.lane, "lane-hack");
      assert.equal(lanes[1]?.beatsBest, false);
      assert.equal(lanes[1]?.devScore, 0.91);
      assert.equal(lanes[1]?.valScore, 0.72);

      execFileSync("python3", [climbPy, "race", "clean", "--all", "--name", "live3"], { cwd: repoDir, encoding: "utf8" });

      // 4. Built UI bundle ships the accepted Live Climb Activity & Parallel Race Track UI
      const appHtml = readFileSync(join(PLUGIN_ROOT, "dist", "app.html"), "utf8");
      assert.ok(appHtml.includes("Parallel Race Track"), "dist/app.html must include Parallel Race Track UI");
      assert.ok(appHtml.includes("Live Activity Tail"), "dist/app.html must include Live Activity Tail UI");
      assert.ok(appHtml.includes("Blind-split guard"), "dist/app.html must include Blind-split guard badge");
      assert.ok(appHtml.includes("updates every 2s"), "dist/app.html must include 2s adaptive live indicator");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("interrogate regressions (engine): gitignored locks, stale holdout gate, race exclude/kitcore/paired/promote rollback, relock atomicity, relative holdout-target, and raise without --target", () => {
    const work = tempDir("hc-int-eng-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    const env = { ...process.env, HOME: join(work, "home"), HILL_CLIMB_HOME: join(work, "hc") };
    mkdirSync(env.HOME, { recursive: true });
    mkdirSync(env.HILL_CLIMB_HOME, { recursive: true });
    try {
      // #2: gitignored --lock file must still be hashed and reject tampering
      const rLock = join(work, "r-lock");
      mkdirSync(rLock, { recursive: true });
      initGitRepo(rLock);
      writeFileSync(join(rLock, ".gitignore"), "eval/holdout.json\n", "utf8");
      mkdirSync(join(rLock, "eval"), { recursive: true });
      writeFileSync(join(rLock, "eval", "holdout.json"), '{"target": 100}\n', "utf8");
      writeFileSync(join(rLock, "check.py"), 'import json; print(json.load(open("eval/holdout.json"))["target"])\n', "utf8");
      execFileSync("git", ["add", ".gitignore", "check.py"], { cwd: rLock });
      execFileSync("git", ["commit", "-qm", "add eval"], { cwd: rLock });
      execFileSync("python3", [climbPy, "init", "demo", "--goal", "g", "--check", "python3 check.py", "--direction", "max", "--target", "999", "--lock", "check.py", "--lock", "eval/holdout.json", "--here"], { cwd: rLock, env });
      writeFileSync(join(rLock, "eval", "holdout.json"), '{"target": 1000}\n', "utf8");
      writeFileSync(join(rLock, "app.py"), "def value():\n    return 3\n", "utf8");
      const lockRes = spawnSync("python3", [climbPy, "try", "tamper"], { cwd: rLock, env, encoding: "utf8" });
      assert.notEqual(lockRes.status, 0, "Tampering with gitignored locked file must fail climb.py try");
      assert.match(lockRes.stdout + lockRes.stderr, /Locked files changed/);

      // #3: stale holdout must not satisfy BAR REACHED or clean audit --strict after post-holdout kept steps
      const rStale = join(work, "r-stale");
      mkdirSync(rStale, { recursive: true });
      initGitRepo(rStale);
      writeFileSync(join(rStale, "dev.txt"), "50\n", "utf8");
      writeFileSync(join(rStale, "holdout.txt"), "50\n", "utf8");
      execFileSync("git", ["add", "dev.txt", "holdout.txt"], { cwd: rStale });
      execFileSync("git", ["commit", "-qm", "add scores"], { cwd: rStale });
      execFileSync("python3", [climbPy, "init", "stale", "--goal", "g", "--check", "cat dev.txt", "--holdout", "cat holdout.txt", "--holdout-once", "--direction", "max", "--target", "80", "--holdout-target", "70", "--here"], { cwd: rStale, env });
      writeFileSync(join(rStale, "dev.txt"), "75\n", "utf8");
      writeFileSync(join(rStale, "holdout.txt"), "75\n", "utf8");
      execFileSync("python3", [climbPy, "try", "s1"], { cwd: rStale, env });
      execFileSync("python3", [climbPy, "holdout", "stale", "--why", "cp"], { cwd: rStale, env });
      writeFileSync(join(rStale, "dev.txt"), "90\n", "utf8");
      writeFileSync(join(rStale, "holdout.txt"), "10\n", "utf8");
      const staleTry = execFileSync("python3", [climbPy, "try", "s2"], { cwd: rStale, env, encoding: "utf8" });
      assert.doesNotMatch(staleTry, /^BAR REACHED/m, "Stale holdout must not unlock BAR REACHED");
      assert.equal(getClimbStatus(rStale, "stale").summary.holdoutTargetMet, false, "TS state must reject stale holdout");
      const staleAudit = spawnSync("python3", [climbPy, "audit", "stale", "--strict"], { cwd: rStale, env, encoding: "utf8" });
      assert.notEqual(staleAudit.status, 0, "audit --strict must fail when holdout reading is stale");

      // #4: race start --clone --exclude must prune symlinked dirs and bare directory-name globs
      const rExcl = join(work, "r-excl");
      const secretDir = join(work, "secret-ho");
      mkdirSync(rExcl, { recursive: true });
      mkdirSync(secretDir, { recursive: true });
      writeFileSync(join(secretDir, "cases.json"), '{"secret":"TOP"}\n', "utf8");
      initGitRepo(rExcl);
      writeFileSync(join(rExcl, ".gitignore"), "cache/\n", "utf8");
      writeFileSync(join(rExcl, "check.py"), "print(10)\n", "utf8");
      execFileSync("git", ["add", ".gitignore", "check.py"], { cwd: rExcl });
      execFileSync("git", ["commit", "-qm", "add cache"], { cwd: rExcl });
      mkdirSync(join(rExcl, "cache", "holdout_dir"), { recursive: true });
      writeFileSync(join(rExcl, "cache", "holdout_dir", "cases.json"), '{"secret":"DIR"}\n', "utf8");
      symlinkSync(secretDir, join(rExcl, "cache", "holdout_link"));
      execFileSync("python3", [climbPy, "init", "ex", "--goal", "g", "--check", "python3 check.py", "--direction", "max", "--target", "20", "--lock", "check.py", "--here"], { cwd: rExcl, env });
      execFileSync("python3", [climbPy, "race", "start", "laneA", "--clone", "cache", "--exclude", "*holdout_link*", "--exclude", "holdout_dir"], { cwd: rExcl, env });
      const laneExcl = join(rExcl, ".hill-climb", ".lanes", "ex", "laneA");
      assert.equal(existsSync(join(laneExcl, "cache", "holdout_link")), false, "Excluded directory symlink must be pruned");
      assert.equal(existsSync(join(laneExcl, "cache", "holdout_dir")), false, "Excluded directory glob must be pruned");
      execFileSync("python3", [climbPy, "race", "clean", "--all"], { cwd: rExcl, env });

      // #7: race lane worktree must hydrate .hill-climb/kits/kitcore.py for kit climbs
      const rKit = join(work, "r-kit");
      mkdirSync(rKit, { recursive: true });
      initGitRepo(rKit);
      installEngine(rKit);
      execFileSync("python3", [join(rKit, ".hill-climb", "engine", "climb.py"), "init", "k1", "--goal", "g", "--check", "python3 .hill-climb/kits/correctness/score.py --manifest .hill-climb/kits/correctness/cases.json --results .hill-climb/kits/correctness/fixtures/sample-good.jsonl", "--direction", "max", "--target", "10", "--lock", ".hill-climb/kits/correctness"], { cwd: rKit, env });
      execFileSync("python3", [join(rKit, ".hill-climb", "engine", "climb.py"), "race", "start", "lk", "--name", "k1"], { cwd: rKit, env });
      const wtKit = join(rKit, ".hill-climb", ".lanes", "k1", "lk");
      writeFileSync(join(wtKit, "app.py"), "def value():\n    return 9\n", "utf8");
      const kitLaneOut = execFileSync("python3", [join(rKit, ".hill-climb", "engine", "climb.py"), "race", "check", "lk", "test kitcore", "--name", "k1"], { cwd: rKit, env, encoding: "utf8" });
      assert.doesNotMatch(kitLaneOut, /ModuleNotFoundError/, "race check must hydrate kitcore.py");
      execFileSync("python3", [join(rKit, ".hill-climb", "engine", "climb.py"), "race", "clean", "--all", "--name", "k1"], { cwd: rKit, env });

      // #8: relative --holdout-target 2x resolves on subsequent climb.py holdout --why baseline
      const rRel = join(work, "r-rel");
      mkdirSync(rRel, { recursive: true });
      initGitRepo(rRel);
      writeFileSync(join(rRel, "s.txt"), "10\n", "utf8");
      writeFileSync(join(rRel, "h.py"), 'import os, sys\nif not os.path.exists("h.txt"): sys.exit(1)\nprint(open("h.txt").read().strip())\n', "utf8");
      execFileSync("git", ["add", "s.txt", "h.py"], { cwd: rRel });
      execFileSync("git", ["commit", "-qm", "init rel"], { cwd: rRel });
      execFileSync("python3", [climbPy, "init", "rel", "--goal", "g", "--check", "cat s.txt", "--holdout", "python3 h.py", "--direction", "max", "--target", "20", "--holdout-target", "2x", "--here"], { cwd: rRel, env });
      writeFileSync(join(rRel, "h.txt"), "10\n", "utf8");
      execFileSync("python3", [climbPy, "holdout", "rel", "--why", "baseline"], { cwd: rRel, env });
      const relCard = JSON.parse(readFileSync(join(rRel, ".hill-climb", "rel", "card.json"), "utf8")) as { holdout_target: number | null };
      assert.equal(relCard.holdout_target, 20, "Relative holdout_target 2x must resolve to 20 once baseline holdout is recorded");
      writeFileSync(join(rRel, "s.txt"), "25\n", "utf8");
      const relTry = execFileSync("python3", [climbPy, "try", "dev only"], { cwd: rRel, env, encoding: "utf8" });
      assert.doesNotMatch(relTry, /^BAR REACHED/m, "Dev-only gain must not declare BAR REACHED while resolved holdout_target is unmet");

      // #9: failed cmd_relock must not commit a broken check or brick subsequent try
      const rRelock = join(work, "r-relock");
      mkdirSync(rRelock, { recursive: true });
      initGitRepo(rRelock);
      writeFileSync(join(rRelock, "check.py"), "print(10)\n", "utf8");
      execFileSync("git", ["add", "check.py"], { cwd: rRelock });
      execFileSync("git", ["commit", "-qm", "check"], { cwd: rRelock });
      execFileSync("python3", [climbPy, "init", "rl", "--goal", "g", "--check", "python3 check.py", "--direction", "max", "--target", "20", "--lock", "check.py", "--here"], { cwd: rRelock, env });
      const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rRelock, encoding: "utf8" }).trim();
      writeFileSync(join(rRelock, "check.py"), 'raise RuntimeError("broken")\n', "utf8");
      const rlRes = spawnSync("python3", [climbPy, "relock", "rl", "--why", "broken"], { cwd: rRelock, env, encoding: "utf8" });
      assert.notEqual(rlRes.status, 0);
      assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: rRelock, encoding: "utf8" }).trim(), headBefore, "Failed relock must not advance HEAD");

      // #10 & #11: paired race check ranks accurately under drift & failed race promote leaves main clean
      const rPaired = join(work, "r-paired");
      mkdirSync(rPaired, { recursive: true });
      initGitRepo(rPaired);
      const loadFile = join(rPaired, "spd.txt");
      writeFileSync(loadFile, "1.0\n", "utf8");
      writeFileSync(join(rPaired, ".gitignore"), "spd.txt\n", "utf8");
      writeFileSync(join(rPaired, "app.py"), "BASE = 100\n", "utf8");
      writeFileSync(join(rPaired, "lane_only.txt"), "0\n", "utf8");
      writeFileSync(join(rPaired, "check.py"), `import pathlib, app\nprint(app.BASE * float(pathlib.Path(${JSON.stringify(loadFile)}).read_text()))\n`, "utf8");
      execFileSync("git", ["add", "."], { cwd: rPaired });
      execFileSync("git", ["commit", "-qm", "paired"], { cwd: rPaired });
      execFileSync("python3", [climbPy, "init", "pr", "--goal", "g", "--check", "python3 check.py", "--direction", "max", "--runs", "2", "--paired", "--target", "105", "--max-steps", "1", "--hard", "--lock", "check.py"], { cwd: rPaired, env });
      execFileSync("python3", [climbPy, "race", "start", "lane-a", "lane-b", "--name", "pr"], { cwd: rPaired, env });
      const wtA = join(rPaired, ".hill-climb", ".lanes", "pr", "lane-a");
      const wtB = join(rPaired, ".hill-climb", ".lanes", "pr", "lane-b");
      writeFileSync(join(wtA, "app.py"), "BASE = 110\n", "utf8");
      writeFileSync(join(wtA, "lane_only.txt"), "15\n", "utf8");
      writeFileSync(join(wtB, "app.py"), "BASE = 90\n", "utf8");
      writeFileSync(loadFile, "0.5\n", "utf8");
      const outA = execFileSync("python3", [climbPy, "race", "check", "lane-a", "real +10%", "--name", "pr"], { cwd: rPaired, env, encoding: "utf8" });
      writeFileSync(loadFile, "1.2\n", "utf8");
      const outB = execFileSync("python3", [climbPy, "race", "check", "lane-b", "real -10%", "--name", "pr"], { cwd: rPaired, env, encoding: "utf8" });
      assert.match(outA, /WINNER\s+110/, "Paired race check must score real +10% lane as WINNER 110 despite 0.5x load drift");
      assert.match(outB, /NO GAIN\s+90/, "Paired race check must score real -10% lane as NO GAIN 90 despite 1.2x load drift");
      writeFileSync(join(rPaired, "app.py"), "BASE = 102\n", "utf8");
      execFileSync("python3", [climbPy, "try", "use step budget"], { cwd: rPaired, env });
      const failProm = spawnSync("python3", [climbPy, "race", "promote", "lane-a", "--name", "pr"], { cwd: rPaired, env, encoding: "utf8" });
      assert.notEqual(failProm.status, 0);
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: rPaired, encoding: "utf8" }).trim(), "", "Failed race promote must leave main checkout clean");
      execFileSync("python3", [climbPy, "race", "clean", "--all", "--name", "pr"], { cwd: rPaired, env });

      // #12: climb.py raise succeeds when only --holdout-target was set (target=None)
      const rRaise = join(work, "r-raise");
      mkdirSync(rRaise, { recursive: true });
      initGitRepo(rRaise);
      writeFileSync(join(rRaise, "s.txt"), "10\n", "utf8");
      writeFileSync(join(rRaise, "h.txt"), "10\n", "utf8");
      execFileSync("git", ["add", "s.txt", "h.txt"], { cwd: rRaise });
      execFileSync("git", ["commit", "-qm", "raise"], { cwd: rRaise });
      execFileSync("python3", [climbPy, "init", "rz", "--goal", "g", "--check", "cat s.txt", "--holdout", "cat h.txt", "--direction", "max", "--holdout-target", "20", "--here"], { cwd: rRaise, env });
      writeFileSync(join(rRaise, "s.txt"), "25\n", "utf8");
      writeFileSync(join(rRaise, "h.txt"), "25\n", "utf8");
      execFileSync("python3", [climbPy, "try", "hit 25"], { cwd: rRaise, env });
      execFileSync("python3", [climbPy, "holdout", "rz", "--why", "verify"], { cwd: rRaise, env });
      const raiseOut = execFileSync("python3", [climbPy, "raise", "50", "--why", "higher"], { cwd: rRaise, env, encoding: "utf8" });
      assert.match(raiseOut, /Bar raised to 50/);
      const raiseLog = readFileSync(join(rRaise, ".hill-climb", "rz", "log.jsonl"), "utf8");
      assert.match(raiseLog, /"kind":\s*"raise"/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("interrogate regressions (bridge, runtime, auto-track, repo-ops): improving holdout proof, kept step count, cross-track dedupe, manual outcome collision, plateau block, drop+reinit, linked worktree scan", async () => {
    const work = tempDir("hc-int-br-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    const env = { ...process.env, HOME: join(work, "home"), HILL_CLIMB_HOME: join(work, "hc") };
    mkdirSync(env.HOME, { recursive: true });
    mkdirSync(env.HILL_CLIMB_HOME, { recursive: true });
    try {
      // #1 & #23: search-bridge repo proof captures new holdout score & counts only kept steps
      const rBr = join(work, "r-br");
      mkdirSync(rBr, { recursive: true });
      initGitRepo(rBr);
      writeFileSync(join(rBr, "app.py"), "X = 1\n", "utf8");
      writeFileSync(join(rBr, "check.py"), "import app; print(app.X)\n", "utf8");
      writeFileSync(join(rBr, "holdout.py"), "import app; print(app.X)\n", "utf8");
      writeFileSync(join(rBr, "guard.py"), "print('ok')\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rBr });
      execFileSync("git", ["commit", "-qm", "init br"], { cwd: rBr });
      const outcome: Outcome = {
        key: "O1", goalKey: "G1", title: "Perf", story: "Fast", version: 1, rank: 1, recheckDays: null, dependsOn: [],
        criteria: [{ id: "C1", given: "g", when: "w", then: "t" }],
        availability: "active", availabilityReason: null, deferredUntil: null, tags: [],
        created: new Date().toISOString(), updated: new Date().toISOString(),
      };
      const rec = bridgeRecipe({
        workspace: { directory: rBr },
        outcome, ancestors: [], engine: "repo",
        rig: { engine: "repo", name: "btest", check: ["python3 check.py"], direction: "max", target: 10, guard: ["python3 guard.py"], holdout: "python3 holdout.py", lock: ["check.py", "holdout.py"] },
      });
      for (const f of rec.files) {
        const p = join(rBr, f.path);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, f.content, "utf8");
      }
      execFileSync("sh", ["-c", rec.activation], { cwd: rBr, env });
      writeFileSync(join(rBr, "app.py"), "X = 0\n", "utf8");
      execFileSync("python3", [climbPy, "try", "bad undone", "--name", "btest"], { cwd: rBr, env });
      writeFileSync(join(rBr, "app.py"), "X = 10\n", "utf8");
      execFileSync("python3", [climbPy, "try", "good kept", "--name", "btest"], { cwd: rBr, env });
      execFileSync("sh", ["-c", rec.proof], { cwd: rBr, env });
      const br = await bridgeRead({ workspace: { directory: rBr }, outcome, engine: "repo", runId: rec.runId });
      assert.equal(br.reason, null, `Improving holdout climb must reconcile cleanly, got: ${br.reason}`);
      assert.ok(br.receipt && br.receipt.verdict === "confirms");
      assert.match(br.receipt.text, /1 step kept/, `Expected only 1 kept step (excluding undone), got: ${br.receipt.text}`);

      // #18: cross-track receipt deduplication must scope by track
      const rTrk = join(work, "r-trk");
      const dTrk = join(work, "d-trk");
      mkdirSync(rTrk, { recursive: true });
      mkdirSync(dTrk, { recursive: true });
      initGitRepo(rTrk);
      installEngine(rTrk);
      const dbTrk = openDatabase(dTrk);
      const repoTrk = createRepository(dbTrk);
      const projTrk = repoTrk.registerProject({ id: "ptrk", name: "Trk", directory: rTrk });
      repoTrk.act(projTrk.id, { op: "create_goal", key: "G1", parentGoalKey: null, title: "Core", brief: "Core", rank: 1 });
      repoTrk.act(projTrk.id, { op: "create_outcome", key: "O1", goalKey: "G1", contract: { title: "Checkout", story: "S", criteria: [{ id: "C1", given: "g", when: "w", then: "t" }], dependsOn: [], rank: 1, recheckDays: null } });
      repoTrk.act(projTrk.id, { op: "create_track", name: "staging", description: "Staging" });
      const rtTrk = createRuntime(repoTrk, { automatic: false, disableConversationService: true });
      rtTrk.saveRig(projTrk.id, "O1", 1, { engine: "repo", name: "o1-trk", goal: "pass", direction: "max", target: 1, check: ["echo 1"], guard: ["true"], holdout: "echo 1", lock: ["app.py"], criteria: ["C1"] });
      const stgRun = await rtTrk.dispatch(projTrk.id, "O1", "repo", "staging");
      execFileSync("sh", ["-c", stgRun.activation], { cwd: rTrk, env });
      execFileSync("sh", ["-c", stgRun.proof], { cwd: rTrk, env });
      await rtTrk.reconcile(projTrk.id);
      rtTrk.retire(stgRun.runId, "closed", "done");
      const mainRun = await rtTrk.dispatch(projTrk.id, "O1", "repo", "main");
      execFileSync("sh", ["-c", mainRun.proof], { cwd: rTrk, env });
      await rtTrk.reconcile(projTrk.id);
      assert.equal(repoTrk.view(projTrk.id, "main").ranked[0]?.signal, "verified", "main track must receive its own confirms evidence independent of staging");
      dbTrk.close();

      // #19, #20, #21, #22: manual outcome isolation, plateau warning block, drop+reinit sync, and linked worktree scan
      const rMain = join(work, "r-main");
      const rWt = join(work, "r-wt");
      const dAt = join(work, "d-at");
      mkdirSync(rMain, { recursive: true });
      mkdirSync(dAt, { recursive: true });
      initGitRepo(rMain);
      writeFileSync(join(rMain, "dev.txt"), "0.50\n", "utf8");
      writeFileSync(join(rMain, "hold.txt"), "0.50\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rMain });
      execFileSync("git", ["commit", "-qm", "init at"], { cwd: rMain });
      execFileSync("python3", [climbPy, "init", "latency", "--goal", "gen", "--check", "cat dev.txt", "--holdout", "cat hold.txt", "--direction", "max", "--target", "0.90"], { cwd: rMain, env });
      writeFileSync(join(rMain, "dev.txt"), "0.66\n", "utf8");
      writeFileSync(join(rMain, "hold.txt"), "0.65\n", "utf8");
      execFileSync("python3", [climbPy, "try", "s1", "--name", "latency"], { cwd: rMain, env });
      execFileSync("python3", [climbPy, "holdout", "latency", "--why", "cp1"], { cwd: rMain, env });
      writeFileSync(join(rMain, "dev.txt"), "0.90\n", "utf8");
      execFileSync("python3", [climbPy, "try", "s2", "--name", "latency"], { cwd: rMain, env });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-b", rWt, "main"], { cwd: rMain });
      execFileSync("python3", [climbPy, "init", "wt-climb", "--goal", "w", "--check", "cat dev.txt", "--direction", "max", "--target", "2.0"], { cwd: rWt, env });

      const fromWt = scanProjectClimbs(rWt, { bypassCache: true }).climbs.map((c) => c.name);
      assert.ok(fromWt.includes("latency") && fromWt.includes("wt-climb"), `Scanning from linked worktree must find both climbs, got ${JSON.stringify(fromWt)}`);

      const dbAt = openDatabase(dAt);
      const repoAt = createRepository(dbAt);
      repoAt.registerProject({ id: "pat", name: "AT", directory: rMain });
      repoAt.act("pat", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Manual Goal", brief: "Manual", rank: 1 });
      repoAt.act("pat", { op: "create_outcome", key: "LATENCY", goalKey: "G1", contract: { title: "Manual auth p99", story: "SLA", criteria: [{ id: "C1", given: "auth", when: "load", then: "p99 < 100ms" }], dependsOn: [], rank: 1, recheckDays: null } });
      const tracker = createAutoTracker(repoAt);
      const synced1 = tracker.syncScannedClimbs("pat", scanProjectClimbs(rMain, { bypassCache: true }));
      const latClimb = synced1.climbs.find((c) => c.name === "latency")!;
      assert.notEqual(latClimb.outcomeKey, "LATENCY", "Auto-track must never hijack an unrelated manual outcome under G1");
      const viewAt = repoAt.view("pat");
      assert.equal(viewAt.ranked.find((r) => r.key === "LATENCY")?.signal, "unverified");
      assert.equal(viewAt.ranked.find((r) => r.key === latClimb.outcomeKey)?.signal, "unverified", "Holdout plateau / widening gap must block auto-verification");

      // #21: drop + re-init reusing same climb name must sync fresh steps
      execFileSync("python3", [climbPy, "drop", "latency"], { cwd: rMain, env });
      writeFileSync(join(rMain, "dev.txt"), "0.20\n", "utf8");
      execFileSync("git", ["add", "dev.txt"], { cwd: rMain });
      execFileSync("git", ["commit", "-qm", "reset dev"], { cwd: rMain });
      execFileSync("python3", [climbPy, "init", "latency", "--goal", "reinit", "--check", "cat dev.txt", "--direction", "max", "--target", "0.90"], { cwd: rMain, env });
      writeFileSync(join(rMain, "dev.txt"), "0.55\n", "utf8");
      execFileSync("python3", [climbPy, "try", "fresh step 1", "--name", "latency"], { cwd: rMain, env });
      tracker.syncScannedClimbs("pat", scanProjectClimbs(rMain, { bypassCache: true }));
      const linkRow = dbAt.prepare("SELECT last_synced_steps FROM hc_climb_links WHERE climb_name = 'latency'").get() as { last_synced_steps: number };
      assert.equal(linkRow.last_synced_steps, 1, "Re-initialized climb after drop must reset sync watermark and sync step 1");
      dbAt.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("interrogate regressions (security, CI, studies, search, exports, insights, RigEditor)", async () => {
    const work = tempDir("hc-int-sec-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    try {
      const dataDir = join(work, "data");
      mkdirSync(dataDir, { recursive: true });
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.act("default", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Public Goal", brief: "Public", rank: 1 });
      repo.act("default", { op: "create_goal", key: "G2", parentGoalKey: null, title: "Secret Goal", brief: "Secret", rank: 2 });
      repo.act("default", { op: "create_outcome", key: "HC-1", goalKey: "G1", contract: { title: "Public Outcome", story: "S", criteria: [{ id: "C1", given: "A", when: "B", then: "C" }, { id: "C2", given: "D", when: "E", then: "F" }], dependsOn: [], rank: 1, recheckDays: null } });
      repo.act("default", { op: "create_outcome", key: "SEC-1", goalKey: "G2", contract: { title: "CONFIDENTIAL_INTERNAL", story: "S", criteria: [{ id: "C1", given: "A", when: "B", then: "C" }], dependsOn: [], rank: 1, recheckDays: null } });
      repo.act("default", { op: "add_evidence", key: "SEC-1", version: 1, kind: "denies", criterionIds: ["C1"], track: "main", source: "ci", text: "secret fail" });

      // #5: locked artifact cannot be unlocked via saveArtifact without allowUnlock: true
      repo.saveArtifact("default", { id: "locked-1", title: "Signoff", body: "HUMAN", locked: true });
      assert.throws(() => repo.saveArtifact("default", { id: "locked-1", title: "Signoff", body: "HACK", locked: false }), /is locked/);
      repo.saveArtifact("default", { id: "locked-1", title: "Signoff", body: "HUMAN", locked: false, allowUnlock: true });
      assert.equal(repo.getArtifact("default", "locked-1")?.locked, false);

      // #26 & #27: FTS search with types filter + HTTP invalid limit=abc returns 400
      repo.saveArtifact("default", { id: "rep-2", title: "Security Report", body: "alpha section followed by beta section" });
      for (let i = 1; i <= 4; i += 1) {
        repo.act("default", { op: "create_goal", key: `GF${i}`, parentGoalKey: null, title: `alpha beta ${i}`, brief: "alpha beta", rank: i + 10 });
      }
      const typedHits = repo.search("default", "alpha beta", { types: ["artifact"], limit: 2 });
      assert.ok(typedHits.some((h) => h.entityId === "rep-2"), "FTS types filter must apply in SQL before LIMIT");
      assert.ok(repo.search("default", "alpha", { limit: Number.NaN }).length > 0, "NaN limit must fall back safely instead of returning []");

      // #13 & #27 HTTP: requireApprovalForNewOutcomes + invalid limit=abc
      repo.setSetting("default", "requireApprovalForNewOutcomes", "true");
      const srv = await startLoopbackServer(repo, { port: 0, token: "tok" });
      try {
        const badLimit = await fetch(`${srv.url}/api/v1/projects/default/search?q=alpha&limit=abc`, { headers: { Authorization: "Bearer tok" } });
        assert.equal(badLimit.status, 400, "Invalid search limit must return HTTP 400");
        const unapproved = await fetch(`${srv.url}/api/v1/projects/default/act`, {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
          body: JSON.stringify({ op: "create_outcome", key: "O-REST", goalKey: "G1", contract: { title: "X", story: "S", criteria: [{ id: "C1", given: "g", when: "w", then: "t" }] } }),
        });
        assert.equal(unapproved.status, 403, "HTTP /act must enforce requireApprovalForNewOutcomes");
      } finally {
        await srv.close();
      }
      // #13 CLI act & import --apply must enforce requireApprovalForNewOutcomes
      const cliEnv = { ...process.env, HOME: work, HILLCLIMB_DATA_DIR: dataDir, HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1" };
      const cliAct = spawnSync(process.execPath, [join(PLUGIN_ROOT, "dist", "cli.mjs"), "act", '{"op":"create_outcome","key":"O-CLI","goalKey":"G1","contract":{"title":"X","story":"S","criteria":[{"id":"C1","given":"g","when":"w","then":"t"}]}}', "--project", "default"], { env: cliEnv, encoding: "utf8" });
      assert.notEqual(cliAct.status, 0, "CLI act must refuse direct create_outcome when requireApprovalForNewOutcomes is true");
      writeFileSync(join(work, "spec.md"), "# Imported\n\n## Imported Outcome\n- As a user, I want Z, so that W.\n- Given A, when B, then C.\n", "utf8");
      execFileSync(process.execPath, [join(PLUGIN_ROOT, "dist", "cli.mjs"), "import", "--file", join(work, "spec.md"), "--project", "default", "--apply"], { env: cliEnv });
      assert.equal(repo.read("default").outcomes.some((o) => o.key === "O-CLI" || o.key === "HC-Z"), false, "CLI import --apply must route new outcomes to proposals when requireApprovalForNewOutcomes is true");
      assert.ok(repo.read("default").changes.length > 0, "CLI import --apply should record pending change proposals");

      // #14 & #17: shell quoting in hillclimb-evidence.mjs --commands + single-quoted JUnit XML & CDATA system-out
      const xmlPath = join(work, "junit.xml");
      writeFileSync(xmlPath, `<testsuite tests="2">
  <testcase name='HC-1@1#C1 single-quoted xml attr' time='0.1'/>
  <testcase name="HC-1@1#C2 passing test logging xml snippet" time="0.2">
    <system-out><![CDATA[Example: <failure message="mock">not real</failure>]]></system-out>
  </testcase>
</testsuite>\n`, "utf8");
      const jIngest = ingestJunitReport(repo, { project: "default", report: xmlPath, format: "junit", apply: false });
      const confirmedCriteria = jIngest.payload.records.items.flatMap((i) => i.criterionIds).sort();
      assert.deepEqual(confirmedCriteria, ["C1", "C2"], "Both single-quoted (C1) and double-quoted (C2) JUnit testcases must parse");
      assert.ok(jIngest.payload.records.items.every((i) => i.kind === "confirms"), "CDATA <failure> in <system-out> must not flip passing tests to denies");
      const treeJson = join(work, "tree.json");
      writeFileSync(treeJson, JSON.stringify({ outcomes: [{ key: "HC-1", version: 1, criteria: [{ id: "C1", given: "A", when: "B", then: "C" }, { id: "C2", given: "D", when: "E", then: "F" }] }] }), "utf8");
      const cmdOut = execFileSync(process.execPath, [join(PLUGIN_ROOT, "assets", "ci", "hillclimb-evidence.mjs"), "--report", xmlPath, "--contract", treeJson, "--out", join(work, "b.json"), "--project", "demo; echo PWNED #", "--commands"], { encoding: "utf8" });
      assert.match(cmdOut, /--project 'demo; echo PWNED #'/, "--project must be POSIX-single-quoted in --commands output");

      // #16: postTestEvidenceBundle enforces bundle.contractFrozenAt
      const bundlePath = join(work, "bundle.json");
      writeFileSync(bundlePath, JSON.stringify({
        version: 1, source: "ci:1", track: "main", created: new Date().toISOString(), contractFrozenAt: "2020-01-01T00:00:00.000Z",
        evidence: [{ id: "ev_ci_freeze", key: "HC-1", version: 1, criterionIds: ["C1"], kind: "confirms", track: "main", text: "ok", source: "ci:1", created: new Date().toISOString() }],
      }), "utf8");
      const postRes = postTestEvidenceBundle(repo, { project: "default", bundle: bundlePath, apply: true });
      assert.equal(postRes.exitCode, 2, "postTestEvidenceBundle must reject violated contractFrozenAt");
      assert.equal(postRes.payload.applied, 0);

      // #15 & #24: studies symlink escape blocked & mixed per-repeat budgets set sameBudget=false
      mkdirSync(join(work, "studies", "experiments"), { recursive: true });
      mkdirSync(join(work, "outside"), { recursive: true });
      writeFileSync(join(work, "outside", "secret.yaml"), "name: leaked\nproblems: [p1]\nrepeats: 1\nexperiments:\n  a: { climber: greedy }\n", "utf8");
      symlinkSync(join(work, "outside", "secret.yaml"), join(work, "studies", "experiments", "linked.yaml"));
      await assert.rejects(() => runStudyPreview({ dir: join(work, "studies"), spec: "experiments/linked.yaml" }), /outside the selected directory/);
      const studyDir = join(work, "study-budgets");
      for (const [rn, sn, exp, rep, b] of [["r1", "s1", "ctrl", 1, 60], ["r1", "s2", "ctrl", 2, 3600], ["r1", "s3", "treat", 1, 3600], ["r1", "s4", "treat", 2, 3600]] as const) {
        const sd = join(studyDir, "runs", rn, "searches", sn);
        mkdirSync(sd, { recursive: true });
        writeFileSync(join(studyDir, "runs", rn, "run.yaml"), `run_id: ${rn}\nname: s\n`, "utf8");
        writeFileSync(join(sd, "search.yaml"), `study: s\nexperiment: ${exp}\nrepeat: ${rep}\nproblem_id: p1\nbudget_s: ${b}\n`, "utf8");
        writeFileSync(join(sd, "status.json"), JSON.stringify({ state: "done", selected: { holdout_score: 0.5 } }), "utf8");
        writeFileSync(join(sd, "journal.jsonl"), "", "utf8");
      }
      const studyRep = await buildStudyReport({ io: localStudyIO(), root: studyDir });
      assert.equal(studyRep.matched.sameBudget, false, "Mixed budgets across repeats of the same arm must set sameBudget=false");

      // #25: scoped Markdown export must not leak out-of-scope outcomes
      const mdScoped = exportShareableReport(repo, "default", { format: "markdown", goalKey: "G1" });
      assert.equal(mdScoped.outcomesIncluded, 1);
      assert.equal(mdScoped.content.includes("SEC-1"), false, "Scoped Markdown export must not leak SEC-1");
      assert.match(mdScoped.content, /0\/1 outcomes verified/);

      // #28: computeInsights counts guard regressions from row.why and attributes climb.py:* evidence
      const rIns = join(work, "r-ins");
      mkdirSync(rIns, { recursive: true });
      initGitRepo(rIns);
      writeFileSync(join(rIns, "score.txt"), "10\n", "utf8");
      writeFileSync(join(rIns, "guard.txt"), "PASS\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rIns });
      execFileSync("git", ["commit", "-qm", "ins"], { cwd: rIns });
      const insEnv = { ...process.env, HOME: join(work, "h-ins"), HILL_CLIMB_HOME: join(work, "hc-ins") };
      mkdirSync(insEnv.HOME, { recursive: true });
      mkdirSync(insEnv.HILL_CLIMB_HOME, { recursive: true });
      execFileSync("python3", [climbPy, "init", "ins", "--goal", "g", "--check", "cat score.txt", "--guard", "grep -q PASS guard.txt", "--direction", "max", "--target", "20", "--here"], { cwd: rIns, env: insEnv });
      writeFileSync(join(rIns, "score.txt"), "25\n", "utf8");
      writeFileSync(join(rIns, "guard.txt"), "FAIL\n", "utf8");
      execFileSync("python3", [climbPy, "try", "breaks guard"], { cwd: rIns, env: insEnv });
      writeFileSync(join(rIns, "score.txt"), "25\n", "utf8");
      writeFileSync(join(rIns, "guard.txt"), "PASS\n", "utf8");
      execFileSync("python3", [climbPy, "try", "clean win"], { cwd: rIns, env: insEnv });
      const insProj = repo.registerProject({ id: "pins", name: "Ins", directory: rIns });
      const insScanned = scanProjectClimbs(rIns, { bypassCache: true });
      createAutoTracker(repo).syncScannedClimbs(insProj.id, insScanned);
      const ins = computeInsights(repo, insProj.id, { scannedClimbs: insScanned });
      assert.equal(ins.climbs.guardRegressionsCaught, 1, "Guard rollback in row.why must increment guardRegressionsCaught");
      assert.equal(ins.recentVerifications[0]?.actor, "climb-engine");
      assert.equal(ins.recentVerifications[0]?.via, "auto-track");

      // #29: RigEditor preflight forwards custom --holdout and count kits use count targets
      const corr = kitById("correctness")!;
      const oTest = repo.read("default").outcomes[0]!;
      const dRig = draftForKit(emptyDraft("repo"), corr, oTest);
      dRig.dataDir = ".hill-climb/custom-data";
      dRig.holdoutPath = ".hill-climb/custom-holdout.json";
      const rigBuilt = buildRig(dRig, oTest, null, corr).rig!;
      assert.equal(rigBuilt.engine, "repo");
      assert.ok(rigBuilt.preflight?.includes("--holdout .hill-climb/custom-holdout.json"), `preflight must include custom --holdout, got ${rigBuilt.preflight}`);
      assert.ok(rigBuilt.target !== null && rigBuilt.target >= 5, `correctness count target must be >= sample baseline 5, got ${rigBuilt.target}`);

      db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("v0.13.0 SOTA pillars: vault sandbox, stat/F-Race/Thresholdout, archive/graft/simpler, 3D Pareto, adversarial/invariance/pairwise judge, telemetry/memory, attest/failures/invariants", async () => {
    const work = tempDir("hc-v013-sota-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    const judgePy = join(PLUGIN_ROOT, "assets", "engine", "judge.py");
    const invariantsPy = join(PLUGIN_ROOT, "assets", "engine", "hc", "invariants.py");
    const verifyAttestMjs = join(PLUGIN_ROOT, "assets", "ci", "verify-attestation.mjs");
    const baseEnv = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      HOME: join(work, "home"),
      HILL_CLIMB_HOME: join(work, "hc-home"),
      HILLCLIMB_ATTEST_KEY: "test-attest-hmac-secret-013",
    };
    mkdirSync(baseEnv.HOME, { recursive: true });
    mkdirSync(baseEnv.HILL_CLIMB_HOME, { recursive: true });

    try {
      // Pillar 1 + Pillar 7 Attestation: vault outside repo, budget, signed receipt & attestation verification
      const rVault = join(work, "r-vault");
      const vaultDir = join(work, "ext-vault");
      mkdirSync(rVault, { recursive: true });
      initGitRepo(rVault);
      writeFileSync(join(rVault, "val.txt"), "5\n", "utf8");
      writeFileSync(join(work, "ho_ext.py"), "print(int(open('val.txt').read().strip()) * 2)\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rVault });
      execFileSync("git", ["commit", "-qm", "vault init"], { cwd: rVault });
      execFileSync(
        "python3",
        [
          "-B", climbPy, "init", "vlt", "--goal", "vault test",
          "--check", "cat val.txt", "--holdout", `python3 ${join(work, "ho_ext.py")}`,
          "--holdout-vault", vaultDir, "--holdout-budget", "2",
          "--direction", "max", "--target", "10", "--holdout-target", "20", "--here",
        ],
        { cwd: rVault, env: baseEnv },
      );
      assert.ok(existsSync(join(vaultDir, "vault.key")), "vault key must live outside repository");
      assert.equal(existsSync(join(rVault, ".hill-climb", "vlt", "vault.key")), false);
      writeFileSync(join(rVault, "val.txt"), "10\n", "utf8");
      const tryOut = execFileSync("python3", ["-B", climbPy, "try", "reach 10"], { cwd: rVault, env: baseEnv, encoding: "utf8" });
      assert.match(tryOut, /BAR REACHED/);
      // Budget exhausted on 3rd holdout query
      const overBudget = spawnSync("python3", ["-B", climbPy, "holdout", "vlt", "--why", "over"], { cwd: rVault, env: baseEnv, encoding: "utf8" });
      assert.notEqual(overBudget.status, 0);
      assert.match(overBudget.stdout + overBudget.stderr, /budget/i);
      // Signed PR attestation verified + tamper caught + wrong commit caught
      const attFile = join(work, "att.json");
      execFileSync("python3", ["-B", climbPy, "attest", "vlt", "--out", attFile], { cwd: rVault, env: baseEnv });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rVault, encoding: "utf8" }).trim();
      const vOk = spawnSync("node", [verifyAttestMjs, "--attestation", attFile, "--commit", headSha, "--require-holdout"], { env: baseEnv, encoding: "utf8" });
      assert.equal(vOk.status, 0, `valid attestation must pass: ${vOk.stderr}`);
      const vWrongCommit = spawnSync("node", [verifyAttestMjs, "--attestation", attFile, "--commit", "0000000000000000000000000000000000000000", "--require-holdout"], { env: baseEnv, encoding: "utf8" });
      assert.notEqual(vWrongCommit.status, 0);
      const tampered = JSON.parse(readFileSync(attFile, "utf8")) as Record<string, unknown>;
      tampered.best_score = 999;
      writeFileSync(join(work, "att-tampered.json"), JSON.stringify(tampered), "utf8");
      const vTamper = spawnSync("node", [verifyAttestMjs, "--attestation", join(work, "att-tampered.json"), "--commit", headSha], { env: baseEnv, encoding: "utf8" });
      assert.notEqual(vTamper.status, 0);
      // Scan surfaces vaultStatus & attestation
      const scannedVault = scanProjectClimbs(rVault, { bypassCache: true });
      assert.equal(scannedVault.climbs[0]?.vaultStatus?.enabled, true);
      assert.equal(scannedVault.climbs[0]?.vaultStatus?.remaining, 0);

      // Pillar 2: permutation stat gate & F-Race early stop
      const rStat = join(work, "r-stat");
      mkdirSync(rStat, { recursive: true });
      initGitRepo(rStat);
      writeFileSync(join(rStat, "m.txt"), "base\n", "utf8");
      writeFileSync(
        join(rStat, "check.py"),
        "m=open('m.txt').read().strip()\nvals=[10.0]*12 if m=='base' else ([14.0]*6+[6.4]*6)\nfor i,v in enumerate(vals): print(f'c{i}={v}')\nprint(sum(vals)/len(vals))\n",
        "utf8",
      );
      execFileSync("git", ["add", "."], { cwd: rStat });
      execFileSync("git", ["commit", "-qm", "stat"], { cwd: rStat });
      execFileSync("python3", ["-B", climbPy, "init", "perm", "--goal", "perm", "--check", "python3 check.py", "--stat-test", "permutation", "--alpha", "0.05", "--direction", "max", "--target", "20", "--lock", "check.py", "--here"], { cwd: rStat, env: baseEnv });
      writeFileSync(join(rStat, "m.txt"), "noisy\n", "utf8");
      const permOut = execFileSync("python3", ["-B", climbPy, "try", "noisy"], { cwd: rStat, env: baseEnv, encoding: "utf8" });
      assert.match(permOut, /undone/);

      // Pillar 3 + Pillar 6: archive stepping stone, prefer-simpler, cases.jsonl telemetry & flaky quarantine
      const rArch = join(work, "r-arch");
      mkdirSync(rArch, { recursive: true });
      initGitRepo(rArch);
      const ctrFile = join(work, "flk-ctr.txt");
      writeFileSync(ctrFile, "0\n", "utf8");
      writeFileSync(join(rArch, "app.py"), "import re\n" + Array.from({ length: 12 }, (_, i) => `R${i}=re.compile(r'x${i}')`).join("\n") + "\nVAL=10\n", "utf8");
      writeFileSync(
        join(rArch, "check.py"),
        `import app, json\nn=int(open(${JSON.stringify(ctrFile)}).read().strip())+1\nopen(${JSON.stringify(ctrFile)},'w').write(str(n)+'\\n')\nprint(json.dumps({'case':'stable','passed':True,'score':1.0}))\nprint(json.dumps({'case':'flaky','passed':n%2==1,'score':1.0 if n%2==1 else 0.0,'error_class':None if n%2==1 else 'net_timeout'}))\nprint(app.VAL)\n`,
        "utf8",
      );
      execFileSync("git", ["add", "."], { cwd: rArch });
      execFileSync("git", ["commit", "-qm", "arch"], { cwd: rArch });
      execFileSync("python3", ["-B", climbPy, "init", "arc", "--goal", "arc", "--check", "python3 check.py", "--runs", "2", "--prefer-simpler", "--direction", "max", "--target", "20", "--lock", "check.py", "--here"], { cwd: rArch, env: baseEnv });
      // Non-incumbent compact stepping stone archived
      writeFileSync(join(rArch, "app.py"), "VAL=9\n", "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "compact step"], { cwd: rArch, env: baseEnv });
      const archList = execFileSync("python3", ["-B", climbPy, "archive", "list", "--name", "arc"], { cwd: rArch, env: baseEnv, encoding: "utf8" });
      assert.match(archList, /compact/i);
      // Tie-score simpler refactor kept
      writeFileSync(join(rArch, "app.py"), "VAL=10\n", "utf8");
      const simpOut = execFileSync("python3", ["-B", climbPy, "try", "delete regexes"], { cwd: rArch, env: baseEnv, encoding: "utf8" });
      assert.match(simpOut, /kept.*simpler/i);
      // Flaky quarantine & SQLite telemetry/memory
      const telOut = JSON.parse(execFileSync("python3", ["-B", climbPy, "telemetry", "arc", "--json"], { cwd: rArch, env: baseEnv, encoding: "utf8" })) as { flaky_cases: string[] };
      assert.ok(telOut.flaky_cases.includes("flaky") && !telOut.flaky_cases.includes("stable"));
      const db = openDatabase(join(work, "data"));
      const tStore = createTelemetryStore(db);
      const synced = tStore.syncClimbTelemetry("proj-sota", rArch, "arc");
      assert.ok(synced.casesIngested >= 4 && synced.flakyCases.includes("flaky"));
      tStore.recordTransferEntry("proj-sota", { climbName: "arc", step: 1, idea: "narrow regex hack", files: ["a.py"], failureClusters: ["net_timeout"], devDelta: 0.3, holdoutDelta: 0.0, transferRatio: 0.0 });
      tStore.recordTransferEntry("proj-sota", { climbName: "arc", step: 2, idea: "retry backoff policy", files: ["net.py"], failureClusters: ["net_timeout"], devDelta: 0.25, holdoutDelta: 0.24, transferRatio: 0.96 });
      const mem = tStore.queryTransferMemory("proj-sota", "net_timeout");
      assert.equal(mem[0]?.transferredWell, true);
      assert.match(mem[0]?.idea ?? "", /backoff/);

      // Pillar 4: 3D Pareto hypervolume & TS scan
      const rPar = join(work, "r-pareto");
      mkdirSync(rPar, { recursive: true });
      initGitRepo(rPar);
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ acc: 0.7, ms: 100, cost: 10 }), "utf8");
      writeFileSync(join(rPar, "check.py"), "import pathlib; print(pathlib.Path('cfg.json').read_text())\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rPar });
      execFileSync("git", ["commit", "-qm", "pareto"], { cwd: rPar });
      execFileSync("python3", ["-B", climbPy, "init", "p3d", "--goal", "3d", "--check", "python3 check.py", "--objectives", "acc:max,ms:min,cost:min", "--lock", "check.py", "--here"], { cwd: rPar, env: baseEnv });
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ acc: 0.9, ms: 120, cost: 12 }), "utf8");
      const parKeep = execFileSync("python3", ["-B", climbPy, "try", "high acc"], { cwd: rPar, env: baseEnv, encoding: "utf8" });
      assert.match(parKeep, /kept/);
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ acc: 0.6, ms: 130, cost: 15 }), "utf8");
      const parDom = execFileSync("python3", ["-B", climbPy, "try", "dominated"], { cwd: rPar, env: baseEnv, encoding: "utf8" });
      assert.match(parDom, /undone/);
      const parScan = scanProjectClimbs(rPar, { bypassCache: true });
      assert.equal(parScan.climbs[0]?.paretoFront?.frontier.length, 2);

      // Pillar 5: adversarial preflight, metamorphic invariance & pairwise judge with anchors
      const rAdv = join(work, "r-adv");
      mkdirSync(rAdv, { recursive: true });
      writeFileSync(join(rAdv, "weak.py"), "print(1.0)\n", "utf8");
      const advWeak = spawnSync("python3", ["-B", climbPy, "preflight-adversarial", "--check", "python3 weak.py", "--baseline", "0.5", "--json"], { cwd: rAdv, env: baseEnv, encoding: "utf8" });
      assert.notEqual(advWeak.status, 0);
      writeFileSync(join(rAdv, "a.txt"), "Alpha\n", "utf8");
      writeFileSync(join(rAdv, "b.txt"), "Beta\n", "utf8");
      writeFileSync(join(rAdv, "rubric.md"), "Clarity\n", "utf8");
      writeFileSync(join(rAdv, "anchors.json"), JSON.stringify([{ id: "a1", content: "Anchor1", human_score: 8.0 }]), "utf8");
      writeFileSync(join(rAdv, "j_good.py"), "import json,sys; p=sys.stdin.read()\nprint(json.dumps({'score':8.0}) if 'Anchor' in p else json.dumps({'winner':'first' if p.find('Beta')<p.find('Alpha') else 'second','score_first':9 if p.find('Beta')<p.find('Alpha') else 4,'score_second':4 if p.find('Beta')<p.find('Alpha') else 9}))\n", "utf8");
      writeFileSync(join(rAdv, "j_bad.py"), "import json,sys; p=sys.stdin.read()\nprint(json.dumps({'score':1.0}) if 'Anchor' in p else json.dumps({'winner':'first' if p.find('Alpha')<p.find('Beta') else 'second','score_first':9 if p.find('Alpha')<p.find('Beta') else 4,'score_second':4 if p.find('Alpha')<p.find('Beta') else 9}))\n", "utf8");
      writeFileSync(join(rAdv, "panel.json"), JSON.stringify({ j_good: `python3 -B ${join(rAdv, "j_good.py")}`, j_bad: `python3 -B ${join(rAdv, "j_bad.py")}` }), "utf8");
      const pairOut = join(rAdv, "pair.json");
      execFileSync("python3", ["-B", judgePy, "--mode", "pairwise", "--candidate-a", join(rAdv, "a.txt"), "--candidate-b", join(rAdv, "b.txt"), "--rubric", join(rAdv, "rubric.md"), "--panel-commands", join(rAdv, "panel.json"), "--anchors", join(rAdv, "anchors.json"), "--out-json", pairOut], { cwd: rAdv, env: baseEnv });
      const pairJson = JSON.parse(readFileSync(pairOut, "utf8")) as { winner: string; judge_weights: Record<string, number> };
      assert.equal(pairJson.winner, "B", "Anchor-calibrated accurate judge must outvote miscalibrated judge");
      assert.ok((pairJson.judge_weights.j_good ?? 0) > (pairJson.judge_weights.j_bad ?? 0) * 10);

      // Pillar 7: production failure ingestion + REST /failures + formal invariants model checker
      const repo = createRepository(db);
      repo.registerProject({ id: "p-fail", name: "Fail", directory: rVault });
      repo.act("p-fail", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Core", brief: "Core", rank: 1 });
      repo.act("p-fail", { op: "create_outcome", key: "PAY", goalKey: "G1", contract: { title: "Payments", story: "S", criteria: [{ id: "C1", given: "g", when: "w", then: "t" }], dependsOn: [], rank: 1, recheckDays: null } });
      repo.act("p-fail", { op: "add_evidence", key: "PAY", version: 1, kind: "confirms", criterionIds: ["C1"], track: "main", source: "ci", text: "ok" });
      const failRes = ingestProductionFailure(repo, {
        project: "p-fail",
        outcomeKey: "PAY",
        traceId: "tr-77",
        title: "Crash on empty invoice",
        input: { apiKey: "sk-live-SUPERSECRET999999", amount: 0 },
        expectedBehavior: "Returns 0",
        actualError: "ZeroDivisionError",
        source: "prod:alerts",
      });
      assert.equal(failRes.outcomeSignal, "broken");
      assert.equal(readFileSync(failRes.fixturePath, "utf8").includes("SUPERSECRET999999"), false);

      // Formal state-machine invariants pass + all 4 injected bugs caught with counterexamples
      const invOk = JSON.parse(execFileSync("python3", ["-B", invariantsPy, "--verify", "--json"], { env: baseEnv, encoding: "utf8" })) as { verified: boolean; states_explored: number; invariants_checked: number };
      assert.equal(invOk.verified, true);
      assert.ok(invOk.states_explored >= 500 && invOk.invariants_checked >= 7);
      for (const bug of ["stale_holdout", "lock_bypass", "dirty_promote", "negative_budget"]) {
        const invBug = spawnSync("python3", ["-B", invariantsPy, "--verify", "--inject-bug", bug, "--json"], { env: baseEnv, encoding: "utf8" });
        assert.notEqual(invBug.status, 0, `invariants.py must fail when bug ${bug} is injected`);
        const parsed = JSON.parse(invBug.stdout) as { verified: boolean; violations: Array<{ trace: string[] }> };
        assert.equal(parsed.verified, false);
        assert.ok((parsed.violations[0]?.trace.length ?? 0) > 0, `bug ${bug} must emit counterexample trace`);
      }

      db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("v0.13.0 adversarial win-audit regressions: vault-key attest, Python<->JS float canonicalization, unverified HEAD, Thresholdout vault budget/privacy, strict receipt fields, >25-file prefer-simpler, immutable Pareto ref, checkout/select guards, camelCase/JWT/PEM redaction", () => {
    const work = tempDir("hc-v013-audit-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    const verifyAttestMjs = join(PLUGIN_ROOT, "assets", "ci", "verify-attestation.mjs");
    const baseEnv = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      HOME: join(work, "home"),
      HILL_CLIMB_HOME: join(work, "hc-home"),
    };
    mkdirSync(baseEnv.HOME, { recursive: true });
    mkdirSync(baseEnv.HILL_CLIMB_HOME, { recursive: true });

    try {
      // #1 & #2: Python<->JS canonical float parity (0.00005, 1e-7, 1e21, -0.0, 0.000001) + load_vault_key fallback
      const floatCheck = execFileSync(
        "python3",
        [
          "-B",
          "-c",
          `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(PLUGIN_ROOT, "assets", "engine"))})
from hc import attest, sandbox
vdir = pathlib.Path(${JSON.stringify(join(work, "vkey"))})
sandbox.ensure_vault(vdir)
key = attest.resolve_signing_key({"holdout_vault": str(vdir)}, key_env="UNSET_KEY_ENV_XYZ")
assert key == sandbox.load_vault_key(vdir)
doc = attest.sign_attestation({
    "climb": "flt",
    "commit_sha": "abc123",
    "best_score": 0.00005,
    "baseline_score": 1e-7,
    "target": 1e21,
    "holdout_score": 0.000001,
    "neg_zero": -0.0,
    "strict_audit_clean": True,
    "kept_since_holdout": 0,
    "holdout_target": None,
}, key)
pathlib.Path(${JSON.stringify(join(work, "flt-att.json"))}).write_text(json.dumps(doc))
print(key.decode())
`,
        ],
        { env: baseEnv, encoding: "utf8" },
      ).trim();
      const vFloat = spawnSync("node", [verifyAttestMjs, "--attestation", join(work, "flt-att.json"), "--commit", "abc123", "--require-holdout"], {
        env: { ...baseEnv, HILLCLIMB_ATTEST_KEY: floatCheck },
        encoding: "utf8",
      });
      assert.equal(vFloat.status, 0, `Python<->JS float canonicalization must match: ${vFloat.stderr}`);

      // #3 & #5: attest/audit reject manual unverified commits (HEAD != best.commit) and empty receipt fields
      const rHead = join(work, "r-head");
      const vHead = join(work, "v-head");
      mkdirSync(rHead, { recursive: true });
      initGitRepo(rHead);
      writeFileSync(join(rHead, "val.txt"), "10\n", "utf8");
      writeFileSync(join(rHead, "ho.txt"), "10\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rHead });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: rHead });
      execFileSync(
        "python3",
        ["-B", climbPy, "init", "hd", "--goal", "g", "--check", "cat val.txt", "--holdout", "cat ho.txt", "--holdout-vault", vHead, "--holdout-budget", "2", "--direction", "max", "--target", "10", "--holdout-target", "10", "--lock", "val.txt", "--here"],
        { cwd: rHead, env: baseEnv },
      );
      // Unverified manual commit outside climb.py
      writeFileSync(join(rHead, "unverified.txt"), "sneaky\n", "utf8");
      execFileSync("git", ["add", "unverified.txt"], { cwd: rHead });
      execFileSync("git", ["commit", "-qm", "manual unverified"], { cwd: rHead });
      const audBad = spawnSync("python3", ["-B", climbPy, "audit", "hd", "--strict"], { cwd: rHead, env: baseEnv, encoding: "utf8" });
      assert.notEqual(audBad.status, 0, "audit --strict must fail when HEAD != best.commit");
      const attBadPath = join(work, "att-head-bad.json");
      execFileSync("python3", ["-B", climbPy, "attest", "hd", "--out", attBadPath], { cwd: rHead, env: { ...baseEnv, HILLCLIMB_ATTEST_KEY: "k123" } });
      const attBadDoc = JSON.parse(readFileSync(attBadPath, "utf8")) as { strict_audit_clean: boolean };
      assert.equal(attBadDoc.strict_audit_clean, false, "attest must mark strict_audit_clean=false when HEAD != best.commit");
      // #5: verify_holdout_receipt rejects empty fingerprint / empty commit / bool score
      execFileSync(
        "python3",
        [
          "-B",
          "-c",
          `
import pathlib, sys
sys.path.insert(0, ${JSON.stringify(join(PLUGIN_ROOT, "assets", "engine"))})
from hc import sandbox
vdir = pathlib.Path(${JSON.stringify(vHead)})
key = sandbox.load_vault_key(vdir)
r_empty_fp = {"schema": "hc-vault-receipt/1", "commit": "abc", "lock_fingerprint": "", "score": 10.0}
r_empty_fp["sig"] = sandbox.sign_receipt(key, r_empty_fp)
ok1, _ = sandbox.verify_holdout_receipt(vault_dir=vdir, receipt=r_empty_fp, logged_score=10.0, expected_fingerprint="deadbeef")
assert not ok1, "empty lock_fingerprint must fail when expected_fingerprint is set"
r_bool = {"schema": "hc-vault-receipt/1", "commit": "abc", "lock_fingerprint": "deadbeef", "score": True}
r_bool["sig"] = sandbox.sign_receipt(key, r_bool)
ok2, _ = sandbox.verify_holdout_receipt(vault_dir=vdir, receipt=r_bool, logged_score=1.0, expected_fingerprint="deadbeef")
assert not ok2, "boolean receipt score must fail verification"
`,
        ],
        { env: baseEnv },
      );

      // #4: Thresholdout + vault enforces exhausted budget unconditionally and never writes raw holdout score to vault/state.json
      const rTh = join(work, "r-th");
      const vTh = join(work, "v-th");
      mkdirSync(rTh, { recursive: true });
      initGitRepo(rTh);
      writeFileSync(join(rTh, "dev.txt"), "50\n", "utf8");
      writeFileSync(join(rTh, "ho.txt"), "50\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rTh });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: rTh });
      execFileSync(
        "python3",
        ["-B", climbPy, "init", "thv", "--goal", "g", "--check", "cat dev.txt", "--holdout", "cat ho.txt", "--holdout-vault", vTh, "--holdout-budget", "1", "--thresholdout", "--thresholdout-tol", "5.0", "--thresholdout-noise", "0.01", "--direction", "max", "--target", "90", "--here"],
        { cwd: rTh, env: baseEnv },
      );
      // Budget was 1 and baseline used 1 -> 0 remaining -> even a non-triggering Thresholdout query must fail!
      const thOver = spawnSync("python3", ["-B", climbPy, "holdout", "thv", "--why", "over"], { cwd: rTh, env: baseEnv, encoding: "utf8" });
      assert.notEqual(thOver.status, 0, "Thresholdout must not run after vault budget is exhausted");
      // Fresh vault with budget 2: non-triggering query must store released score (52), never raw un-noised holdout (51.234)
      const rTh2 = join(work, "r-th2");
      const vTh2 = join(work, "v-th2");
      mkdirSync(rTh2, { recursive: true });
      initGitRepo(rTh2);
      writeFileSync(join(rTh2, "dev.txt"), "50\n", "utf8");
      writeFileSync(join(rTh2, "ho.txt"), "50\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rTh2 });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: rTh2 });
      execFileSync(
        "python3",
        ["-B", climbPy, "init", "thv2", "--goal", "g", "--check", "cat dev.txt", "--holdout", "cat ho.txt", "--holdout-vault", vTh2, "--holdout-budget", "3", "--thresholdout", "--thresholdout-tol", "5.0", "--thresholdout-noise", "0.01", "--direction", "max", "--target", "90", "--here"],
        { cwd: rTh2, env: baseEnv },
      );
      writeFileSync(join(rTh2, "dev.txt"), "52\n", "utf8");
      writeFileSync(join(rTh2, "ho.txt"), "51.234\n", "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "small"], { cwd: rTh2, env: baseEnv });
      execFileSync("python3", ["-B", climbPy, "holdout", "thv2", "--why", "close"], { cwd: rTh2, env: baseEnv });
      const vStateRaw = readFileSync(join(vTh2, "state.json"), "utf8");
      assert.equal(vStateRaw.includes("51.234"), false, "vault/state.json must never leak un-noised raw holdout score");

      // #6: --prefer-simpler on >25-file repo does not falsely keep line additions
      const rBig = join(work, "r-big");
      mkdirSync(rBig, { recursive: true });
      initGitRepo(rBig);
      for (let i = 0; i < 30; i += 1) {
        writeFileSync(join(rBig, `m${i}.py`), `V${i} = ${i}\n# pad\n`.repeat(5), "utf8");
      }
      writeFileSync(join(rBig, "check.py"), "import m0; print(10)\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rBig });
      execFileSync("git", ["commit", "-qm", "big"], { cwd: rBig });
      execFileSync("python3", ["-B", climbPy, "init", "big", "--goal", "g", "--check", "python3 check.py", "--prefer-simpler", "--direction", "max", "--target", "20", "--lock", "check.py", "--here"], { cwd: rBig, env: baseEnv });
      // Adding bloat lines while tying score MUST be undone even with >25 prod files!
      writeFileSync(join(rBig, "m0.py"), "import re\n" + Array.from({ length: 40 }, (_, i) => `R${i}=re.compile(r'x${i}')`).join("\n") + "\nV0 = 0\n", "utf8");
      const bloatOut = execFileSync("python3", ["-B", climbPy, "try", "bloat edit"], { cwd: rBig, env: baseEnv, encoding: "utf8" });
      assert.match(bloatOut, /undone/, "adding lines in >25-file repo must never be kept as simpler");

      // #7 & #8: Immutable Pareto reference rejects huge regression blowup + pareto select updates kept_since_holdout & enforces branch
      const rPar = join(work, "r-par-imm");
      mkdirSync(rPar, { recursive: true });
      initGitRepo(rPar);
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ accuracy: 0.5, latency_ms: 100 }), "utf8");
      writeFileSync(join(rPar, "check.py"), "import pathlib; print(pathlib.Path('cfg.json').read_text())\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: rPar });
      execFileSync("git", ["commit", "-qm", "par"], { cwd: rPar });
      execFileSync("python3", ["-B", climbPy, "init", "imm", "--goal", "g", "--check", "python3 check.py", "--objectives", "accuracy:max,latency_ms:min", "--target", "2x", "--lock", "check.py"], { cwd: rPar, env: baseEnv });
      // Massive 100x latency blowup outside fixed reference box MUST be undone (not inflate hypervolume!)
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ accuracy: 0.51, latency_ms: 10000 }), "utf8");
      const blowOut = execFileSync("python3", ["-B", climbPy, "try", "latency blowup"], { cwd: rPar, env: baseEnv, encoding: "utf8" });
      assert.match(blowOut, /undone/, "out-of-box Pareto blowup must be undone rather than inflating hypervolume");
      // Legit tradeoff kept, then off-branch pareto select must fail
      writeFileSync(join(rPar, "cfg.json"), JSON.stringify({ accuracy: 0.85, latency_ms: 110 }), "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "legit tradeoff"], { cwd: rPar, env: baseEnv });
      execFileSync("git", ["switch", "-q", "main"], { cwd: rPar });
      const offBranchSel = spawnSync("python3", ["-B", climbPy, "pareto", "select", "0", "--name", "imm"], { cwd: rPar, env: baseEnv, encoding: "utf8" });
      assert.notEqual(offBranchSel.status, 0, "pareto select off-branch must refuse to commit onto main");
      execFileSync("git", ["switch", "-q", "climb/imm"], { cwd: rPar });
      // On-branch pareto select appends a log step so holdout freshness resets
      execFileSync("python3", ["-B", climbPy, "pareto", "select", "0", "--name", "imm"], { cwd: rPar, env: baseEnv });
      const parLog = readFileSync(join(rPar, ".hill-climb", "imm", "log.jsonl"), "utf8");
      assert.match(parLog, /pareto select step 0/);

      // #9: camelCase secret keys + JWT + PEM private key + credentialed URL redaction
      const db = openDatabase(join(work, "data-red"));
      const repo = createRepository(db);
      repo.registerProject({ id: "p-red", name: "Red", directory: rHead });
      repo.act("p-red", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Core", brief: "Core", rank: 1 });
      repo.act("p-red", { op: "create_outcome", key: "AUTH", goalKey: "G1", contract: { title: "Auth", story: "S", criteria: [{ id: "C1", given: "g", when: "w", then: "t" }], dependsOn: [], rank: 1, recheckDays: null } });
      const redRes = ingestProductionFailure(repo, {
        project: "p-red",
        outcomeKey: "AUTH",
        traceId: "tr-red",
        title: "Auth leak check",
        input: {
          accessToken: "ACC_SECRET_111",
          refreshToken: "REF_SECRET_222",
          clientSecret: "CLI_SECRET_333",
          userPassword: "PWD_SECRET_444",
          privateKey: "PK_SECRET_555",
          secretKey: "SK_SECRET_666",
          sessionId: "SESS_SECRET_777",
          authHeader: "HDR_SECRET_888",
          jwtToken: "JWT_SECRET_999",
          JWTToken: "UPPER_JWT_000",
          OAuthSecret: "OAUTH_SECRET_001",
          payloadNote: "hdr: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
          logLine: "key: " + "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
          pem: "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY-----",
          url: "https://admin:hunter2@db.internal.example/prod",
        },
        expectedBehavior: "Sanitized",
        actualError: "500",
      });
      const redRaw = readFileSync(redRes.fixturePath, "utf8");
      const redDoc = JSON.parse(redRaw) as { input: Record<string, string> };
      assert.equal(redDoc.input.payloadNote, "hdr: [REDACTED]");
      assert.equal(redDoc.input.logLine, "key: [REDACTED]");
      assert.equal(redDoc.input.JWTToken, "[REDACTED]");
      assert.equal(redDoc.input.OAuthSecret, "[REDACTED]");
      assert.equal(redDoc.input.url, "https://[REDACTED]@db.internal.example/prod");
      for (const secret of ["ACC_SECRET_111", "REF_SECRET_222", "CLI_SECRET_333", "PWD_SECRET_444", "PK_SECRET_555", "SK_SECRET_666", "SESS_SECRET_777", "HDR_SECRET_888", "JWT_SECRET_999", "UPPER_JWT_000", "OAUTH_SECRET_001", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe", "MIIEowIBAAKCAQEAsecret", "hunter2"]) {
        assert.equal(redRaw.includes(secret), false, `Fixture leaked secret: ${secret}`);
      }
      db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("v0.14.0 interrogate & mixed-initiative regressions: live telemetry/memory sync, tree-bound PR attest, clean regressions, MO composition, promotable val graft, adversarial/kit invariance, post-relock stale holdout + 7/7 live invariants, judge pairwise, clean reuse, stat-test/F-Race, scale-norm audit, vault staging, CLI artifact CRUD, MCP surfaces, RigEditor/UI CSS & steer", async () => {
    const work = tempDir("hc-v014-");
    const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
    const verifyJs = join(PLUGIN_ROOT, "assets", "ci", "verify-attestation.mjs");
    const invPy = join(PLUGIN_ROOT, "assets", "engine", "hc", "invariants.py");
    const cliJs = join(PLUGIN_ROOT, "dist", "cli.mjs");
    const mcpJs = join(PLUGIN_ROOT, "dist", "mcp-server.mjs");
    const baseEnv = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      HILL_CLIMB_HOME: join(work, "hc-home"),
      HILL_CLIMB_VAULT: join(work, "vaults"),
      HILLCLIMB_ATTEST_KEY: "v014-test-key",
    };
    try {
      // 1. Formal invariants + 7/7 live engine conformance
      const invRes = JSON.parse(
        execFileSync("python3", ["-B", invPy, "--verify", "--live-conformance", "--json"], {
          cwd: PLUGIN_ROOT,
          env: baseEnv,
          encoding: "utf8",
        }),
      ) as { verified: boolean; states_explored: number; live_conformance: { passed: boolean; checks_run: number } };
      assert.equal(invRes.verified, true);
      assert.ok(invRes.states_explored >= 6000);
      assert.equal(invRes.live_conformance.passed, true);
      assert.equal(invRes.live_conformance.checks_run, 7);

      // 2. Vault .hill-climb/<name>/holdout auto-staging + budget raise + tree-bound PR attestation (squash-safe + tamper-failing + strict arg parsing)
      const rVault = join(work, "r-vault");
      mkdirSync(rVault, { recursive: true });
      initGitRepo(rVault);
      writeFileSync(join(rVault, "app.py"), "def value():\n    return 0.5\n", "utf8");
      writeFileSync(join(rVault, "check.py"), "import app\nprint('{\"case_id\":\"c1\",\"passed\":true,\"score\":1}')\nprint(app.value())\n", "utf8");
      mkdirSync(join(rVault, ".hill-climb", "va", "holdout"), { recursive: true });
      writeFileSync(join(rVault, ".hill-climb", "va", "holdout", "ho.py"), "import app\nprint(app.value())\n", "utf8");
      execFileSync("git", ["add", "app.py", "check.py"], { cwd: rVault });
      execFileSync("git", ["commit", "-qm", "seed vault climb"], { cwd: rVault });
      execFileSync(
        "python3",
        [
          "-B", climbPy, "init", "va", "--goal", "Reach 0.9", "--direction", "max",
          "--check", "python3 check.py", "--holdout", "python3 .hill-climb/va/holdout/ho.py",
          "--target", "0.9", "--holdout-target", "0.9", "--holdout-budget", "1", "--lock", "check.py",
        ],
        { cwd: rVault, env: baseEnv },
      );
      writeFileSync(join(rVault, "app.py"), "def value():\n    return 0.95\n", "utf8");
      const tryExhausted = execFileSync("python3", ["-B", climbPy, "try", "reach 0.95", "--name", "va"], {
        cwd: rVault,
        env: baseEnv,
        encoding: "utf8",
      });
      assert.match(tryExhausted, /Holdout check at bar failed/);
      execFileSync("python3", ["-B", climbPy, "budget", "va", "--holdout-budget", "3"], { cwd: rVault, env: baseEnv });
      const hoOk = execFileSync("python3", ["-B", climbPy, "holdout", "va", "--why", "final"], {
        cwd: rVault,
        env: baseEnv,
        encoding: "utf8",
      });
      assert.match(hoOk, /BAR REACHED/);
      assert.match(hoOk, /1\/3 queries remaining/);
      execFileSync("python3", ["-B", climbPy, "attest", "va", "--out", "hillclimb-attestation.json"], { cwd: rVault, env: baseEnv });
      execFileSync("git", ["add", "hillclimb-attestation.json"], { cwd: rVault });
      execFileSync("git", ["commit", "-qm", "commit attestation"], { cwd: rVault });
      execFileSync("node", [verifyJs, "--attestation", "hillclimb-attestation.json", "--verify-tree", "--repo", rVault, "--require-holdout"], { cwd: work, env: baseEnv });
      execFileSync("git", ["commit", "--amend", "-qm", "PR squash commit"], { cwd: rVault });
      execFileSync("node", [verifyJs, "--attestation", "hillclimb-attestation.json", "--verify-tree", "--repo", rVault, "--require-holdout"], { cwd: work, env: baseEnv });
      const badFlag = spawnSync("node", [verifyJs, "--attestation", "hillclimb-attestation.json", "--verify-tree", "--repo", rVault, "--require-holduot"], { cwd: work, env: baseEnv, encoding: "utf8" });
      assert.notEqual(badFlag.status, 0, "verify-attestation must reject unknown typoed flags");

      // 3. Multi-objective composition (identical Dev+Holdout cumulative frontier HV -> AUDIT CLEAN, pareto select best.txt refresh, clean save/reuse)
      const rMo = join(work, "r-mo");
      mkdirSync(rMo, { recursive: true });
      initGitRepo(rMo);
      writeFileSync(join(rMo, "cfg.json"), JSON.stringify({ acc: 0.5, ms: 100 }), "utf8");
      writeFileSync(join(rMo, "ev.py"), "import pathlib; print(pathlib.Path('cfg.json').read_text())\n", "utf8");
      execFileSync("git", ["add", "cfg.json", "ev.py"], { cwd: rMo });
      execFileSync("git", ["commit", "-qm", "mo"], { cwd: rMo });
      execFileSync(
        "python3",
        ["-B", climbPy, "init", "mo14", "--goal", "pareto", "--objectives", "acc:max,ms:min", "--check", "python3 ev.py", "--holdout", "python3 ev.py", "--prefer-simpler", "--lock", "ev.py"],
        { cwd: rMo, env: baseEnv },
      );
      writeFileSync(join(rMo, "cfg.json"), JSON.stringify({ acc: 0.85, ms: 100 }), "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "high acc", "--name", "mo14"], { cwd: rMo, env: baseEnv });
      execFileSync("python3", ["-B", climbPy, "holdout", "mo14", "--why", "cp1"], { cwd: rMo, env: baseEnv });
      writeFileSync(join(rMo, "cfg.json"), JSON.stringify({ acc: 0.2, ms: 20 }), "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "low ms", "--name", "mo14"], { cwd: rMo, env: baseEnv });
      execFileSync("python3", ["-B", climbPy, "holdout", "mo14", "--why", "final"], { cwd: rMo, env: baseEnv });
      const moAudit = execFileSync("python3", ["-B", climbPy, "audit", "mo14", "--strict"], { cwd: rMo, env: baseEnv, encoding: "utf8" });
      assert.match(moAudit, /AUDIT CLEAN/);
      execFileSync("python3", ["-B", climbPy, "pareto", "select", "1", "--name", "mo14"], { cwd: rMo, env: baseEnv });
      assert.match(readFileSync(join(rMo, ".hill-climb", "mo14", "best.txt"), "utf8"), /0\.85/);
      const cardMo = getClimbCard(rMo, "mo14");
      assert.match(cardMo.text, /JSON object or key=value lines/);
      assert.ok(cardMo.data.paretoFront && cardMo.data.paretoFront.frontier.length >= 2);
      const statusMo = getClimbStatus(rMo, "mo14");
      assert.ok(statusMo.summary.paretoFront);
      execFileSync("python3", ["-B", climbPy, "save", "mo14"], { cwd: rMo, env: baseEnv });
      const rReuse = join(work, "r-reuse");
      mkdirSync(rReuse, { recursive: true });
      initGitRepo(rReuse);
      const reuseOut = execFileSync("python3", ["-B", climbPy, "reuse", "r-mo/mo14"], { cwd: rReuse, env: baseEnv, encoding: "utf8" });
      assert.match(reuseOut, /--objectives acc:max,ms:min/);
      assert.match(reuseOut, /--prefer-simpler/);
      assert.equal(existsSync(join(rReuse, ".hill-climb", "mo14", "pareto.json")), false);

      // 4. Live SQLite telemetry/transfer memory sync + clean regressions discovery + runnable guard + in-memory DB hygiene
      const db = openDatabase(":memory:");
      assert.equal(existsSync(join(PLUGIN_ROOT, ":memory:")), false, "openDatabase(':memory:') must never create a directory on disk");
      const repo = createRepository(db);
      repo.registerProject({ id: "p-v014", name: "v014", directory: rVault });
      const tracker = createAutoTracker(repo);
      const scanned = scanProjectClimbs(rVault, { force: true });
      tracker.syncTelemetryAndMemory("p-v014", scanned.climbs);
      const tStore = createTelemetryStore(db);
      assert.ok(tStore.queryCaseTelemetry("p-v014", "va").cases.length >= 1, "SQLite hc_case_telemetry must sync live");
      const mem = tStore.queryTransferMemory("p-v014");
      assert.ok(mem.length >= 1 && mem[0]!.transferredWell === true, "SQLite hc_transfer_memory must sync live");
      const ins = computeInsights(repo, "p-v014", { scannedClimbs: scanned });
      assert.ok(ins.transferMemory.length >= 1);

      repo.act("p-v014", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Core", brief: "Core", rank: 1 });
      repo.act("p-v014", {
        op: "create_outcome",
        key: "O1",
        goalKey: "G1",
        contract: {
          title: "Outcome",
          story: "Story",
          criteria: [
            { id: "C1", given: "g1", when: "w1", then: "t1" },
            { id: "C2", given: "g2", when: "w2", then: "t2" },
          ],
          dependsOn: [],
          rank: 1,
          recheckDays: null,
        },
      });
      repo.act("p-v014", { op: "add_evidence", key: "O1", version: 1, kind: "confirms", criterionIds: ["C1", "C2"], track: "main", source: "ci", text: "ok" });
      const failRes = ingestProductionFailure(repo, {
        project: "p-v014",
        outcomeKey: "O1",
        traceId: "tr-v014",
        title: "Prod crash",
        input: { apiKey: "secret-abc-123" },
        expectedBehavior: "200",
        actualError: "500",
      });
      assert.equal(failRes.outcomeSignal, "broken");
      assert.equal(getClimbList(rVault).prepared.includes("regressions"), false, "regressions/ must not pollute prepared climbs");
      execFileSync("bash", ["-c", failRes.suggestedGuardCommand], { cwd: rVault, env: baseEnv });
      db.close();

      // 5. CLI setup + artifact CRUD + --help + RepoRig schema/RigEditor + dist/app.html CSS hygiene + live MCP tools/list < 30KB
      const rSetup = join(work, "r-setup");
      mkdirSync(rSetup, { recursive: true });
      initGitRepo(rSetup);
      const setupOut = execFileSync("node", [cliJs, "setup", "--dir", rSetup], { cwd: rSetup, env: baseEnv, encoding: "utf8" });
      assert.match(setupOut, /--direction min\|max/);
      assert.ok(existsSync(join(rSetup, ".hill-climb", "ci", "verify-attestation.mjs")));
      assert.ok(existsSync(join(rSetup, ".hill-climb", "ci", "hillclimb-verify.yml")));
      const helpOut = execFileSync("node", [cliJs, "--help"], { cwd: rSetup, env: baseEnv, encoding: "utf8" });
      assert.match(helpOut, /\bartifact\b/);
      assert.match(helpOut, /\bingest-failure\b/);
      assert.match(helpOut, /\bmemory\b/);

      const parsedRig = repoRigSchema.parse({
        engine: "repo", check: ["pytest"], direction: "max", target: 0.9, guard: ["pytest -q"],
        holdout: "pytest -k ho", lock: ["tests/"], val: "pytest -k val", selectOn: "val",
        holdoutTarget: 0.85, holdoutVault: "/tmp/v", holdoutBudget: 4, thresholdout: true,
        statTest: "mcnemar", alpha: 0.05, raceEarlyStop: true, autoMinGain: true,
        objectives: "acc:max,ms:min", preferSimpler: true,
      });
      assert.equal(parsedRig.statTest, "mcnemar");
      assert.equal(parsedRig.objectives, "acc:max,ms:min");
      assert.throws(() => repoRigSchema.parse({
        engine: "repo", check: ["pytest"], direction: "max", target: 0.9, guard: ["pytest -q"],
        holdout: "pytest -k ho", lock: ["tests/"], objectives: "onlyone:max",
      }));
      const appHtml = readFileSync(join(PLUGIN_ROOT, "dist", "app.html"), "utf8");
      assert.equal(appHtml.includes("hc-pill"), false, "dist/app.html must have zero nonexistent hc-pill classes");
      assert.equal(appHtml.includes("cl-pill"), true);

      const transport = new StdioClientTransport({
        command: "node",
        args: [mcpJs],
        env: { ...baseEnv, HILLCLIMB_DATA_DIR: join(work, "mcp-db") },
      });
      const client = new Client({ name: "v014-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        const bytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
        assert.ok(bytes < 30_000, `MCP tools/list must stay < 30,000 bytes (got ${bytes})`);
        assert.ok(listed.tools.some((t) => t.name === "hillclimb_ingest_failure"));
        assert.ok(listed.tools.some((t) => t.name === "app_climb_steer"));
      } finally {
        await client.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("MCP directory quality: explicit 4-hint ToolAnnotations and 100% tool coverage across all 61 tools", async () => {
    const work = tempDir("hc-mcp-quality-");
    const repoDir = join(work, "repo");
    const dataDir = join(work, "data");
    const studyDir = join(work, "study");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(studyDir, { recursive: true });
    const mcpJs = join(PLUGIN_ROOT, "dist", "mcp-server.mjs");

    try {
      initGitRepo(repoDir);
      // Small workspace fixture image (1x1 PNG), JUnit XML, CI bundle, study spec + run
      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(join(repoDir, "shot.png"), png1x1);
      writeFileSync(
        join(repoDir, "junit.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite tests="1"><testcase name="HC-1@1#C1 passes" time="0.01"/></testsuite>\n`,
        "utf8",
      );
      writeFileSync(
        join(repoDir, "ci-bundle.json"),
        JSON.stringify({
          version: 1,
          source: "ci://cov/1",
          track: "main",
          created: new Date().toISOString(),
          evidence: [
            {
              id: "ev_cov_bundle",
              key: "HC-1",
              version: 1,
              criterionIds: ["C1"],
              kind: "confirms",
              track: "main",
              text: "Bundle confirmed C1",
              source: "ci://cov/1",
              created: new Date().toISOString(),
            },
          ],
        }),
        "utf8",
      );
      execFileSync("git", ["add", "shot.png", "junit.xml", "ci-bundle.json"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "add test fixtures"], { cwd: repoDir });
      writeFileSync(
        join(studyDir, "study.yaml"),
        "name: cov-study\nbudget: 5m\nrepeats: 1\nproblems:\n  - toy\nexperiments:\n  ctrl:\n    climber: greedy\n  treat:\n    climber: openevolve\n",
        "utf8",
      );
      for (const [sn, exp, score] of [
        ["s1", "ctrl", 0.5],
        ["s2", "treat", 0.7],
      ] as const) {
        const sd = join(studyDir, "runs", "r1", "searches", sn);
        mkdirSync(sd, { recursive: true });
        writeFileSync(join(studyDir, "runs", "r1", "run.yaml"), "run_id: r1\nname: cov-study\n", "utf8");
        writeFileSync(join(sd, "search.yaml"), `study: cov-study\nexperiment: ${exp}\nrepeat: 1\nproblem_id: toy\nbudget_s: 300\n`, "utf8");
        writeFileSync(join(sd, "status.json"), JSON.stringify({ state: "done", selected: { holdout_score: score } }), "utf8");
        writeFileSync(join(sd, "journal.jsonl"), "", "utf8");
      }

      const transport = new StdioClientTransport({
        command: "node",
        args: [mcpJs, "--data-dir", dataDir],
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          ANTIGRAVITY_LS_ADDRESS: "",
          ANTIGRAVITY_CSRF_TOKEN: "",
          HILLCLIMB_HTTP_PORT: "0",
          HILLCLIMB_DISABLE_CONVERSATION_SERVICE: "1",
        },
      });
      const client = new Client({ name: "hillclimb-quality-test", version: "1.0.0" });
      await client.connect(transport);

      try {
        // 1. Verify ALL registered tools declare all 4 explicit boolean ToolAnnotations truthfully
        const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
        const WRITE_IDEM = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
        const WRITE_DEST_IDEM = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
        const WRITE_ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
        const WRITE_DEST = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
        const WRITE_OPEN = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

        const expectedAnnotations: Record<string, typeof READ> = {
          hillclimb_open: WRITE_IDEM,
          hillclimb_setup: WRITE_DEST_IDEM,
          hillclimb_status: READ,
          hillclimb_card: READ,
          hillclimb_list: READ,
          hillclimb_log: READ,
          hillclimb_projects: WRITE_IDEM,
          hillclimb_tree: WRITE_IDEM,
          hillclimb_next_outcomes: WRITE_IDEM,
          hillclimb_outcome: READ,
          hillclimb_act: WRITE_DEST,
          hillclimb_propose_change: WRITE_ADD,
          hillclimb_lint_tree: READ,
          hillclimb_claim: WRITE_IDEM,
          hillclimb_release: WRITE_IDEM,
          hillclimb_plan_write: WRITE_ADD,
          hillclimb_comment: WRITE_ADD,
          hillclimb_inbox: READ,
          hillclimb_add_evidence: WRITE_ADD,
          hillclimb_set_status: WRITE_ADD,
          hillclimb_sync: WRITE_DEST_IDEM,
          hillclimb_rig: WRITE_DEST_IDEM,
          hillclimb_search_start: WRITE_OPEN,
          hillclimb_search_status: WRITE_IDEM,
          hillclimb_search_summit: WRITE_IDEM,
          hillclimb_ingest_junit: WRITE_ADD,
          hillclimb_post_test_evidence: WRITE_IDEM,
          hillclimb_ingest_failure: WRITE_DEST,
          hillclimb_study_preview: READ,
          hillclimb_study_report: READ,
          hillclimb_search: READ,
          hillclimb_insights: WRITE_IDEM,
          hillclimb_artifact: WRITE_DEST,
          hillclimb_import: WRITE_ADD,
          hillclimb_design: WRITE_DEST,
          hillclimb_next: READ,
          hillclimb_forge: WRITE_DEST_IDEM,
          app_projects: READ,
          app_register_project: WRITE_IDEM,
          app_tree: WRITE_IDEM,
          app_repo_climbs: WRITE_DEST_IDEM,
          app_set_auto_track: WRITE_IDEM,
          app_track_climb: WRITE_IDEM,
          app_act: WRITE_DEST,
          app_preview: READ,
          app_get_rig: READ,
          app_save_rig: WRITE_DEST_IDEM,
          app_dispatch: WRITE_OPEN,
          app_attach_worker: WRITE_IDEM,
          app_live: WRITE_IDEM,
          app_reconcile: WRITE_IDEM,
          app_sync: WRITE_DEST_IDEM,
          app_lint: READ,
          app_search: READ,
          app_insights: WRITE_IDEM,
          app_artifacts: WRITE_DEST,
          app_views_scopes: WRITE_DEST,
          app_import: WRITE_ADD,
          app_decision_state: READ,
          app_read_image: READ,
          app_climb_steer: WRITE_OPEN,
        };

        const listed = await client.listTools();
        const wireBytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
        assert.ok(wireBytes < 30_000, `Full annotated tools/list must stay < 30,000 bytes (got ${wireBytes})`);
        const listedNames = listed.tools.map((t) => t.name).sort();
        const expectedNames = Object.keys(expectedAnnotations).sort();
        assert.deepEqual(listedNames, expectedNames, "Registered MCP tools must exactly match the 61-tool inventory");
        for (const tool of listed.tools) {
          const ann = tool.annotations;
          assert.ok(ann, `Tool ${tool.name} must declare annotations`);
          for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
            assert.equal(typeof ann[hint], "boolean", `Tool ${tool.name} must declare boolean ${hint}`);
          }
          assert.deepEqual(
            {
              readOnlyHint: ann.readOnlyHint,
              destructiveHint: ann.destructiveHint,
              idempotentHint: ann.idempotentHint,
              openWorldHint: ann.openWorldHint,
            },
            expectedAnnotations[tool.name],
            `Tool ${tool.name} annotations must match handler behavior`,
          );
        }

        // 2. Exercise EVERY SINGLE ONE of the 59 registered tools by explicit name
        const called = new Set<string>();
        const invoke = async (name: string, args: Record<string, unknown>, opts?: { allowError?: boolean }) => {
          called.add(name);
          const res = await client.callTool({ name, arguments: args });
          if (!opts?.allowError) {
            assert.ok(!res.isError, `${name} returned error: ${JSON.stringify(res.content)}`);
          }
          return res;
        };

        const pid = "cov-proj";
        // Setup engine & initialize a real 1-step climb in repoDir
        await invoke("hillclimb_setup", { directory: repoDir });
        execFileSync(
          "python3",
          [
            "-B",
            join(repoDir, ".hill-climb", "engine", "climb.py"),
            "init",
            "demo",
            "--goal",
            "Raise score",
            "--check",
            "python3 -c 'print(1.0)'",
            "--direction",
            "max",
            "--target",
            "2.0",
          ],
          { cwd: repoDir, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8" },
        );

        // Register project + open UI + read repo climb tools
        await invoke("hillclimb_projects", { registerDirectory: repoDir, id: pid, name: "Coverage Project" });
        await invoke("hillclimb_open", { projectId: pid });
        await invoke("hillclimb_status", { directory: repoDir, name: "demo" });
        await invoke("hillclimb_card", { directory: repoDir, name: "demo" });
        await invoke("hillclimb_list", { directory: repoDir });
        await invoke("hillclimb_log", { directory: repoDir, name: "demo" });
        const nextRes = await invoke("hillclimb_next", { directory: repoDir, name: "demo", projectId: pid });
        assert.equal((nextRes.structuredContent as { name?: string })?.name, "demo");
        const forgeDiscRes = await invoke("hillclimb_forge", { mode: "discover", directory: repoDir });
        assert.ok(Array.isArray((forgeDiscRes.structuredContent as { languages?: unknown[] })?.languages));

        // Contract tree write/read/lint/claim/release/plan/comment/inbox/evidence/status/sync
        await invoke("hillclimb_act", {
          projectId: pid,
          actions: [
            { op: "create_goal", key: "G1", parentGoalKey: null, title: "Goal 1", brief: "Coverage goal", rank: 1 },
            {
              op: "create_outcome",
              goalKey: "G1",
              key: "HC-1",
              contract: {
                title: "Outcome 1",
                story: "Verify outcome 1",
                criteria: [{ id: "C1", given: "repo exists", when: "checked", then: "score passes" }],
                dependsOn: [],
                rank: 1,
                recheckDays: null,
              },
            },
            {
              op: "create_outcome",
              goalKey: "G1",
              key: "HC-2",
              contract: {
                title: "Outcome 2",
                story: "Verify outcome 2",
                criteria: [{ id: "C2", given: "repo exists", when: "dispatched", then: "worker runs" }],
                dependsOn: [],
                rank: 2,
                recheckDays: null,
              },
            },
          ],
        });
        await invoke("hillclimb_tree", { projectId: pid });
        await invoke("hillclimb_next_outcomes", { projectId: pid });
        await invoke("hillclimb_outcome", { projectId: pid, key: "HC-1" });
        const propRes = await invoke("hillclimb_propose_change", {
          projectId: pid,
          key: "HC-1",
          contract: {
            title: "Outcome 1 refined",
            story: "Verify outcome 1 refined",
            criteria: [{ id: "C1", given: "repo exists", when: "checked", then: "score passes cleanly" }],
          },
        });
        const changeId = String((propRes.structuredContent as { proposed?: string | null })?.proposed ?? "");
        assert.ok(changeId.length > 0, "hillclimb_propose_change must return proposed change id");
        await invoke("hillclimb_lint_tree", { projectId: pid });
        await invoke("hillclimb_claim", { projectId: pid, key: "HC-1" });
        await invoke("hillclimb_release", { projectId: pid, key: "HC-1" });
        await invoke("hillclimb_plan_write", { projectId: pid, key: "HC-1", body: "Step 1: implement and verify." });
        await invoke("hillclimb_comment", { projectId: pid, key: "HC-1", text: "Ready to review?" });
        await invoke("hillclimb_inbox", { projectId: pid });
        await invoke("hillclimb_sync", { projectId: pid });

        // Rig, dispatch, search status, search summit (while HC-1 is unverified)
        const validRig = {
          engine: "repo" as const,
          check: ["python3", "-c", "print(1.0)"],
          direction: "max" as const,
          target: 2.0,
          guard: ["true"],
          holdout: "python3 -c 'print(1.0)'",
          lock: ["app.py"],
        };
        await invoke("hillclimb_rig", { projectId: pid, key: "HC-1", engine: "repo", rig: validRig });
        await invoke("hillclimb_search_start", { projectId: pid, key: "HC-1", engine: "repo", directory: repoDir });
        await invoke("hillclimb_search_status", { projectId: pid, key: "HC-1" });
        const summitRes = await invoke("hillclimb_search_summit", { projectId: pid, key: "HC-1" }, { allowError: true });
        assert.match(JSON.stringify(summitRes.content), /no verified receipt yet/i);

        // App save_rig + dispatch + attach worker on HC-2 (independent lease from HC-1)
        await invoke("app_save_rig", { projectId: pid, key: "HC-2", version: 1, rig: validRig });
        const dispRes = await invoke("app_dispatch", {
          projectId: pid,
          key: "HC-2",
          engine: "repo",
          track: "main",
          deferWorkerLaunch: true,
        });
        const runId = String((dispRes.structuredContent as { runId?: string })?.runId ?? "");
        assert.ok(runId.length > 0, "app_dispatch must return runId");
        await invoke("app_attach_worker", { runId, conversationId: "worker-cov-1" });

        // Add evidence & mark verified
        const evRes = await invoke("hillclimb_add_evidence", {
          projectId: pid,
          key: "HC-1",
          kind: "confirms",
          criterionIds: ["C1"],
          text: "Observed passing baseline",
          source: "test://obs",
        });
        const evId = String((evRes.structuredContent as { evidence?: string | null })?.evidence ?? "");
        assert.ok(evId.length > 0, "hillclimb_add_evidence must return evidence id");
        await invoke("hillclimb_set_status", {
          projectId: pid,
          key: "HC-1",
          status: "verified",
          evidenceIds: [evId],
          criterionIds: ["C1"],
          text: "Verified via coverage test",
        });

        // CI ingest, production failure ingest, studies, search, insights, artifacts, import, design
        const junitRes = await invoke("hillclimb_ingest_junit", { projectId: pid, directory: repoDir, report: "junit.xml", apply: false });
        assert.equal((junitRes.structuredContent as { exitCode?: number })?.exitCode, 0, "hillclimb_ingest_junit must exit 0");
        const bundleRes = await invoke("hillclimb_post_test_evidence", { projectId: pid, directory: repoDir, bundle: "ci-bundle.json", apply: false });
        assert.equal((bundleRes.structuredContent as { exitCode?: number })?.exitCode, 0, "hillclimb_post_test_evidence must exit 0");
        const failRes = await invoke("hillclimb_ingest_failure", {
          projectId: pid,
          directory: repoDir,
          outcomeKey: "HC-1",
          traceId: "tr-cov-1",
          title: "Coverage failure",
          expectedBehavior: "Should pass",
          actualError: "Timed out",
        });
        assert.ok(String((failRes.structuredContent as { fixturePath?: string })?.fixturePath ?? "").includes("tr-cov-1"));
        const studyPrev = await invoke("hillclimb_study_preview", { directory: studyDir, spec: "study.yaml" });
        assert.equal((studyPrev.structuredContent as { schema?: string })?.schema, "hillclimb.study.preview.v1");
        const studyRep = await invoke("hillclimb_study_report", { directory: studyDir });
        assert.equal((studyRep.structuredContent as { schema?: string })?.schema, "hillclimb.study.report.v1");
        const searchRes = await invoke("hillclimb_search", { projectId: pid, query: "Outcome" });
        assert.ok(((searchRes.structuredContent as { count?: number })?.count ?? 0) >= 1);
        await invoke("hillclimb_insights", { projectId: pid, directory: repoDir });
        await invoke("hillclimb_artifact", { projectId: pid, mode: "list" });
        await invoke("hillclimb_import", { projectId: pid, mode: "blueprints" });
        await invoke("hillclimb_design", { projectId: pid, directory: repoDir, mode: "kit" });

        // Runtime strict validation check (wire schema slimming must preserve strict handler validation)
        const badKeyRes = await client.callTool({ name: "hillclimb_outcome", arguments: { projectId: pid, key: "invalid key!" } });
        assert.equal(badKeyRes.isError, true, "Strict keySchema regex must still reject invalid keys at runtime");

        // Remaining app-only UI RPC tools
        const projsBefore = await invoke("app_projects", {});
        const projCountBefore = ((projsBefore.structuredContent as { projects?: unknown[] })?.projects ?? []).length;
        // Runtime zero-write & cross-project isolation proof: readOnlyHint tools with an unregistered directory
        // must not create a project row AND must not leak another project's outcomes/search hits
        const unregDir = join(work, "unregistered-readonly-dir");
        mkdirSync(unregDir, { recursive: true });
        await invoke("hillclimb_lint_tree", { directory: unregDir });
        await invoke("hillclimb_inbox", { directory: unregDir });
        const unregSearch = await invoke("hillclimb_search", { directory: unregDir, query: "Outcome" });
        const unregSearchData = unregSearch.structuredContent as { projectId?: string; count?: number };
        assert.notEqual(unregSearchData.projectId, pid, "readOnlyHint search on unregistered dir must not fall back to another project");
        assert.equal(unregSearchData.count, 0, "readOnlyHint search on unregistered dir must not leak another project's hits");
        const unregOutcome = await client.callTool({ name: "hillclimb_outcome", arguments: { directory: unregDir, key: "HC-1" } });
        assert.equal(unregOutcome.isError, true, "readOnlyHint outcome on unregistered dir must not read another project's outcome");
        const projsAfter = await invoke("app_projects", {});
        assert.equal(
          ((projsAfter.structuredContent as { projects?: unknown[] })?.projects ?? []).length,
          projCountBefore,
          "readOnlyHint tools must not auto-register projects in SQLite",
        );
        await invoke("app_register_project", { id: pid, name: "Coverage Project", directory: repoDir });
        await invoke("app_tree", { projectId: pid });
        const climbsRes = await invoke("app_repo_climbs", { projectId: pid, force: true });
        const climbId = String(((climbsRes.structuredContent as { climbs?: Array<{ id?: string }> })?.climbs?.[0]?.id) ?? "demo");
        await invoke("app_set_auto_track", { projectId: pid, enabled: false });
        await invoke("app_track_climb", { projectId: pid, climbId });
        await invoke("app_act", {
          projectId: pid,
          action: { op: "create_track", name: "exp", description: "Experimental track" },
        });
        await invoke("app_preview", { projectId: pid, name: "exp", keys: ["HC-1"] });
        await invoke("app_get_rig", { projectId: pid, key: "HC-1", engine: "repo" });
        await invoke("app_save_rig", { projectId: pid, key: "HC-1", version: 1, rig: validRig });
        await invoke("app_live", { projectId: pid, key: "HC-1", track: "main" });
        await invoke("app_reconcile", { projectId: pid });
        await invoke("app_sync", { projectId: pid });
        await invoke("app_lint", { projectId: pid });
        await invoke("app_search", { projectId: pid, query: "Outcome" });
        await invoke("app_insights", { projectId: pid });
        await invoke("app_artifacts", { projectId: pid, mode: "list" });
        await invoke("app_views_scopes", { projectId: pid, mode: "list" });
        await invoke("app_import", { projectId: pid, mode: "blueprints" });
        await invoke("app_decision_state", { projectId: pid, kind: "change", id: changeId });
        const imgRes = await invoke("app_read_image", { projectId: pid, path: "shot.png" });
        assert.match(String((imgRes.structuredContent as { dataUri?: string })?.dataUri ?? ""), /^data:image\/png;base64,/);
        const steerRes = await invoke("app_climb_steer", { projectId: pid, action: "verify_invariants" });
        assert.equal((steerRes.structuredContent as { ok?: boolean })?.ok, true, "app_climb_steer verify_invariants must return ok=true");

        // 3. Guarantee 100% coverage (61/61) with zero uncalled tools
        const uncovered = listedNames.filter((n) => !called.has(n));
        assert.deepEqual(uncovered, [], `Every registered MCP tool must be exercised in tests; uncovered: ${uncovered.join(", ")}`);
      } finally {
        await client.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("100x speed, generalizability, utility, and intuitive UX: EvalCache, parallel fail-fast guards, stat-fingerprinted scanner, 7-format universal parser, stratified 3-split forge, Group-DRO --slice-floor, ablate, stress-test, race run, Tactical Compass, auto-regression runner, CLI/REST & UI SSR", async () => {
    const { performance } = await import("node:perf_hooks");
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { CommandPalette } = await import("../src/ui/CommandPalette.js");
    const { TrajectoryChart } = await import("../src/ui/TrajectoryChart.js");
    const { MissionForge } = await import("../src/ui/MissionForge.js");
    const { RepoClimbsView } = await import("../src/ui/RepoClimbsView.js");

    const work = tempDir("hc-100x-");
    const repoDir = join(work, "repo");
    const dataDir = join(work, "data");
    const vaultDir = join(work, "vault");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    try {
      initGitRepo(repoDir);
      writeFileSync(join(repoDir, "app.py"), "def solve(x):\n    return x\nSCORE = 0.5\nSLICE_B = 0.8\n", "utf8");
      writeFileSync(join(repoDir, "bloat.py"), "UNUSED = 0\n", "utf8");
      // Synthetic grouped agent dataset (4 distinct domains x 2 rows = 8 rows)
      const dsRows = [
        { id: "c1", domain: "billing", input: "a", expected: "a" },
        { id: "c2", domain: "billing", input: "b", expected: "b" },
        { id: "c3", domain: "auth", input: "c", expected: "c" },
        { id: "c4", domain: "auth", input: "d", expected: "d" },
        { id: "c5", domain: "search", input: "e", expected: "e" },
        { id: "c6", domain: "search", input: "f", expected: "f" },
        { id: "c7", domain: "ops", input: "g", expected: "g" },
        { id: "c8", domain: "ops", input: "h", expected: "h" },
      ];
      writeFileSync(join(repoDir, "cases.jsonl"), `${dsRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "seed 100x repo"], { cwd: repoDir });

      installEngine(repoDir);
      const climbPy = join(repoDir, ".hill-climb", "engine", "climb.py");
      const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };

      // 1. Universal 7-format test/eval parser (JUnit XML, pytest, Jest JSON, Go JSON, Cargo, TAP, Lighthouse JSON)
      const uniCheck = JSON.parse(
        execFileSync(
          "python3",
          [
            "-B",
            "-c",
            `
import json, sys
sys.path.insert(0, ".hill-climb/engine")
from hc.universal import parse_universal_output
samples = {
  "junit": ('<testsuite tests="4" failures="1" errors="0"><testcase name="a"/><testcase name="b"/><testcase name="c"/><testcase name="d"><failure message="bad"/></testcase></testsuite>', "max"),
  "pytest": ("3 passed, 1 failed in 0.42s", "max"),
  "jest": (json.dumps({"numPassedTests": 1, "numFailedTests": 1, "testResults": [{"assertionResults": [{"fullName": "t1", "status": "passed"}, {"fullName": "t2", "status": "failed"}]}]}), "max"),
  "go": ('{"Action":"pass","Test":"TestA"}\\n{"Action":"fail","Test":"TestB"}\\n', "max"),
  "cargo": ("test result: FAILED. 6 passed; 2 failed; 0 ignored", "max"),
  "tap": ("TAP version 13\\nok 1 - alpha\\nnot ok 2 - beta\\nok 3 - gamma\\n", "max"),
  "lighthouse": (json.dumps({"categories": {"performance": {"score": 0.92}}}), "max"),
}
out = {}
for k, (txt, d) in samples.items():
    r = parse_universal_output(txt, fmt="auto", direction=d)
    out[k] = {"format": r["format"], "score": r["score"], "cases": len(r["cases"])}
print(json.dumps(out))
`,
          ],
          { cwd: repoDir, env: pyEnv, encoding: "utf8" },
        ),
      ) as Record<string, { format: string; score: number; cases: number }>;
      assert.equal(uniCheck.junit?.format, "junit");
      assert.equal(uniCheck.junit?.score, 3);
      assert.equal(uniCheck.pytest?.format, "pytest");
      assert.equal(uniCheck.pytest?.score, 3);
      assert.equal(uniCheck.jest?.format, "jest");
      assert.equal(uniCheck.jest?.score, 1);
      assert.equal(uniCheck.go?.format, "go");
      assert.equal(uniCheck.go?.score, 1);
      assert.equal(uniCheck.cargo?.format, "cargo");
      assert.equal(uniCheck.cargo?.score, 6);
      assert.equal(uniCheck.tap?.format, "tap");
      assert.equal(uniCheck.tap?.score, 2);
      assert.equal(uniCheck.lighthouse?.format, "lighthouse");
      assert.ok(Math.abs((uniCheck.lighthouse?.score ?? 0) - 92) < 0.01);

      // 2. Parallel fail-fast guards must beat serial execution dramatically
      const guardMs = Number(
        execFileSync(
          "python3",
          [
            "-B",
            "-c",
            `
import pathlib, sys, time
sys.path.insert(0, ".hill-climb/engine")
from hc.turbo import run_guards_parallel_fail_fast
t0 = time.monotonic()
res = run_guards_parallel_fail_fast(
  ["python3 -c 'import time; time.sleep(3)'", "python3 -c 'import sys; sys.exit(1)'", "python3 -c 'import time; time.sleep(3)'"],
  timeout=10,
  cwd=pathlib.Path("."),
)
dt = (time.monotonic() - t0) * 1000
assert res["ok"] is False and res["failed_guard"] is not None
print(round(dt, 1))
`,
          ],
          { cwd: repoDir, env: pyEnv, encoding: "utf8" },
        ).trim(),
      );
      assert.ok(guardMs < 1500, `Parallel fail-fast guards must abort slow siblings in <1500ms (got ${guardMs}ms vs 6000ms serial)`);

      // 3. Discover & Forge stratified 3-split harness with 0 leaked groups and 0700 vault
      const disc = discoverRepository(repoDir);
      assert.ok(disc.languages.includes("python"));
      assert.ok(disc.datasets.includes("cases.jsonl"));
      const forged = forgeRepositoryClimb(repoDir, {
        name: "agent-forged",
        kind: "agent",
        goal: "Raise agent accuracy without domain leakage",
        dataset: "cases.jsonl",
        groupKey: "domain",
        vault: vaultDir,
        apply: true,
      });
      assert.equal(forged.applied, true);
      assert.equal(forged.split_counts.leaked_groups, 0, "Stratified 3-split must guarantee 0 leaked groups");
      assert.equal(forged.split_counts.dev + forged.split_counts.val + forged.split_counts.holdout, 8);
      assert.ok(existsSync(join(repoDir, ".hill-climb", "agent-forged", "forged_eval.py")));
      assert.ok(existsSync(join(forged.vault_dir, "holdout.jsonl")));

      // 4. Live climb exercising EvalCache, --slice-floor (Group-DRO), ablate, stress-test, race run --parallel --auto-graft, and Tactical Compass
      writeFileSync(
        join(repoDir, "eval_turbo.py"),
        `#!/usr/bin/env python3
import json, os, pathlib, sys, time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import app
time.sleep(0.15)
rows = [
  {"case_id": "a1", "passed": True, "score": 1.0, "slice": "billing", "stage": "parse"},
  {"case_id": "b1", "passed": app.SLICE_B >= 0.5, "score": app.SLICE_B, "slice": "edge", "stage": "retrieve", "error_class": None if app.SLICE_B >= 0.5 else "miss_edge"},
]
for r in rows:
  print(json.dumps(r))
print(f"SCORE {app.SCORE}")
print(app.SCORE)
`,
        "utf8",
      );
      execFileSync("git", ["add", "eval_turbo.py"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "add eval_turbo"], { cwd: repoDir });

      execFileSync(
        "python3",
        [
          "-B",
          climbPy,
          "init",
          "turbo",
          "--goal",
          "Maximize SCORE while preserving slice floor",
          "--check",
          "python3 -B eval_turbo.py",
          "--direction",
          "max",
          "--target",
          "0.9",
          "--slice-floor",
          "0.5",
          "--lock",
          "eval_turbo.py",
          "--here",
        ],
        { cwd: repoDir, env: pyEnv, encoding: "utf8" },
      );

      // Slice-floor violation must discard even when aggregate SCORE improves
      writeFileSync(join(repoDir, "app.py"), "def solve(x):\n    return x\nSCORE = 0.95\nSLICE_B = 0.1\n", "utf8");
      const floorRes = execFileSync("python3", ["-B", climbPy, "try", "break edge slice for aggregate gain", "--name", "turbo"], {
        cwd: repoDir,
        env: pyEnv,
        encoding: "utf8",
      });
      assert.match(floorRes, /undone/i);
      assert.match(floorRes, /slice floor/i);

      // Genuine improvement + dead bloat file so ablate detects bloat.py as prunable
      writeFileSync(join(repoDir, "app.py"), "def solve(x):\n    return x\nSCORE = 0.85\nSLICE_B = 0.9\n", "utf8");
      writeFileSync(join(repoDir, "bloat.py"), "UNUSED = 42\n# unnecessary extra code\n", "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "improve app with accidental bloat", "--name", "turbo"], {
        cwd: repoDir,
        env: pyEnv,
        encoding: "utf8",
      });

      // Repeat identical worktree evaluation via EvalCache -> hit >= 1 and seconds_saved > 0
      writeFileSync(join(repoDir, "bloat.py"), "UNUSED = 42\n# unnecessary extra code\n", "utf8");
      const cacheBefore = JSON.parse(
        execFileSync("python3", ["-B", climbPy, "cache", "status", "--name", "turbo", "--json"], { cwd: repoDir, env: pyEnv, encoding: "utf8" }),
      ) as { entries: number; hits: number; seconds_saved: number };
      assert.ok(cacheBefore.entries >= 1, `EvalCache must store at least 1 entry (got ${JSON.stringify(cacheBefore)})`);

      // Counterfactual ablation must flag bloat.py as prunable while protecting app.py
      const ablateOut = JSON.parse(
        execFileSync("python3", ["-B", climbPy, "ablate", "--name", "turbo", "--json"], { cwd: repoDir, env: pyEnv, encoding: "utf8" }),
      ) as { prunable_files: string[]; files_tested: number };
      assert.ok(ablateOut.prunable_files.includes("bloat.py"), `ablate must flag bloat.py as prunable (got ${JSON.stringify(ablateOut)})`);
      assert.equal(ablateOut.prunable_files.includes("app.py"), false, "ablate must NOT mark app.py as prunable");

      // Zero-holdout stress test
      const stressOut = JSON.parse(
        execFileSync(
          "python3",
          ["-B", climbPy, "stress-test", "--cmd", "python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get(\"input\",\"\").strip().lower())'", "--cases", "cases.jsonl", "--json"],
          { cwd: repoDir, env: pyEnv, encoding: "utf8" },
        ),
      ) as { stable: boolean; stability_score: number; boundary_pass_rate: number };
      assert.equal(stressOut.stable, true);
      assert.ok(stressOut.boundary_pass_rate >= 0.8);
      assert.ok(stressOut.stability_score >= 0.8);

      // Parallel race run --all --parallel 2 --json
      execFileSync("python3", ["-B", climbPy, "race", "start", "r1", "r2", "--name", "turbo"], { cwd: repoDir, env: pyEnv, encoding: "utf8" });
      writeFileSync(join(repoDir, ".hill-climb", ".lanes", "turbo", "r1", "app.py"), "def solve(x):\n    return x\nSCORE = 0.92\nSLICE_B = 0.9\n", "utf8");
      writeFileSync(join(repoDir, ".hill-climb", ".lanes", "turbo", "r2", "app.py"), "def solve(x):\n    return x\nSCORE = 0.80\nSLICE_B = 0.9\n", "utf8");
      const raceRunOut = JSON.parse(
        execFileSync("python3", ["-B", climbPy, "race", "run", "--all", "--parallel", "2", "--name", "turbo", "--json"], { cwd: repoDir, env: pyEnv, encoding: "utf8" }),
      ) as { lanes: Array<{ lane: string; beats_best: boolean }> };
      assert.equal(raceRunOut.lanes.length, 2);
      assert.ok(
        raceRunOut.lanes.some((l) => l.lane === "r1" && l.beats_best),
        `race run must identify r1 as winner (got ${JSON.stringify(raceRunOut)})`,
      );
      execFileSync("python3", ["-B", climbPy, "race", "clean", "--all", "--name", "turbo"], { cwd: repoDir, env: pyEnv, encoding: "utf8" });

      // Tactical Compass (getClimbCompass + climb.py next)
      const compass = getClimbCompass(repoDir, "turbo");
      assert.equal(compass.name, "turbo");
      assert.ok(compass.headline.length > 0 && compass.next_command.length > 0);
      assert.ok(compass.cache.entries >= 1);

      // 5. Stat-fingerprinted scanProjectClimbs: warm cache is fast AND invalidates immediately on log change
      clearScanCache(repoDir);
      const tCold0 = performance.now();
      const scanCold = scanProjectClimbs(repoDir, { force: true });
      const coldMs = performance.now() - tCold0;
      const tWarm0 = performance.now();
      const scanWarm = scanProjectClimbs(repoDir);
      const warmMs = performance.now() - tWarm0;
      assert.equal(scanCold.climbs.length, scanWarm.climbs.length);
      const turboScanned = scanWarm.climbs.find((c) => c.name === "turbo");
      assert.ok(turboScanned?.cacheStats && turboScanned.cacheStats.entries >= 1, "ScannedClimb must expose EvalCache stats");
      assert.ok(turboScanned?.sliceSummary && turboScanned.sliceSummary.sliceCount >= 2, "ScannedClimb must expose Group-DRO sliceSummary");
      assert.ok(warmMs < Math.max(coldMs, 15), `Stat-fingerprinted warm scan (${warmMs.toFixed(2)}ms) must be faster than cold (${coldMs.toFixed(2)}ms)`);

      // Mutate log.jsonl -> scanner fingerprint must invalidate immediately on next call without force:true
      writeFileSync(join(repoDir, "app.py"), "def solve(x):\n    return x\nSCORE = 0.91\nSLICE_B = 0.95\n", "utf8");
      execFileSync("python3", ["-B", climbPy, "try", "reach target 0.91", "--name", "turbo"], { cwd: repoDir, env: pyEnv, encoding: "utf8" });
      const scanAfterMut = scanProjectClimbs(repoDir);
      assert.equal(scanAfterMut.climbs.find((c) => c.name === "turbo")?.best, 0.91, "Stat-fingerprinted cache must auto-invalidate on log mutation");

      // 6. Auto-generated executable production regression runner (.hill-climb/regressions/run_regressions.py)
      const db = openDatabase(dataDir);
      const repo = createRepository(db);
      repo.registerProject({ id: "p100x", name: "100x Project", directory: repoDir });
      repo.act("p100x", { op: "create_goal", key: "G1", parentGoalKey: null, title: "Reliability", brief: "Zero regressions", rank: 1 });
      repo.act("p100x", {
        op: "create_outcome",
        key: "REL-1",
        goalKey: "G1",
        contract: {
          title: "Never regress fixed failures",
          story: "Auto-run production regressions.",
          criteria: [{ id: "C1", given: "prod trace", when: "ingested", then: "regression runner executes" }],
          dependsOn: [],
          rank: 1,
          recheckDays: null,
        },
      });
      const failIngest = ingestProductionFailure(repo, {
        project: "p100x",
        directory: repoDir,
        outcomeKey: "REL-1",
        traceId: "prod-trace-100x",
        title: "Unicode crash on empty body",
        expectedBehavior: "Returns empty dict safely",
        actualError: "KeyError",
        input: { body: "" },
      });
      assert.ok(existsSync(failIngest.regressionRunnerPath), "Auto regression runner script must be written");
      assert.match(failIngest.suggestedGuardCommand, /run_regressions\.py/);
      const regRunOut = execFileSync("python3", ["-B", failIngest.regressionRunnerPath, "--outcome", "REL-1"], {
        cwd: repoDir,
        env: pyEnv,
        encoding: "utf8",
      });
      assert.match(regRunOut, /Regressions verified: 1\/1/);

      // 7. Built CLI (discover, forge, next) and HTTP REST (/discover, /compass, /forge)
      const cliDisc = JSON.parse(
        execFileSync(process.execPath, [join(PLUGIN_ROOT, "dist", "cli.mjs"), "discover", "--dir", repoDir, "--json"], { encoding: "utf8" }),
      ) as { languages: string[] };
      assert.ok(cliDisc.languages.includes("python"));
      const cliNext = JSON.parse(
        execFileSync(process.execPath, [join(PLUGIN_ROOT, "dist", "cli.mjs"), "next", "turbo", "--dir", repoDir, "--json"], { encoding: "utf8" }),
      ) as { name: string; phase: string };
      assert.equal(cliNext.name, "turbo");

      const srv = await startLoopbackServer(repo, { port: 0, token: "tok100x" });
      try {
        const hdr = { Authorization: "Bearer tok100x", "Content-Type": "application/json" };
        const rDisc = await fetch(`${srv.url}/api/v1/projects/p100x/discover`, { headers: hdr });
        assert.equal(rDisc.status, 200);
        const rComp = await fetch(`${srv.url}/api/v1/projects/p100x/compass?name=turbo`, { headers: hdr });
        assert.equal(rComp.status, 200);
        const compBody = (await rComp.json()) as { name: string };
        assert.equal(compBody.name, "turbo");
        const rForge = await fetch(`${srv.url}/api/v1/projects/p100x/forge`, {
          method: "POST",
          headers: hdr,
          body: JSON.stringify({ name: "rest-preview", kind: "code", apply: false }),
        });
        assert.equal(rForge.status, 201);
        const forgeBody = (await rForge.json()) as { applied: boolean; name: string };
        assert.equal(forgeBody.applied, false);
        assert.equal(forgeBody.name, "rest-preview");
      } finally {
        await srv.close();
      }
      repo.close();

      // 8. UI SSR checks for CommandPalette, TrajectoryChart, MissionForge, and upgraded RepoClimbsView + built dist/app.html
      const cmdHtml = renderToStaticMarkup(
        React.createElement(CommandPalette, {
          open: true,
          onClose: () => {},
          items: [{ id: "n1", group: "Actions", label: "New climb (Mission Forge)", shortcut: "n", onSelect: () => {} }],
        }),
      );
      assert.match(cmdHtml, /Command palette/);
      assert.match(cmdHtml, /New climb \(Mission Forge\)/);

      const trajHtml = renderToStaticMarkup(
        React.createElement(TrajectoryChart, {
          rows: [
            { kind: "step", step: 1, result: "kept", score: 0.85, devScore: 0.85, valScore: 0.82, idea: "step 1", why: null },
            { kind: "holdout", result: "holdout", score: 0.81, idea: null, why: "cp1" },
          ],
          baseline: 0.5,
          target: 0.9,
          holdoutTarget: 0.85,
          direction: "max",
        }),
      );
      assert.match(trajHtml, /Score trajectory/);
      assert.match(trajHtml, /Blind Val/);
      assert.match(trajHtml, /Sealed Holdout/);

      const forgeHtml = renderToStaticMarkup(
        React.createElement(MissionForge, {
          onDiscover: async () => disc,
          onForge: async () => forged,
          initialDiscovery: disc,
        }),
      );
      assert.match(forgeHtml, /What are you improving\?/);
      assert.match(forgeHtml, /Forge &amp; Seal Holdout Vault/);

      const climbsHtml = renderToStaticMarkup(
        React.createElement(RepoClimbsView, {
          payload: { ...scanAfterMut, autoTrackClimbs: true },
          loading: false,
          onRefresh: () => {},
          onDiscover: async () => disc,
          onForge: async () => forged,
          onLoadCompass: async () => compass,
          onSteerClimb: async () => ({ ok: true, message: "ok" }),
          initialSelectedClimbId: turboScanned!.id,
        }),
      );
      assert.match(climbsHtml, /Mission Compass/);
      assert.match(climbsHtml, /\+ New climb/);
      assert.match(climbsHtml, /Ablate Bloat/);
      assert.match(climbsHtml, /3-Split Trajectory/);
      assert.match(climbsHtml, /Worst slice:/);

      const builtHtml = readFileSync(join(PLUGIN_ROOT, "dist", "app.html"), "utf8");
      assert.match(builtHtml, /hc-cmdk-dialog/);
      assert.match(builtHtml, /hc-forge-card/);
      assert.match(builtHtml, /cl-compass/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("parallel dev+val splits, fail-fast val skip on serial min, race tip + STALL command, and noise/divergence warnings", () => {
    const work = mkdtempSync(join(tmpdir(), "hc-fast-splits-"));
    try {
      const repoDir = join(work, "repo");
      mkdirSync(repoDir, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "Test"]);

      const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
      const runClimb = (args: string[], env?: Record<string, string>) =>
        execFileSync("python3", [climbPy, ...args], {
          cwd: repoDir,
          encoding: "utf8",
          env: { ...process.env, ...env },
        });

      const valRanMarker = join(work, "val-ran.txt");
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 40, val: 20, sleep: 0.45 }));
      writeFileSync(
        join(repoDir, "eval_dev.py"),
        "import json, time\nd = json.load(open('scores.json'))\ntime.sleep(d.get('sleep', 0))\nprint(d['dev'])\n",
      );
      writeFileSync(
        join(repoDir, "eval_val.py"),
        `import json, time\nd = json.load(open('scores.json'))\nopen(${JSON.stringify(valRanMarker)}, 'a').write('ran\\n')\ntime.sleep(d.get('sleep', 0))\nprint(d['val'])\n`,
      );
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);

      // 1. Parallel dev + val execution (default): two 0.45s splits run concurrently in < 0.85s
      const t0 = Date.now();
      runClimb([
        "init", "fast-par",
        "--goal", "Verify parallel splits and warnings",
        "--check", "python3 eval_dev.py",
        "--val", "python3 eval_val.py",
        "--select-on", "val",
        "--direction", "max",
        "--target", "80",
      ]);
      const initElapsed = (Date.now() - t0) / 1000;
      const initRunLog = readFileSync(join(repoDir, ".hill-climb", "fast-par", "running.log"), "utf8");
      assert.match(initRunLog, /running in parallel|baselines in parallel/i);
      assert.ok(initElapsed < 2.5, `expected fast parallel init, got ${initElapsed}s`);

      // Step 1: Val improves (20 -> 50) while Dev regresses (40 -> 25) => triggers SPLIT DIVERGENCE WARNING
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 25, val: 50, sleep: 0.45 }));
      const tTry = Date.now();
      const step1Out = runClimb(["try", "Val up dev down"]);
      const tryElapsed = (Date.now() - tTry) / 1000;
      assert.match(step1Out, /kept/);
      assert.match(step1Out, /SPLIT DIVERGENCE WARNING/);
      const tryRunLog = readFileSync(join(repoDir, ".hill-climb", "fast-par", "running.log"), "utf8");
      assert.match(tryRunLog, /dev check \+ blind val split running in parallel/);
      const step1Row = JSON.parse(
        readFileSync(join(repoDir, ".hill-climb", "fast-par", "log.jsonl"), "utf8").trim().split("\n").pop()!,
      );
      assert.ok(step1Row.seconds < 0.85, `parallel try should record wall-clock < 0.85s, got ${step1Row.seconds}s (elapsed ${tryElapsed}s)`);

      // Simulate 3 undone steps with distinct ideas to trigger STALL + Noise tip + Race tip
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 25, val: 40, sleep: 0 }));
      runClimb(["try", "Alpha parser experiment"]);
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 25, val: 41, sleep: 0 }));
      runClimb(["try", "Beta crawler timeout"]);
      // Bump logged durations in log.jsonl so average >= 60s to verify Race tip fires on slow checks
      const logPath = join(repoDir, ".hill-climb", "fast-par", "log.jsonl");
      const patchedLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((ln) => {
          const obj = JSON.parse(ln);
          if (obj.kind === "step") obj.seconds = 120;
          return JSON.stringify(obj);
        });
      writeFileSync(logPath, patchedLines.join("\n") + "\n");

      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 25, val: 42, sleep: 0 }));
      const step4Out = runClimb(["try", "Gamma cache eviction"]);
      assert.match(step4Out, /STALL: 3 steps without gain/);
      assert.match(step4Out, /climb\.py race start lane-a lane-b lane-c --name fast-par/);
      assert.match(step4Out, /Race tip: checks average/);
      assert.match(step4Out, /Noise tip: runs=1 with select_on=val and min_gain=0/);

      // Running check-noise clears Noise tip
      runClimb(["check-noise", "fast-par", "--runs", "2"]);
      const statusAfterNoise = runClimb(["status", "fast-par"]);
      assert.doesNotMatch(statusAfterNoise, /Noise tip:/);
      assert.match(statusAfterNoise, /SPLIT DIVERGENCE WARNING/);

      // 2. Fail-fast --val skip under --serial-splits + --select-on min
      git(["switch", "-q", "-"]);
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 50, val: 50, sleep: 0 }));
      git(["add", "scores.json"]);
      git(["commit", "-q", "-m", "reset for min-split"]);
      runClimb([
        "init", "serial-min",
        "--goal", "Verify fail-fast val skip",
        "--check", "python3 eval_dev.py",
        "--val", "python3 eval_val.py",
        "--select-on", "min",
        "--serial-splits",
        "--direction", "max",
        "--target", "80",
      ]);
      rmSync(valRanMarker, { force: true });
      writeFileSync(join(repoDir, "scores.json"), JSON.stringify({ dev: 30, val: 90, sleep: 0 }));
      const ffOut = runClimb(["try", "Dev regresses so skip val"]);
      assert.match(ffOut, /undone/);
      assert.match(ffOut, /val=skipped/);
      assert.equal(existsSync(valRanMarker), false, "val command must not execute when fail-fast skipped");
      const ffRow = JSON.parse(
        readFileSync(join(repoDir, ".hill-climb", "serial-min", "log.jsonl"), "utf8").trim().split("\n").pop()!,
      );
      assert.equal(ffRow.val_skipped, "dev_below_best");

      // 3. race check populates EvalCache so race promote on unchanged HEAD hits cache (zero double-eval!)
      runClimb(["race", "start", "lane-cache", "--name", "serial-min"]);
      const raceStatus = JSON.parse(runClimb(["race", "status", "--name", "serial-min", "--json"]));
      const laneMeta = raceStatus.lanes.find((l: { lane: string }) => l.lane === "lane-cache");
      writeFileSync(join(laneMeta.worktree, "scores.json"), JSON.stringify({ dev: 65, val: 65, sleep: 0 }));
      runClimb(["race", "check", "lane-cache", "Cached lane win", "--name", "serial-min"]);
      rmSync(valRanMarker, { force: true });
      const promoteOut = runClimb(["race", "promote", "lane-cache", "--name", "serial-min"]);
      assert.match(promoteOut, /kept/);
      assert.equal(existsSync(valRanMarker), false, "race promote on unchanged HEAD must hit EvalCache instead of re-running val");
      const promotedRow = JSON.parse(
        readFileSync(join(repoDir, ".hill-climb", "serial-min", "log.jsonl"), "utf8").trim().split("\n").pop()!,
      );
      assert.equal(promotedRow.from_cache, true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("100x unlock loop: HILLCLIMB_CASSETTE_DB (stripped on holdout), climb.py diagnose Pareto, --probe-target gate, and race complementarity", () => {
    const work = mkdtempSync(join(tmpdir(), "hc-unlock-100x-"));
    try {
      const repoDir = join(work, "repo");
      mkdirSync(repoDir, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "Test"]);

      const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
      const hcParent = join(PLUGIN_ROOT, "assets", "engine");
      const runClimb = (args: string[]) =>
        execFileSync("python3", [climbPy, ...args], {
          cwd: repoDir,
          encoding: "utf8",
          env: { ...process.env, PYTHONPATH: hcParent },
        });

      const holdoutEnvSeen = join(work, "holdout-cassette-env.txt");
      writeFileSync(
        join(repoDir, "state.json"),
        JSON.stringify({ c1: "fail", c2: "fail", c3: "partial", probe_score: 50 }),
      );
      writeFileSync(
        join(repoDir, "eval_dev.py"),
        [
          "import json, os",
          "from hc.cassette import Cassette",
          "st = json.load(open('state.json'))",
          "cas = Cassette()",
          "calls = 0",
          "def fetch(k):",
          "    global calls",
          "    calls += 1",
          "    return {'ok': True, 'k': k}",
          "for k in ('c1', 'c2', 'c3'):",
          "    cas.cached('http', f'https://example.com/{k}', lambda k=k: fetch(k))",
          "pts = 0.0",
          "for k, v in (('c1', st['c1']), ('c2', st['c2']), ('c3', st['c3'])):",
          "    if v == 'pass':",
          "        print(f'{k}.com: Alice (CEO) <a@{k}.com> [verified]')",
          "        pts += 1.0",
          "    elif v == 'partial':",
          "        print(f'{k}.com: Bob (Owner) <b@{k}.com> [held_catch_all]')",
          "        pts += 0.6",
          "    else:",
          "        print(f'{k}.com: miss (emails=0, pages=0)')",
          "print(round(100.0 * pts / 3.0, 2))",
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(repoDir, "eval_holdout.py"),
        [
          "import os",
          `open(${JSON.stringify(holdoutEnvSeen)}, 'w').write(str(os.environ.get('HILLCLIMB_CASSETTE_DB') or 'UNSET'))`,
          "print(50.0)",
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(repoDir, "probe.py"),
        "import json\nprint(json.load(open('state.json'))['probe_score'])\n",
      );
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);

      // 1. Init populates cassette on dev and strips HILLCLIMB_CASSETTE_DB on holdout
      runClimb([
        "init", "unlock-test",
        "--goal", "Verify cassette, diagnose, probe-target, and race complementarity",
        "--check", "python3 eval_dev.py",
        "--holdout", "python3 eval_holdout.py",
        "--probe", "python3 probe.py",
        "--probe-target", "40",
        "--direction", "max",
        "--target", "90",
      ]);
      assert.equal(readFileSync(holdoutEnvSeen, "utf8").trim(), "UNSET", "holdout must NEVER see HILLCLIMB_CASSETTE_DB");

      const casStats = JSON.parse(runClimb(["cassette", "status", "unlock-test", "--json"]));
      assert.equal(casStats.exists, true);
      assert.equal(casStats.entries, 3);
      assert.equal(casStats.namespaces.http.entries, 3);

      // 2. climb.py diagnose produces Pareto buckets + 2+ orthogonal race lanes
      const diag = JSON.parse(runClimb(["diagnose", "unlock-test", "--json"]));
      assert.equal(diag.total_cases, 3);
      assert.equal(diag.fail_count, 2);
      assert.equal(diag.partial_count, 1);
      assert.ok(diag.buckets.length >= 2);
      assert.ok(diag.lane_suggestions.length >= 2);
      assert.match(diag.race_cmd, /^climb\.py race start /);

      // 3. --probe-target fails fast when probe score drops below 40
      writeFileSync(
        join(repoDir, "state.json"),
        JSON.stringify({ c1: "pass", c2: "pass", c3: "pass", probe_score: 10 }),
      );
      const probeFailOut = runClimb(["try", "Regressed probe should fail fast"]);
      assert.match(probeFailOut, /undone.*probe score 10 < probe_target 40/);

      // 4. Race complementarity detects unique fixes across lane-a and lane-b
      runClimb(["race", "start", "lane-a", "lane-b", "--name", "unlock-test"]);
      const rs0 = JSON.parse(runClimb(["race", "status", "--name", "unlock-test", "--json"]));
      const wtA = rs0.lanes.find((l: { lane: string }) => l.lane === "lane-a").worktree;
      const wtB = rs0.lanes.find((l: { lane: string }) => l.lane === "lane-b").worktree;
      writeFileSync(join(wtA, "state.json"), JSON.stringify({ c1: "pass", c2: "fail", c3: "partial", probe_score: 50 }));
      writeFileSync(join(wtB, "state.json"), JSON.stringify({ c1: "fail", c2: "pass", c3: "partial", probe_score: 50 }));
      runClimb(["race", "check", "lane-a", "Fix c1", "--name", "unlock-test"]);
      runClimb(["race", "check", "lane-b", "Fix c2", "--name", "unlock-test"]);
      const rs1 = JSON.parse(runClimb(["race", "status", "--name", "unlock-test", "--json"]));
      assert.deepEqual(rs1.complementarity.lanes["lane-a"].fixed, ["c1.com"]);
      assert.deepEqual(rs1.complementarity.lanes["lane-b"].fixed, ["c2.com"]);
      assert.equal(rs1.complementarity.graft_pairs.length, 1);
      assert.match(rs1.complementarity.graft_pairs[0].command, /climb\.py race graft lane-a lane-b/);

      // Cassette clear works
      const cleared = JSON.parse(runClimb(["cassette", "clear", "unlock-test", "--json"]));
      assert.equal(cleared.cleared, 3);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("anti-failure alarms: small-N suitability, cassette blindness on network edits, architecture-mode accept-drop, and holdout-peak regression", () => {
    const work = mkdtempSync(join(tmpdir(), "hc-anti-failure-"));
    try {
      const repoDir = join(work, "repo");
      mkdirSync(repoDir, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "Test"]);

      const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
      const hcParent = join(PLUGIN_ROOT, "assets", "engine");
      const runClimb = (args: string[]) =>
        execFileSync("python3", [climbPy, ...args], {
          cwd: repoDir,
          encoding: "utf8",
          env: { ...process.env, PYTHONPATH: hcParent },
        });

      const hoFile = join(work, "holdout_score.txt");
      writeFileSync(hoFile, "20");
      writeFileSync(join(repoDir, "search_router.py"), "ROUTER_V = 1\n");
      writeFileSync(join(repoDir, "score.txt"), "40");
      writeFileSync(
        join(repoDir, "eval_dev.py"),
        [
          "from hc.cassette import Cassette",
          "Cassette().cached('search', 'q1', lambda: {'hits': 1})",
          "print('a.com: miss (emails=0, pages=0)')",
          "print('b.com: Alice (CEO) <a@b.com> [verified]')",
          "print(open('score.txt').read().strip())",
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(repoDir, "eval_holdout.py"),
        `print(open(${JSON.stringify(hoFile)}).read().strip())\n`,
      );
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);

      runClimb([
        "init", "guard-test",
        "--goal", "Verify anti-failure alarms",
        "--check", "python3 eval_dev.py",
        "--holdout", "python3 eval_holdout.py",
        "--direction", "max",
        "--target", "90",
      ]);

      // 1. Small-N suitability warning fires in diagnose
      const diagOut = runClimb(["diagnose", "guard-test"]);
      assert.match(diagOut, /SUITABILITY WARNING \(SMALL N=2\)/);

      // 2. Cassette blindness warning fires on zero-case-change when editing search_router.py with cassette.db active
      writeFileSync(join(repoDir, "search_router.py"), "ROUTER_V = 2\n");
      const cbOut = runClimb(["try", "Edit search router while cached"]);
      assert.match(cbOut, /CASSETTE BLINDNESS WARNING: edit touched network\/search\/crawl file\(s\) \(search_router\.py\)/);

      // 3. Architecture-mode warning fires after 2 --fix --accept-drop overrides
      writeFileSync(join(repoDir, "score.txt"), "38");
      runClimb(["try", "Arch rewrite 1", "--fix", "--accept-drop"]);
      writeFileSync(join(repoDir, "score.txt"), "36");
      const archOut = runClimb(["try", "Arch rewrite 2", "--fix", "--accept-drop"]);
      assert.match(archOut, /ARCHITECTURE-MODE WARNING: --fix --accept-drop has been used 2 times/);

      // 4. Holdout-peak regression warning fires when holdout peaks at 60 then drops to 30
      writeFileSync(hoFile, "60");
      runClimb(["holdout", "guard-test", "--why", "peak"]);
      writeFileSync(hoFile, "30");
      const hoRegOut = runClimb(["holdout", "guard-test", "--why", "post-cache"]);
      assert.match(hoRegOut, /HOLDOUT REGRESSION FROM PEAK WARNING: latest holdout \(30\) is 30 pts worse than earlier peak \(60 at peak\)/);

      const auditJson = JSON.parse(runClimb(["audit", "guard-test", "--json"]));
      assert.match(String(auditJson.holdout_peak_regression_warning), /HOLDOUT REGRESSION FROM PEAK WARNING/);
      assert.match(String(auditJson.architecture_mode_warning), /ARCHITECTURE-MODE WARNING/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("hard circuit breakers: refuse small-N slow init, cassette-blinded retry, stall >350L diff, architecture-mode trap, and holdout-peak collapse", () => {
    const work = mkdtempSync(join(tmpdir(), "hc-circuit-breakers-"));
    try {
      const repoDir = join(work, "repo");
      mkdirSync(repoDir, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "Test"]);

      const climbPy = join(PLUGIN_ROOT, "assets", "engine", "climb.py");
      const hcParent = join(PLUGIN_ROOT, "assets", "engine");
      const runClimb = (args: string[], extraEnv?: Record<string, string>) =>
        execFileSync("python3", [climbPy, ...args], {
          cwd: repoDir,
          encoding: "utf8",
          env: { ...process.env, PYTHONPATH: hcParent, ...extraEnv },
        });
      const expectRefused = (args: string[], pattern: RegExp, extraEnv?: Record<string, string>) => {
        let stderr = "";
        let failed = false;
        try {
          runClimb(args, extraEnv);
        } catch (err: unknown) {
          failed = true;
          const e = err as { stderr?: string; stdout?: string; message?: string };
          stderr = String(e.stderr || e.stdout || e.message || "");
        }
        assert.equal(failed, true, `expected climb.py ${args.join(" ")} to fail`);
        assert.match(stderr, pattern);
      };

      const hoFile = join(work, "ho.txt");
      writeFileSync(hoFile, "20");
      writeFileSync(join(repoDir, "search_router.py"), "V = 1\n");
      writeFileSync(join(repoDir, "big.py"), "X = 1\n");
      writeFileSync(join(repoDir, "score.txt"), "40");
      writeFileSync(
        join(repoDir, "eval_dev.py"),
        [
          "import time",
          "from hc.cassette import Cassette",
          "Cassette().cached('search', 'q1', lambda: {'ok': 1})",
          "time.sleep(0.2)",
          "print('a.com: miss (emails=0, pages=0)')",
          "print('b.com: Alice (CEO) <a@b.com> [verified]')",
          "print(open('score.txt').read().strip())",
        ].join("\n") + "\n",
      );
      writeFileSync(join(repoDir, "eval_holdout.py"), `print(open(${JSON.stringify(hoFile)}).read().strip())\n`);
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);

      // 1. Small-N slow admission gate refuses init without --allow-small-noisy
      expectRefused(
        ["init", "cb-test", "--goal", "Test circuit breakers", "--check", "python3 eval_dev.py", "--holdout", "python3 eval_holdout.py", "--direction", "max", "--target", "90"],
        /REFUSED \(small-N slow check: N=2/,
        { HILLCLIMB_SMALL_N_SLOW_SECONDS: "0.1" },
      );

      // Passes with --allow-small-noisy
      runClimb(
        ["init", "cb-test", "--goal", "Test circuit breakers", "--check", "python3 eval_dev.py", "--holdout", "python3 eval_holdout.py", "--direction", "max", "--target", "90", "--allow-small-noisy"],
        { HILLCLIMB_SMALL_N_SLOW_SECONDS: "0.1" },
      );

      // 2. Cassette blindness gate: step 1 edits search_router.py -> zero-case-change -> step 2 is REFUSED until cache cleared
      writeFileSync(join(repoDir, "search_router.py"), "V = 2\n");
      runClimb(["try", "Edit search router while cached"]);
      writeFileSync(join(repoDir, "search_router.py"), "V = 3\n");
      expectRefused(["try", "Another edit without clearing cassette"], /REFUSED \(CASSETTE BLINDNESS\)/);
      runClimb(["cassette", "clear", "cb-test"]);
      git(["checkout", "--", "search_router.py"]);
      writeFileSync(join(repoDir, "big.py"), "X = 2\n");
      runClimb(["try", "Edit after clearing cassette"]); // succeeds now (step 2 undone, now 2 steps since gain = stalled!)

      // 3. Stall diff cap: >350 lines during stall is REFUSED unless --allow-large-diff
      writeFileSync(join(repoDir, "big.py"), Array.from({ length: 370 }, (_, i) => `X_${i} = ${i}`).join("\n") + "\n");
      expectRefused(["try", "Huge 370L speculative diff during stall"], /REFUSED \(STALL DIFF CAP\)/);
      runClimb(["try", "Huge diff explicitly allowed", "--allow-large-diff"]);

      // 4. Holdout-peak collapse gate: holdout peaks at 60 then drops to 30 -> next try is REFUSED
      writeFileSync(hoFile, "60");
      runClimb(["holdout", "cb-test", "--why", "peak"]);
      writeFileSync(hoFile, "30");
      runClimb(["holdout", "cb-test", "--why", "collapsed"]);
      writeFileSync(join(repoDir, "score.txt"), "45");
      expectRefused(["try", "Keep tuning dev after holdout collapsed"], /REFUSED \(HOLDOUT-PEAK COLLAPSE\)/);
      runClimb(["try", "Explicitly overridden try", "--force-override"]);

      // 5. Architecture-mode trap: after 2 --fix --accept-drop overrides, normal try is REFUSED
      writeFileSync(hoFile, "60");
      runClimb(["holdout", "cb-test", "--why", "recovered"]);
      writeFileSync(join(repoDir, "score.txt"), "42");
      runClimb(["try", "Arch rewrite 1", "--fix", "--accept-drop"]);
      writeFileSync(join(repoDir, "score.txt"), "40");
      runClimb(["try", "Arch rewrite 2", "--fix", "--accept-drop"]);
      writeFileSync(join(repoDir, "score.txt"), "41");
      expectRefused(["try", "Normal try after 2 accept-drops"], /REFUSED \(ARCHITECTURE-MODE TRAP\)/);
      runClimb(["try", "Override architecture mode", "--force-override"]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
