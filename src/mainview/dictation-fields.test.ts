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
//      element for the wrapper and remounts the field;
//   7. the extensions manager (`claude-ext/`) renders its text fields through the three wrappers of
//      `claude-ext/fields.tsx`, which are the manager's only exclusions.
//
// The checks are pure functions of a `{ relative path -> source }` map (`analyze`), so the
// "can it fail" tests at the bottom feed them broken in-memory copies of real sources.
// Files are read with `readFileSync`: a literal zero-width space in some .tsx files makes BSD
// `grep` treat them as binary.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { FakeField, deferred, dictateAndStop, flush, said, setupHarness, startRecording, teardownHarness, type Harness } from "./dictation-harness.ts";
import { getDictationPhase, stopDictation } from "./lib/dictation/controller.ts";
import { dictatedFieldsIn, trackSubmit } from "./lib/dictation/submit-scope.ts";
import { getDictationSnapshot } from "./lib/dictation/store.ts";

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
  "kanban/AgentProfileFormDialog.tsx": { prose: 2 },
  "kanban/CreatePrsDialog.tsx": { title: 1 },
  "kanban/DiffDialog.tsx": { "object:prose": 1 },
  "kanban/EditTaskDialog.tsx": { prose: 1, title: 1 },
  "kanban/GitHubDialog.tsx": { search: 1, title: 12, prose: 12, conditional: 1 },
  "kanban/KanbanFilters.tsx": { search: 1 },
  "kanban/NewTaskForm.tsx": { forwarded: 1 },
  "kanban/PlanDialog.tsx": { "object:prose": 1 },
  "kanban/PromptComposer.tsx": { forwarded: 1 },
  "kanban/ReplyField.tsx": { "object:prose": 1 },
  "kanban/RunPanel.tsx": { search: 1, "object:prose": 4 },
  "kanban/SelectProjectsDialog.tsx": { search: 1 },
  "pipelines/HumanStepPanel.tsx": { prose: 1 },
  "pipelines/PipelineEditor.tsx": { conditional: 2 },
  "pipelines/PipelineRunView.tsx": { conditional: 2 },
  "pipelines/StepPanel.tsx": { conditional: 1 },
  "projects/AttachDialog.tsx": { prose: 1 },
  "projects/ConnectionDialog.tsx": { search: 1 },
  "projects/OwnSteps.tsx": { prose: 1 },
  "projects/LeadHolds.tsx": { prose: 1 },
  "projects/ProjectFields.tsx": { prose: 1 },
  "projects/ProjectNotes.tsx": { prose: 1 },
  "browser/ProfilesDialog.tsx": { title: 1 },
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
  "kanban/PullAgentTaskDialog.tsx": ["dictation"],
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
  /** How many fields in the file carry exactly this expression (default 1). */
  count?: number;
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
    file: "pipelines/PipelineRunView.tsx",
    expr: 'present ? "prose" : null',
    category: "conditional",
    kind: "prose",
    count: 2,
    reason: "AdvanceForm's two boxes: while the form's card plays its exit fade (`useIsPresent()` is false) it stays connected, and the boxes stop taking dictation so a transcript that lands then goes behind Copy, not into text already sent (R2-M1)",
  },
  {
    file: "pipelines/PipelineEditor.tsx",
    expr: 'present ? "title" : null',
    category: "conditional",
    kind: "title",
    reason: "the description box: while the editor's page plays its exit fade after a successful Save (`useIsPresent()` is false) it stays connected, and the box stops taking dictation so a transcript that lands then goes behind Copy (R4-S1)",
  },
  {
    file: "pipelines/PipelineEditor.tsx",
    expr: 'present ? "prose" : null',
    category: "conditional",
    kind: "prose",
    reason: "the \"What it's for\" box: the same page and the same rule as the description (R4-S1)",
  },
  {
    file: "pipelines/StepPanel.tsx",
    expr: 'present ? "prose" : null',
    category: "conditional",
    kind: "prose",
    reason: "the instructions box, same page and same rule: the editor reads `useIsPresent()` and passes it down as `present`, because inside the panel the hook answers for the panel's own AnimatePresence (R4-S1)",
  },
];

/** Text `Textarea` / `Input` / `SearchInput` elements (and raw `<input>` / `<textarea>`) that
 *  deliberately have no mic. `hint` is a substring of the element's whitespace-normalised source;
 *  `count` is how many elements it must match. Secrets, numbers, dates, checkboxes and elements
 *  that spread IDENTIFIER_INPUT_PROPS are exempt by their own markers (see `autoExemption`) and need
 *  no entry; one that is listed all the same is counted like any other. */
