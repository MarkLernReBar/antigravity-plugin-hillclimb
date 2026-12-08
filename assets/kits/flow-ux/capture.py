#!/usr/bin/env python3
"""Playwright helper for flow-ux visual user-story climbs.

Provides:
- Auto-detection of installed Playwright Chromium binaries across version drift.
- Reusable authenticated storage state (`capture.py auth --url ... --out ...`).
- Optional numbered interactive element overlays (`@1`, `@2`, ...) + ref map for vision judges.
- Optional `.webm` repro video recording (`record_video=True`, `video_on_failure=True`).
- Deterministic DOM layout, overlap, a11y, console, and network telemetry matching `flow-ux/score.py`.
"""
from __future__ import annotations

import argparse
import glob
import json
import logging
import os
import sys
import time
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True
logger = logging.getLogger(__name__)

try:
    from playwright.sync_api import Error as PlaywrightError
except ImportError:
    PlaywrightError = RuntimeError

_PW_ERRORS = (PlaywrightError, RuntimeError, OSError, ValueError, TimeoutError)

_ANNOTATE_JS = r"""
() => {
  const existing = document.getElementById('__hc_flow_ux_overlay');
  if (existing) existing.remove();

  const selectors = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea',
    '[role="button"]', '[role="tab"]', '[role="link"]', '[role="menuitem"]',
    '[role="checkbox"]', '[role="radio"]', '[role="combobox"]', 'summary'
  ].join(',');

  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const overlay = document.createElement('div');
  overlay.id = '__hc_flow_ux_overlay';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
  document.documentElement.appendChild(overlay);

  const refs = [];
  let idx = 0;
  for (const el of document.querySelectorAll(selectors)) {
    if (idx >= 40) break;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
    idx += 1;
    const ref = `@${idx}`;
    const box = document.createElement('div');
    box.style.cssText = [
      'position:fixed',
      `left:${Math.max(0, r.left)}px`,
      `top:${Math.max(0, r.top)}px`,
      `width:${Math.min(vw - Math.max(0, r.left), r.width)}px`,
      `height:${Math.min(vh - Math.max(0, r.top), r.height)}px`,
      'border:1.5px solid #ef4444',
      'border-radius:3px',
      'box-sizing:border-box',
    ].join(';');
    const tag = document.createElement('span');
    tag.textContent = ref;
    tag.style.cssText = [
      'position:absolute',
      'left:-1px',
      'top:-15px',
      'background:#ef4444',
      'color:#ffffff',
      'font:700 10px/14px ui-monospace,SFMono-Regular,Menlo,monospace',
      'padding:0 3px',
      'border-radius:2px',
      'white-space:nowrap',
    ].join(';');
    box.appendChild(tag);
    overlay.appendChild(box);

    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.innerText ||
      el.value ||
      ''
    ).replace(/\s+/g, ' ').trim().slice(0, 60);
    refs.push({
      ref,
      role,
      name: label,
      x: Number(((r.left + r.width / 2) / vw).toFixed(3)),
      y: Number(((r.top + r.height / 2) / vh).toFixed(3)),
    });
  }
  return refs;
}
"""

_CLEAR_ANNOTATE_JS = r"""
() => {
  const el = document.getElementById('__hc_flow_ux_overlay');
  if (el) el.remove();
}
"""

_DOM_AUDIT_JS = r"""
() => {
  const doc = document.documentElement;
  const overflow = Math.max(0, Math.round(doc.scrollWidth - window.innerWidth));

  const interactive = Array.from(document.querySelectorAll(
    'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"]'
  )).filter((el) => {
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  });

  // Check overlapping sibling/peer interactive controls (ignoring parent/child containment)
  let overlaps = 0;
  const rects = interactive.slice(0, 120).map((el) => ({ el, r: el.getBoundingClientRect() }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix = Math.max(0, Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left));
      const iy = Math.max(0, Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top));
      if (ix > 4 && iy > 4) {
        const minArea = Math.min(a.r.width * a.r.height, b.r.width * b.r.height);
        if (minArea > 0 && (ix * iy) / minArea > 0.25) {
          overlaps += 1;
        }
      }
    }
  }

  // Critical a11y checks: unlabeled visible buttons/inputs or missing img alt
  let a11yCritical = 0;
  for (const el of interactive) {
    const tag = el.tagName.toLowerCase();
    const aria = (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || '').trim();
    const title = (el.getAttribute('title') || '').trim();
    if (tag === 'button' || el.getAttribute('role') === 'button') {
      const txt = (el.innerText || '').trim();
      if (!txt && !aria && !title) a11yCritical += 1;
    } else if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const id = el.getAttribute('id');
      const hasLabel = (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || el.closest('label');
      const ph = (el.getAttribute('placeholder') || '').trim();
      if (!hasLabel && !aria && !title && !ph) a11yCritical += 1;
    }
  }
  for (const img of document.querySelectorAll('img')) {
    const s = window.getComputedStyle(img);
    if (s.display === 'none' || s.visibility === 'hidden') continue;
    const r = img.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) continue;
    if (!img.hasAttribute('alt') && img.getAttribute('aria-hidden') !== 'true') {
      a11yCritical += 1;
    }
  }

  return { overflow_px: overflow, overlap_count: overlaps, a11y_critical: a11yCritical };
}
"""


