import type { JSX } from "react";

export interface TrajectoryRow {
  kind: string;
  step?: number | null;
  result: string | null;
  score: number | null;
  devScore?: number | null;
  valScore?: number | null;
  idea: string | null;
  why: string | null;
}

export interface TrajectoryChartProps {
  rows: TrajectoryRow[];
  baseline: number | null;
  target: number | null;
  holdoutTarget?: number | null;
  direction: "min" | "max" | null;
}

interface Pt {
  xIdx: number;
  label: string;
  dev: number;
  val: number | null;
  kept: boolean;
}

interface HoPt {
  xIdx: number;
  score: number;
  why: string;
}

function fmt(v: number): string {
  if (!Number.isFinite(v)) return "—";
  return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(4)));
}

/**
 * Responsive zero-dependency SVG chart showing Dev (solid), Blind Val (dashed),
 * Sealed Holdout checkpoints (diamond markers), and Target rails at a glance.
 */
export function TrajectoryChart(props: TrajectoryChartProps): JSX.Element | null {
  const { rows, baseline, target, holdoutTarget = null, direction } = props;

  const pts: Pt[] = [];
  const hoPts: HoPt[] = [];
  let runningDev = baseline;

  if (typeof baseline === "number" && Number.isFinite(baseline)) {
    pts.push({ xIdx: 0, label: "baseline", dev: baseline, val: null, kept: true });
  }

  for (const r of rows) {
    if (r.kind === "step" && typeof r.score === "number" && Number.isFinite(r.score)) {
      const devV = typeof r.devScore === "number" && Number.isFinite(r.devScore) ? r.devScore : r.score;
      const valV = typeof r.valScore === "number" && Number.isFinite(r.valScore) ? r.valScore : null;
      const kept = r.result === "kept";
      if (kept) runningDev = devV;
      pts.push({
        xIdx: pts.length,
        label: `step ${r.step ?? pts.length}${r.idea ? `: ${r.idea.slice(0, 48)}` : ""}`,
        dev: kept ? devV : (runningDev ?? devV),
        val: valV,
        kept,
      });
    } else if (r.kind === "holdout" && typeof r.score === "number" && Number.isFinite(r.score)) {
      hoPts.push({
        xIdx: Math.max(0, pts.length - 1),
        score: r.score,
        why: r.why ?? "holdout",
      });
    }
  }

  if (pts.length < 2 && hoPts.length === 0) return null;

  const allY: number[] = [
    ...pts.map((p) => p.dev),
    ...pts.filter((p) => p.val !== null).map((p) => p.val as number),
    ...hoPts.map((h) => h.score),
  ];
  if (typeof target === "number" && Number.isFinite(target)) allY.push(target);
  if (typeof holdoutTarget === "number" && Number.isFinite(holdoutTarget)) allY.push(holdoutTarget);

  const rawMin = Math.min(...allY);
  const rawMax = Math.max(...allY);
  const padY = rawMax === rawMin ? Math.max(1, Math.abs(rawMax) * 0.1) : (rawMax - rawMin) * 0.1;
  const minY = rawMin - padY;
  const maxY = rawMax + padY;
  const spanY = Math.max(1e-9, maxY - minY);
  const maxX = Math.max(1, pts.length - 1);

  const W = 520;
  const H = 148;
  const padL = 46;
  const padR = 16;
  const padT = 16;
  const padB = 24;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const mapX = (x: number) => padL + (x / maxX) * innerW;
  const mapY = (y: number) => padT + innerH - ((y - minY) / spanY) * innerH;

  const devPath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p.xIdx).toFixed(1)},${mapY(p.dev).toFixed(1)}`).join(" ");
  const valPts = pts.filter((p) => p.val !== null);
  const valPath =
    valPts.length >= 2
      ? valPts.map((p, i) => `${i === 0 ? "M" : "L"}${mapX(p.xIdx).toFixed(1)},${mapY(p.val as number).toFixed(1)}`).join(" ")
      : "";
  const hoPath =
    hoPts.length >= 2
      ? hoPts.map((h, i) => `${i === 0 ? "M" : "L"}${mapX(h.xIdx).toFixed(1)},${mapY(h.score).toFixed(1)}`).join(" ")
      : "";

  return (
    <div className="cl-traj-wrap">
      <div className="cl-traj-head">
        <span className="cl-section-label">Score trajectory ({direction === "min" ? "lower is better" : "higher is better"})</span>
        <span className="cl-traj-legend">
          <span className="cl-traj-key"><i className="cl-traj-swatch is-dev" />Dev</span>
          {valPts.length > 0 ? <span className="cl-traj-key"><i className="cl-traj-swatch is-val" />Blind Val</span> : null}
          {hoPts.length > 0 ? <span className="cl-traj-key"><i className="cl-traj-swatch is-ho" />Sealed Holdout</span> : null}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="cl-traj-svg" role="img" aria-label="Climb score trajectory across Dev, Val, and Holdout">
        <line x1={padL} y1={padT} x2={padL} y2={H - padB} stroke="var(--cl-line, #cbd5e1)" strokeWidth={1} />
        <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="var(--cl-line, #cbd5e1)" strokeWidth={1} />

        <text className="cl-axis" x={padL - 6} y={padT + 4} textAnchor="end" fontSize={9.5}>{fmt(rawMax)}</text>
        <text className="cl-axis" x={padL - 6} y={H - padB} textAnchor="end" fontSize={9.5}>{fmt(rawMin)}</text>
        <text className="cl-axis" x={padL} y={H - 7} textAnchor="start" fontSize={9}>start</text>
        <text className="cl-axis" x={W - padR} y={H - 7} textAnchor="end" fontSize={9}>step {pts.length - 1}</text>

        {typeof target === "number" && Number.isFinite(target) ? (
          <g>
            <line
              x1={padL}
              y1={mapY(target)}
              x2={W - padR}
              y2={mapY(target)}
              stroke="var(--cl-accent, #2563eb)"
              strokeOpacity={0.45}
              strokeDasharray="4 3"
              strokeWidth={1}
            />
            <text x={W - padR - 2} y={Math.max(padT + 9, mapY(target) - 3)} textAnchor="end" fontSize={8.5} fill="var(--cl-accent, #2563eb)">
              bar {fmt(target)}
            </text>
          </g>
        ) : null}

        {typeof holdoutTarget === "number" && Number.isFinite(holdoutTarget) ? (
          <g>
            <line
              x1={padL}
              y1={mapY(holdoutTarget)}
              x2={W - padR}
              y2={mapY(holdoutTarget)}
              stroke="var(--cl-ok, #15803d)"
              strokeOpacity={0.5}
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text x={padL + 4} y={Math.max(padT + 9, mapY(holdoutTarget) - 3)} textAnchor="start" fontSize={8.5} fill="var(--cl-ok, #15803d)">
              holdout bar {fmt(holdoutTarget)}
            </text>
          </g>
        ) : null}

        {pts.length >= 2 ? (
          <path d={devPath} fill="none" stroke="var(--cl-accent, #2563eb)" strokeWidth={2} strokeLinejoin="round" />
        ) : null}
        {valPath ? (
          <path d={valPath} fill="none" stroke="var(--cl-info, #0ea5e9)" strokeWidth={1.75} strokeDasharray="5 3" strokeLinejoin="round" />
        ) : null}
        {hoPath ? (
          <path d={hoPath} fill="none" stroke="var(--cl-ok, #15803d)" strokeWidth={1.75} strokeLinejoin="round" />
        ) : null}

        {pts.filter((p) => p.kept).map((p) => (
          <circle
            key={`d-${p.xIdx}`}
            cx={Number(mapX(p.xIdx).toFixed(1))}
            cy={Number(mapY(p.dev).toFixed(1))}
            r={3}
            fill="var(--cl-accent, #2563eb)"
          >
            <title>{`${p.label} · dev=${fmt(p.dev)}${p.val !== null ? `, val=${fmt(p.val)}` : ""}`}</title>
          </circle>
        ))}

        {hoPts.map((h, i) => {
          const cx = mapX(h.xIdx);
          const cy = mapY(h.score);
          return (
            <polygon
              key={`h-${i}`}
              points={`${cx.toFixed(1)},${(cy - 4.5).toFixed(1)} ${(cx + 4.5).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + 4.5).toFixed(1)} ${(cx - 4.5).toFixed(1)},${cy.toFixed(1)}`}
              fill="var(--cl-ok, #15803d)"
              stroke="var(--cl-surface, #fff)"
              strokeWidth={1}
            >
              <title>{`Blind holdout (${h.why}): ${fmt(h.score)}`}</title>
            </polygon>
          );
        })}
      </svg>
    </div>
  );
}
