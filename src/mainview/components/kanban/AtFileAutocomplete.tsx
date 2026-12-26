import { isImeKey } from "@/lib/ime-key";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { iconForRef } from "@/lib/file-icons";
import { cn } from "@/lib/utils";
import { multiScopesOrNull, searchProjectFiles, searchProjectFileScopes, resolveNamedScopePath, type FileScope, type NamedFileScope } from "@/lib/use-project-files";
import { findActiveAtQuery, formatAtToken, MAX_PROJECT_FILES } from "../../../shared/at-refs.ts";
import { descendInto, filterFileEntries, fuzzyPathMatch, type FileEntry } from "../../../shared/at-file-filter.ts";

interface Props {
  /** File/directory entries to suggest, scoped to the surface's project +
   *  branch/worktree (see `useProjectFiles`). Empty list disables the
   *  popover regardless of the caret position. */
  entries: FileEntry[];
  /** True when the underlying listing hit the server's file-count cap — a
   *  muted footer row tells the user to keep typing to narrow instead of
   *  silently showing an incomplete set with no explanation, UNLESS
   *  `fileScope` is also given (see that prop's doc), in which case the
   *  remote-search footer takes over once a result lands. */
  truncated?: boolean;
  /** Current textarea value. */
  value: string;
  /** Setter for the textarea value. */
  onChange: (next: string) => void;
  /** The textarea this autocomplete is decorating. We attach key handlers here. */
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Which side of the textarea the popover floats on — see `SlashAutocomplete`. */
  placement?: "above" | "below";
  /** Only consulted when `truncated` is true (a monorepo past the 20k-file
   *  display cap): the scope to run a debounced server-side full-depth
   *  search (`searchProjectFiles`) against, so a file past the cap still
   *  autocompletes instead of silently never appearing. `null`/omitted keeps
   *  the truncated-mode behavior as before this feature — client-filtered
   *  rows over the capped `entries` only, with the "keep typing to narrow"
   *  footer. */
  fileScope?: FileScope | null;
  /** Every repository scope for a multi-repository listing (issue #291). When
   *  present (one or more) the truncated-mode search runs over those scopes instead
   *  of `fileScope`: a prefixed query (`backend/src/`) searches that
   *  repository with the prefix stripped, and an unprefixed query searches
   *  every repository, re-prefixing each row so the popover commits a token in
   *  the same `<name>/…` shape as the merged client listing. */
  fileScopes?: NamedFileScope[] | null;
  /** The base listing's failure message (`useProjectFiles().error`). When an
   *  `@` query is active and there are no entries to suggest, the popover
   *  renders this as a non-interactive notice instead of silently never
   *  opening — a failed listing (bad ref, server hiccup, non-git workdir)
   *  must be distinguishable from "no matches" / an empty repo. Only Escape
   *  is handled in that mode (dismiss); every other key — Enter included —
   *  passes through untouched so typing/sending never changes behavior. */
  error?: string | null;
}

type Slice = { start: number; end: number; query: string; quoted: boolean };

/** After inserting text at `slice`, land the caret at `caret` inside `next`
 *  the way the two peer gotchas require: `setSelectionRange` **before**
 *  `focus()` (a stale caret left inside a live `/token` from a prior render
 *  would pop the slash menu and swallow the next Enter — SlashAutocomplete
 *  syncs its own caret off the native `focus` event, so ours has to already
 *  be correct by the time that fires), and a manual `scrollTop` afterward
 *  since a textarea never auto-scrolls to a programmatically set caret. When
 *  the new caret lands at the very end of the text we know the scroll target
 *  is the bottom (`scrollHeight`); for a caret elsewhere (editing a token
 *  mid-message) we leave the current scroll position alone rather than
 *  guess.
 */
function landCaret(el: HTMLTextAreaElement, caret: number, next: string) {
  el.setSelectionRange(caret, caret);
  el.focus();
  if (caret >= next.length) el.scrollTop = el.scrollHeight;
}