def find_chromium_executable() -> str | None:
    """Locate a cached Playwright Chromium executable if the default binary path lags."""
    cache_roots = [
        Path.home() / "Library" / "Caches" / "ms-playwright",
        Path.home() / ".cache" / "ms-playwright",
    ]
    patterns = [
        "chromium_headless_shell-*/chrome-*/chrome-headless-shell",
        "chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chromium-*/chrome-linux/chrome",
    ]
    for root in cache_roots:
        if not root.exists():
            continue
        for pat in patterns:
            matches = sorted(glob.glob(str(root / pat)), reverse=True)
            for m in matches:
                if os.access(m, os.X_OK):
                    return m
    return None


def launch_chromium(playwright: Any, *, headless: bool = True) -> Any:
    """Launch Playwright Chromium, falling back to a discovered cached binary if needed."""
    try:
        return playwright.chromium.launch(headless=headless)
    except Exception:
        exe = find_chromium_executable()
        if exe and headless:
            return playwright.chromium.launch(headless=headless, executable_path=exe)
        raise


def annotate_interactive(target: Any) -> list[dict[str, Any]]:
    """Render temporary @1..@N bounding boxes on visible interactive elements and return ref metadata."""
    try:
        refs = target.evaluate(_ANNOTATE_JS)
        return refs if isinstance(refs, list) else []
    except _PW_ERRORS:
        return []


def clear_annotations(target: Any) -> None:
    """Remove the temporary @1..@N interactive overlay."""
    try:
        target.evaluate(_CLEAR_ANNOTATE_JS)
    except _PW_ERRORS:
        logger.debug("Skipping annotation cleanup on closed page")


def audit_dom(target: Any) -> dict[str, int]:
    """Run deterministic overflow, interactive overlap, and critical a11y checks on a Page or Frame."""
    try:
        res = target.evaluate(_DOM_AUDIT_JS)
        if isinstance(res, dict):
            return {
                "overflow_px": int(res.get("overflow_px", 0) or 0),
                "overlap_count": int(res.get("overlap_count", 0) or 0),
                "a11y_critical": int(res.get("a11y_critical", 0) or 0),
            }
    except _PW_ERRORS:
        logger.debug("DOM audit unavailable for current target")
    return {"overflow_px": 0, "overlap_count": 0, "a11y_critical": 0}


