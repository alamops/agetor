// Static guard for the voice-dictation mic (docs/plans/agetor-whisper.md §4 TT5, §7.5, §10.3).
//
// A mic is one `dictate` prop on a shared primitive (`Textarea`, `Input`, `SearchInput`), so "which
// fields dictate" is a property of the source text. This file pins it:
//
//   1. the exact `dictate=` count per source file and kind (EXPECTED_DICTATE_SITES), so adding or
//      removing a mic anywhere fails here until the table and §7.5 are updated together;
//   2. no mic on a secret, number or date field, an identifier input that is not a search box, the
//      environment-variables box, the bundle JSON box, the OAuth code input, a picker filter or the
//      Dictation words box;
//   3. the reverse check: every text `Textarea` / `Input` / `SearchInput` / `PromptComposer` has a
//      mic or is on a named exclusion list with a reason;
//   4. the layout rule: a dictated element's own `className` holds no outer-layout utility (those go
//      on `wrapperClassName`: a dictated field sits in its own `relative` wrapper `div`);
//   5. every non-literal `dictate` expression is allowlisted by file and exact text;
//   6. `dictate` is never `undefined`-able: toggling it between `undefined` and a value swaps the bare
//      element for the wrapper and remounts the field.
//
// The checks are pure functions of a `{ relative path -> source }` map (`analyze`), so the
// "can it fail" tests at the bottom feed them broken in-memory copies of real sources.
// Files are read with `readFileSync`: a literal zero-width space in some .tsx files makes BSD
// `grep` treat them as binary.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "components");

// ---------------------------------------------------------------------------------------------
// The pins. Update these (and docs/plans/agetor-whisper.md §7.5) when a mic is added or removed.
// ---------------------------------------------------------------------------------------------

/** Site categories: a string literal kind, an object literal with a literal `kind:`, or an
 *  allowlisted non-literal expression (`conditional` has a `? null :` arm, `forwarded` is an
 *  identifier whose declaration is checked). */
type SiteCategory =
  | "prose"
  | "title"
  | "search"
  | "object:prose"
  | "object:title"
  | "object:search"
  | "conditional"
  | "forwarded";
type SiteCounts = Partial<Record<SiteCategory, number>>;

/** `dictate=` props per file (relative to src/mainview/components) and category. A file not listed
 *  has none. */
const EXPECTED_DICTATE_SITES: Record<string, SiteCounts> = {
  "kanban/AgentProfileFormDialog.tsx": { prose: 1 },
  "kanban/CreatePrsDialog.tsx": { title: 1 },
  "kanban/DiffDialog.tsx": { "object:prose": 1 },
  "kanban/GitHubDialog.tsx": { search: 1, title: 12, prose: 12, conditional: 1 },
  "kanban/KanbanFilters.tsx": { search: 1 },
  "kanban/NewTaskForm.tsx": { forwarded: 1 },
  "kanban/PlanDialog.tsx": { "object:prose": 1 },
  "kanban/PromptComposer.tsx": { forwarded: 1 },
  "kanban/RunPanel.tsx": { search: 1, "object:prose": 3, conditional: 1 },
  "kanban/SelectProjectsDialog.tsx": { search: 1 },
  "pipelines/HumanStepPanel.tsx": { prose: 1 },
  "pipelines/PipelineEditor.tsx": { title: 1 },
  "pipelines/PipelineRunView.tsx": { prose: 2 },
  "pipelines/StepPanel.tsx": { prose: 1 },
  "settings/AgentProfilesSection.tsx": { search: 1 },
  "settings/SavedPromptsSection.tsx": { prose: 1 },
  "worktrees/WorktreesDialog.tsx": { search: 1 },
};

/** `dictation=` on `<PromptComposer>` (the composer turns it into the textarea's `dictate`): file ->
 *  the exact expressions, one per use. Every use of the composer must appear here. */
const EXPECTED_COMPOSER_DICTATION: Record<string, string[]> = {
  "kanban/NewTaskForm.tsx": ["promptDictation"],
  "kanban/RunPanel.tsx": ["sendDictation"],
  "kanban/ResolveConflictsDialog.tsx": ["dictation"],
  "kanban/CreateTaskFromIssueDialog.tsx": ["dictation"],
};

/** The only `dictate` expressions that are not a string literal or an object literal with a visible
 *  `kind:`. Matched by file and whitespace-normalised text. */