interface Exclusion {
  file: string;
  tag: string;
  hint: string;
  count: number;
  reason: string;
}
const EXCLUSIONS: readonly Exclusion[] = [
  { file: "browser/BrowserPanel.tsx", tag: "Input", hint: 'data-testid="browser-address"', count: 1, reason: "the address of a page: exact syntax" },
  { file: "browser/DeviceSettings.tsx", tag: "Input", hint: 'data-testid="device-place"', count: 1, reason: "latitude and longitude: exact syntax" },
  { file: "browser/PageAsk.tsx", tag: "Input", hint: 'aria-label="Answer"', count: 1, reason: "what a page asks for, which can be a secret" },
  { file: "browser/PageView.tsx", tag: "textarea", hint: 'data-testid="browser-keys"', count: 1, reason: "nobody sees it: it hands the keyboard to the page" },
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
  { file: "bundle/ImportBundleDialog.tsx", tag: "Input", hint: 'data-testid="bundle-import-project-name"', count: 1, reason: "an imported project's name" },
  { file: "pipelines/PipelineEditor.tsx", tag: "Input", hint: 'data-testid="pipeline-name"', count: 1, reason: "a pipeline's name" },
  { file: "pipelines/StepPanel.tsx", tag: "Input", hint: 'id="pipeline-step-name-input"', count: 1, reason: "a step's name" },
  { file: "projects/OwnSteps.tsx", tag: "Input", hint: 'data-testid="own-steps-name"', count: 1, reason: "a pipeline's name: a name" },
  { file: "projects/ProjectFields.tsx", tag: "Input", hint: 'data-testid="project-name"', count: 1, reason: "a project's name" },
  { file: "projects/SettingRow.tsx", tag: "Input", hint: "data-testid={id}", count: 1, reason: "a number: a limit of the project" },
  { file: "pipelines/StepPanel.tsx", tag: "Input", hint: 'data-testid="pipeline-step-edge-label"', count: 1, reason: "a transition's label" },
  { file: "kanban/CloneProjectDialog.tsx", tag: "Input", hint: 'id="clone-url"', count: 1, reason: "a repository URL: an address" },
  { file: "kanban/CloneProjectDialog.tsx", tag: "Input", hint: 'id="clone-dest"', count: 1, reason: "a destination path" },
  { file: "kanban/GitHubDialog.tsx", tag: "Input", hint: "value={row.value}", count: 1, reason: "a workflow dispatch input's value: exact text for a CI job" },
  { file: "kanban/WorktreeOptions.tsx", tag: "Input", hint: 'data-testid="locked-branch"', count: 1, reason: "a locked, read-only branch name" },
  { file: "claude-ext/fields.tsx", tag: "Input", hint: "type={type}", count: 1, reason: "configuration values" }, // ExtTextField
  { file: "claude-ext/fields.tsx", tag: "Textarea", hint: "rows={rows}", count: 1, reason: "configuration values" }, // ExtCodeField
  { file: "claude-ext/fields.tsx", tag: "Input", hint: 'type="password"', count: 1, reason: "configuration values" }, // ExtSecretField
];