class FlowSession:
    """Recorder for a single flow-ux user story with optional video and @N element annotations."""

    def __init__(
        self,
        flow_id: str,
        story: str,
        persona: str,
        optimal_steps: int,
        expected_outcome: str,
        viewport: dict[str, int],
        out_dir: str | Path,
        *,
        workspace_root: str | Path | None = None,
        record_video: bool = False,
        video_on_failure: bool = True,
    ) -> None:
        self.flow_id = flow_id
        self.story = story
        self.persona = persona
        self.optimal_steps = max(1, int(optimal_steps))
        self.expected_outcome = expected_outcome
        self.viewport = {"width": int(viewport.get("width", 1280)), "height": int(viewport.get("height", 800))}
        self.out_dir = Path(out_dir)
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.workspace_root = Path(workspace_root).resolve() if workspace_root else Path.cwd().resolve()
        self.record_video = record_video
        self.video_on_failure = video_on_failure

        self.completed = False
        self.outcome = ""
        self.steps = 0
        self.backtracks = 0
        self.dead_ends = 0
        self.dead_air_s = 0.0
        self.max_settle_ms = 0
        self.console_errors = 0
        self.network_errors = 0
        self.overflow_px = 0
        self.overlap_count = 0
        self.a11y_critical = 0
        self.friction_notes: list[str] = []
        self.frames: list[dict[str, Any]] = []
        self.repro_video: str | None = None

    def _rel(self, path: Path) -> str:
        try:
            return str(path.resolve().relative_to(self.workspace_root))
        except ValueError:
            return str(path)

    def context_options(self, *, storage_state: str | Path | None = None) -> dict[str, Any]:
        """Build Playwright `browser.new_context(...)` kwargs with optional auth state and video recording."""
        opts: dict[str, Any] = {"viewport": self.viewport}
        if storage_state is not None and Path(storage_state).is_file():
            opts["storage_state"] = str(storage_state)
        if self.record_video:
            vid_dir = self.out_dir / "_video_tmp"
            vid_dir.mkdir(parents=True, exist_ok=True)
            opts["record_video_dir"] = str(vid_dir)
            opts["record_video_size"] = self.viewport
        return opts

    def attach_listeners(self, page: Any) -> None:
        """Listen for uncaught page errors, console errors, and unexpected HTTP 4xx/5xx responses."""
        def _on_console(msg: Any) -> None:
            if getattr(msg, "type", "") == "error":
                self.console_errors += 1
                self.friction_notes.append(f"Console error: {str(getattr(msg, 'text', ''))[:160]}")

        def _on_pageerror(err: Any) -> None:
            self.console_errors += 1
            self.friction_notes.append(f"Uncaught error: {str(err)[:160]}")

        def _on_response(resp: Any) -> None:
            status = getattr(resp, "status", 200)
            if isinstance(status, int) and status >= 400:
                self.network_errors += 1
                self.friction_notes.append(f"HTTP {status}: {str(getattr(resp, 'url', ''))[:140]}")

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
        page.on("response", _on_response)

    def snap(
        self,
        page: Any,
        audit_target: Any,
        title: str,
        action: str,
        *,
        click: dict[str, float] | None = None,
        settle_ms: int | None = None,
        note: str | None = None,
        annotate: bool = False,
    ) -> dict[str, Any]:
        """Audit DOM, capture step PNG (with optional temporary @N interactive badges), and append frame."""
        dom = audit_dom(audit_target)
        self.overflow_px = max(self.overflow_px, dom["overflow_px"])
        self.overlap_count = max(self.overlap_count, dom["overlap_count"])
        self.a11y_critical = max(self.a11y_critical, dom["a11y_critical"])

        next_step = self.steps + 1
        img_path = self.out_dir / f"step_{next_step:02d}.png"
        refs: list[dict[str, Any]] = []
        if annotate:
            refs = annotate_interactive(audit_target)
        try:
            page.screenshot(path=str(img_path))
        finally:
            if annotate:
                clear_annotations(audit_target)
        self.steps = next_step

        if settle_ms is not None:
            self.max_settle_ms = max(self.max_settle_ms, int(settle_ms))
            if settle_ms > 2000:
                self.dead_air_s = round(self.dead_air_s + (settle_ms - 2000) / 1000.0, 2)

        frame: dict[str, Any] = {
            "step": self.steps,
            "title": title,
            "image": self._rel(img_path),
            "action": action,
        }
        if settle_ms is not None:
            frame["settle_ms"] = int(settle_ms)
        if click is not None:
            frame["click"] = {"x": round(float(click["x"]), 3), "y": round(float(click["y"]), 3)}
        if note:
            frame["note"] = note
        if refs:
            frame["refs"] = refs[:25]
        self.frames.append(frame)
        return frame

    def safe_click(
        self,
        page: Any,
        audit_target: Any,
        locator: Any,
        title: str,
        action: str,
        *,
        timeout_ms: int = 4000,
        settle_wait_ms: int = 250,
        annotate: bool = False,
    ) -> bool:
        """Click locator recording normalized coordinates; convert occluded/timed-out clicks into dead_ends."""
        click_pt: dict[str, float] | None = None
        try:
            box = locator.bounding_box(timeout=timeout_ms)
            if box:
                click_pt = {
                    "x": (box["x"] + box["width"] / 2.0) / max(1, self.viewport["width"]),
                    "y": (box["y"] + box["height"] / 2.0) / max(1, self.viewport["height"]),
                }
        except _PW_ERRORS:
            click_pt = None

        t0 = time.time()
        try:
            locator.click(timeout=timeout_ms)
            page.wait_for_timeout(settle_wait_ms)
            settle_ms = int((time.time() - t0) * 1000)
            self.snap(page, audit_target, title, action, click=click_pt, settle_ms=settle_ms, annotate=annotate)
            return True
        except _PW_ERRORS as exc:
            self.dead_ends += 1
            msg = str(exc).splitlines()[0][:180]
            self.friction_notes.append(f"Blocked click on {title!r}: {msg}")
            self.snap(
                page,
                audit_target,
                f"{title} (Blocked)",
                action,
                click=click_pt,
                settle_ms=int((time.time() - t0) * 1000),
                note=f"Click blocked: {msg}",
                annotate=annotate,
            )
            return False

    def finalize_video(self, page: Any, context: Any) -> str | None:
        """Close context and retain `.webm` repro video (or discard on clean pass if video_on_failure=True)."""
        video = getattr(page, "video", None) if self.record_video else None
        raw_path: Path | None = None
        if video is not None:
            try:
                raw_path = Path(video.path())
            except _PW_ERRORS:
                raw_path = None
        try:
            context.close()
        except _PW_ERRORS:
            logger.debug("Context already closed during video finalization")

        if raw_path is None or not raw_path.exists():
            return None

        has_issue = (
            not self.completed
            or (self.expected_outcome is not None and self.outcome != self.expected_outcome)
            or self.dead_ends > 0
            or self.backtracks > 0
            or self.console_errors > 0
            or self.network_errors > 0
            or self.overflow_px > 0
            or self.overlap_count > 0
            or self.a11y_critical > 0
        )
        final_path = self.out_dir / "repro.webm"
        if self.video_on_failure and not has_issue:
            try:
                raw_path.unlink(missing_ok=True)
                raw_path.parent.rmdir()
            except OSError:
                pass
            return None

        try:
            if final_path.exists():
                final_path.unlink()
            raw_path.replace(final_path)
            try:
                raw_path.parent.rmdir()
            except OSError:
                pass
            self.repro_video = self._rel(final_path)
            return self.repro_video
        except OSError:
            return None

    def to_trace(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "flow": self.flow_id,
            "story": self.story,
            "persona": self.persona,
            "completed": self.completed,
            "outcome": self.outcome,
            "expected_outcome": self.expected_outcome,
            "steps": self.steps,
            "optimal_steps": self.optimal_steps,
            "backtracks": self.backtracks,
            "dead_ends": self.dead_ends,
            "dead_air_s": self.dead_air_s,
            "max_settle_ms": self.max_settle_ms,
            "console_errors": self.console_errors,
            "network_errors": self.network_errors,
            "overflow_px": self.overflow_px,
            "overlap_count": self.overlap_count,
            "a11y_critical": self.a11y_critical,
            "viewport": self.viewport,
            "friction_notes": self.friction_notes,
            "frames": self.frames,
        }
        if self.repro_video:
            payload["repro_video"] = self.repro_video
        return payload

    def save_trace(self, filename: str = "trace.json") -> Path:
        path = self.out_dir / filename
        path.write_text(json.dumps(self.to_trace(), indent=2) + "\n", encoding="utf-8")
        return path

    def to_jsonl_row(self, *, visual_score: float | None = None) -> dict[str, Any]:
        row = self.to_trace()
        if visual_score is not None:
            row["visual_score"] = round(float(visual_score), 3)
        return row


