import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { Plus, Smartphone, X, TerminalSquare } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { openLink, showLinkMenu } from "@/lib/open-link";
import { cn } from "@/lib/utils";
import { Button } from "../ui/button.tsx";
import { useFontSize } from "../font-size-provider.tsx";
import { useTheme } from "../theme-provider.tsx";
import { TERMINAL_FONT_FAMILY, terminalFontSize } from "@/lib/font-size";
import { macEditSequence } from "./terminal-keys.ts";
import type { TerminalTab } from "../../../shared/types.ts";
import type { ITheme } from "@xterm/xterm";

/**
 * xterm renders to its own canvas and can't read CSS custom properties, so it
 * needs a real parallel palette per resolved theme rather than tokens.
 *
 * Dark tuned to the app's dark zinc palette (`.dark` block in index.css):
 * background matches `--background` (240 10% 3.9% = #09090b, zinc-950),
 * foreground approximates zinc-200.
 */
const XTERM_THEME_DARK: ITheme = {
  background: "#09090b", // zinc-950, matches --background
  foreground: "#e4e4e7", // zinc-200
  cursor: "#e4e4e7",
  // xterm's DOM renderer paints the cursor cell as `background: cursor;
  // color: cursorAccent`, and defaults cursorAccent to black when unset.
  // Setting it explicitly (rather than relying on the default happening to
  // match) keeps the glyph under the block cursor legible: #09090b is this
  // theme's own background, so it's the same relationship as normal text
  // (foreground-on-background) just inverted for the cursor cell — ~15.7:1
  // against `cursor` (#e4e4e7).
  cursorAccent: "#09090b",
  selectionBackground: "#3f3f46",
};

/**
 * Light palette derived from index.css's `:root` block: `--background`
 * (0 0% 100%) is white, `--foreground` (240 10% 3.9%) converts to #09090b —
 * the same near-black used as the *dark* theme's background, which is the
 * expected mirror-image relationship between the two palettes. Cursor
 * matches foreground (same pattern as the dark theme). selectionBackground
 * isn't a CSS token (xterm has no equivalent to read), so it's set to
 * Tailwind's zinc-300 (#d4d4d8) — enough contrast to be obvious against
 * white without obscuring the selected text (foreground stays #09090b).
 *
 * `white`/`brightWhite` are the only default ANSI colors overridden: xterm's
 * built-in Tango-ish palette uses #d3d7cf/#eeeeec for those two, which are
 * both light grays with <1.5:1 contrast against a white background —
 * genuinely unreadable, not just dim. The other 14 default ANSI colors were
 * checked against #ffffff and, while some (yellow, green, cyan) are dimmer
 * than ideal (~2.5-3.5:1), they remain legible, so they're left as xterm
 * defaults rather than replaced with a hand-built 16-color palette.
 */
const XTERM_THEME_LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#09090b",
  cursor: "#09090b",
  // Without this, xterm defaults cursorAccent (the glyph color painted under
  // the block cursor) to black — indistinguishable from this theme's
  // near-black `cursor` (#09090b), so the character under a blinking cursor
  // measured ~1.05:1 and was effectively invisible. #ffffff is this theme's
  // own background, mirroring the dark theme's choice below; contrast
  // against `cursor` is ~19.9:1.
  cursorAccent: "#ffffff",
  selectionBackground: "#d4d4d8",
  white: "#52525b", // zinc-600 — default #d3d7cf is ~1.5:1 on white, unreadable
  brightWhite: "#18181b", // zinc-900 — default #eeeeec is ~1.1:1 on white, unreadable
};

/**
 * One xterm.js instance bound to a backend PTY over a WebSocket. The PTY is the
 * source of truth and lives on the bun side even when this component unmounts;
 * on (re)mount the server replays its ring buffer so scrollback is restored.
 *
 * All open panes stay mounted (positioned absolutely so each always has the
 * container's real size — `display:none` would zero the size and break fit()).
 * Only the active one is visible; the rest keep streaming in the background.
 *
 * A PTY has one size. While a phone shows this terminal the phone's counts: the
 * pane draws in it, says whose phone it is, and can take the terminal back
 * (docs/architecture/phone-terminal.md).
 */