interface NonLiteralSite {
  file: string;
  expr: string;
  category: "conditional" | "forwarded";
  /** The field kind the expression resolves to (for the identifier rule). */
  kind: "prose" | "title" | "search";
  reason: string;
  /** For an identifier: its declaration must match, so it can never be `undefined`. */
  declaration?: RegExp;
}
const NON_LITERAL_DICTATE: readonly NonLiteralSite[] = [
  {
    file: "kanban/PromptComposer.tsx",
    expr: "dictate",
    category: "forwarded",
    kind: "prose",
    reason: "the composer's own prose textarea; `null` when the caller passes `dictation={null}`",
    declaration: /const dictate: DictateProp \| null\s*=/,
  },
  {
    file: "kanban/NewTaskForm.tsx",
    expr: "titleDictate",
    category: "forwarded",
    kind: "title",
    reason: "a memoised `{ kind: \"title\", sinkId, projectWords }`",
    declaration: /const titleDictate = useMemo\(\s*\(\) => \(\{ kind: "title" as const/,
  },
  {
    file: "kanban/GitHubDialog.tsx",
    expr: 'suggestMode ? null : "prose"',
    category: "conditional",
    kind: "prose",
    reason: "a code suggestion is code, not prose: `null` keeps the wrapper (and the field's identity) and drops the mic",
  },
  {
    file: "kanban/RunPanel.tsx",
    expr: 'cursorIgnoresCustom ? null : { kind: "prose", sinkId: askCustomSinkId(qi) }',
    category: "conditional",
    kind: "prose",
    reason: "Cursor ignores a custom answer: `null` drops the mic, not the wrapper",
  },
];

/** Text `Textarea` / `Input` / `SearchInput` elements (and raw `<input>` / `<textarea>`) that
 *  deliberately have no mic. `hint` is a substring of the element's whitespace-normalised source;
 *  `count` is how many elements it must match. Secrets, numbers, dates, checkboxes and elements
 *  that spread IDENTIFIER_INPUT_PROPS are exempt by their own markers (see `autoExemption`). */
interface Exclusion {
  file: string;
  tag: string;
  hint: string;
  count: number;
  reason: string;
}
const EXCLUSIONS: readonly Exclusion[] = [
  { file: "settings/SavedPromptsSection.tsx", tag: "Input", hint: 'placeholder="Bug repro checklist"', count: 1, reason: "a saved prompt's name: a label, not prose" },
  { file: "settings/RemoteAccessSection.tsx", tag: "Input", hint: 'id="remote-mac-name"', count: 1, reason: "this Mac's display name: a name" },
  { file: "settings/StackEditor.tsx", tag: "Input", hint: 'id="stack-label"', count: 1, reason: "a harness stack's label: a name" },
  { file: "settings/DictationSection.tsx", tag: "Textarea", hint: 'id="dictation-words"', count: 1, reason: "the Dictation words box: it holds the words the model is told to expect, dictating into it would feed the model its own output" },
  { file: "settings/SettingsDialog.tsx", tag: "Input", hint: 'placeholder="Claude (work)"', count: 1, reason: "a harness account's label: a name" },
  { file: "settings/SettingsDialog.tsx", tag: "Textarea", hint: "value={envText}", count: 1, reason: "harness environment variables (KEY=value lines): may hold secrets and exact syntax" },
  { file: "settings/GitHubTokensSection.tsx", tag: "Input", hint: 'placeholder="Work account"', count: 1, reason: "a token's label: a name" },
  { file: "bundle/ImportBundleDialog.tsx", tag: "Textarea", hint: 'data-testid="bundle-import-paste"', count: 1, reason: "pasted bundle JSON: exact syntax" },
  { file: "bundle/ImportBundleDialog.tsx", tag: "Input", hint: 'data-testid="bundle-import-agent-name"', count: 1, reason: "an imported agent's name" },
  { file: "bundle/ImportBundleDialog.tsx", tag: "Input", hint: 'data-testid="bundle-import-pipeline-name"', count: 1, reason: "an imported pipeline's name" },
  { file: "pipelines/PipelineEditor.tsx", tag: "Input", hint: 'data-testid="pipeline-name"', count: 1, reason: "a pipeline's name" },
  { file: "pipelines/StepPanel.tsx", tag: "Input", hint: 'id="pipeline-step-name-input"', count: 1, reason: "a step's name" },
  { file: "pipelines/StepPanel.tsx", tag: "Input", hint: 'data-testid="pipeline-step-edge-label"', count: 1, reason: "a transition's label" },
  { file: "kanban/CloneProjectDialog.tsx", tag: "Input", hint: 'id="clone-url"', count: 1, reason: "a repository URL: an address" },
  { file: "kanban/CloneProjectDialog.tsx", tag: "Input", hint: 'id="clone-dest"', count: 1, reason: "a destination path" },
  { file: "kanban/TmuxPromptAnswerControls.tsx", tag: "Input", hint: 'data-testid="tmux-prompt-code-input"', count: 1, reason: "the OAuth sign-in code pasted from the browser: a token" },
  { file: "kanban/GitHubDialog.tsx", tag: "Input", hint: "value={row.value}", count: 1, reason: "a workflow dispatch input's value: exact text for a CI job" },
  { file: "kanban/WorktreeOptions.tsx", tag: "Input", hint: 'data-testid="locked-branch"', count: 1, reason: "a locked, read-only branch name" },
];

/** Fields that must never carry a mic, found by file and a substring of the element. The table
 *  above already forbids a new `dictate=` in these files; this names the reason and fails loudly. */
interface ForbiddenField {
  file: string;
  hint: string;
  what: string;
}
const FORBIDDEN_FIELDS: readonly ForbiddenField[] = [
  { file: "settings/SettingsDialog.tsx", hint: "value={envText}", what: "the harness environment-variables textarea" },
  { file: "bundle/ImportBundleDialog.tsx", hint: 'data-testid="bundle-import-paste"', what: "the bundle JSON textarea" },
  { file: "kanban/TmuxPromptAnswerControls.tsx", hint: 'data-testid="tmux-prompt-code-input"', what: "the OAuth code input" },
  { file: "settings/DictationSection.tsx", hint: 'id="dictation-words"', what: "the Dictation words box" },
];

/** Files that must contain no `dictate` at all: every picker and filter box, and the secret fields. */
const NO_DICTATE_FILES: readonly string[] = [
  "ui/picker.tsx",
  "ui/search-select.tsx",
  "ui/multi-search-select.tsx",
  "kanban/ExtensionPicker.tsx",
  "kanban/SkillsPicker.tsx",
  "kanban/ReferencesPicker.tsx",
  "settings/DictationSection.tsx",
  "settings/GitHubTokensSection.tsx",
  "settings/AntigravitySignInField.tsx",
  "bundle/ImportBundleDialog.tsx",
  "kanban/TmuxPromptAnswerControls.tsx",
];

/** The shared primitives themselves: they forward `dictate`, so they are not scanned as call sites. */
const PRIMITIVE_DEFINITIONS: ReadonlySet<string> = new Set(["ui/input.tsx", "ui/textarea.tsx", "ui/search-input.tsx"]);

/** `type=` values that are never dictated, with the reason shown when one carries a mic. */
const NON_TEXT_TYPES: Readonly<Record<string, string>> = {
  password: "a secret",
  number: "a number",
  date: "a date",
  "datetime-local": "a date",
  month: "a date",
  week: "a date",
  time: "a time",
  email: "an address",
  url: "an address",
  tel: "a number",
  range: "a number",
  color: "a colour",
  file: "a file",
  hidden: "hidden",
  checkbox: "a checkbox",
  radio: "a radio button",
};

/** Layout exceptions: `file`, the offending utility `token`, and why it is fine on the field itself. */
const LAYOUT_EXCEPTIONS: readonly { file: string; token: string; reason: string }[] = [];

// ---------------------------------------------------------------------------------------------
// A small JSX tag scanner: balanced braces, strings, template literals and comments, so a
// multi-line tag, an arrow function (`=>`) or a `>` inside an attribute never ends it early.
// ---------------------------------------------------------------------------------------------

export interface Attr {
  name: string;
  kind: "string" | "expr" | "bool" | "spread";
  value: string;
}
export interface Tag {
  name: string;
  /** Offset of the `<`. */
  start: number;
  line: number;
  text: string;
  attrs: Attr[];
}

/** Index just past the quote that closes the one at `i`, or -1 when it does not close on its line
 *  (an apostrophe in JSX text, not a string). */
function closeQuote(src: string, i: number): number {
  const q = src[i] as string;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j] as string;
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "\n") return -1;
    if (c === q) return j + 1;
  }
  return -1;
}