def save_auth_state(url: str, out_path: str | Path, *, wait_text: str | None = None, timeout_s: int = 180) -> Path:
    """Open a headed Chromium window so a human can sign in once and persist Playwright storage_state."""
    from playwright.sync_api import sync_playwright

    target = Path(out_path).expanduser().resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = launch_chromium(pw, headless=False)
        ctx = browser.new_context(viewport={"width": 1280, "height": 860})
        page = ctx.new_page()
        page.goto(url, wait_until="domcontentloaded")
        if wait_text:
            print(f"Complete sign-in in the browser window (waiting up to {timeout_s}s for text {wait_text!r})...", file=sys.stderr)
            page.wait_for_selector(f"text={wait_text}", timeout=timeout_s * 1000)
        else:
            print("Complete sign-in in the browser window, then press Enter here to save auth state...", file=sys.stderr)
            input()
        ctx.storage_state(path=str(target))
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        browser.close()
    print(f"Saved auth state to {target} (mode 0600 — keep outside git / under .hill-climb/).", file=sys.stderr)
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="capture.py", description="Playwright capture & auth helper for Hill Climb flow-ux.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_auth = sub.add_parser("auth", help="Interactively sign in once and save Playwright storage_state JSON.")
    p_auth.add_argument("--url", required=True, help="Login or app URL to open in a visible browser window")
    p_auth.add_argument("--out", default=".hill-climb/auth-state.json", help="Output path for storage_state JSON")
    p_auth.add_argument("--wait-text", default=None, help="Optional text to wait for instead of pressing Enter")
    p_auth.add_argument("--timeout", type=int, default=180, help="Seconds to wait when --wait-text is set")

    args = parser.parse_args(argv)
    if args.cmd == "auth":
        save_auth_state(args.url, args.out, wait_text=args.wait_text, timeout_s=args.timeout)
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