/**
 * `@`-file reference picker, a sibling of `SlashAutocomplete` in shape and
 * behavior: caret tracked off native events, an edge-anchored popover, and a
 * native `keydown` listener that `preventDefault()`s every key it handles so
 * the parent's own `onKeyDown` (Enter-to-send, etc.) can bail on
 * `e.defaultPrevented`.
 *
 * Enter and a row click both *commit* the active row — replace the active
 * `@`-slice with `@path ` (or `@"path" `) and move the caret past the
 * trailing space. Tab is special only for a directory row: it *descends*,
 * rewriting the slice to `@dir/` (no trailing space) so the popover stays
 * open and the list narrows to that directory's contents — Tab on a file row
 * behaves exactly like Enter. This component only renders the picker; it
 * does not resolve `@`-tokens against a listing itself (see
 * `useProjectFiles`) and does not render the in-field highlight (see
 * `AtHighlightBackdrop`).
 *
 * **Truncated-scope fallback**: when `truncated` and `fileScope` are both
 * given and the active query is at least 2 chars (below that, the capped
 * local `entries` already serve it fine and a full-listing server rank isn't
 * worth the cost), an active slice also fires a debounced (150ms) server-side
 * search (`searchProjectFiles`) over the FULL listing, not just the capped
 * `entries` this component otherwise filters client-side. The remote result
 * is tagged with the exact `(scope, query)` it answers (`remoteResult`) so a
 * response that arrives after the user has moved on to a different query or
 * scope is never shown — `remoteRowsForCurrentQuery` re-validates the tag on
 * every render before trusting it. While a matching remote result exists it
 * REPLACES the displayed rows outright (`rows`); otherwise (no `fileScope`,
 * the query is too short, the search hasn't resolved yet for the current
 * query, or the request FAILED — `searchProjectFiles` resolves `null` for a
 * failure, which is never treated as an answer) the existing instant
 * client-filtered subset is shown, so the popover never goes blank — or
 * misreports a real search as "nothing found" — while a request is in flight
 * or unavailable.
 */
