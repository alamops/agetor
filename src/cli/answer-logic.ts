import type { AnyRequest, AskQuestion, AskQuestionsRequest, FxPermissionRequest, TmuxPromptRequest } from "../bun/interactions.ts";
import { joinAnswerNote, REPLY_TEXT_MAX } from "../shared/answer-note.ts";
import { oauthCodeErrorText, validateOAuthCode } from "../shared/oauth-code.ts";
import { escapeFreeText } from "../shared/terminal-text.ts";
import { flagValue } from "./args.ts";

/** Sentinel option value for the "type a free-text answer" choice — distinctive
 *  enough that it can't collide with a real option label. Used by `agetor
 *  answer` as the @clack option value; the dashboard overlay handles "Other"
 *  via its own row + text field and never puts the sentinel in its picks. */
export const CUSTOM_OPTION = "__agetor_custom__";

/**
 * Assemble one AskUserQuestion answer from picked option labels plus optional
 * custom free-text. Strips the {@link CUSTOM_OPTION} sentinel from `picks` and
 * trims the custom text. Returns `null` when the result would be empty — the
 * contract requires at least one of `selected` / `custom` per question.
 * A single choice with both is an option plus a note: they travel together in
 * one answer and the core joins them (`joinAnswerNote`, src/shared/answer-note.ts),
 * so nothing here writes the joined text.
 */
export function buildAskAnswer(
  picks: string[],
  custom: string | null,
): { selected: string[]; custom?: string } | null {
  const selected = picks.filter((p) => p !== CUSTOM_OPTION);
  const text = custom?.trim() ?? "";
  if (selected.length === 0 && text === "") return null;
  return text ? { selected, custom: text } : { selected };
}

/** Whether a question takes typed text, for the note box and the Other row. A
 *  form question (OpenCode, Antigravity) says so itself; Claude and Cursor
 *  questions always do. A question that takes none shows no box. */
export function askQuestionTakesText(req: AskQuestionsRequest, q: AskQuestion): boolean {
  return isFormAsk(req) ? q.allowCustom === true : true;
}

/** Why the core would refuse this typed text for its length, or null. The core
 *  checks only once every question is answered, too late to fix an earlier one.
 *  Claude's card has no limit (long text goes out as a message); on a form card a
 *  single choice's option counts too, because the core joins it with the note. */
export function askTextTooLong(req: AskQuestionsRequest, q: AskQuestion, pickedLabel: string | undefined, text: string): string | null {
  if (req.source !== "cursor" && !isFormAsk(req)) return null;
  const note = text.trim();
  const joined = isFormAsk(req) && !q.multiSelect && pickedLabel !== undefined;
  const length = joined ? joinAnswerNote(pickedLabel, note).length : note.length;
  if (length <= REPLY_TEXT_MAX) return null;
  return `Too long: ${length} characters${joined ? " with the option" : ""}, the limit is ${REPLY_TEXT_MAX}. Shorten it and press Enter again.`;
}

/** The option positions a dashboard note (`n`) belongs to, or null when the
 *  highlighted row is not an option (Other, Skip). Single choice: the
 *  highlighted option. Multiple choice: the ticked rows in tick order, plus the
 *  highlighted one when it is not ticked yet. */
export function noteTargetIndexes(
  multi: boolean,
  optionCount: number,
  cursor: number,
  toggled: ReadonlySet<number>,
): number[] | null {
  if (cursor < 0 || cursor >= optionCount) return null;
  if (!multi) return [cursor];
  const ticked = [...toggled].filter((i) => i < optionCount);
  return ticked.includes(cursor) ? ticked : [...ticked, cursor];
}

/** The line printed for an answer the core accepted the request for but did not
 *  deliver (`ok: false`): the server's own `reason` (or `error`), escaped, or
 *  `fallback` when it sent none. The reason may name a note the card saved to
 *  the Messages tray, so it is shown as written. An answer that could not be saved
 *  there (`unsavedAnswer`) follows it, so the words can be copied. */