/** The extensions manager, and its one file that may render a text field. */
const MANAGER_DIR = "claude-ext/";
const MANAGER_FIELDS = "claude-ext/fields.tsx";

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
  MANAGER_FIELDS,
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

      // (7) the manager's text fields are the wrappers (a checkbox or a radio is not a text field)
      if (rel.startsWith(MANAGER_DIR) && rel !== MANAGER_FIELDS) {
        const type = attrOf(tag, "type");
        if (!(type?.kind === "string" && (type.value === "checkbox" || type.value === "radio"))) {
          add("manager-field", spot, `<${tag.name}> in the extensions manager: use ExtTextField (\`type="search"\` for a search box), ExtCodeField or ExtSecretField from ${MANAGER_FIELDS}`);
        }
      }

      if (dictate === undefined) {
        // (3) reverse check
        const text = norm(tag.text);
        const matching = EXCLUSIONS.filter((e) => e.file === rel && e.tag === tag.name && text.includes(e.hint));
        if (matching.length === 1) {
          const e = matching[0] as Exclusion;
          exclusionMatches.set(e, (exclusionMatches.get(e) ?? 0) + 1);
        } else if (matching.length > 1) {
          add("reverse", spot, `<${tag.name}> matches ${matching.length} exclusion entries (${matching.map((m) => m.hint).join(" | ")}): make the hints unambiguous`);
        } else if (autoExemption(tag) === null) {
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
  // CRLF checkouts (Windows) would otherwise miss every multi-line needle in
  // the mutation tests below, which are written with `\n`.
  for (const abs of listTsx(ROOT)) out[path.relative(ROOT, abs).split(path.sep).join("/")] = readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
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
      expect({ file: n.file, expr: n.expr, found: found.length }).toEqual({ file: n.file, expr: n.expr, found: n.count ?? 1 });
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

  test("the manager's three wrappers: a mic on one, one that is gone, and a text field of its own in a tab", () => {
    for (const [tagName, hint] of [["Input", "type={type}"], ["Textarea", "rows={rows}"], ["Input", 'type="password"']] as const) {
      const r = rules(mutate(MANAGER_FIELDS, (s) => addAttr(s, tagName, hint, 'dictate="prose"')));
      expect({ hint, stale: r.has("stale-exclusion"), forbidden: r.has("forbidden-file") }).toEqual({ hint, stale: true, forbidden: true });
    }
    const gone = analyze(mutate(MANAGER_FIELDS, (s) => replaceOnce(s, 'type="password"', 'type="text"')));
    expect(gone.some((v) => v.rule === "stale-exclusion" && v.message.includes('type="password"'))).toBe(true);

    const tab = (element: string) =>
      analyze({ ...REAL, "claude-ext/Fake.tsx": `export const F = () => ${element};` }).filter((v) => v.where.startsWith("claude-ext/Fake.tsx")).map((v) => v.rule);
    // A password or identifier field is exempt by its own markers elsewhere; here it still has to be a wrapper.
    for (const el of ['<Input type="password" />', "<Input {...IDENTIFIER_INPUT_PROPS} />", '<input type="number" />']) expect({ el, rules: tab(el) }).toEqual({ el, rules: ["manager-field"] });
    for (const el of ["<Textarea />", "<textarea />", "<SearchInput />"]) expect({ el, rules: tab(el) }).toEqual({ el, rules: ["manager-field", "reverse"] });
    for (const el of ['<input type="checkbox" />', '<ExtTextField label="Name" />']) expect({ el, rules: tab(el) }).toEqual({ el, rules: [] });
  });

  test("an identifier input dictating as prose, but not as a search box", () => {
    const prose = mutate("kanban/WorktreeOptions.tsx", (s) => addAttr(s, "Input", 'data-testid="branch-name-input"', 'dictate="prose"'));
    expect(rules(prose).has("identifier-prop")).toBe(true);
    // KanbanFilters' search box spreads IDENTIFIER_INPUT_PROPS and dictates as "search": allowed.
    expect(analyze(REAL).some((v) => v.rule === "identifier-prop")).toBe(false);
  });

  test("a mic on the environment textarea, the bundle JSON box and the words box", () => {
    const cases: Array<[string, string, string, string]> = [
      ["settings/SettingsDialog.tsx", "Textarea", "value={envText}", "env"],
      ["bundle/ImportBundleDialog.tsx", "Textarea", 'data-testid="bundle-import-paste"', "bundle"],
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
    const c = analyze(mutate("pipelines/StepPanel.tsx", (s) => replaceOnce(s, 'dictate={present ? "prose" : null}', 'dictate={present ? "prose" : undefined}')));
    expect(c.some((v) => v.rule === "undefinable")).toBe(true);
  });

  test("a forwarded identifier whose declaration became undefinable", () => {
    const vs = analyze(mutate("kanban/PromptComposer.tsx", (s) => replaceOnce(s, "const dictate: DictateProp | null =", "const dictate: DictateProp | undefined =")));
    expect(vs.some((v) => v.rule === "bad-dictate" && /declaration/.test(v.message))).toBe(true);
  });

  test("a non-literal dictate that is not allowlisted, an unknown kind, and a bare `dictate`", () => {
    const expr = analyze(mutate("kanban/PlanDialog.tsx", (s) => replaceOnce(s, 'dictate={{ kind: "prose", sinkId: editSinkId }}', "dictate={someOptions}")));
    expect(expr.some((v) => v.rule === "non-literal")).toBe(true);
    const kind = analyze(mutate("pipelines/HumanStepPanel.tsx", (s) => replaceOnce(s, 'dictate="prose"', 'dictate="secret"')));
    expect(kind.some((v) => v.rule === "bad-dictate")).toBe(true);
    const bare = analyze(mutate("pipelines/HumanStepPanel.tsx", (s) => replaceOnce(s, 'dictate="prose"', "dictate")));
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

// ---------------------------------------------------------------------------------------------
// Submits (docs/plans/agetor-whisper-review.md R-M2): a form that clears or closes after an `await`
// while its field has a mic must hold a transcript that lands meanwhile, or the words are wiped
// without a notice. The mechanism is `trackSubmit` / `useSubmitScope().track` / `trackComposerSubmit`
// (`lib/dictation/submit-scope.ts`, `RunPanel.tsx`); this table pins every handler that uses it and
// says why. A new submit box with a mic belongs here (and the count below changes with it).
// ---------------------------------------------------------------------------------------------

interface TrackedSubmit {
  file: string;
  /** The handler's declaration, matched at the start of a line. */
  head: RegExp;
  /** How many declarations match `head` in the file (several components use `create` / `save`). */
  count: number;
  /** What the declaration's own line must contain. */
  how: RegExp;
  why: string;
  /** Where the keys come from: the scope's ref on the form's container, or the ref of the field itself. */
  root: RegExp;
  /** EXACTLY how many times `root` appears in the file. Losing one leaves a form whose submit tracks no field (R4-S5); rows that share a root in a file name the same count. */
  rootCount: number;
}

const TRACK = /\b(?:trackComposerSubmit|trackSubmit|(?:submitScope|dialogScope|scope)\.track)\(/;
const TRACKED_SUBMITS: readonly TrackedSubmit[] = [
  { file: "kanban/RunPanel.tsx", head: /^ {2}const sendTyped = /m, count: 1, how: /trackComposerSubmit\(/, root: /textareaRef=\{sendRef\}/, rootCount: 1, why: "the send box (Send, and Enter once a slash command is known to be a message): the request, the clear and the draft DELETE" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const saveForLater = /m, count: 1, how: /trackComposerSubmit\(/, root: /textareaRef=\{sendRef\}/, rootCount: 1, why: "Save for later: the stash, the clear and the draft DELETE" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const saveEdit = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 3, why: "the backlog row's editor closes after its save" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const submit = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 3, why: "an ask card's answer resolves the card and its boxes" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const skip = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 3, why: "an ask card's skip (with its reason box) resolves the card" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const choose = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 3, why: "a permission card's answer resolves the card and its reason box" },
  { file: "kanban/RunPanel.tsx", head: /^ {2}const dismiss = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 3, why: "a permission card's dismiss resolves the card" },
  { file: "kanban/DiffDialog.tsx", head: /^ {2}const doSend = /m, count: 1, how: /trackSubmit\(/, root: /\bref=\{composerRef\}/, rootCount: 1, why: "Send clears the selection and the draft" },
  { file: "kanban/DiffDialog.tsx", head: /^ {2}const doSave = /m, count: 1, how: /trackSubmit\(/, root: /\bref=\{composerRef\}/, rootCount: 1, why: "Save clears the selection and the draft" },
  { file: "kanban/PlanDialog.tsx", head: /^ {2}const doApprove = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 1, why: "approving closes the dialog and its edit box" },
  { file: "kanban/PlanDialog.tsx", head: /^ {2}const doSaveAndApprove = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 1, why: "Save & Approve closes the dialog" },
  { file: "kanban/PlanDialog.tsx", head: /^ {2}const saveAndClose = /m, count: 1, how: /submitScope\.track\(/, root: /\bref=\{submitScope\.ref\}/, rootCount: 1, why: "Save & close closes the dialog" },
  // GitHubDialog: the handlers that live in the dialog and clear the drafts of the boxes in its subpages.
  ...["submitDiscussionComment", "createDiscussion", "submitComment", "submitReviewReply", "runPullReview", "runPullMerge", "runPullClose", "createIssue", "createPull", "saveEdit"].map(
    (name): TrackedSubmit => ({ file: "kanban/GitHubDialog.tsx", head: new RegExp(`^ {2}const ${name} = `, "m"), count: 1, how: /dialogScope\.track\(/, root: /\bref=\{dialogScope\.ref\}/, rootCount: 1, why: `${name} clears or closes a form with dictated fields after its request` }),
  ),
  // GitHubDialog: forms that own their fields and their handler.
  { file: "kanban/GitHubDialog.tsx", head: /^ {2}const create = /m, count: 3, how: /scope\.track\(/, root: /\bref=\{scope\.ref\}/, rootCount: 8, why: "the label, milestone and release 'Add' forms clear after the request" },
  { file: "kanban/GitHubDialog.tsx", head: /^ {2}const save = /m, count: 4, how: /scope\.track\(/, root: /\bref=\{scope\.ref\}/, rootCount: 8, why: "the label, milestone and release row editors and a comment's editor close after the request" },
  { file: "kanban/GitHubDialog.tsx", head: /^ {2}const submit = /m, count: 1, how: /scope\.track\(/, root: /\bref=\{scope\.ref\}/, rootCount: 8, why: "an inline diff comment clears and closes after the request" },
  // Sibling forms outside the four big files (WP-H): each awaits, then clears or closes the form its mic sits in.
  { file: "pipelines/HumanStepPanel.tsx", head: /^ {2}const decide = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Accept and Return clear the comment and close the panel after the review request" },
  { file: "pipelines/PipelineRunView.tsx", head: /^ {2}const submit = /m, count: 1, how: /scope\.track\(/, root: /ref=\{scope\.ref\}/, rootCount: 1, why: "Advance awaits the request and the reload that removes the form with its Purpose and Summary boxes" },
  { file: "pipelines/PipelineEditor.tsx", head: /^ {2}const handleSave = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save writes the normalized name, description and graph back after the request, over a box dictated into meanwhile" },
  { file: "projects/NewProjectDialog.tsx", head: /^ {2}const create = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Create closes the dialog (and its Instructions box, in ProjectFields) after the request" },
  { file: "projects/OwnSteps.tsx", head: /^ {2}const save = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save closes the dialog and its text box after the requests" },
  { file: "projects/LeadHolds.tsx", head: /^ {2}const decide = \(allow: boolean, always/m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "the card and its text box go away with the answer" },
  { file: "projects/ProjectNotes.tsx", head: /^ {2}const save = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save note closes the box after the request" },
  { file: "browser/ProfilesDialog.tsx", head: /^ {2}const save = \(\): /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save closes the form (and its Name box) after the request" },
  { file: "settings/SavedPromptsSection.tsx", head: /^ {2}const save = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save closes the form (and its Content box) after the request" },
  { file: "kanban/AgentProfileFormDialog.tsx", head: /^ {2}const save = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save pops the form (and its Instructions box) after the request" },
  { file: "kanban/EditTaskDialog.tsx", head: /^ {2}const save = /m, count: 1, how: /submitScope\.track\(/, root: /ref=\{submitScope\.ref\}/, rootCount: 1, why: "Save closes the dialog (and its title/prompt fields) after the request" },
  { file: "kanban/ResolveConflictsDialog.tsx", head: /^ {2}const submit = /m, count: 1, how: /trackSubmit\(dictatedFieldsIn\(contentRef\.current\)/, root: /ref=\{contentRef\}/, rootCount: 1, why: "Run awaits the task's creation, then closes the dialog and its PromptComposer" },
  { file: "kanban/CreateTaskFromIssueDialog.tsx", head: /^ {2}const submit = /m, count: 1, how: /trackSubmit\(dictatedFieldsIn\(contentRef\.current\)/, root: /ref=\{contentRef\}/, rootCount: 1, why: "Run awaits the task's creation, then closes the dialog and its PromptComposer" },
  { file: "kanban/PullAgentTaskDialog.tsx", head: /^ {2}const submit = /m, count: 1, how: /trackSubmit\(dictatedFieldsIn\(contentRef\.current\)/, root: /ref=\{contentRef\}/, rootCount: 1, why: "Run awaits the task's creation, then closes the dialog and its PromptComposer" },
];

/** The declaration lines of `head` in `src`. */
function declarationLines(src: string, head: RegExp): string[] {
  const re = new RegExp(head.source, "gm");
  return [...src.matchAll(re)].map((m) => {
    const start = m.index ?? 0;
    const end = src.indexOf("\n", start);
    return src.slice(start, end === -1 ? src.length : end);
  });
}

function trackedSubmitFailures(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const t of TRACKED_SUBMITS) {
    const lines = declarationLines(files[t.file] ?? "", t.head);
    if (lines.length !== t.count) {
      out.push(`${t.file}: ${t.head} matches ${lines.length} declaration(s), expected ${t.count}`);
      continue;
    }
    for (const line of lines) {
      if (!t.how.test(line)) out.push(`${t.file}: \`${line.trim()}\` is not tracked (${t.why})`);
    }
    const refs = (files[t.file] ?? "").match(new RegExp(t.root.source, "g"))?.length ?? 0;
    if (refs !== t.rootCount) out.push(`${t.file}: ${t.root} appears ${refs} time(s), expected ${t.rootCount}: a form without it has no field to key by (${t.why})`);
  }
  return out;
}

describe("dictation submits: a form that clears after an await holds the words (R-M2)", () => {
  test("every button that ends a dictation has a name: a held click finds a button that was replaced meanwhile by it", () => {
    // `data-dictation-submit` in backticks is a comment that names the attribute.
    const buttons = Object.entries(REAL).flatMap(([rel, src]) =>
      [...src.matchAll(/(?<!`)\bdata-dictation-submit\b(?:=(\S+))?/g)].map((m) => ({ rel, value: m[1] ?? "" })));
    expect(buttons.length).toBeGreaterThanOrEqual(6);
    expect(buttons.filter((m) => !/^"[a-z]+"$/.test(m.value))).toEqual([]);
  });

  test("every listed submit is tracked", () => {
    expect(trackedSubmitFailures(REAL)).toEqual([]);
  });

  test("the table saw the app: dozens of declarations in the covered files", () => {
    expect(TRACKED_SUBMITS.reduce((n, t) => n + t.count, 0)).toBeGreaterThanOrEqual(30);
  });

  test("a submit that stops being tracked fails the table", () => {
    const untrack = (rel: string, from: string, to: string) => trackedSubmitFailures(mutate(rel, (s) => replaceOnce(s, from, to)));
    expect(untrack("kanban/RunPanel.tsx", "trackComposerSubmit(task.id, sendRef.current, sendNow)", "sendNow([])").join("\n")).toContain("const sendTyped = ");
    expect(untrack("kanban/DiffDialog.tsx", "trackSubmit([composeSinkId, composerRef.current], doSaveNow)", "doSaveNow()").join("\n")).toContain("const doSave = ");
    expect(untrack("kanban/PlanDialog.tsx", "submitScope.track(doApproveNow, submitKeys())", "doApproveNow()").join("\n")).toContain("const doApprove = ");
  });

  test("each sibling form's submit fails the table when its wrapper is removed, and so does losing the container ref (WP-H)", () => {
    const untrack = (rel: string, from: string, to: string) => trackedSubmitFailures(mutate(rel, (s) => replaceOnce(s, from, to))).join("\n");
    expect(untrack("pipelines/HumanStepPanel.tsx", "submitScope.track(() => decideNow(decision))", "decideNow(decision)")).toContain("const decide = ");
    expect(untrack("pipelines/PipelineRunView.tsx", "scope.track(() => onSubmit(finishHere ? null : selected, buildHandoff()))", "onSubmit(finishHere ? null : selected, buildHandoff())")).toContain("const submit = ");
    expect(untrack("pipelines/PipelineEditor.tsx", "submitScope.track(handleSaveNow)", "handleSaveNow()")).toContain("const handleSave = ");
    expect(untrack("settings/SavedPromptsSection.tsx", "submitScope.track(saveNow)", "saveNow()")).toContain("const save = ");
    expect(untrack("kanban/AgentProfileFormDialog.tsx", "submitScope.track(saveNow)", "saveNow()")).toContain("const save = ");
    expect(untrack("kanban/ResolveConflictsDialog.tsx", "trackSubmit(dictatedFieldsIn(contentRef.current), submitNow)", "submitNow()")).toContain("const submit = ");
    expect(untrack("kanban/CreateTaskFromIssueDialog.tsx", "trackSubmit(dictatedFieldsIn(contentRef.current), submitNow)", "submitNow()")).toContain("const submit = ");
    // A wrapper with no container ref tracks no field: the words would still be wiped.
    expect(untrack("pipelines/HumanStepPanel.tsx", "<div ref={submitScope.ref} data-testid=\"pipeline-human-panel\"", "<div data-testid=\"pipeline-human-panel\"")).toContain("no field to key by");
    expect(untrack("settings/SavedPromptsSection.tsx", "<div ref={submitScope.ref} className=\"space-y-4 pt-3 text-sm\">", "<div className=\"space-y-4 pt-3 text-sm\">")).toContain("no field to key by");
  });

  // R4-S5: the rows' own handlers stay tracked when the container refs go, which would leave 18 handlers keying no field at all.
  test("removing the submit refs from GitHubDialog, RunPanel, DiffDialog or PlanDialog fails the table (R4-S5)", () => {
    const strip = (rel: string, re: RegExp) => trackedSubmitFailures(mutate(rel, (s) => s.replace(re, ""))).join("\n");
    expect(strip("kanban/GitHubDialog.tsx", /ref=\{(?:dialogScope|scope)\.ref\} /g)).toContain("appears 0 time(s), expected 8");
    expect(strip("kanban/GitHubDialog.tsx", /ref=\{dialogScope\.ref\} /g)).toContain("appears 0 time(s), expected 1");
    // one of the eight lost is enough
    const one = trackedSubmitFailures(mutate("kanban/GitHubDialog.tsx", (s) => replaceOnce(s, '<div ref={scope.ref} className="px-3 py-2">', '<div className="px-3 py-2">'))).join("\n");
    expect(one).toContain("appears 7 time(s), expected 8");
    expect(strip("kanban/RunPanel.tsx", /textareaRef=\{sendRef\}/g)).toContain("appears 0 time(s), expected 1");
    expect(strip("kanban/DiffDialog.tsx", /\n\s+ref=\{composerRef\}/g)).toContain("appears 0 time(s), expected 1");
    expect(strip("kanban/PlanDialog.tsx", /ref=\{submitScope\.ref\} /g)).toContain("appears 0 time(s), expected 1");
  });

  test("every row names a root, and the roots are counted (R4-S5)", () => {
    for (const t of TRACKED_SUBMITS) {
      expect(t.root).toBeInstanceOf(RegExp);
      expect(t.rootCount).toBeGreaterThan(0);
    }
  });

  // R4-S6: the covered files are not a copy of the table. A file that has a mic must be either tracked above or named here, with
  // the number of `await` and `.then(` it holds today: a new await in an exempt file asks for a decision (is a dictated field
  // cleared or closed after it?) instead of passing unseen.
  const NO_SUBMIT_AFTER_AWAIT: Record<string, { awaits: number; why: string }> = {
    "kanban/CreatePrsDialog.tsx": { awaits: 5, why: "the title boxes are locked while the batch runs, and nothing is cleared or closed after it: the dialog shows the results" },
    "kanban/KanbanFilters.tsx": { awaits: 0, why: "a search box, no submit" },
    "kanban/NewTaskForm.tsx": { awaits: 2, why: "its create handler clears the prompt synchronously, and what waits for the answer puts a refused draft back only where nothing was written meanwhile; the sink keeps words while the panel is collapsed (docs/architecture/dictation.md)" },
    "kanban/PromptComposer.tsx": { awaits: 9, why: "the shared composer holds no submit of its own: every caller is a row above, and its awaits read files and paste data" },
    "kanban/ReplyField.tsx": { awaits: 1, why: "an action of the menu waits for the last dictated words before it reads the field; the boxes around it (QuoteSelectionButton, PageComment) make it read-only until what they send went, so nothing can be dictated into it meanwhile" },
    "kanban/SelectProjectsDialog.tsx": { awaits: 5, why: "a search box, no submit" },
    "pipelines/StepPanel.tsx": { awaits: 1, why: "the one await is a delete confirmation; edits flow up through onChange and the editor's Save is tracked in PipelineEditor.tsx" },
    "projects/AttachDialog.tsx": { awaits: 0, why: "Save hands the text over and closes in the same call, nothing is waited for" },
    "projects/ConnectionDialog.tsx": { awaits: 7, why: "a search box, no submit" },
    "projects/ProjectFields.tsx": { awaits: 2, why: "a form without a submit: every change goes out through onChange, and Create is tracked in NewProjectDialog.tsx" },
    "projects/ProjectMain.tsx": { awaits: 0, why: "Setup saves itself and never clears a box" },
    "settings/AgentProfilesSection.tsx": { awaits: 3, why: "a search box, no submit" },
    "worktrees/WorktreesDialog.tsx": { awaits: 14, why: "a search box over the list, no submit" },
  };
  const awaitsIn = (src: string): number => (src.match(/\bawait\b/g)?.length ?? 0) + (src.match(/\.then\(/g)?.length ?? 0);

  test("every file that has a mic is either tracked above or named as having no submit after an await, and none is listed for a file that is gone (R4-S6)", () => {
    // The primitives (`ui/`, `dictation/`) are the mic itself, not a form that holds one.
    const withMic = Object.entries(REAL)
      .filter(([rel, src]) => !/^(?:ui|dictation)\//.test(rel) && /\bdictate=|\bdictation=|<ProjectFields\b/.test(src))
      .map(([rel]) => rel)
      .sort();
    expect(withMic.length).toBeGreaterThan(15); // the scan saw the app
    const tracked = new Set(TRACKED_SUBMITS.map((t) => t.file));
    const exempt = Object.keys(NO_SUBMIT_AFTER_AWAIT);
    expect(exempt.filter((f) => tracked.has(f))).toEqual([]); // one list or the other
    expect([...tracked, ...exempt].sort()).toEqual(withMic);
  });

  test("an exempt file's awaits are pinned: a new one needs a decision (R4-S6)", () => {
    for (const [file, e] of Object.entries(NO_SUBMIT_AFTER_AWAIT)) {
      expect([file, awaitsIn(REAL[file] ?? "")]).toEqual([file, e.awaits]);
      expect(e.why.length).toBeGreaterThan(10);
    }
    // an untracked clear after an await added to an exempt file is noticed
    const mutated = mutate("pipelines/StepPanel.tsx", (s) => replaceOnce(s, "const handleDelete = async () => {", "const handleDelete = async () => {\n    await Promise.resolve();"));
    expect(awaitsIn(mutated["pipelines/StepPanel.tsx"] ?? "")).not.toBe(NO_SUBMIT_AFTER_AWAIT["pipelines/StepPanel.tsx"]!.awaits);
  });

  test("the files of the table all exist (a handler that is gone is noticed by the declaration count above)", () => {
    for (const f of new Set(TRACKED_SUBMITS.map((t) => t.file))) expect(REAL[f]).toBeDefined();
  });

  test("the tracking call sites per file match the table (a submit added without a row is noticed)", () => {
    for (const file of new Set(TRACKED_SUBMITS.map((t) => t.file))) {
      const expected = TRACKED_SUBMITS.filter((t) => t.file === file).reduce((n, t) => n + t.count, 0);
      const actual = (REAL[file] ?? "").split("\n").filter((l) => TRACK.test(l) && /^\s*const \w+ = /.test(l)).length;
      expect({ file, actual }).toEqual({ file, actual: expected });
    }
  });

  test("the run panel's autosave and draft writes go through the R-S5 rules", () => {
    const run = REAL["kanban/RunPanel.tsx"] ?? "";
    // The autosave effect skips the seeding pass of a task switch, the write path checks the task id.
    expect(run).toMatch(/const verdict = autosaveVerdict\(\{/);
    expect(run).toMatch(/if \(verdict === "seeding"\) \{\s*cancelDraftSaveTimer\(\);\s*return;/);
    expect(run).toMatch(/if \(verdict === "edited"\) \{\s*draftPristineRef\.current = false;/);
    expect(run).toMatch(/draftWriteStillCurrent\(\{\s*writeTaskId: targetTaskId,\s*currentTaskId: taskIdRef\.current,/);
    // And the old unconditional comparison is gone from the effect.
    expect(run).not.toMatch(/if \(!draftsEqual\(next, lastSavedDraftRef\.current\)\) \{\s*draftPristineRef\.current = false;/);
  });

  test("the plan dialog's sink is per plan and per instance, the diff dialog's per task and tab (R-S1)", () => {
    const plan = REAL["kanban/PlanDialog.tsx"] ?? "";
    expect(plan).toContain("const editSinkId = `plan-dialog-edit:${plan.id}:${useId()}`;");
    expect(plan).not.toContain('"plan-dialog-edit"');
    const diff = REAL["kanban/DiffDialog.tsx"] ?? "";
    expect(diff).toContain("const composeSinkId = `diff-dialog-compose:${useId()}:${taskId ?? \"\"}:${repo ?? \"\"}`;");
  });
});

// ---------------------------------------------------------------------------------------------
// R2-M1 (review 2): a tracked submit counts as settled only once React has committed its clear or unmount.
// The behaviour is driven with real components in `lib/dictation/submit-scope.test.tsx`; what only the source
// can say is pinned here: who may call the tracking functions (so a new site cannot bypass the commit wait),
// that the commit probe is mounted by the provider and the provider by the app, and that AdvanceForm, whose
// card keeps its boxes connected during an exit fade, stops taking dictation while it fades.
// ---------------------------------------------------------------------------------------------

const MAINVIEW = import.meta.dir;

function listSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : listSources(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

/** Production files under `src/mainview` (relative) that contain a call matching `re`. */
function callersOf(re: RegExp): string[] {
  return listSources(MAINVIEW)
    .filter((f) => re.test(readFileSync(f, "utf8")))
    .map((f) => path.relative(MAINVIEW, f).split(path.sep).join("/"))
    .sort();
}

describe("R2-M1 the commit wait cannot be bypassed", () => {
  test("only the controller, the scope and the run panel register a write; every form goes through trackSubmit or the scope", () => {
    // `trackDraftWrite` registers the promise as given: only submit-scope (which hands it the commit-waiting copy) and the
    // run panel's draft PUTs (no clear follows them) may call it.
    expect(callersOf(/\btrackDraftWrite\(/)).toEqual(["components/kanban/RunPanel.tsx", "lib/dictation/controller.ts", "lib/dictation/submit-scope.ts"]);
    // `trackSubmit` is the commit-waiting one: these files are the direct callers (the others use `useSubmitScope().track`).
    expect(callersOf(/\btrackSubmit\(/)).toEqual([
      "components/kanban/CreateTaskFromIssueDialog.tsx",
      "components/kanban/DiffDialog.tsx",
      "components/kanban/PullAgentTaskDialog.tsx",
      "components/kanban/ResolveConflictsDialog.tsx",
      "components/kanban/RunPanel.tsx",
      "lib/dictation/submit-scope.ts",
    ]);
  });

  test("trackSubmit registers a copy of the promise that waits for the commit, and hands the caller run()'s own", () => {
    const src = readFileSync(path.join(MAINVIEW, "lib/dictation/submit-scope.ts"), "utf8");
    expect(src).toContain("p.then(afterNextCommit, afterNextCommit)");
    expect(src).toContain("trackDraftWrite(key, committed)");
    expect(src).not.toMatch(/trackDraftWrite\(key, p\)/);
    expect(src).toMatch(/return p;\s*\}/);
  });

  test("the provider mounts the probe and the app mounts the provider", () => {
    expect(readFileSync(path.join(MAINVIEW, "components/dictation/DictationProvider.tsx"), "utf8")).toMatch(/<CommitProbe \/>/);
    expect(readFileSync(path.join(MAINVIEW, "App.tsx"), "utf8")).toMatch(/<DictationProvider \/>/);
  });

  test("AdvanceForm's boxes stop taking dictation while the card fades out, and its submit is tracked", () => {
    const src = REAL["pipelines/PipelineRunView.tsx"] ?? "";
    expect(src).toContain("const present = useIsPresent();");
    expect(src.match(/dictate=\{present \? "prose" : null\}/g)?.length).toBe(2);
    expect(src).not.toMatch(/dictate="prose"/);
  });

  // R4-S1: the pipeline editor's page leaves with an exit fade after a successful Save, with every field still connected.
  test("the pipeline editor's description and the step panel's instructions stop taking dictation while the editor's page leaves (R4-S1)", () => {
    const editor = REAL["pipelines/PipelineEditor.tsx"] ?? "";
    // read in the editor, above the step panel's own AnimatePresence, and passed down
    expect(editor).toContain("const present = useIsPresent();");
    expect(editor).toMatch(/import \{[^}]*\buseIsPresent\b[^}]*\} from "motion\/react"/);
    expect(editor.match(/dictate=\{present \? "title" : null\}/g)?.length).toBe(1);
    expect(editor).toMatch(/<StepPanel[^>]*\n(?:[^\n]*\n)*?\s*present=\{present\}/);
    expect(editor.match(/dictate=\{present \? "prose" : null\}/g)?.length).toBe(1);
    expect(editor).not.toMatch(/dictate="(title|prose)"/);
    const panel = REAL["pipelines/StepPanel.tsx"] ?? "";
    expect(panel.match(/dictate=\{present \? "prose" : null\}/g)?.length).toBe(1);
    expect(panel).not.toMatch(/dictate="prose"/);
    // the hook is NOT read in the panel: there it answers for the panel's own AnimatePresence, which stays present while the page leaves
    expect(panel).not.toMatch(/=\s*useIsPresent\(\)/);
    expect(panel).toMatch(/present = true,/);
  });

  test("the guard fails when the editor's boxes keep dictating through the fade (R4-S1)", () => {
    const editorVs = analyze(mutate("pipelines/PipelineEditor.tsx", (s) => replaceOnce(s, 'dictate={present ? "title" : null}', 'dictate="title"')));
    expect(editorVs.some((v) => v.rule === "inventory" && v.where === "pipelines/PipelineEditor.tsx")).toBe(true);
    const panelVs = analyze(mutate("pipelines/StepPanel.tsx", (s) => replaceOnce(s, 'dictate={present ? "prose" : null}', 'dictate="prose"')));
    expect(panelVs.some((v) => v.rule === "inventory" && v.where === "pipelines/StepPanel.tsx")).toBe(true);
  });

  test("the guard fails when AdvanceForm's boxes keep dictating through the fade", () => {
    const vs = analyze(mutate("pipelines/PipelineRunView.tsx", (s) => replaceOnce(s, 'placeholder="Summary (optional)"\n        className="min-h-[44px] text-xs"\n        dictate={present ? "prose" : null}', 'placeholder="Summary (optional)"\n        className="min-h-[44px] text-xs"\n        dictate="prose"')));
    expect(vs.some((v) => v.rule === "inventory" && v.where === "pipelines/PipelineRunView.tsx")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The sibling forms (WP-H) behave like the send box: a model of each handler's shape (hold the request,
// then clear or close) run through the same `useSubmitScope` key derivation the components use. The
// container is a stand-in whose `querySelectorAll` returns the form's field, as the DOM would.
// ---------------------------------------------------------------------------------------------

// R4-N7: these rows run ONE model (`scopeOver` + `trackSubmit`) with the end-of-submit shape each form named in `FORMS` has. They do
// not mount the components (that is `lib/dictation/submit-scope.test.tsx`, which drives real React state), and that each component
// really calls the wrapper is pinned by the TRACKED_SUBMITS table above.
describe("the hold-then-place rule, run for the end-of-submit shape of each sibling form (a model of each, not the components) (R-M2, WP-H)", () => {
  let h: Harness;
  beforeEach(() => {
    h = setupHarness();
  });
  afterEach(() => {
    teardownHarness();
  });

  const notices = () => getDictationSnapshot().notices.map((n) => n.text);
  const copies = () => getDictationSnapshot().notices.filter((n) => n.action?.type === "copy").map((n) => (n.action as { text: string }).text);

  /** The forms: where each one's submit ends (`closes` = the field unmounts, as a closed dialog or a popped form does). */
  const FORMS = [
    { name: "HumanStepPanel decide (clears the comment, closes the panel)", closes: true, clears: true },
    { name: "PipelineRunView Advance (Purpose and Summary; the reload removes the form)", closes: true, clears: false },
    { name: "SavedPromptsSection save (closes the form)", closes: true, clears: false },
    { name: "AgentProfileFormDialog save (pops the form)", closes: true, clears: false },
    { name: "ResolveConflictsDialog / CreateTaskFromIssueDialog run (closes the dialog)", closes: true, clears: false },
    { name: "PipelineEditor save (the editor stays and rewrites its description)", closes: false, clears: false },
  ] as const;

  /** `track` as the components call it: the keys are the fields found under the container when the submit starts. */
  function scopeOver(field: FakeField) {
    const root = { querySelectorAll: () => [field] } as unknown as ParentNode;
    return <T,>(run: () => Promise<T>): Promise<T> => trackSubmit([...dictatedFieldsIn(root)], run);
  }

  for (const form of FORMS) {
    test(`${form.name}: a failed submit keeps what the user typed and the words join it`, async () => {
      const field = new FakeField("what the user typed");
      field.focus();
      const track = scopeOver(field);
      const transcribing = await dictateAndStop(h, field);
      const request = deferred<void>();
      const submit = track(async () => {
        await request.promise;
      }).catch(() => undefined);
      transcribing.resolve(said("and one more thing"));
      await flush();
      expect(field.value).toBe("what the user typed"); // held while the request is in flight
      request.reject(new Error("503")); // the submit failed: the form keeps its text
      await submit;
      await flush();
      expect(field.value).toBe("what the user typed and one more thing");
      expect(notices()).toEqual([]);
    });

    test(`${form.name}: ${form.closes ? "when the submit closes the form the words end in the discarded notice with Copy" : "the words land after the rewrite"}`, async () => {
      const field = new FakeField("what the user typed");
      field.focus();
      const track = scopeOver(field);
      const transcribing = await dictateAndStop(h, field);
      const request = deferred<void>();
      const submit = track(async () => {
        await request.promise;
        if (form.closes) field.isConnected = false;
        else {
          field.value = "what the user typed"; // setDescription(trimmed): the box is rewritten from the request
          field.selectionStart = field.selectionEnd = field.value.length;
        }
      });
      transcribing.resolve(said("late words"));
      await flush();
      expect(field.value).toBe("what the user typed");
      request.resolve();
      await submit;
      await flush();
      if (form.closes) {
        expect(copies()).toEqual(["late words"]);
        expect(notices()).toEqual(["The field was closed before the text arrived."]);
      } else {
        expect(field.value).toBe("what the user typed late words");
        expect(notices()).toEqual([]);
      }
    });

    test(`${form.name}: a submit with nothing dictated is not delayed`, async () => {
      const field = new FakeField("typed");
      field.focus();
      const track = scopeOver(field);
      const timersBefore = h.clock.timers.length;
      let ran = false;
      const submit = track(async () => {
        ran = true;
      });
      expect(ran).toBe(true); // run() is called synchronously, before anything is registered
      await submit;
      expect(h.clock.timers.length).toBeLessThanOrEqual(timersBefore);
      expect(field.value).toBe("typed");
    });
  }

  test("a transcript for a field outside the submitting form is not held", async () => {
    const mine = new FakeField("mine");
    const other = new FakeField("other");
    other.focus();
    const track = scopeOver(mine);
    const transcribing = await dictateAndStop(h, other);
    const request = deferred<void>();
    void track(() => request.promise);
    transcribing.resolve(said("elsewhere"));
    await flush();
    expect(other.value).toBe("other elsewhere");
    request.resolve();
  });
});

// ---------------------------------------------------------------------------------------------
// R-M1 sibling: "Suggest change" in a pull request's inline comment box turns the field's `dictate`
// into `null` (a code suggestion is code, not prose). The primitive then stops rendering
// `data-dictation-kind`; the controller must treat that as the field no longer taking dictation,
// not let the speech land in the code suggestion.
// ---------------------------------------------------------------------------------------------

describe("the inline diff comment box when 'Suggest change' is ticked mid-dictation (R-M1)", () => {
  let h: Harness;
  beforeEach(() => {
    h = setupHarness();
  });
  afterEach(() => {
    teardownHarness();
  });

  const notices = () => getDictationSnapshot().notices.map((n) => n.text);

  test("the field really toggles `dictate` between a kind and null, and nothing else about it changes", () => {
    const src = REAL["kanban/GitHubDialog.tsx"] ?? "";
    const box = findOne(src, "Textarea", 'dictate={suggestMode ? null : "prose"}');
    expect(attrOf(box, "disabled")?.value).toBe("submitting");
    expect(attrOf(box, "value")?.value).toBe("draft");
  });

  test("ticked while recording: the session is cancelled with a notice, the mic is released and nothing is inserted", async () => {
    const field = new FakeField("const total = 1;");
    field.focus();
    await startRecording(h, field);
    expect(getDictationPhase()).toBe("recording");
    field.dataset.dictationKind = undefined; // React drops the attribute when `dictate` becomes null
    await h.clock.advance(400);
    expect(getDictationPhase()).toBe("idle");
    expect(h.caps[0]!.released).toBe(true);
    expect(h.transcribes.length).toBe(0);
    expect(notices()).toContain("Dictation was cancelled because the field no longer takes dictation.");
    expect(field.value).toBe("const total = 1;");
  });

  test("ticked while transcribing: the words that arrive are not inserted into the suggestion", async () => {
    const field = new FakeField("const total = 1;");
    field.focus();
    await startRecording(h, field);
    stopDictation();
    await flush();
    expect(h.transcribes.length).toBe(1);
    field.dataset.dictationKind = undefined;
    await h.clock.advance(400);
    h.transcribes[0]!.resolve(said("rename it to sum"));
    await flush();
    expect(getDictationPhase()).toBe("idle");
    expect(field.value).toBe("const total = 1;");
    expect(notices()).toContain("Dictation was cancelled because the field no longer takes dictation.");
  });

  test("positive control: left alone, the same recording lands in the box", async () => {
    const field = new FakeField("looks good");
    field.focus();
    await startRecording(h, field);
    stopDictation();
    await flush();
    await h.clock.advance(400);
    h.transcribes[0]!.resolve(said("but rename it"));
    await flush();
    expect(field.value).toBe("looks good but rename it");
  });
});