function TerminalPane({
  terminalId,
  visible,
  onExit,
}: {
  terminalId: string;
  visible: boolean;
  /** Called when the backend reports the shell exited, so the tab can be
   *  removed (the PTY is gone server-side — reconnecting would be pointless). */
  onExit: (id: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  // What the effects below and the notice do with the mount effect's terminal
  // and WebSocket. `fit` does nothing while a phone's size counts.
  const fitRef = useRef<{ fit: () => void; sendSize: () => void; take: () => void } | null>(null);
  const termRef = useRef<Terminal | null>(null);
  /** The name of the phone that shows this terminal. */
  const [phone, setPhone] = useState<string | null>(null);
  // Flips once the PTY has sent its first output frame — exposed as
  // `data-ready` on the pane so e2e can wait for a live shell rather than for
  // xterm's canvas, which renders before the socket has delivered anything.
  const [ready, setReady] = useState(false);
  const { resolved } = useTheme();
  const { percent: fontSizePercent } = useFontSize();
  // Read via a ref inside the mount effect below so the effect's own
  // dependency array doesn't need `resolved` — recreating the terminal (and
  // its WebSocket) on every theme flip would drop the connection. The
  // separate effect further down re-applies the theme in place instead.
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  // Same pattern for font size — the mount effect must not depend on
  // `fontSizePercent`, or every Cmd+=/− would tear down and reconnect the
  // WebSocket. The reactivity effect below re-applies it to the live
  // instance instead.
  const fontSizePercentRef = useRef(fontSizePercent);
  fontSizePercentRef.current = fontSizePercent;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // The link under the pointer, which only xterm knows.
    let pointed: string | null = null;
    const pointing = { hover: (_: MouseEvent, url: string) => void (pointed = url), leave: () => void (pointed = null) };
    const onMenu = (e: MouseEvent) => {
      // Selected text keeps the system's menu, with Copy. What the right-click selects by itself comes after this.
      if (!pointed || !pointed.includes(term.getSelection().trim())) return;
      e.preventDefault();
      e.stopPropagation();
      showLinkMenu({ url: pointed, x: e.clientX, y: e.clientY });
    };
    host.addEventListener("contextmenu", onMenu, true);
    // xterm follows a link with every button.
    const follow = (e: MouseEvent, url: string) => {
      if (e.button === 0) openLink(url, e);
    };

    const term = new Terminal({
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: terminalFontSize(fontSizePercentRef.current),
      cursorBlink: visible,
      theme: resolvedRef.current === "light" ? XTERM_THEME_LIGHT : XTERM_THEME_DARK,
      scrollback: 5000,
      // Treat the macOS Option key as Meta so Alt-prefixed bindings work
      // (Opt+B/Opt+F word nav, Opt+D kill-word, Opt+. last-arg, etc.). Without
      // this, the webview emits the OS-composed glyph (Opt+B → "∫") instead of
      // the ESC-prefixed sequence readline/zsh expect, so those commands no-op.
      // This is the same behavior as iTerm2/Terminal.app "Use Option as Meta".
      // On Windows/Linux xterm already maps Alt→Meta, so this is a no-op there.
      macOptionIsMeta: true,
      // The links a program marks as such. The ones that are only written out are the addon's.
      linkHandler: { activate: follow, ...pointing },
    });
    term.loadAddon(new WebLinksAddon(follow, pointing));
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    let onPhone = false;
    const fitHere = () => {
      if (!onPhone) fit.fit();
    };
    try { fitHere(); } catch { /* host may be 0-size on first paint */ }

    const enc = new TextEncoder();
    let ws: WebSocket | null = null;
    // `disposed` guards against reconnecting after unmount OR after a real
    // server-side exit (both terminal); `attempts` bounds the retry loop.
    let disposed = false;
    let attempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const tell = (message: object) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    // The size of this pane, which the core keeps for when a phone is done.
    const sendResize = () => {
      const size = onPhone ? fit.proposeDimensions() : term;
      if (size) tell({ t: "resize", cols: size.cols, rows: size.rows });
    };
    const showPhone = (name: string | null) => {
      onPhone = name !== null;
      setPhone(name);
    };
    fitRef.current = { fit: fitHere, sendSize: sendResize, take: () => tell({ t: "take" }) };

    // Each connect (first and every reconnect) mints its own single-use
    // ticket; a failed mint counts as a failed attempt so the bounded loop
    // below still terminates. `disposed` is re-checked after the await so an
    // unmount while the ticket POST is in flight never opens a socket.
    const retryOrGiveUp = () => {
      if (disposed) return;
      if (attempts < 3) {
        attempts++;
        term.write("\r\n\x1b[2m[disconnected — reconnecting…]\x1b[22m\r\n");
        reconnectTimer = setTimeout(() => { void connect(); }, 1000);
      } else {
        term.write("\r\n\x1b[2m[disconnected]\x1b[22m\r\n");
      }
    };

    const connect = async () => {
      let url: string;
      try {
        url = await api.terminalSocketUrl(terminalId);
      } catch {
        retryOrGiveUp();
        return;
      }
      if (disposed) return;
      const sock = new WebSocket(url);
      sock.binaryType = "arraybuffer";
      ws = sock;
      sock.onopen = () => {
        attempts = 0;
        // The core says it again when a phone still has it.
        if (onPhone) {
          showPhone(null);
          try { fitHere(); } catch { /* not visible yet */ }
        }
        sendResize();
      };
      sock.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data) as { t: "exit" } | { t: "size"; cols: number; rows: number; phone: string | null };
            if (msg.t === "exit") {
              disposed = true; // server-side exit — don't reconnect
              onExit(terminalId);
            } else if (msg.t === "size") {
              showPhone(msg.phone);
              if (onPhone) term.resize(msg.cols, msg.rows);
              else {
                fitHere();
                sendResize();
              }
            }
          } catch { /* ignore */ }
          return;
        }
        term.write(new Uint8Array(ev.data));
        setReady(true);
      };
      sock.onclose = () => {
        // Unexpected drop while the PTY may still be alive (e.g. dev-server
        // restart). The server replays its ring buffer on reattach, so a
        // bounded reconnect restores the session instead of freezing silently.
        // SGR 2 (faint) rather than a fixed ANSI color code (was 90,
        // bright-black): faint dims the terminal's own theme-tuned
        // foreground instead of a hardcoded gray, so it stays legible
        // without needing a light/dark-specific escape sequence.
        retryOrGiveUp();
      };
    };
    void connect();

    const dataSub = term.onData((d) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(enc.encode(d));
    });

    // macOS word/line editing shortcuts (⌥/⌘ + arrows/backspace/delete),
    // matching VS Code's terminal. See macEditSequence for the mapping + why
    // xterm's defaults don't work here.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const seq = macEditSequence(e);
      if (!seq) return true;
      e.preventDefault(); // keep the webview from also acting on the combo
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(enc.encode(seq));
      return false; // handled — don't let xterm emit its own variant
    });

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        try { fitHere(); } catch { /* not visible yet */ }
        sendResize();
      }, 80);
    });
    ro.observe(host);

    return () => {
      host.removeEventListener("contextmenu", onMenu, true);
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (resizeTimer) clearTimeout(resizeTimer);
      dataSub.dispose();
      ro.disconnect();
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        ws.close();
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [terminalId, onExit]);

  // Re-apply the xterm theme in place when the resolved theme changes, so an
  // already-open terminal repaints without remounting (which would tear down
  // and reconnect its WebSocket). xterm exposes `options.theme` as settable
  // on a live instance for exactly this.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = resolved === "light" ? XTERM_THEME_LIGHT : XTERM_THEME_DARK;
  }, [resolved]);

  // Re-apply the xterm font size in place when the whole-app font-size
  // preference changes (Cmd+=/−/0 — see FontSizeProvider), so an already-open
  // terminal rescales without remounting (which would drop its WebSocket).
  // Changing glyph cell size changes cols/rows, so a refit + PTY resize
  // notification must follow — same sequence the ResizeObserver callback in
  // the mount effect above uses for a host-size change. The fit + resize are
  // deferred one frame via rAF: `term.options.fontSize` writes synchronously,
  // but FontSizeProvider's own effect (a sibling, mounted higher up the
  // tree) hasn't necessarily written the new `documentElement.style.fontSize`
  // yet when *this* effect runs — React flushes child effects before parent
  // effects, but siblings run in tree order, and this component doesn't
  // control which mounts first. Fitting synchronously here could measure the
  // host box before the root rem size (and therefore the host's pixel size)
  // has actually changed, shipping stale cols/rows to the PTY. One rAF is
  // enough since the root font-size write happens in a plain effect, which
  // (like this one) resolves before the next paint.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = terminalFontSize(fontSizePercent);
    const id = requestAnimationFrame(() => {
      try { fitRef.current?.fit(); } catch { /* not visible yet */ }
      fitRef.current?.sendSize();
    });
    return () => cancelAnimationFrame(id);
  }, [fontSizePercent]);

  // Toggle cursor blink with visibility (so hidden tabs don't run continuous
  // blink timers/repaints) and refit + focus when becoming active.
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.cursorBlink = visible;
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      try { fitRef.current?.fit(); } catch { /* ignore */ }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  return (
    <div
      data-testid="terminal-pane"
      data-terminal-id={terminalId}
      data-ready={ready ? "true" : "false"}
      className={cn(
        "absolute inset-0 flex flex-col",
        visible ? "z-10 opacity-100" : "-z-10 opacity-0 pointer-events-none",
      )}
    >
      {phone !== null && (
        <div role="status" data-testid="terminal-on-phone" className="flex shrink-0 items-center gap-2 border-b border-info/30 bg-info/10 px-2 py-1 text-xs">
          <Smartphone className="size-3.5 shrink-0 text-info" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{phone}</span> is using this terminal, in the size of its screen.
          </span>
          <Button size="sm" variant="outline" className="h-6 shrink-0 px-2 text-xs" onClick={() => fitRef.current?.take()}>
            Take it back
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-1">
        <div ref={hostRef} className="size-full" />
      </div>
    </div>
  );
}

const ARCHIVED_HINT = "Unarchive this task to open a terminal";

/**
 * Terminal tab strip + the active terminal, for the task details sidebar.
 * Tabs are backed by per-task PTYs on the bun side (`src/bun/terminals.ts`).
 * An archived task can't open one (archive closes its terminals and tears
 * its worktree down; `createTerminal` refuses it), so `archived` disables
 * the open affordances instead of letting them fail with a toast.
 */
export function TerminalView({
  taskId,
  archived = false,
  repositories,
  activeRepo = null,
}: {
  taskId: string;
  archived?: boolean;
  /** Workspace names for a multi-repository task (issue #291) — the header
   *  then offers a cwd selector instead of always using the task workspace
   *  root. Passed only for a multi task (`isMultiRepoTask`), so its presence
   *  decides: a multi task left with one repository keeps the selector. */
  repositories?: string[];
  /** The run panel's selected repository tab, or `null` for the workspace
   *  root. A new terminal opens in this cwd; the local selector below can
   *  override it until the tab changes again. */
  activeRepo?: string | null;
}) {
  const multiRepo = repositories !== undefined;
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  // `null` = the task workspace root, where the agent runs and every
  // repository is visible — the documented default (T5/T11). Selecting a
  // repository only changes where a NEW shell starts; existing tabs keep
  // their own cwd.
  const [rawRepo, setRepo] = useState<string | null>(activeRepo);
  // A repository removed from the task (issue #291) falls back to the
  // workspace root instead of opening a shell in a checkout that is gone.
  const repo = rawRepo && repositories?.includes(rawRepo) ? rawRepo : null;
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Follow the run panel's repository tab (issue #291): picking a repository
  // there also points new terminals at that worktree; switching back (or to
  // another task) resets to the workspace root.
  useEffect(() => { setRepo(activeRepo); }, [activeRepo]);

  const refresh = useCallback(async () => {
    try {
      const list = await api.listTerminals(taskId);
      setTabs(list);
      setActiveId((cur) => {
        if (cur && list.some((t) => t.id === cur)) return cur;
        return list.length ? list[list.length - 1]!.id : null;
      });
    } catch { /* transient — the 2s task poll keeps the badge honest */ }
  }, [taskId]);

  useEffect(() => { void refresh(); }, [refresh]);

  // Drop a tab locally (its pane unmounts → WebSocket closes). Stable identity
  // so it can be a TerminalPane effect dep without re-running on every render.
  const removeTab = useCallback((id: string) => {
    setTabs((cur) => cur.filter((t) => t.id !== id));
    setActiveId((cur) => (cur === id ? null : cur));
  }, []);

  const openTerminal = useCallback(async () => {
    setBusy(true);
    try {
      const tab = await api.createTerminal(taskId, repo);
      setTabs((cur) => [...cur, tab]);
      setActiveId(tab.id);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not open terminal");
    } finally {
      setBusy(false);
    }
  }, [taskId, repo]);

  const closeTab = useCallback(async (id: string) => {
    // Optimistic: drop locally first so the pane unmounts before the round-trip.
    removeTab(id);
    try { await api.closeTerminal(id); } catch { /* best-effort */ }
  }, [removeTab]);

  // Keep an active selection as tabs change.
  useEffect(() => {
    if (!activeId && tabs.length) setActiveId(tabs[tabs.length - 1]!.id);
  }, [tabs, activeId]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-border/60 px-1 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((t) => (
            <div
              key={t.id}
              data-testid="terminal-tab"
              className={cn(
                "group flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px]",
                t.id === activeId
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-accent/40",
              )}
            >
              <button type="button" className="flex items-center gap-1" onClick={() => setActiveId(t.id)}>
                <TerminalSquare className="size-3" />
                {t.title}
                {t.repoName && <span className="font-mono text-[10px] opacity-70">{t.repoName}</span>}
              </button>
              <button
                type="button"
                className="rounded p-0.5 opacity-60 hover:bg-destructive/20 hover:opacity-100"
                title="Close terminal"
                onClick={() => void closeTab(t.id)}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
        {multiRepo && (
          <select
            data-testid="terminal-repo-select"
            aria-label="Working directory for new terminals"
            title="Where the next terminal starts"
            value={repo ?? ""}
            onChange={(e) => setRepo(e.target.value || null)}
            className="h-6 max-w-[9rem] shrink-0 appearance-none rounded border border-border/60 bg-transparent px-1 text-[11px] text-muted-foreground hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="">Workspace</option>
            {repositories!.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent/40 disabled:opacity-50"
          title={archived ? ARCHIVED_HINT : "New terminal"}
          data-testid="terminal-open"
          disabled={busy || archived}
          onClick={() => void openTerminal()}
        >
          <Plus className="size-4" />
        </button>
      </div>

      <div className="relative min-h-0 flex-1 bg-background">
        {tabs.length === 0 ? (
          <button
            type="button"
            className="flex h-full w-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
            data-testid="terminal-open"
            disabled={busy || archived}
            onClick={() => void openTerminal()}
          >
            <TerminalSquare className="size-6" />
            <span>{archived ? ARCHIVED_HINT : "Open a terminal in this task's worktree"}</span>
          </button>
        ) : (
          tabs.map((t) => (
            <TerminalPane
              key={t.id}
              terminalId={t.id}
              visible={t.id === activeId}
              onExit={removeTab}
            />
          ))
        )}
      </div>
    </div>
  );
}
