/**
 * The cards of a Claude agent host (docs/plans/agent-host-claude-sdk.md §7.4, P8, F6, F7): what a request the host holds
 * open looks like to the user, and what each row of a card means to Claude. Pure: no database, no driver state, so the
 * same builders serve the live card, the card a restart re-creates from the host's log, and the tests.
 *
 *   permission  Yes / Yes, and don't ask again for <tool> (only when Claude offered a rule to remember) / No
 *   plan        Yes, and use auto mode / Yes, manually approve edits / Tell Claude what to change
 *   question    one question per entry, an option or a typed answer, plus a note that rides as the answer's note (F7)
 *   MCP form    the form's own fields as questions; MCP link: the link and two rows
 *
 * A refusal ("No", "Tell Claude what to change", Skip) is Claude Code's own rejection sentence and ends the turn, as the
 * terminal's does, so Claude waits for the user to say what to do next instead of trying again.
 */

import { createHash } from "node:crypto";
import { CLAUDE_REJECT_MESSAGE } from "./claude-sdk-options.ts";
import type { AskQuestion, AskQuestionsAnswer, TmuxPromptChoice } from "./interactions.ts";
import type { ClaudeAnswer } from "./host/protocol.ts";

/** The exact labels of today's cards (P8). */
export const CLAUDE_CARD_LABELS = {
  yes: "Yes",
  no: "No",
  planAuto: "Yes, and use auto mode",
  planManual: "Yes, manually approve edits",
  planRevise: "Tell Claude what to change",
  linkContinue: "I opened the link",
  linkDecline: "Decline",
  formDecline: "Decline",
} as const;