export function askAnswerFailureText(res: { reason?: string; error?: string; unsavedAnswer?: string }, fallback: string): string {
  const text = res.unsavedAnswer ? `${res.reason ?? fallback}: ${res.unsavedAnswer}` : res.reason ?? res.error;
  return text !== undefined && text.trim() !== "" ? escapeFreeText(text) : fallback;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * OpenCode cards (docs/architecture/harness-opencode.md): a permission card
 * whose Reject may carry a reason, and a question card with per-question typed
 * text and a Skip that may carry a reason. An Antigravity question
 * (docs/architecture/harness-antigravity.md) is the same form card, and its
 * Skip takes no reason. Shared by `agetor answer` and the dashboard's
 * AnswerOverlay.
 * ────────────────────────────────────────────────────────────────────────── */

/** Printed when an OpenCode permission is rejected with no reason: the action
 *  is skipped and the agent continues without it (the core sends OpenCode the
 *  one space it needs to keep the turn going; a typed reason goes to the agent
 *  as written). OpenCode also declines the session's other pending requests. */
export const OPENCODE_REJECT_NO_REASON_NOTICE =
  "Rejected without a reason: the action is skipped and the agent continues without it. " +
  "Rejecting also declines the agent's other pending requests in this session.";

/** The reason prompt of an OpenCode Reject (`agetor answer`). */
export const OPENCODE_REJECT_REASON_PROMPT =
  "Reason (empty skips this action; the agent continues; a reason is passed to the agent)";

/** The permission card's Reject option id (`opencodePermissionOptions`). */
export const OPENCODE_REJECT_OPTION = "reject";

/** An OpenCode permission card whose Reject takes a reason. */
export function isOpencodePermission(req: AnyRequest): req is FxPermissionRequest & { harness: "opencode" } {
  return req.kind === "fx_permission" && req.harness === "opencode";
}

/** A question form card (OpenCode or Antigravity): answered by option id,
 *  typed text only where a question takes it, and a Skip. */
export function isFormAsk(req: AnyRequest): req is AskQuestionsRequest & { source: "opencode" | "antigravity" } {
  return req.kind === "ask_questions" && (req.source === "opencode" || req.source === "antigravity");
}

/** The `agetor answer` flags. */
export interface AnswerArgs {
  ref?: string;
  /** `--reason <text>` (empty after trimming = none given). */
  reason?: string;
  /** `--skip`: skip a question form (OpenCode or Antigravity) without the picker. */
  skip: boolean;
}

/** Pure parser for `agetor answer <task-id> [--reason <text>] [--skip]`. The
 *  first non-flag argument is the task ref; an unknown flag is ignored, like
 *  the sibling commands. */
export function parseAnswerArgs(args: string[]): AnswerArgs {
  const o: AnswerArgs = { skip: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--reason") o.reason = flagValue(args, ++i, a);
    else if (a === "--skip") o.skip = true;
    else if (!a.startsWith("-") && o.ref === undefined) o.ref = a;
  }
  return o;
}

/** Refuse a flag combination before any card is shown or answered, so an
 *  earlier card is never answered and a later one refused. `--reason` must be
 *  something every pending card can use (an OpenCode permission, where it goes
 *  with Reject, or an OpenCode question with `--skip`); `--skip` skips OpenCode
 *  and Antigravity questions only, and an Antigravity question takes no reason.
 *  A `--reason` with several permission cards pending is refused too. Returns
 *  the error text, or null. */
export function answerFlagsError(pending: readonly AnyRequest[], o: AnswerArgs): string | null {
  if (o.skip && !pending.every(isFormAsk)) return "--skip only skips an OpenCode or Antigravity question";
  if (o.reason === undefined) return null;
  // A reason rides one Reject. With several permission cards pending, Reject on
  // one then Allow on the next would fail after the first was already answered,
  // so refuse up front and let the user answer them one at a time.
  if (pending.filter(isOpencodePermission).length > 1) {
    return "--reason applies to one permission request, but several are pending — answer without --reason (it is asked for on Reject)";
  }
  for (const req of pending) {
    if (isOpencodePermission(req)) {
      if (o.skip) return "--reason with --skip applies to an OpenCode question, not a permission request";
    } else if (isFormAsk(req)) {
      // Asked first: telling the user to add --skip to a card that takes no
      // reason either way would send them round twice.
      const name = req.source === "antigravity" ? "Antigravity" : "OpenCode";
      if (req.allowReason !== true) return `this ${name} question takes no reason`;
      if (!o.skip) return "--reason on an OpenCode question needs --skip (an answered question takes no reason)";
    } else {
      return "--reason applies only to an OpenCode permission request (with Reject) or a skipped OpenCode question";
    }
  }
  return null;
}

/** The body to POST for an OpenCode permission answer. `--reason` rides only
 *  with Reject; Allow once / Always allow with one is refused before sending.
 *  A reason that is empty after trimming is omitted. */
export function planOpencodePermissionReply(
  optionId: string,
  reason: string | undefined,
): { ok: true; body: { optionId: string; message?: string } } | { ok: false; error: string } {
  const text = reason?.trim() ?? "";
  if (optionId !== OPENCODE_REJECT_OPTION) {
    if (text !== "") return { ok: false, error: "--reason can only be used when rejecting, not with Allow once or Always allow" };
    return { ok: true, body: { optionId } };
  }
  return { ok: true, body: text !== "" ? { optionId, message: text } : { optionId } };
}

/** The `Other — type an answer` and `Skip` picker rows of a form question
 *  (OpenCode or Antigravity). A model-chosen option id or label can equal any
 *  string, so the option rows are NUMBERS (their index in `q.options`) and
 *  these two stay strings: no option row can collide with either sentinel. */
export const OPENCODE_SKIP_CHOICE = "__opencode_skip__";

/** What one form question's picker value means: an option index, or a sentinel. */
export type OpencodeAskChoice = number | typeof CUSTOM_OPTION | typeof OPENCODE_SKIP_CHOICE;

/** The entry both builders assemble: labels (older readers), option ids, typed text. */
type OpencodeAskEntry = { selected: string[]; selectedOptionIds?: string[]; custom?: string };
type OpencodeAskResult = { ok: true; entry: OpencodeAskEntry } | { ok: false; error: string };

/** The shared tail: validate the typed text against the question and emit the entry. */
function assembleOpencodeEntry(
  q: AskQuestion,
  picked: ReadonlyArray<{ label: string; id?: string }>,
  text: string | undefined,
): OpencodeAskResult {
  if (text !== undefined && q.allowCustom !== true) {
    return { ok: false, error: "This question does not take a typed answer — pick an option." };
  }
  const ids = picked.every((o) => o.id !== undefined) ? picked.map((o) => o.id!) : undefined;
  return {
    ok: true,
    entry: {
      selected: picked.map((o) => o.label),
      ...(ids && ids.length > 0 ? { selectedOptionIds: ids } : {}),
      ...(text !== undefined ? { custom: text } : {}),
    },
  };
}

/** One form question's answer from the picks (option ids, plus
 *  {@link CUSTOM_OPTION} for the typed-text row) and the typed text. Ids go
 *  out as `selectedOptionIds` (the labels too, for older readers). Typed text
 *  needs the question's `allowCustom`; next to a single-select pick it is a
 *  note the core joins to the option. A pick equal to {@link CUSTOM_OPTION} is the
 *  typed-text row, so a caller whose picks may hold a model-chosen id uses
 *  {@link buildOpencodeAnswerByIndex} instead. */
export function buildOpencodeAnswer(q: AskQuestion, picks: string[], custom: string | null): OpencodeAskResult {
  const base = buildAskAnswer(picks, custom);
  if (!base) return { ok: false, error: "Pick an option or type an answer." };
  const picked = base.selected.map((pick) => {
    const o = q.options.find((opt) => (opt.id ?? opt.label) === pick);
    return o ? { label: o.label, id: o.id } : { label: pick };
  });
  return assembleOpencodeEntry(q, picked, base.custom);
}

/** Like {@link buildOpencodeAnswer} for `agetor answer`'s picker, whose option
 *  rows are indexes into `q.options` (see {@link OpencodeAskChoice}): an option
 *  whose id or label is `__agetor_custom__` or `__opencode_skip__` is still
 *  just an option, and two options sharing an id or label stay distinct. The
 *  {@link OPENCODE_SKIP_CHOICE} row is the caller's to handle before this. */
export function buildOpencodeAnswerByIndex(
  q: AskQuestion,
  choices: ReadonlyArray<OpencodeAskChoice>,
  custom: string | null,
): OpencodeAskResult {
  const text = custom?.trim() || undefined;
  const picked = choices.flatMap((ch) => {
    if (typeof ch !== "number") return [];
    const o = q.options[ch];
    return o ? [{ label: o.label, id: o.id }] : [];
  });
  if (picked.length === 0 && text === undefined) return { ok: false, error: "Pick an option or type an answer." };
  return assembleOpencodeEntry(q, picked, text);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * tmux_prompt cards (docs/plans/claude-enter-to-confirm-prompts.md T12): a
 * choice card (one row per choice + Reject / Esc), an Enter-only card (Continue
 * + Reject / Esc) and the OAuth code card (one masked text field, no rows).
 * Shared by `agetor answer` and the dashboard's AnswerOverlay.
 * ────────────────────────────────────────────────────────────────────────── */

export const TMUX_ENTER_VALUE = "__enter__";
export const TMUX_REJECT_VALUE = "__reject__";

/** What a tmux card asks of the user (absent ≡ a choice card). */
export function tmuxCardKind(req: Pick<TmuxPromptRequest, "answerKind">): "choice" | "enter" | "code" {
  return req.answerKind === "enter" || req.answerKind === "code" ? req.answerKind : "choice";
}

/** The pick list for a tmux card. A code card has none (free text only). */
export function tmuxCardRows(req: TmuxPromptRequest): Array<{ value: string; label: string }> {
  const kind = tmuxCardKind(req);
  if (kind === "code") return [];
  if (kind === "enter") {
    return [
      { value: TMUX_ENTER_VALUE, label: "Continue (press Enter)" },
      { value: TMUX_REJECT_VALUE, label: "Reject / Esc" },
    ];
  }
  return [...req.choices.map((ch) => ({ value: ch.key, label: ch.label })), { value: TMUX_REJECT_VALUE, label: "Reject / Esc" }];
}

/** The answer-route body for a picked row. */
export function tmuxAnswerBody(value: string): { enter: true } | { reject: true } | { key: string } {
  if (value === TMUX_ENTER_VALUE) return { enter: true };
  if (value === TMUX_REJECT_VALUE) return { reject: true };
  return { key: value };
}

/** Validate a typed OAuth code locally (the route validates again): the fixed
 *  sentence on failure, never the value. */
export function tmuxCodeProblem(raw: string): string | null {
  const r = validateOAuthCode(raw);
  return r.ok ? null : oauthCodeErrorText(r.error);
}

/** The hint line for a card that was re-registered after a refused confirm. */
export const TMUX_HELD_HINT = "Claude didn't take the first keypress — choose again.";

/** The sentence for an answer the route refused (never echoes a typed code).
 *  `body` is the refusal's JSON body: its `code` tells the 409s apart. */
export function tmuxAnswerFailure(status: number, message: string | undefined, body?: unknown): string {
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  if (status === 409 && code === "answer-in-flight") return "this prompt is already being answered elsewhere — nothing was sent";
  if (status === 409 && code === "field-not-empty") return message || "Claude's code field already has text in it";
  if (status === 409) return "the prompt changed — run `agetor answer` again";
  if (status === 410) return "the session is gone — start the task again";
  return message || "failed to answer";
}