/** Index just past the template literal that starts at `i`, honouring `${ ... }` nesting. */
function skipTemplate(src: string, i: number): number {
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j] as string;
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && src[j + 1] === "{") {
      const e = skipBraces(src, j + 1);
      if (e === -1) return src.length;
      j = e - 1;
    }
  }
  return src.length;
}

/** Index just past the balanced `{...}` that starts at `i`, or -1. */
export function skipBraces(src: string, i: number): number {
  let depth = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (c === '"' || c === "'") {
      const end = closeQuote(src, i);
      if (end !== -1) i = end - 1;
    } else if (c === "`") {
      i = skipTemplate(src, i) - 1;
    } else if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      i = e === -1 ? src.length : e + 1;
    }
    i++;
  }
  return -1;
}

/** Blank out comments (keeping every offset and newline) so a tag name or a `dictate=` inside one is
 *  never read as code. Strings and template literals are skipped, so `"https://x"` survives. */
export function maskComments(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (c === '"' || c === "'") {
      const e = closeQuote(src, i);
      if (e !== -1) i = e - 1;
    } else if (c === "`") {
      i = skipTemplate(src, i) - 1;
    } else if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      const e = nl === -1 ? src.length : nl;
      blank(i, e);
      i = e;
    } else if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const e = close === -1 ? src.length : close + 2;
      blank(i, e);
      i = e - 1;
    }
  }
  return out.join("");
}

/** Parse the opening tag whose `<` is at `start`; null when it is not a well-formed tag. */
function scanTag(src: string, start: number, name: string): Tag | null {
  let i = start + 1 + name.length;
  const attrs: Attr[] = [];
  const finish = (): Tag => ({
    name,
    start,
    line: src.slice(0, start).split("\n").length,
    text: src.slice(start, i + 1),
    attrs,
  });
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === ">") return finish();
    if (c === "/" && src[i + 1] === ">") {
      i++;
      return finish();
    }
    if (c === "{") {
      const e = skipBraces(src, i);
      if (e === -1) return null;
      attrs.push({ name: "", kind: "spread", value: src.slice(i + 1, e - 1).trim() });
      i = e;
      continue;
    }
    const m = /^[A-Za-z_$][\w$:.-]*/.exec(src.slice(i, i + 80));
    if (!m) return null;
    const attrName = m[0];
    i += attrName.length;
    while (/\s/.test(src[i] ?? "")) i++;
    if (src[i] !== "=") {
      attrs.push({ name: attrName, kind: "bool", value: "" });
      continue;
    }
    i++;
    while (/\s/.test(src[i] ?? "")) i++;
    const v = src[i];
    if (v === '"' || v === "'") {
      const e = src.indexOf(v, i + 1);
      if (e === -1) return null;
      attrs.push({ name: attrName, kind: "string", value: src.slice(i + 1, e) });
      i = e + 1;
    } else if (v === "{") {
      const e = skipBraces(src, i);
      if (e === -1) return null;
      attrs.push({ name: attrName, kind: "expr", value: src.slice(i + 1, e - 1).trim() });
      i = e;
    } else {
      return null;
    }
  }
  return null;
}

/** Every opening tag named one of `names` in `src` (comments already masked). Throws on a tag it
 *  cannot parse: a guard that silently skipped an element would be no guard. */
