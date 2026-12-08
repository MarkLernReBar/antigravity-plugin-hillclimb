import { useEffect, useState } from "react";
import type { JSX } from "react";
import type { ForgeClimbResult, RepoDiscoveryResult } from "../repo-ops.js";

export interface MissionForgeProps {
  onDiscover: () => Promise<RepoDiscoveryResult>;
  onForge: (opts: {
    name: string;
    kind: "auto" | "code" | "perf" | "agent" | "prompt" | "rag" | "api" | "ui";
    goal?: string;
    dataset?: string;
    candidate?: string;
    apply?: boolean;
  }) => Promise<ForgeClimbResult>;
  onClose?: () => void;
  initialDiscovery?: RepoDiscoveryResult | null;
}

const MISSIONS: Array<{
  kind: "code" | "perf" | "agent" | "rag" | "ui";
  title: string;
  desc: string;
  defaultName: string;
}> = [
  { kind: "code", title: "Fix bugs & pass tests", desc: "Auto-wraps pytest, vitest, jest, go, cargo, or JUnit with zero glue code.", defaultName: "fix-tests" },
  { kind: "perf", title: "Make it faster or cheaper", desc: "Measures latency & cost with Wilcoxon paired significance and auto min-gain.", defaultName: "speed-up" },
  { kind: "agent", title: "Improve an AI agent or prompt", desc: "Optimizes Success × Latency × Cost Pareto frontier with stage bottleneck telemetry.", defaultName: "agent-opt" },
  { kind: "rag", title: "Boost search & RAG retrieval", desc: "Maximizes MRR / NDCG on stratified queries with zero domain leakage.", defaultName: "rag-rank" },
  { kind: "ui", title: "Polish interactive user flows", desc: "Runs Playwright flows, 6 hard UX guards, and visual filmstrip review.", defaultName: "flow-ux" },
];

export function MissionForge(props: MissionForgeProps): JSX.Element {
  const { onDiscover, onForge, onClose, initialDiscovery = null } = props;
  const [discovery, setDiscovery] = useState<RepoDiscoveryResult | null>(initialDiscovery);
  const [discovering, setDiscovering] = useState(false);
  const [kind, setKind] = useState<"code" | "perf" | "agent" | "rag" | "ui">("code");
  const [name, setName] = useState("fix-tests");
  const [goal, setGoal] = useState("");
  const [dataset, setDataset] = useState("");
  const [candidate, setCandidate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forged, setForged] = useState<ForgeClimbResult | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (initialDiscovery) return;
    let alive = true;
    setDiscovering(true);
    void onDiscover()
      .then((res) => {
        if (!alive) return;
        setDiscovery(res);
        const rec = res.recommended_kind;
        if (rec === "code" || rec === "perf" || rec === "agent" || rec === "rag" || rec === "ui") {
          setKind(rec);
          const m = MISSIONS.find((x) => x.kind === rec);
          if (m) setName(m.defaultName);
        }
        if (res.datasets.length > 0 && !dataset) {
          setDataset(res.datasets[0]!);
        }
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setDiscovering(false);
      });
    return () => {
      alive = false;
    };
  }, [onDiscover, initialDiscovery]);

  const runForge = async (apply: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await onForge({
        name: name.trim() || "climb-1",
        kind,
        goal: goal.trim() || undefined,
        dataset: dataset.trim() || undefined,
        candidate: candidate.trim() || undefined,
        apply,
      });
      setForged(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="hc-forge-card" aria-label="Launch a new climb">
      <header className="hc-forge-head">
        <div>
          <h3>What are you improving?</h3>
          <p className="cl-muted cl-small">
            Auto-builds a locked 3-split harness (Dev, Blind Val, and isolated 0700 Holdout Vault) with zero boilerplate.
          </p>
        </div>
        {onClose ? (
          <button type="button" className="hill-action-btn" onClick={onClose}>
            Close
          </button>
        ) : null}
      </header>

      {discovering ? (
        <p className="cl-small cl-muted">Inspecting repository stack, tests, guards, and datasets…</p>
      ) : discovery ? (
        <div className="hc-forge-detected">
          <span className="cl-pill cl-pill-info">Stack: {discovery.languages.join(", ")}</span>
          {discovery.guards.length > 0 ? (
            <span className="cl-pill cl-pill-ok">Auto-guards: {discovery.guards.slice(0, 2).join(" · ")}</span>
          ) : null}
          {discovery.datasets.length > 0 ? (
            <span className="cl-pill cl-pill-muted">{discovery.datasets.length} dataset{discovery.datasets.length === 1 ? "" : "s"} found</span>
          ) : null}
        </div>
      ) : null}

      <div className="hc-forge-grid" role="radiogroup" aria-label="Mission type">
        {MISSIONS.map((m) => {
          const active = kind === m.kind;
          return (
            <button
              key={m.kind}
              type="button"
              role="radio"
              aria-checked={active}
              className={`hc-forge-preset${active ? " is-active" : ""}`}
              onClick={() => {
                setKind(m.kind);
                setName(m.defaultName);
              }}
            >
              <strong>{m.title}</strong>
              <small>{m.desc}</small>
            </button>
          );
        })}
      </div>

      <div className="hc-forge-fields">
        <label>
          <span>Climb name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. agent-opt" />
        </label>
        <label>
          <span>Goal (plain English)</span>
          <input type="text" value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="e.g. Reach 95% accuracy without raising latency" />
        </label>
        <label>
          <span>Dataset (optional — auto-splits 50/25/25 with 0 leakage)</span>
          <input type="text" value={dataset} onChange={(e) => setDataset(e.target.value)} placeholder="path/to/cases.jsonl or .csv (optional)" />
        </label>
        <label>
          <span>Candidate command (optional)</span>
          <input type="text" value={candidate} onChange={(e) => setCandidate(e.target.value)} placeholder="python3 solve.py (optional)" />
        </label>
      </div>

      <div className="hc-forge-actions">
        <button type="button" className="hill-action-btn" disabled={busy} onClick={() => void runForge(false)}>
          {busy ? "Working…" : "Preview 3-Split Plan"}
        </button>
        <button type="button" className="hc-btn-primary" disabled={busy} onClick={() => void runForge(true)}>
          {busy ? "Forging…" : "Forge & Seal Holdout Vault"}
        </button>
      </div>

      {error ? <p className="pf-error" role="alert">{error}</p> : null}

      {forged ? (
        <div className="hc-forge-result">
          <div className="hc-forge-result-head">
            <span className={`cl-pill ${forged.applied ? "cl-pill-ok" : "cl-pill-info"}`}>
              {forged.applied ? "FORGED & SEALED" : "DRY-RUN PREVIEW"}
            </span>
            <span className="cl-small">
              Dev {forged.split_counts.dev} · Blind Val {forged.split_counts.val} · Vault Holdout {forged.split_counts.holdout}
              {" "}({forged.split_counts.leaked_groups} leaked groups)
            </span>
            <button
              type="button"
              className="hill-action-btn"
              style={{ marginLeft: "auto" }}
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard) {
                  void navigator.clipboard.writeText(forged.init_command);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                }
              }}
            >
              {copied ? "Copied ✓" : "Copy init command"}
            </button>
          </div>
          <pre className="hc-forge-cmd"><code>{forged.init_command}</code></pre>
        </div>
      ) : null}
    </section>
  );
}