export function AtFileAutocomplete({ entries, truncated, value, onChange, textareaRef, placement = "below", fileScope, fileScopes, error }: Props) {
  const [caret, setCaret] = useState<number>(0);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  // Keep the caret state in sync without forcing the parent to manage it —
  // same approach as SlashAutocomplete.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const sync = () => setCaret(el.selectionStart ?? 0);
    // This picker mounts only once the prompt has a file scope, which can be
    // after the user already typed an `@token` (a slow boot, or a project
    // picked mid-draft). Read the caret now, or the popover would wait for the
    // next key. Only for a focused field: a blurred one shows no popover.
    if (el.ownerDocument.activeElement === el) sync();
    el.addEventListener("keyup", sync);
    el.addEventListener("click", sync);
    el.addEventListener("focus", sync);
    return () => {
      el.removeEventListener("keyup", sync);
      el.removeEventListener("click", sync);
      el.removeEventListener("focus", sync);
    };
  }, [textareaRef]);

  const slice = useMemo<Slice | null>(() => findActiveAtQuery(value, caret), [value, caret]);

  // Escape dismisses the popover WITHOUT moving the caret — identical
  // reasoning to SlashAutocomplete's `dismissedSlice`: forcing the caret to
  // fall out of the active slice is a no-op (and leaves the popover stuck
  // open) whenever the slice already sits at the end of the text.
  const [dismissedSlice, setDismissedSlice] = useState<Slice | null>(null);
  useEffect(() => {
    if (!dismissedSlice) return;
    if (!slice || slice.start !== dismissedSlice.start || slice.end !== dismissedSlice.end || slice.query !== dismissedSlice.query) {
      setDismissedSlice(null);
    }
  }, [slice, dismissedSlice]);

  const isDismissed = !!(dismissedSlice && slice
    && slice.start === dismissedSlice.start && slice.end === dismissedSlice.end && slice.query === dismissedSlice.query);

  const filtered = useMemo<FileEntry[]>(() => {
    if (!slice) return [];
    return filterFileEntries(entries, slice.query, 50);
  }, [entries, slice]);

  // --- Truncated-scope fallback: server-side search over the full listing --
  // Only consulted when the base listing is `truncated` AND a scope is
  // known — otherwise this whole block is inert (no timer, no fetch) and
  // `rows` below is just `filtered`, byte-identical to before this feature.
  // A multi-repository listing searches its named scopes instead (see
  // `searchProjectFileScopes`): one scope when the query carries a workspace
  // prefix, all of them otherwise, with every row re-prefixed so committing a
  // remote row still inserts a valid `<name>/…` token.
  const multiScopes = multiScopesOrNull(fileScopes);
  const scopeKey = multiScopes
    ? multiScopes.map((s) => `${s.name}\0${s.dir}\0${s.ref ?? ""}`).join("\0")
    : fileScope
      ? `${fileScope.dir}\0${fileScope.ref ?? ""}`
      : null;
  const [remoteResult, setRemoteResult] = useState<{ scopeKey: string; query: string; rows: FileEntry[] } | null>(null);
  useEffect(() => {
    // A query under 2 chars (a bare `@`, or one typed char) isn't worth a
    // full-listing server rank — it costs the same as any other q-mode
    // request but the capped local `entries` already serve a 0-1 char query
    // just fine (there's rarely a meaningful narrowing at that length
    // anyway). The verification effect in `PromptComposer` is unaffected: its
    // queries are always full token paths, never this short.
    if (!truncated || (!fileScope && !multiScopes) || !slice || !scopeKey || slice.query.length < 2) {
      setRemoteResult(null);
      return;
    }
    const query = slice.query;
    // Cheap closure captures so the async callback below never reads a
    // `fileScope`/`scopeKey` that could have changed identity by the time it
    // resolves — `cancelled` (below) is still the actual staleness guard;
    // these are just what gets tagged onto the eventual result.
    const scope = fileScope;
    const scopes = multiScopes;
    const answeredScopeKey = scopeKey;
    // A bare workspace prefix (`frontend/`) has no repo-local query to rank:
    // the client listing already holds everything under it, and
    // `searchProjectFileScopes` answers `[]` there — which the empty-answer
    // rule below would wrongly treat as authoritative and blank the popover.
    // Keep the client-filtered rows instead; the next typed character narrows
    // the query and re-enables remote search.
    if (scopes) {
      const named = resolveNamedScopePath(scopes, query);
      if (named && !named.path.replace(/\/+$/, "")) {
        setRemoteResult(null);
        return;
      }
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const search = scopes
        ? searchProjectFileScopes(scopes, query, 50)
        : searchProjectFiles(scope!, query, 50);
      search.then((rows) => {
        if (cancelled) return; // superseded by a newer slice/scope — drop it
        // `null` means the REQUEST failed (see searchProjectFiles's doc), not
        // that the server found nothing — never treat it as an answer. Leave
        // `remoteResult` as whatever it already was so the existing
        // client-filtered `filtered` rows keep showing instead of the
        // popover going blank or (worse) looking confidently empty.
        if (rows === null) return;
        // A genuinely empty (but non-null) answer legitimately REPLACES the
        // client-filtered rows: `filtered` is itself a subset of the same
        // full listing the server just ranked, so an empty full-listing
        // answer implies `filtered` would also be empty — trusting `[]` here
        // can't hide a match the client-side filter already had.
        setRemoteResult({ scopeKey: answeredScopeKey, query, rows });
      });
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
    // `fileScope` is read via closure; `scopeKey` (its dir+ref identity) is
    // the dependency that actually matters, same reasoning as the effects in
    // PromptComposer.tsx that stale-guard on a scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [truncated, scopeKey, slice?.query]);

  // Only trust `remoteResult` when it answers the CURRENTLY active (scope,
  // query) pair — a result from a query the user has since edited past, or a
  // now-superseded scope, must never leak into `rows` even for one render.
  const remoteRowsForCurrentQuery = remoteResult && slice && scopeKey
    && remoteResult.scopeKey === scopeKey && remoteResult.query === slice.query
    ? remoteResult.rows
    : null;

  // Remote rows (when they answer the current query) win outright; otherwise
  // fall back to the instant client-filtered subset — so the popover never
  // goes blank while a search is in flight or unavailable (no `fileScope`).
  const rows = remoteRowsForCurrentQuery ?? filtered;

  const open = slice !== null && !isDismissed && rows.length > 0;
  // Error-notice mode: an active query, nothing to suggest, and the base
  // listing failed — see the `error` prop's doc. `entries.length === 0`
  // (not `rows`) is the load-bearing half: a stale error string next to a
  // later-successful listing must never override real suggestions.
  const errorOpen = slice !== null && !isDismissed && !open && entries.length === 0 && !!error;
  const listboxId = useId();

  // ARIA combobox wiring (WAI-ARIA 1.2 pattern for an input with a popup
  // listbox), applied imperatively through the ref because this component
  // decorates a textarea it doesn't render. The `/` and `@` autocompletes
  // share one textarea and are never open at once (different trigger
  // guards), so each manages the dynamic trio (expanded/controls/
  // activedescendant) only while it owns the popup — the `aria-controls`
  // ownership check keeps a closing popover from clobbering the other's
  // state. `aria-autocomplete`/`aria-haspopup` are static and identical
  // from both, so setting them unconditionally is idempotent.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    // Claim the popup only once one is actually possible (entries to
    // suggest, or a failure notice to show). Set-once, never removed — a
    // removal here would re-create the shared-textarea ordering hazard the
    // no-cleanup note below describes, and "had data once" is close enough.
    if (entries.length > 0 || error) {
      el.setAttribute("aria-autocomplete", "list");
      el.setAttribute("aria-haspopup", "listbox");
    }
    const owns = () => el.getAttribute("aria-controls") === listboxId;
    // Error-notice mode is deliberately COLLAPSED for combobox purposes:
    // it renders a `role="status"` paragraph, not the listbox, so claiming
    // aria-expanded/aria-controls there would point at an id that doesn't
    // exist. The status role announces the notice on its own.
    if (open) {
      el.setAttribute("aria-expanded", "true");
      el.setAttribute("aria-controls", listboxId);
      el.setAttribute("aria-activedescendant", `${listboxId}-opt-${active}`);
    } else if (owns()) {
      el.setAttribute("aria-expanded", "false");
      el.removeAttribute("aria-controls");
      el.removeAttribute("aria-activedescendant");
    }
    // Deliberately NO cleanup removal: React runs cleanup before the next
    // body, so removing here would strip the attributes right before the
    // closed-state branch checks `owns()` — leaving `aria-expanded` absent
    // instead of "false". The body's ownership gate is what prevents the two
    // popovers from clobbering each other; the one cost is a dangling
    // `aria-expanded="true"` if this popover unmounts while open (a scope
    // flipping to null mid-query — rare, and the textarea usually unmounts
    // with it).
  }, [open, active, listboxId, textareaRef, entries.length, error]);

  // Reset highlight when the displayed list changes. Keyed on the `rows`
  // ARRAY ITSELF, not `rows.length` — remote rows replacing client-filtered
  // rows of the same length (a common case: both are capped at 50) would
  // otherwise leave a stale `active` index pointing at a different file than
  // the one under the highlight, and Enter would commit the wrong row. Both
  // candidate arrays (`filtered`, `remoteResult.rows`) are identity-stable
  // between renders — they only change identity when their own inputs
  // actually change — so this doesn't reset on every render, only on a real
  // swap.
  useEffect(() => { setActive(0); }, [slice?.query, rows]);

  // Keep the highlighted row scrolled into view.
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const commit = (entry: FileEntry) => {
    if (!slice) return;
    const before = value.slice(0, slice.start);
    const after = value.slice(slice.end);
    const token = formatAtToken(entry.path) + " ";
    const next = before + token + after;
    onChange(next);
    const newCaret = before.length + token.length;
    // With the text, not a frame later: an Enter in between would pick again instead of sending.
    setCaret(newCaret);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      landCaret(el, newCaret, next);
      setCaret(newCaret);
    });
  };

  const descend = (entry: FileEntry) => {
    if (!slice) return;
    const before = value.slice(0, slice.start);
    const after = value.slice(slice.end);
    const descended = descendInto(entry.path);
    // Invariant: a bare `@`-slice can never contain whitespace —
    // `findActiveAtQuery`'s bare branch rejects any query matching
    // `WHITESPACE_RE`, and `findAtTokens`' bare form stops at the first
    // whitespace char. So when the descended path itself has a space (or the
    // slice we're rewriting was already quoted), we must emit the QUOTED
    // in-progress form — an opening quote with NO closing quote — so the
    // rewritten text still round-trips through `findActiveAtQuery`'s quoted
    // branch (which tolerates any char but `"`/newline) and the popover
    // keeps narrowing into the directory instead of the slice going dead
    // mid-path. The commit path (Enter/click) is unaffected: `commit` calls
    // `formatAtToken(entry.path) + " "`, which replaces this whole slice —
    // including any opening quote left dangling here — with a freshly built,
    // properly closed token.
    const token = (slice.quoted || /\s/.test(descended)) ? `@"${descended}` : `@${descended}`;
    const next = before + token + after;
    onChange(next);
    const newCaret = before.length + token.length;
    // With the text, not a frame later: an Enter in between would pick again instead of sending.
    setCaret(newCaret);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      landCaret(el, newCaret, next);
      setCaret(newCaret);
    });
  };

  // Hook key handling into the textarea via a one-time effect — same pattern
  // as SlashAutocomplete.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      // Error-notice mode handles ONLY Escape (dismiss) — everything else,
      // Enter-to-send included, must behave as if no popover were up.
      if (errorOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          if (slice) setDismissedSlice(slice);
        }
        return;
      }
      if (!open || rows.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((i) => (i + 1) % rows.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((i) => (i - 1 + rows.length) % rows.length);
      } else if (e.key === "Enter" && !isImeKey(e)) {
        e.preventDefault();
        const entry = rows[active];
        if (entry) commit(entry);
      } else if (e.key === "Tab") {
        e.preventDefault();
        const entry = rows[active];
        if (!entry) return;
        if (entry.isDirectory) descend(entry);
        else commit(entry);
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (slice) setDismissedSlice(slice);
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
    // `commit`/`descend` close over the current value/slice; rebinding on
    // those changes keeps the closure fresh without holding a stale snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, errorOpen, rows, active, value, slice?.start, slice?.end]);

  if (!open && !errorOpen) return null;

  return (
    <div
      data-popover-open=""
      // Same "escape only" contract as SlashAutocomplete — this popover
      // doesn't want to swallow document-level shortcuts like RunPanel's
      // Cmd/Ctrl+F.
      data-popover-keys="escape-only"
      data-testid="at-file-autocomplete"
      className={cn(
        "absolute left-0 right-0 z-20 max-h-56 overflow-y-auto rounded-md border border-border/60 bg-card text-card-foreground shadow-lg",
        placement === "above" ? "bottom-full mb-1" : "top-full mt-1",
      )}
    >
      {errorOpen && (
        <p role="status" data-testid="at-file-error" className="px-3 py-2 text-[11px] text-warning">
          Couldn't list this folder's files — @ suggestions unavailable
          {error ? <span className="block truncate text-[10px] text-muted-foreground">{error}</span> : null}
        </p>
      )}
      {open && (
      <ul ref={listRef} role="listbox" id={listboxId} aria-label="Project file suggestions" className="py-1">
        {rows.map((entry, i) => {
          const Icon = iconForRef(entry);
          const match = slice ? fuzzyPathMatch(slice.query, entry.path) : null;
          return (
            <li role="presentation" key={entry.path} data-testid="at-file-autocomplete-row" data-idx={i} data-path={entry.path}>
              <button
                type="button"
                role="option"
                id={`${listboxId}-opt-${i}`}
                aria-selected={i === active}
                tabIndex={-1}
                // `onMouseDown` instead of `onClick` so the textarea doesn't
                // lose focus before the insertion runs.
                onMouseDown={(e) => { e.preventDefault(); commit(entry); }}
                onMouseEnter={() => setActive(i)}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px]",
                  i === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/40",
                )}
              >
                <Icon className="size-3 shrink-0 opacity-70" />
                <span className="min-w-0 flex-1 truncate font-mono">
                  {renderMatchedPath(entry.path, match?.indices)}
                </span>
              </button>
            </li>
          );
        })}
        {truncated && (
          remoteRowsForCurrentQuery !== null ? (
            <li className="px-3 py-1.5 text-[10px] text-muted-foreground/70">
              {/* Deliberately not "over the full listing" — q-mode's own
                  250k-file scan cap (`MAX_SCANNED_FILES` in
                  project-files.ts) means an even-larger repo's search may
                  itself be partial. That `truncated` flag on the q-mode
                  response isn't plumbed up here; this copy is worded to stay
                  true whether or not it was hit, rather than overclaiming
                  coverage. */}
              Large repo — matches searched server-side
            </li>
          ) : (
            <li className="px-3 py-1.5 text-[10px] text-muted-foreground">
              Showing the first {MAX_PROJECT_FILES.toLocaleString()} files — keep typing to narrow
            </li>
          )
        )}
      </ul>
      )}
    </div>
  );
}

/** Renders `path` with the characters at `indices` (from `fuzzyPathMatch`)
 *  emphasized — groups consecutive matched/unmatched runs so the DOM stays
 *  small instead of one `<span>` per character. `undefined`/empty indices
 *  (a blank query, or no match) renders the plain string. */
function renderMatchedPath(path: string, indices: number[] | undefined) {
  if (!indices || indices.length === 0) return path;
  const matchSet = new Set(indices);
  const nodes: React.ReactNode[] = [];
  let i = 0;
  while (i < path.length) {
    const isMatch = matchSet.has(i);
    let j = i + 1;
    while (j < path.length && matchSet.has(j) === isMatch) j++;
    const chunk = path.slice(i, j);
    nodes.push(isMatch ? <span key={i} className="font-semibold text-foreground">{chunk}</span> : chunk);
    i = j;
  }
  return nodes;
}