export function findTags(src: string, names: readonly string[]): Tag[] {
  const re = new RegExp(`<(${names.join("|")})(?=[\\s/>])`, "g");
  const out: Tag[] = [];
  for (const m of src.matchAll(re)) {
    const tag = scanTag(src, m.index, m[1] as string);
    if (tag === null) throw new Error(`unparsable <${m[1]}> tag at line ${src.slice(0, m.index).split("\n").length}`);
    out.push(tag);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The analysis: one pure function of { relative path -> source }.
// ---------------------------------------------------------------------------------------------

export interface Violation {
  rule: string;
  where: string;
  message: string;
}

interface FileScan {
  masked: string;
  fields: Tag[]; // Textarea, Input, SearchInput, textarea, input
  composers: Tag[]; // PromptComposer
  dictateEqualsCount: number; // every `dictate=` in the file, on any element
}

const FIELD_TAGS = ["Textarea", "Input", "SearchInput", "textarea", "input"] as const;
const scanCache = new Map<string, { src: string; scan: FileScan }>();
function scanFile(rel: string, src: string): FileScan {
  const hit = scanCache.get(rel);
  if (hit && hit.src === src) return hit.scan;
  const masked = maskComments(src);
  const scan: FileScan = {
    masked,
    fields: findTags(masked, FIELD_TAGS),
    composers: findTags(masked, ["PromptComposer"]),
    dictateEqualsCount: (masked.match(/\bdictate=/g) ?? []).length,
  };
  scanCache.set(rel, { src, scan });
  return scan;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const attrOf = (t: Tag, name: string) => t.attrs.find((a) => a.name === name);
const stringLiterals = (expr: string) => [...expr.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");

/** The literal class tokens of an element's `className` (a string, or every string inside `cn(...)`). */
function classTokens(tag: Tag, attrName = "className"): string[] {
  const a = attrOf(tag, attrName);
  if (!a) return [];
  const lits = a.kind === "string" ? [a.value] : a.kind === "expr" ? stringLiterals(a.value) : [];
  return lits.flatMap((l) => l.split(/\s+/)).filter(Boolean);
}

/** The outer-layout utilities a dictated element's own className must not carry. */
export function layoutOffence(token: string): string | null {
  // Drop variants (`md:`, `hover:`), then `!` and a leading `-` (negative margins).
  const base = token.replace(/^(?:[A-Za-z0-9_[\]&>*.-]+:)+/, "").replace(/^[!-]+/, "");
  if (/^(flex-1|flex-auto|flex-initial|grow(-\d+)?|shrink(-\d+)?|min-w-0|h-full|absolute|basis-.+|self-.+|order-.+|row-span-.+)$/.test(base)) return "an outer-layout utility";
  if (/^col-(span|start|end)-/.test(base)) return "a grid placement";
  if (/^m[trblxy]?-/.test(base)) return "a margin";
  if (/^w-(\d|\[|px$)/.test(base)) return "a fixed width";
  return null;
}

interface Resolved {
  category: SiteCategory;
  kind: "prose" | "title" | "search";
}

/** How a `dictate` attribute reads: a literal, an object literal with a literal kind, an allowlisted
 *  expression, or a violation (returned as a message). */
function resolveSite(rel: string, src: string, dictate: Attr): Resolved | string {
  if (dictate.kind === "bool") return "`dictate` without a value";
  if (dictate.kind === "string") {
    return /^(prose|title|search)$/.test(dictate.value)
      ? { category: dictate.value as "prose" | "title" | "search", kind: dictate.value as "prose" | "title" | "search" }
      : `unknown dictation kind "${dictate.value}"`;
  }
  const expr = norm(dictate.value);
  const known = NON_LITERAL_DICTATE.find((n) => n.file === rel && n.expr === expr);
  if (known) {
    if (known.declaration && !known.declaration.test(src)) {
      return `\`${expr}\` is allowlisted only while its declaration matches ${known.declaration}; it changed, so it may now be undefined (use null for "no mic")`;
    }
    return { category: known.category, kind: known.kind };
  }
  const lit = /^"(prose|title|search)"$/.exec(expr);
  if (lit) return { category: lit[1] as "prose" | "title" | "search", kind: lit[1] as "prose" | "title" | "search" };
  const obj = /^\{ kind: "(prose|title|search)"(?:,|\s*\})/.exec(expr);
  if (obj) return { category: `object:${obj[1] as "prose" | "title" | "search"}`, kind: obj[1] as "prose" | "title" | "search" };
  return `non-literal \`dictate={${expr}}\` that is not on NON_LITERAL_DICTATE: use a string literal, an object literal with a visible \`kind:\`, or add the expression there with a reason`;
}

/** Why a field is exempt from the reverse check by its own markers, or null. */
function autoExemption(tag: Tag): string | null {
  if (tag.attrs.some((a) => a.kind === "spread" && /^\.\.\.IDENTIFIER_INPUT_PROPS\b/.test(a.value))) return "an identifier input (IDENTIFIER_INPUT_PROPS)";
  const type = attrOf(tag, "type");
  if (type?.kind === "string" && type.value in NON_TEXT_TYPES) return NON_TEXT_TYPES[type.value] ?? null;
  if (type?.kind === "expr") {
    const lits = stringLiterals(type.value);
    if (lits.length > 0 && lits.every((l) => l in NON_TEXT_TYPES)) return "a checkbox or radio";
  }
  return null;
}

export function analyze(files: Readonly<Record<string, string>>): Violation[] {
  const violations: Violation[] = [];
  const add = (rule: string, where: string, message: string) => violations.push({ rule, where, message });
  const sites: Record<string, SiteCounts> = {};
  const composerSites: Record<string, string[]> = {};
  const exclusionMatches = new Map<Exclusion, number>();
  const sortedFiles = Object.keys(files).sort();

  for (const rel of sortedFiles) {
    if (PRIMITIVE_DEFINITIONS.has(rel)) continue;
    const src = files[rel] as string;
    const scan = scanFile(rel, src);
    const here = (t: Tag) => `${rel}:${t.line}`;

    // Safety net for (1): every `dictate=` in the file must sit on an element this scanner reads.
    let onScanned = 0;
    for (const t of scan.fields) if (attrOf(t, "dictate")) onScanned++;
    if (onScanned !== scan.dictateEqualsCount) {
      add("unknown-element", rel, `${scan.dictateEqualsCount} \`dictate=\` in the file, ${onScanned} on a Textarea/Input/SearchInput/textarea/input: a mic on any other element is not allowed`);
    }

    for (const tag of scan.fields) {
      const dictate = attrOf(tag, "dictate");
      const raw = tag.name === "textarea" || tag.name === "input";
      const spot = here(tag);

      if (dictate === undefined) {
        // (3) reverse check
        if (autoExemption(tag) !== null) continue;
        const text = norm(tag.text);
        const matching = EXCLUSIONS.filter((e) => e.file === rel && e.tag === tag.name && text.includes(e.hint));
        if (matching.length === 1) {
          const e = matching[0] as Exclusion;
          exclusionMatches.set(e, (exclusionMatches.get(e) ?? 0) + 1);
        } else if (matching.length > 1) {
          add("reverse", spot, `<${tag.name}> matches ${matching.length} exclusion entries (${matching.map((m) => m.hint).join(" | ")}): make the hints unambiguous`);
        } else {
          add("reverse", spot, `<${tag.name}> has no \`dictate\` prop and is not on the exclusion list: give it \`dictate\` (and update EXPECTED_DICTATE_SITES and §7.5) or add it to EXCLUSIONS with a reason`);
        }
        continue;
      }

      if (raw) add("raw-element", spot, `\`dictate\` on a raw <${tag.name}>: the mic exists only on the Textarea / Input / SearchInput primitives`);
      const resolved = resolveSite(rel, src, dictate);
      const expr = norm(dictate.value);

      // (6) never undefined-able
      if (dictate.kind === "expr" && (/\bundefined\b/.test(expr) || /&&/.test(expr))) {
        add("undefinable", spot, `\`dictate={${expr}}\` can be undefined: toggling it swaps the bare element for the wrapper and remounts the field. Use \`null\` for "no mic"`);
      }

      if (typeof resolved === "string") {
        add(resolved.startsWith("non-literal") ? "non-literal" : "bad-dictate", spot, resolved);
      } else {
        const bucket = (sites[rel] ??= {});
        bucket[resolved.category] = (bucket[resolved.category] ?? 0) + 1;
        // (2b) identifier inputs may dictate only as a search box
        if (tag.attrs.some((a) => a.kind === "spread" && /^\.\.\.IDENTIFIER_INPUT_PROPS\b/.test(a.value)) && resolved.kind !== "search") {
          add("identifier-prop", spot, `a ${resolved.kind} mic on an element that spreads IDENTIFIER_INPUT_PROPS: an identifier is never dictated (only a search box is)`);
        }
      }

      // (2a) secret / number / date types
      const type = attrOf(tag, "type");
      if (type) {
        const lits = type.kind === "string" ? [type.value] : type.kind === "expr" ? stringLiterals(type.value) : [];
        for (const l of lits) {
          if (l in NON_TEXT_TYPES) add("secret-type", spot, `\`dictate\` on a field with type="${l}" (${NON_TEXT_TYPES[l]})`);
        }
        if (type.kind === "expr" && lits.length === 0) add("secret-type", spot, "`dictate` on a field whose `type` is computed: the guard cannot tell it is not a secret");
      }

      // (4) layout: the field's own className carries no outer-layout utility (SearchInput owns its box)
      if (tag.name !== "SearchInput") {
        for (const tok of classTokens(tag)) {
          const why = layoutOffence(tok);
          if (why !== null && !LAYOUT_EXCEPTIONS.some((x) => x.file === rel && x.token === tok)) {
            add("layout", spot, `dictated <${tag.name}> className has \`${tok}\` (${why}): move it to \`wrapperClassName\` (a dictated field sits in its own relative wrapper div)`);
          }
        }
      }
    }

    // PromptComposer: every use carries `dictation=`, pinned per file.
    for (const c of scan.composers) {
      const d = attrOf(c, "dictation");
      if (!d) {
        add("composer", here(c), "<PromptComposer> without a `dictation` prop: its prose box would have no mic");
        continue;
      }
      const e = norm(d.value);
      (composerSites[rel] ??= []).push(e);
      if (/\bundefined\b/.test(e) || /&&/.test(e)) add("undefinable", here(c), `\`dictation={${e}}\` can be undefined`);
      const tc = classTokens(c, "textareaClassName");
      for (const tok of tc) {
        const why = layoutOffence(tok);
        if (why !== null && !LAYOUT_EXCEPTIONS.some((x) => x.file === rel && x.token === tok)) {
          add("layout", here(c), `<PromptComposer textareaClassName> has \`${tok}\` (${why}): it lands on the dictated textarea; use \`textareaWrapperClassName\``);
        }
      }
    }
  }

  // (1) the pinned inventory
  const actualKeys = Object.keys(sites).sort();
  for (const file of new Set([...actualKeys, ...Object.keys(EXPECTED_DICTATE_SITES)])) {
    const got = JSON.stringify(sortKeys(sites[file] ?? {}));
    const want = JSON.stringify(sortKeys(EXPECTED_DICTATE_SITES[file] ?? {}));
    if (got !== want) {
      add("inventory", file, `dictate props are ${got}, EXPECTED_DICTATE_SITES says ${want}: a mic was added or removed. Update the table in dictation-fields.test.ts and docs/plans/agetor-whisper.md §7.5 together`);
    }
  }
  for (const file of new Set([...Object.keys(composerSites), ...Object.keys(EXPECTED_COMPOSER_DICTATION)])) {
    const got = JSON.stringify(composerSites[file] ?? []);
    const want = JSON.stringify(EXPECTED_COMPOSER_DICTATION[file] ?? []);
    if (got !== want) add("inventory", file, `<PromptComposer dictation=> uses are ${got}, EXPECTED_COMPOSER_DICTATION says ${want}: update the table and §7.5`);
  }

  // Exclusion list hygiene: an entry that matches nothing (or the wrong number) is stale.
  for (const e of EXCLUSIONS) {
    if (!(e.file in files)) {
      add("stale-exclusion", e.file, `exclusion "${e.hint}" names a file that is not scanned`);
      continue;
    }
    const n = exclusionMatches.get(e) ?? 0;
    if (n !== e.count) add("stale-exclusion", e.file, `exclusion "${e.hint}" (${e.reason}) matches ${n} undictated <${e.tag}>, expected ${e.count}: it was dictated, moved or removed`);
  }

  // (2c) named fields that must never carry a mic
  for (const f of FORBIDDEN_FIELDS) {
    const src = files[f.file];
    if (src === undefined) {
      add("forbidden-field", f.file, `${f.what}: file is not scanned`);
      continue;
    }
    const found = scanFile(f.file, src).fields.filter((t) => norm(t.text).includes(f.hint));
    if (found.length === 0) add("forbidden-field", f.file, `${f.what}: no element contains \`${f.hint}\` any more, so this guard can no longer see it. Update FORBIDDEN_FIELDS`);
    for (const t of found) if (attrOf(t, "dictate")) add("forbidden-field", `${f.file}:${t.line}`, `${f.what} carries a mic`);
  }

  // (2d) pickers, filters and secret-field files hold no `dictate` at all
  for (const f of NO_DICTATE_FILES) {
    const src = files[f];
    if (src === undefined) {
      add("forbidden-file", f, "file is not scanned");
      continue;
    }
    if (/\bdictate\s*=|\bdictate\??:/.test(scanFile(f, src).masked)) add("forbidden-file", f, "a picker, filter or secret-field file mentions `dictate`: no mic may live here");
  }

  return violations;
}

function sortKeys<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))) as T;
}

// ---------------------------------------------------------------------------------------------
// Loading the real sources.
// ---------------------------------------------------------------------------------------------

function listTsx(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return listTsx(p);
    return /\.tsx$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

function loadComponents(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const abs of listTsx(ROOT)) out[path.relative(ROOT, abs).split(path.sep).join("/")] = readFileSync(abs, "utf8");
  return out;
}

const REAL = loadComponents();
const show = (vs: Violation[]) => vs.map((v) => `[${v.rule}] ${v.where}: ${v.message}`);

/** `src` with the one occurrence of `needle` replaced; throws if it is not unique (a mutation that
 *  silently did nothing would prove nothing). */
function replaceOnce(src: string, needle: string, replacement: string): string {
  const parts = src.split(needle);
  if (parts.length !== 2) throw new Error(`mutation needle must occur exactly once, found ${parts.length - 1}: ${needle}`);
  return parts.join(replacement);
}

/** The element of `rel` named `tagName` whose source contains `hint`; throws unless exactly one does. */
function findOne(src: string, tagName: string, hint: string): Tag {
  const hits = findTags(maskComments(src), [tagName]).filter((t) => norm(t.text).includes(hint));
  if (hits.length !== 1) throw new Error(`expected one <${tagName}> containing ${hint}, found ${hits.length}`);
  return hits[0] as Tag;
}

/** `src` with `attr` added right after the name of the one <tagName> containing `hint`. */
function addAttr(src: string, tagName: string, hint: string, attr: string): string {
  const t = findOne(src, tagName, hint);
  const at = t.start + 1 + tagName.length;
  return `${src.slice(0, at)} ${attr}${src.slice(at)}`;
}

/** `src` with `text` appended inside the first `</Dialog>`'s parent, i.e. right before it. */
function insertBeforeFirst(src: string, needle: string, text: string): string {
  const i = src.indexOf(needle);
  if (i === -1) throw new Error(`no ${needle} to insert before`);
  return src.slice(0, i) + text + src.slice(i);
}

/** The real sources with one file edited in memory. */
function mutate(rel: string, fn: (src: string) => string): Record<string, string> {
  const src = REAL[rel];
  if (src === undefined) throw new Error(`no such component: ${rel}`);
  return { ...REAL, [rel]: fn(src) };
}

// ---------------------------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------------------------

describe("dictation field guard: the repository", () => {
  test("every dictated field, exclusion and layout rule holds", () => {
    expect(show(analyze(REAL))).toEqual([]);
  });

  test("the scan really saw the app: dozens of dictated fields and the known sources", () => {
    const total = Object.values(EXPECTED_DICTATE_SITES).flatMap((c) => Object.values(c)).reduce((a, b) => a + (b ?? 0), 0);
    expect(total).toBeGreaterThan(40);
    expect(Object.keys(REAL).length).toBeGreaterThan(80);
    for (const f of ["ui/picker.tsx", "kanban/GitHubDialog.tsx", "kanban/RunPanel.tsx", "settings/SettingsDialog.tsx"]) expect(REAL[f]).toBeDefined();
  });

  test("every non-literal dictate allowlist entry still names a real site", () => {
    for (const n of NON_LITERAL_DICTATE) {
      const found = scanFile(n.file, REAL[n.file] ?? "").fields.filter((t) => {
        const d = attrOf(t, "dictate");
        return d !== undefined && norm(d.value) === n.expr;
      });
      expect({ file: n.file, expr: n.expr, found: found.length }).toEqual({ file: n.file, expr: n.expr, found: 1 });
    }
  });

  test("every exclusion has a reason", () => {
    for (const e of EXCLUSIONS) expect({ hint: e.hint, ok: e.reason.length > 10 }).toEqual({ hint: e.hint, ok: true });
  });
});

describe("dictation field guard: the tag scanner", () => {
  const scan = (src: string, names: readonly string[] = ["Input", "Textarea"]) => findTags(maskComments(src), names);

  test("reads a multi-line tag with a spread, a string, an expression and a bare attribute", () => {
    const [t] = scan(`<Input
      {...IDENTIFIER_INPUT_PROPS}
      id="a"
      value={v}
      disabled
      dictate="search"
    />`);
    expect(t?.attrs).toEqual([
      { name: "", kind: "spread", value: "...IDENTIFIER_INPUT_PROPS" },
      { name: "id", kind: "string", value: "a" },
      { name: "value", kind: "expr", value: "v" },
      { name: "disabled", kind: "bool", value: "" },
      { name: "dictate", kind: "string", value: "search" },
    ]);
  });

  test("an arrow function, a `>` and nested braces inside an attribute do not end the tag", () => {
    const [t] = scan(`<Textarea onChange={(e) => { if (e.target.value.length > 3) { go({ a: { b: 1 } }); } }} dictate="prose" rows={3} />`);
    expect(t?.attrs.map((a) => a.name)).toEqual(["onChange", "dictate", "rows"]);
    expect(attrOf(t as Tag, "dictate")?.value).toBe("prose");
  });

  test("strings holding braces, `>` and `//`, and template literals with nested `${}`, are skipped", () => {
    const [t] = scan(
      "<Input placeholder=\"a > b { c\" aria-label={`x ${y ? `}${z}` : \"}\"} ${w}`} data-url={\"http://x.test/{}\"} dictate={cond ? null : \"prose\"} />",
    );
    expect(t?.attrs.map((a) => a.name)).toEqual(["placeholder", "aria-label", "data-url", "dictate"]);
    expect(attrOf(t as Tag, "dictate")?.value).toBe('cond ? null : "prose"');
  });

  test("an apostrophe in JSX text inside an attribute expression does not open a string", () => {
    const [t] = scan(`<Input icon={ok ? <span>don't</span> : null} dictate="title" />`);
    expect(t?.attrs.map((a) => a.name)).toEqual(["icon", "dictate"]);
  });

  test("comments between attributes are ignored, and a tag inside a comment is not found", () => {
    const src = `// <Input dictate="prose" />
/* <Textarea dictate="prose" /> */
<Input
  // a line comment with a quote ' and a > sign
  /* block */ value={v} dictate="title" />`;
    const tags = scan(src);
    expect(tags.length).toBe(1);
    expect(tags[0]?.attrs.map((a) => a.name)).toEqual(["value", "dictate"]);
    expect(tags[0]?.line).toBe(3);
  });

  test("does not match a longer component name (`InputGroup`, `SearchInput` for `Input`)", () => {
    expect(scan(`<InputGroup dictate="prose" /> <SearchInput dictate="search" /> <Input dictate="title" />`).map((t) => t.name)).toEqual(["Input"]);
    expect(findTags(`<SearchInput dictate="search" />`, ["SearchInput"]).length).toBe(1);
  });

  test("reports the line of the tag and its full text", () => {
    const [t] = scan(`\n\n  <Textarea\n    dictate="prose" />`);
    expect(t?.line).toBe(3);
    expect(t?.text.endsWith("/>")).toBe(true);
  });

  test("throws on a tag it cannot close instead of skipping it", () => {
    expect(() => scan(`<Input value={oops dictate="prose"`)).toThrow(/unparsable/);
  });

  test("skipBraces balances nesting and returns -1 when unbalanced", () => {
    expect(skipBraces("{a{b}c}d", 0)).toBe(7);
    expect(skipBraces("{a{b}c", 0)).toBe(-1);
  });

  test("layoutOffence reads variants and negative margins", () => {
    expect(layoutOffence("flex-1")).not.toBeNull();
    expect(layoutOffence("md:col-span-2")).not.toBeNull();
    expect(layoutOffence("-mt-1")).not.toBeNull();
    expect(layoutOffence("mx-auto")).not.toBeNull();
    expect(layoutOffence("hover:w-48")).not.toBeNull();
    expect(layoutOffence("w-[200px]")).not.toBeNull();
    for (const ok of ["w-full", "min-h-16", "min-h-0", "max-h-40", "resize-none", "h-7", "text-xs", "pr-8", "font-mono", "relative"]) {
      expect({ ok, hit: layoutOffence(ok) }).toEqual({ ok, hit: null });
    }
  });
});

describe("dictation field guard: it fails on a broken tree", () => {
  const rules = (files: Record<string, string>) => new Set(analyze(files).map((v) => v.rule));

  test("a mic on a password field (and the inventory notices)", () => {
    const r = rules(mutate("settings/GitHubTokensSection.tsx", (s) => addAttr(s, "Input", 'type="password"', 'dictate="prose"')));
    expect(r.has("secret-type")).toBe(true);
    expect(r.has("inventory")).toBe(true);
    expect(r.has("forbidden-file")).toBe(true);
  });

  test("a mic on a number field and a date field", () => {
    const number = mutate("settings/HarnessBehaviourSection.tsx", (s) => addAttr(s, "Input", 'id="fx-auto-resume-delay"', 'dictate="title"'));
    expect(rules(number).has("secret-type")).toBe(true);
    const date = mutate("kanban/GitHubDialog.tsx", (s) => {
      const t = findTags(maskComments(s), ["Input"]).find((x) => attrOf(x, "type")?.value === "date") as Tag;
      const at = t.start + "<Input".length;
      return `${s.slice(0, at)} dictate="title"${s.slice(at)}`;
    });
    expect(rules(date).has("secret-type")).toBe(true);
  });

  test("a mic removed from a prose field: the table and the reverse check both fail", () => {
    const vs = analyze(mutate("pipelines/HumanStepPanel.tsx", (s) => replaceOnce(s, 'dictate="prose"', "")));
    expect(vs.some((v) => v.rule === "inventory" && v.where === "pipelines/HumanStepPanel.tsx" && /update the table/i.test(v.message) && /7\.5/.test(v.message))).toBe(true);
    expect(vs.some((v) => v.rule === "reverse" && v.where.startsWith("pipelines/HumanStepPanel.tsx"))).toBe(true);
  });

  test("a mic added to a field that had none: the table fails", () => {
    const r = rules(mutate("settings/RemoteAccessSection.tsx", (s) => addAttr(s, "Input", 'id="remote-mac-name"', 'dictate="title"')));
    expect(r.has("inventory")).toBe(true);
    expect(r.has("stale-exclusion")).toBe(true);
  });

  test("a new text field with neither a mic nor an exclusion", () => {
    const vs = analyze(mutate("kanban/PlanDialog.tsx", (s) => insertBeforeFirst(s, "</Dialog>", '<Textarea value="" onChange={() => {}} />')));
    expect(vs.some((v) => v.rule === "reverse" && v.where.startsWith("kanban/PlanDialog.tsx"))).toBe(true);
  });

  test("a stale exclusion (its field moved or was dictated) is reported", () => {
    expect(rules(mutate("kanban/CloneProjectDialog.tsx", (s) => addAttr(s, "Input", 'id="clone-url"', 'dictate="title"'))).has("stale-exclusion")).toBe(true);
  });

  test("an identifier input dictating as prose, but not as a search box", () => {
    const prose = mutate("kanban/WorktreeOptions.tsx", (s) => addAttr(s, "Input", 'data-testid="branch-name-input"', 'dictate="prose"'));
    expect(rules(prose).has("identifier-prop")).toBe(true);
    // KanbanFilters' search box spreads IDENTIFIER_INPUT_PROPS and dictates as "search": allowed.
    expect(analyze(REAL).some((v) => v.rule === "identifier-prop")).toBe(false);
  });

  test("a mic on the environment textarea, the bundle JSON box, the OAuth code input and the words box", () => {
    const cases: Array<[string, string, string, string]> = [
      ["settings/SettingsDialog.tsx", "Textarea", "value={envText}", "env"],
      ["bundle/ImportBundleDialog.tsx", "Textarea", 'data-testid="bundle-import-paste"', "bundle"],
      ["kanban/TmuxPromptAnswerControls.tsx", "Input", 'data-testid="tmux-prompt-code-input"', "oauth"],
      ["settings/DictationSection.tsx", "Textarea", 'id="dictation-words"', "words"],
    ];
    for (const [file, tagName, hint, label] of cases) {
      const vs = analyze(mutate(file, (s) => addAttr(s, tagName, hint, 'dictate="prose"')));
      expect({ label, hit: vs.some((v) => v.rule === "forbidden-field" && v.where.startsWith(file)) }).toEqual({ label, hit: true });
    }
  });

  test("a mic inside a picker or filter file", () => {
    const vs = analyze(mutate("ui/picker.tsx", (s) => addAttr(s, "input", 'placeholder="Search…"', 'dictate="search"')));
    expect(vs.some((v) => v.rule === "forbidden-file" && v.where === "ui/picker.tsx")).toBe(true);
    expect(vs.some((v) => v.rule === "inventory" && v.where === "ui/picker.tsx")).toBe(true);
  });

  test("`flex-1`, a margin and a fixed width on a dictated textarea", () => {
    for (const cls of ["flex-1", "mt-2", "w-48", "col-span-2", "min-w-0", "h-full", "shrink-0", "absolute", "grow"]) {
      const vs = analyze(mutate("kanban/GitHubDialog.tsx", (s) => replaceOnce(s, 'placeholder="Release notes" className="min-h-16 resize-y text-xs"', `placeholder="Release notes" className="min-h-16 resize-y text-xs ${cls}"`)));
      expect({ cls, hit: vs.some((v) => v.rule === "layout" && v.message.includes(`\`${cls}\``)) }).toEqual({ cls, hit: true });
    }
  });

  test("a layout class inside cn(...) and a PromptComposer textareaClassName are read too", () => {
    const fake = analyze({
      ...REAL,
      "kanban/Fake.tsx": `export const F = () => (
        <Textarea
          className={cn("text-xs", flag && "md:flex-1")}
          dictate="prose"
        />
      );`,
    });
    expect(fake.some((v) => v.rule === "layout" && v.where === "kanban/Fake.tsx:2" && v.message.includes("md:flex-1"))).toBe(true);
    const composer = mutate("kanban/RunPanel.tsx", (s) => replaceOnce(s, 'textareaClassName="h-16 min-h-0 w-full resize-none pr-8 text-sm"', 'textareaClassName="h-16 min-h-0 w-full resize-none pr-8 text-sm flex-1"'));
    expect(analyze(composer).some((v) => v.rule === "layout" && v.where.startsWith("kanban/RunPanel.tsx"))).toBe(true);
  });

  test("`dictate` toggled with undefined or &&", () => {
    const a = analyze(mutate("kanban/GitHubDialog.tsx", (s) => replaceOnce(s, 'dictate={suggestMode ? null : "prose"}', 'dictate={suggestMode ? undefined : "prose"}')));
    expect(a.some((v) => v.rule === "undefinable")).toBe(true);
    const b = analyze(mutate("kanban/GitHubDialog.tsx", (s) => replaceOnce(s, 'dictate={suggestMode ? null : "prose"}', 'dictate={!suggestMode && "prose"}')));
    expect(b.some((v) => v.rule === "undefinable")).toBe(true);
    const c = analyze(mutate("kanban/RunPanel.tsx", (s) => replaceOnce(s, 'dictate={cursorIgnoresCustom ? null : { kind: "prose", sinkId: askCustomSinkId(qi) }}', 'dictate={cursorIgnoresCustom ? undefined : { kind: "prose", sinkId: askCustomSinkId(qi) }}')));
    expect(c.some((v) => v.rule === "undefinable")).toBe(true);
  });

  test("a forwarded identifier whose declaration became undefinable", () => {
    const vs = analyze(mutate("kanban/PromptComposer.tsx", (s) => replaceOnce(s, "const dictate: DictateProp | null =", "const dictate: DictateProp | undefined =")));
    expect(vs.some((v) => v.rule === "bad-dictate" && /declaration/.test(v.message))).toBe(true);
  });

  test("a non-literal dictate that is not allowlisted, an unknown kind, and a bare `dictate`", () => {
    const expr = analyze(mutate("kanban/PlanDialog.tsx", (s) => replaceOnce(s, 'dictate={{ kind: "prose", sinkId: "plan-dialog-edit" }}', "dictate={someOptions}")));
    expect(expr.some((v) => v.rule === "non-literal")).toBe(true);
    const kind = analyze(mutate("pipelines/StepPanel.tsx", (s) => replaceOnce(s, 'dictate="prose"', 'dictate="secret"')));
    expect(kind.some((v) => v.rule === "bad-dictate")).toBe(true);
    const bare = analyze(mutate("pipelines/StepPanel.tsx", (s) => replaceOnce(s, 'dictate="prose"', "dictate")));
    expect(bare.some((v) => v.rule === "inventory")).toBe(true);
  });

  test("an object literal without a visible kind is refused", () => {
    const vs = analyze(mutate("kanban/DiffDialog.tsx", (s) => replaceOnce(s, 'dictate={{ kind: "prose", sinkId: composeSinkId }}', "dictate={{ sinkId: composeSinkId }}")));
    expect(vs.some((v) => v.rule === "non-literal")).toBe(true);
  });

  test("a mic on a raw <textarea> or an element the scanner does not know", () => {
    const raw = analyze(mutate("kanban/AgentProfileFormDialog.tsx", (s) => addAttr(s, "input", 'data-testid="agent-profile-copy-tasks"', 'dictate="prose"')));
    expect(raw.some((v) => v.rule === "raw-element")).toBe(true);
    const other = analyze(mutate("kanban/PlanDialog.tsx", (s) => insertBeforeFirst(s, "</Dialog>", '<Bogus dictate="prose" />')));
    expect(other.some((v) => v.rule === "unknown-element")).toBe(true);
  });

  test("a PromptComposer without `dictation`, or with an unlisted expression", () => {
    const missing = analyze(mutate("kanban/ResolveConflictsDialog.tsx", (s) => replaceOnce(s, "dictation={dictation}", "")));
    expect(missing.some((v) => v.rule === "composer")).toBe(true);
    const changed = analyze(mutate("kanban/CreateTaskFromIssueDialog.tsx", (s) => replaceOnce(s, "dictation={dictation}", "dictation={dictation && undefined}")));
    expect(changed.some((v) => v.rule === "undefinable")).toBe(true);
    expect(changed.some((v) => v.rule === "inventory")).toBe(true);
  });
});