function uuidShape(h: string): string {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The card id of a host's request: the same on every restart, so the same card comes back (§3.3). */
export function hostCardId(hostId: string, req: string): string {
  return uuidShape(createHash("sha1").update(`${hostId}\0${req}`).digest("hex"));
}

/** The card id of the folder-trust question of a run: the same on every restart, so the same card comes back (§7.3). */
export function trustCardId(runId: string): string {
  return uuidShape(createHash("sha1").update(`trust\0${runId}`).digest("hex"));
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** What a card's rows mean: the key the card shows, to the answer the host takes. */
export type CardKeys = Record<string, ClaudeAnswer>;

export interface PromptCard {
  paneText: string;
  choices: TmuxPromptChoice[];
  keys: CardKeys;
}

/** A readable summary of what a permission request is for, for the card's text. */
export function permissionText(payload: Record<string, unknown>): string {
  const tool = str(payload.displayName) ?? str(payload.toolName) ?? "a tool";
  const input = rec(payload.input);
  const detail = input ? str(input.command) ?? str(input.file_path) ?? str(input.url) ?? str(input.pattern) : undefined;
  const title = str(payload.title);
  return [title ?? `Claude wants to use ${tool}`, detail ? `\n${detail}` : "", str(payload.description) ? `\n${str(payload.description)}` : ""].join("");
}

/** The refusal every "No" sends: Claude Code's own sentence, and the turn ends (`interrupt`). */
const REFUSAL: ClaudeAnswer = { decision: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true };

/** A tool permission: Yes, "always" only when Claude offered rules to remember, No. */
export function buildPermissionCard(payload: Record<string, unknown>): PromptCard {
  const suggestions = Array.isArray(payload.suggestions) ? payload.suggestions : [];
  const choices: TmuxPromptChoice[] = [{ key: "1", label: CLAUDE_CARD_LABELS.yes }];
  const keys: CardKeys = { "1": { decision: "allow" } };
  if (suggestions.length > 0) {
    choices.push({ key: "2", label: `Yes, and don't ask again for ${str(payload.displayName) ?? str(payload.toolName) ?? "this"}` });
    keys["2"] = { decision: "allow", always: true };
  }
  const noKey = String(choices.length + 1);
  choices.push({ key: noKey, label: CLAUDE_CARD_LABELS.no });
  keys[noKey] = REFUSAL;
  return { paneText: permissionText(payload), choices, keys };
}

/** An ExitPlanMode plan: three rows; the third refuses the plan the same way a "No" does. */
export function buildPlanCard(payload: Record<string, unknown>): PromptCard {
  const input = rec(payload.input) ?? {};
  return {
    paneText: `${str(input.plan) ?? "Claude has a plan"}\n\n${CLAUDE_CARD_LABELS.planAuto}\n${CLAUDE_CARD_LABELS.planManual}`,
    choices: [
      { key: "1", label: CLAUDE_CARD_LABELS.planAuto },
      { key: "2", label: CLAUDE_CARD_LABELS.planManual },
      { key: "3", label: CLAUDE_CARD_LABELS.planRevise },
    ],
    keys: {
      "1": { decision: "approve", mode: "auto" },
      "2": { decision: "approve", mode: "default" },
      "3": REFUSAL,
    },
  };
}

/** An MCP server's link (browser sign-in): the link in the card's text, "I opened the link" or Decline. */
export function buildLinkCard(payload: Record<string, unknown>): PromptCard {
  const server = str(payload.serverName);
  const lines = [str(payload.title) ?? (server ? `${server} asks you to open a link` : "An MCP server asks you to open a link"), str(payload.message), str(payload.url)];
  return {
    paneText: lines.filter((l): l is string => l !== undefined).join("\n"),
    choices: [
      { key: "1", label: CLAUDE_CARD_LABELS.linkContinue },
      { key: "2", label: CLAUDE_CARD_LABELS.linkDecline },
    ],
    keys: { "1": { action: "accept" }, "2": { action: "decline" } },
  };
}

/** An AskUserQuestion: its questions, as the card shows them. */
export function buildQuestions(payload: Record<string, unknown>): AskQuestion[] {
  const input = rec(payload.input) ?? {};
  const qs = Array.isArray(input.questions) ? input.questions : [];
  return qs.map((q) => {
    const o = rec(q) ?? {};
    return {
      question: str(o.question) ?? "",
      ...(str(o.header) ? { header: str(o.header) } : {}),
      multiSelect: o.multiSelect === true,
      options: (Array.isArray(o.options) ? o.options : []).map((x) => {
        const opt = rec(x) ?? {};
        return { label: str(opt.label) ?? "", ...(str(opt.description) ? { description: str(opt.description) } : {}), ...(str(opt.preview) ? { preview: str(opt.preview) } : {}) };
      }),
    };
  });
}

export type QuestionAnswerResult = { ok: true; answer: ClaudeAnswer } | { ok: false; error: string };

/**
 * The answer to an AskUserQuestion: Skip is the refusal; otherwise one entry per question, the picked options or the typed
 * answer, and (when both were given) the typed text rides as that question's note (F7). Nothing is added to anyone's words.
 */
export function questionAnswer(questions: readonly string[], body: { answers?: AskQuestionsAnswer["answers"]; skip?: boolean }): QuestionAnswerResult {
  if (body.skip === true) return { ok: true, answer: REFUSAL };
  const answers: Record<string, string> = {};
  const annotations: Record<string, { notes?: string }> = {};
  const given = body.answers ?? [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const a = given[i];
    if (!a) return { ok: false, error: "answers required" };
    const picked = a.selected.join(", ");
    const custom = a.custom?.trim();
    if (!picked && !custom) return { ok: false, error: "answers required" };
    answers[q] = picked || (custom as string);
    if (picked && custom) annotations[q] = { notes: custom };
  }
  return { ok: true, answer: { answers, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) } };
}

/** What an MCP form asks, as questions, and how its answers become the form's content. */
export interface FormCard {
  title: string;
  questions: AskQuestion[];
  /** The form's field names, in the same order as `questions`. */
  fields: string[];
  /** Per field: its JSON type (`string`, `number`, `integer`, `boolean`, `array`), for turning typed text back into a value. */
  types: string[];
}

/** An MCP form: one question per field of its schema (an enum or a boolean offers its values; anything else takes typed text). */
export function buildFormCard(payload: Record<string, unknown>): FormCard {
  const schema = rec(payload.requestedSchema) ?? {};
  const props = rec(schema.properties) ?? {};
  const fields: string[] = [];
  const types: string[] = [];
  const questions: AskQuestion[] = [];
  for (const [name, raw] of Object.entries(props)) {
    const p = rec(raw) ?? {};
    const type = str(p.type) ?? "string";
    const enumValues = Array.isArray(p.enum) ? p.enum.map((v) => String(v)) : null;
    const names = Array.isArray(p.enumNames) ? p.enumNames.map((v) => String(v)) : null;
    // A list field of fixed choices (`items.enum`) is a multi-select; the picks come back as a list.
    const items = rec(p.items) ?? {};
    const itemValues = type === "array" && Array.isArray(items.enum) ? items.enum.map((v) => String(v)) : null;
    const itemNames = type === "array" && Array.isArray(items.enumNames) ? items.enumNames.map((v) => String(v)) : null;
    const options = type === "boolean"
      ? [{ label: "Yes" }, { label: "No" }]
      : enumValues
        ? enumValues.map((v, i) => ({ label: names?.[i] ?? v }))
        : itemValues
          ? itemValues.map((v, i) => ({ label: itemNames?.[i] ?? v }))
          : [];
    fields.push(name);
    types.push(type);
    questions.push({
      question: str(p.title) ?? name,
      ...(str(p.description) ? { header: str(p.description) } : {}),
      multiSelect: itemValues !== null,
      options,
      allowCustom: options.length === 0,
    });
  }
  const server = str(payload.serverName);
  return { title: str(payload.message) ?? (server ? `${server} asks for input` : "An MCP server asks for input"), questions, fields, types };
}

/** The answer to an MCP form: Skip declines it; otherwise each field's value, typed back from its text. */
export function formAnswer(card: FormCard, payload: Record<string, unknown>, body: { answers?: AskQuestionsAnswer["answers"]; skip?: boolean }): QuestionAnswerResult {
  if (body.skip === true) return { ok: true, answer: { action: "decline" } };
  const props = rec(rec(payload.requestedSchema)?.properties) ?? {};
  const required = new Set(Array.isArray(rec(payload.requestedSchema)?.required) ? (rec(payload.requestedSchema)!.required as unknown[]).map((v) => String(v)) : []);
  const content: Record<string, unknown> = {};
  const given = body.answers ?? [];
  for (let i = 0; i < card.fields.length; i += 1) {
    const name = card.fields[i]!;
    const a = given[i];
    if (!a) return { ok: false, error: "answers required" };
    const type = card.types[i];
    const p = rec(props[name]) ?? {};
    if (type === "array") {
      // A list keeps its type: each pick (or each comma-separated typed entry) is one item, mapped back through the item enum.
      const items = rec(p.items) ?? {};
      const values = Array.isArray(items.enum) ? items.enum : null;
      const itemNames = Array.isArray(items.enumNames) ? items.enumNames.map((v) => String(v)) : null;
      const picks = a.selected.length > 0 ? a.selected : (a.custom ?? "").split(",").map((v) => v.trim()).filter((v) => v !== "");
      if (picks.length === 0) {
        if (required.has(name)) return { ok: false, error: `"${card.questions[i]?.question ?? name}" is required` };
        continue;
      }
      content[name] = picks.map((v) => {
        if (!values) return v;
        const at = itemNames ? itemNames.indexOf(v) : -1;
        return at >= 0 ? values[at] : (values.find((x) => String(x) === v) ?? v);
      });
      continue;
    }
    const text = a.selected.length > 0 ? a.selected[0]! : (a.custom ?? "").trim();
    if (text === "") {
      // An optional field left empty stays out of the content; a required one is never sent empty (the card stays open).
      if (required.has(name)) return { ok: false, error: `"${card.questions[i]?.question ?? name}" is required` };
      continue;
    }
    const enumValues = Array.isArray(p.enum) ? p.enum : null;
    const names = Array.isArray(p.enumNames) ? p.enumNames.map((v) => String(v)) : null;
    if (enumValues) {
      const at = names ? names.indexOf(text) : -1;
      content[name] = at >= 0 ? enumValues[at] : (enumValues.find((v) => String(v) === text) ?? text);
    } else if (type === "boolean") {
      content[name] = text === "Yes";
    } else if (type === "number" || type === "integer") {
      const n = Number(text);
      if (!Number.isFinite(n)) return { ok: false, error: `"${text}" is not a number` };
      content[name] = type === "integer" ? Math.trunc(n) : n;
    } else {
      content[name] = text;
    }
  }
  return { ok: true, answer: { action: "accept", content } };
}
