import { useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";

export interface CommandItem {
  id: string;
  group: "Navigate" | "Actions" | "Climbs" | "Outcomes";
  label: string;
  detail?: string;
  shortcut?: string;
  keywords?: string;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  items: CommandItem[];
}

function fuzzyScore(item: CommandItem, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const hay = `${item.label} ${item.detail ?? ""} ${item.group} ${item.keywords ?? ""}`.toLowerCase();
  if (item.label.toLowerCase().startsWith(q)) return 100;
  if (hay.includes(q)) return 60;
  // Subsequence match
  let qi = 0;
  for (let i = 0; i < hay.length && qi < q.length; i += 1) {
    if (hay[i] === q[qi]) qi += 1;
  }
  return qi === q.length ? 20 : 0;
}

/**
 * Keyboard-first Cmd+K / Ctrl+K command palette.
 * Deliberately renders with 0ms open/close animation so frequent keyboard invocations feel instant.
 */
export function CommandPalette(props: CommandPaletteProps): JSX.Element | null {
  const { open, onClose, items } = props;
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [open]);

  const filtered = useMemo(() => {
    const scored = items
      .map((item) => ({ item, score: fuzzyScore(item, query) }))
      .filter((x) => x.score > 0);
    if (query.trim()) {
      scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
    }
    return scored.slice(0, 30).map((x) => x.item);
  }, [items, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  const safeIdx = filtered.length > 0 ? Math.min(activeIdx, filtered.length - 1) : -1;
  const activeItem = safeIdx >= 0 ? filtered[safeIdx] : undefined;

  const runSelected = (item?: CommandItem) => {
    if (!item) return;
    onClose();
    item.onSelect();
  };

  return (
    <div
      className="hc-cmdk-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="hc-cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            if (filtered.length > 0) setActiveIdx((i) => (i + 1) % filtered.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (filtered.length > 0) setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
          } else if (e.key === "Enter" && activeItem) {
            e.preventDefault();
            runSelected(activeItem);
          }
        }}
      >
        <div className="hc-cmdk-head">
          <input
            ref={inputRef}
            type="search"
            className="hc-cmdk-input"
            placeholder="Jump to a climb, outcome, view, or action…"
            aria-label="Search commands"
            aria-controls="hc-cmdk-list"
            aria-activedescendant={activeItem ? `hc-cmdk-opt-${activeItem.id}` : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd className="hc-kbd">Esc</kbd>
        </div>

        <ul id="hc-cmdk-list" className="hc-cmdk-list" role="listbox" aria-label="Matching commands">
          {filtered.length === 0 ? (
            <li className="hc-cmdk-empty">No matching commands for “{query}”.</li>
          ) : (
            filtered.map((item, idx) => {
              const isSelected = idx === safeIdx;
              return (
                <li
                  key={item.id}
                  id={`hc-cmdk-opt-${item.id}`}
                  role="option"
                  aria-selected={isSelected}
                  className={`hc-cmdk-item${isSelected ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => runSelected(item)}
                >
                  <span className="hc-cmdk-group">{item.group}</span>
                  <span className="hc-cmdk-main">
                    <strong>{item.label}</strong>
                    {item.detail ? <small>{item.detail}</small> : null}
                  </span>
                  {item.shortcut ? <kbd className="hc-kbd">{item.shortcut}</kbd> : null}
                </li>
              );
            })
          )}
        </ul>

        <footer className="hc-cmdk-foot">
          <span>
            <kbd className="hc-kbd">↑</kbd> <kbd className="hc-kbd">↓</kbd> navigate
          </span>
          <span>
            <kbd className="hc-kbd">↵</kbd> run
          </span>
          <span>
            <kbd className="hc-kbd">⌘K</kbd> toggle
          </span>
        </footer>
      </div>
    </div>
  );
}
