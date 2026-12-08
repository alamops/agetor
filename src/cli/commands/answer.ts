import * as p from "@clack/prompts";
import { getClient, type Flags } from "../context.ts";
import { usageError } from "../usage.ts";
import { resolveTask } from "../resolve.ts";
import { c, out, isTTY } from "../output.ts";
import { ApiError, type AgetorClient } from "../api-client.ts";
import type {
  AskQuestionsRequest,
  TmuxPromptRequest,
  FxPermissionRequest,
} from "../../bun/interactions.ts";
import type { Task, TmuxPromptAnswerBody } from "../../shared/types.ts";
import {
  answerFlagsError,
  askAnswerFailureText,
  askQuestionTakesText,
  buildAskAnswer,
  buildOpencodeAnswerByIndex,
  CUSTOM_OPTION,
  isFormAsk,
  isOpencodePermission,
  OPENCODE_REJECT_NO_REASON_NOTICE,
  OPENCODE_REJECT_OPTION,
  OPENCODE_REJECT_REASON_PROMPT,
  OPENCODE_SKIP_CHOICE,
  parseAnswerArgs,
  tmuxAnswerBody,
  tmuxAnswerFailure,
  tmuxCardKind,
  tmuxCardRows,
  tmuxCodeProblem,
  TMUX_HELD_HINT,
  type OpencodeAskChoice,
  planOpencodePermissionReply,
  type AnswerArgs,
} from "../answer-logic.ts";
import { escapeControlChars, escapeFreeText, truncateText } from "../../shared/terminal-text.ts";
import { cursorAskOptionChoiceLabel, cursorAskOptionValue, cursorAskPicksFromValues } from "../../shared/cursor-ask.ts";

const CURSOR_SKIP = "__cursor_skip__";

/** A pipeline task's hidden step and helper tasks, or none when the lookup
 *  fails — answering never depends on it. */
async function hiddenTasksOf(client: AgetorClient, parentId: string): Promise<Task[]> {
  try {
    return (await client.getPipelineRun(parentId)).steps;
  } catch {
    return [];
  }
}

/** `step task <id>` or `helper task <id>`; just `task <id>` for one the lookup
 *  didn't return, which could be either. */
function hiddenTaskText(hidden: Task[], taskId: string): string {
  const owner = hidden.find((t) => t.id === taskId);
  const noun = !owner ? "task" : owner.helperOfTaskId ? "helper task" : "step task";
  return `${noun} ${taskId.slice(0, 8)}`;
}

export async function cmdAnswer(args: string[], flags: Flags): Promise<void> {
  const opts = parseAnswerArgs(args);
  if (!opts.ref) throw usageError("answer");
  // `--skip` needs no picker, so it also works from a script.
  if (!isTTY && !opts.skip) {
    throw new Error("agetor answer needs an interactive terminal (TTY)");
  }
  const client = await getClient(flags);
  const task = await resolveTask(client, opts.ref);
  const pending = await client.pendingInteractions(task.id);
  if (pending.length === 0) {
    out(c.dim("nothing pending for this task"));
    return;
  }
  const flagError = answerFlagsError(pending, opts);
  if (flagError) throw new Error(flagError);

  const hidden = pending.some((req) => req.taskId !== task.id) ? await hiddenTasksOf(client, task.id) : [];
  for (const req of pending) {
    // A pipeline parent's pending list aggregates its hidden step and helper
    // tasks' cards — say which one this belongs to when it isn't the task the
    // user named.
    if (req.taskId !== task.id) out(c.dim(`↳ on ${hiddenTaskText(hidden, req.taskId)}`));
    if (isFormAsk(req)) {
      const ok = await answerFormAsk(client, req, opts);
      if (!ok) return;
    } else if (req.kind === "ask_questions") {
      const ok = await answerAsk(client, req);
      if (!ok) return; // cancelled
    } else if (req.kind === "tmux_prompt") {
      const ok = await answerTmux(client, req);
      if (!ok) return;
    } else if (isOpencodePermission(req)) {
      const ok = await answerOpencodePermission(client, req, opts);
      if (!ok) return;
    } else {
      const ok = await answerFx(client, req);
      if (!ok) return;
    }
  }
}

/** Prompt for a reason, which may stay empty. Returns null on cancel. */
async function promptReason(message: string): Promise<string | null> {
  const text = await p.text({ message, placeholder: "leave empty for none" });
  if (p.isCancel(text)) return null;
  return (text as string).trim();
}

/** An OpenCode permission request: Allow once / Always allow / Reject, with
 *  the reason (`--reason`, else asked for) riding Reject only. */
async function answerOpencodePermission(
  client: AgetorClient,
  req: FxPermissionRequest,
  opts: AnswerArgs,
): Promise<boolean> {
  const title = escapeFreeText(req.toolCall.title ?? req.toolCall.kind ?? "tool call");
  const kindBadge = req.toolCall.kind ? c.dim(` [${escapeControlChars(req.toolCall.kind)}]`) : "";
  out(`${title}${kindBadge} ${c.dim(`(${req.mode})`)}`);
  if (req.toolCall.rawInput !== undefined) {
    const raw = JSON.stringify(req.toolCall.rawInput) ?? "";
    if (raw) out(c.dim(escapeFreeText(truncateText(raw, 300))));
  }
  // Values are indexes into req.options, as for fx. The card carries its own
  // Reject, so there is no extra Dismiss row: Esc leaves the card pending.
  const choice = await p.select({
    message: "Choose",
    options: req.options.map((o, i) => ({ value: i, label: escapeControlChars(o.name) })),
  });
  if (p.isCancel(choice)) return cancel();
  const picked = req.options[choice as number];
  if (!picked) return cancel();
  let reason = opts.reason;
  if (picked.optionId === OPENCODE_REJECT_OPTION && reason === undefined && req.allowReason) {
    const typed = await promptReason(OPENCODE_REJECT_REASON_PROMPT);
    if (typed === null) return cancel();
    reason = typed;
  }
  const plan = planOpencodePermissionReply(picked.optionId, reason);
  if (!plan.ok) throw new Error(plan.error);
  if (picked.optionId === OPENCODE_REJECT_OPTION && plan.body.message === undefined) {
    out(c.yellow(OPENCODE_REJECT_NO_REASON_NOTICE));
  }
  const res = await client.answerFxPermission(req.id, plan.body);
  out(res.ok ? c.green("✓ answered") : c.dim("already resolved (answered elsewhere or cancelled)"));
  return true;
}

/** Skip a question form, with a reason where the card takes one. Returns false
 *  when the card stays pending (a refused skip), true otherwise. */
async function skipFormAsk(client: AgetorClient, req: AskQuestionsRequest, reason: string | undefined): Promise<boolean> {
  const text = reason?.trim() ?? "";
  try {
    const res = await client.answerAskQuestions(req.id, { skip: true, ...(text !== "" ? { message: text } : {}) });
    out(res.ok ? c.green("✓ skipped") : c.red("failed to skip"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      out(c.dim("already being answered elsewhere"));
      return true;
    }
    if (e instanceof ApiError && e.status === 400) {
      out(c.red(escapeFreeText(e.message || "could not skip")));
      return false;
    }
    throw e;
  }
  return true;
}

/** An OpenCode or Antigravity question form: options (values are indexes into
 *  the question's options, so two options with one id or label stay distinct
 *  and a model-chosen id can never equal the Other/Skip sentinels), a
 *  typed-text row where the question takes one, and Skip, which carries a
 *  reason only where the card takes one. `--skip` skips without the picker.
 *  The question and option text comes from the model, so it is all escaped. */
async function answerFormAsk(client: AgetorClient, req: AskQuestionsRequest, opts: AnswerArgs): Promise<boolean> {
  if (req.title) out(c.bold(escapeFreeText(req.title)));
  if (opts.skip) return skipFormAsk(client, req, opts.reason);
  const answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }> = [];
  for (const q of req.questions) {
    p.note(escapeFreeText(q.question), escapeFreeText(q.header ?? "question"));
    type Row = { value: OpencodeAskChoice; label: string; hint?: string };
    const custom: Row[] = q.allowCustom ? [{ value: CUSTOM_OPTION, label: "✎ Other — type a custom answer" }] : [];
    const options: Row[] = [
      ...q.options.map((o, i): Row => ({
        value: i,
        label: escapeFreeText(o.label),
        hint: o.description ? escapeFreeText(o.description) : undefined,
      })),
      ...custom,
      { value: OPENCODE_SKIP_CHOICE, label: "Skip" },
    ];
    let entry: { selected: string[]; selectedOptionIds?: string[]; custom?: string } | null = null;
    while (entry === null) {
      let picks: OpencodeAskChoice[];
      if (q.multiSelect) {
        const sel = await p.multiselect<OpencodeAskChoice>({ message: "Select (space to pick)", options, required: false });
        if (p.isCancel(sel)) return cancel();
        picks = sel as OpencodeAskChoice[];
      } else {
        const sel = await p.select<OpencodeAskChoice>({ message: "Select", options });
        if (p.isCancel(sel)) return cancel();
        picks = [sel as OpencodeAskChoice];
      }
      if (picks.includes(OPENCODE_SKIP_CHOICE)) {
        let reason: string | undefined;
        if (req.allowReason) {
          const text = await promptReason("Reason for skipping (optional)");
          if (text === null) return cancel();
          reason = text;
        }
        return skipFormAsk(client, req, reason);
      }
      let typed: string | null = null;
      if (picks.includes(CUSTOM_OPTION)) {
        typed = await promptCustom();
        if (typed === null) return cancel();
      } else if (!q.multiSelect && askQuestionTakesText(req, q)) {
        // A single choice that takes text: an optional note, sent with the pick.
        typed = await promptNote();
        if (typed === null) return cancel();
      }
      const built = buildOpencodeAnswerByIndex(q, picks, typed);
      if (!built.ok) {
        p.note(escapeFreeText(built.error), "required");
        continue;
      }
      entry = built.entry;
    }
    answers.push(entry);
  }
  try {
    const res = await client.answerAskQuestions(req.id, answers);
    out(res.ok ? c.green("✓ answered") : c.red(askAnswerFailureText(res, "failed to answer")));
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      out(c.dim("already being answered elsewhere"));
      return true;
    }
    // 400: the core refused the payload; the card stays pending.
    if (e instanceof ApiError && e.status === 400) {
      out(c.red(escapeFreeText(e.message || "could not answer")));
      return false;
    }
    throw e;
  }
  return true;
}

async function answerAsk(client: AgetorClient, req: AskQuestionsRequest): Promise<boolean> {
  const answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }> = [];
  if (req.title) out(c.bold(escapeFreeText(req.title)));
  for (const q of req.questions) {
    p.note(escapeFreeText(q.question), escapeFreeText(q.header ?? "question"));
    const options = [
      ...q.options.map((o) => ({
        value: req.source === "cursor" ? cursorAskOptionValue(o) : o.label,
        label: escapeControlChars(req.source === "cursor" ? cursorAskOptionChoiceLabel(o, q.options) : o.label),
        hint: o.description === undefined ? undefined : escapeFreeText(o.description),
      })),
      { value: CUSTOM_OPTION, label: "✎ Other — type a custom answer" },
      ...(req.source === "cursor" ? [{ value: CURSOR_SKIP, label: "Skip" }] : []),
    ];
    // Re-prompt this question until it has at least one option or custom text.
    let entry: { selected: string[]; selectedOptionIds?: string[]; custom?: string } | null = null;
    while (entry === null) {
      let picks: string[];
      if (q.multiSelect) {
        const sel = await p.multiselect({ message: "Select (space to pick)", options, required: false });
        if (p.isCancel(sel)) return cancel();
        picks = sel as string[];
      } else {
        const sel = await p.select({ message: "Select", options });
        if (p.isCancel(sel)) return cancel();
        picks = [sel as string];
      }
      if (req.source === "cursor" && picks.includes(CURSOR_SKIP)) {
        try {
          const res = await client.answerAskQuestions(req.id, { skip: true });
          out(res.ok ? c.green("✓ skipped") : c.red(askAnswerFailureText(res, "failed to skip")));
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) {
            out(c.dim("already being answered elsewhere"));
            return true;
          }
          // A refused skip (the restart follow-up could not be sent) leaves
          // the card pending. Match submit: print the error, don't throw.
          if (e instanceof ApiError && e.status === 400) {
            out(c.red(escapeFreeText(e.message || "could not skip")));
            return false;
          }
          throw e;
        }
        return true;
      }
      let custom: string | null = null;
      if (picks.includes(CUSTOM_OPTION)) {
        custom = await promptCustom();
        if (custom === null) return cancel();
      } else if (!q.multiSelect && askQuestionTakesText(req, q)) {
        // A single choice that takes text: an optional note, sent with the pick.
        custom = await promptNote();
        if (custom === null) return cancel();
      }
      entry = buildAskAnswer(picks, custom);
      if (entry && req.source === "cursor") {
        const mapped = cursorAskPicksFromValues(q.options, entry.selected);
        entry = entry.custom ? { ...mapped, custom: entry.custom } : mapped;
      }
      if (entry === null) p.note("Pick an option or add a custom answer.", "required");
    }
    answers.push(entry);
  }
  try {
    const res = await client.answerAskQuestions(req.id, answers);
    out(res.ok ? c.green("✓ answered") : c.red(askAnswerFailureText(res, "failed to answer")));
  } catch (e) {
    // 409: another client (the app, the TUI, a second `agetor answer`) is
    // answering this same card right now — nothing was sent on our behalf.
    if (e instanceof ApiError && e.status === 409) {
      out(c.dim("already being answered elsewhere"));
      return true;
    }
    // 400: the core refused the payload (a Cursor card whose follow-up could not
    // be sent, for one). The card stays pending — don't surface that as an
    // uncaught failure.
    if (e instanceof ApiError && e.status === 400) {
      out(c.red(escapeFreeText(e.message || "could not answer")));
      return false;
    }
    throw e;
  }
  return true;
}

/** Prompt for the optional note that goes with a single-choice pick. Empty
 *  Enter is "no note" and comes back as `""` (the answer builders drop it);
 *  `null` is only ever a cancel. The text box is one line. */
async function promptNote(): Promise<string | null> {
  const text = await p.text({ message: "Note (optional)", placeholder: "leave empty to send the option alone" });
  if (p.isCancel(text)) return null;
  return (text as string).trim();
}

/** Prompt for a non-empty free-text custom answer. Returns null on cancel. */
async function promptCustom(): Promise<string | null> {
  const text = await p.text({
    message: "Your answer",
    validate: (v) => (v && v.trim() ? undefined : "type an answer (or Esc to cancel)"),
  });
  if (p.isCancel(text)) return null;
  return (text as string).trim();
}

async function answerTmux(client: AgetorClient, req: TmuxPromptRequest): Promise<boolean> {
  // The pane is third-party text (claude, and whatever claude printed): it goes
  // through the terminal-text helper like every other stored string.
  out(c.dim(escapeFreeText(req.paneText)));
  if (req.held === true) out(c.yellow(TMUX_HELD_HINT));
  let body: TmuxPromptAnswerBody;
  if (tmuxCardKind(req) === "code") {
    // A password prompt keeps the code out of the scrollback, and out of the
    // history of anything that records the screen.
    const code = await p.password({
      message: "Sign-in code (typed into Claude's prompt)",
      validate: (v) => tmuxCodeProblem(v ?? "") ?? undefined,
    });
    if (p.isCancel(code)) return cancel();
    body = { code: (code as string).trim() };
  } else {
    // Choice labels come from the pane: third-party text, escaped like the pane.
    const options = tmuxCardRows(req).map((r) => ({ ...r, label: escapeFreeText(r.label) }));
    const choice = await p.select({ message: "Choose", options });
    if (p.isCancel(choice)) return cancel();
    body = tmuxAnswerBody(choice as string);
  }
  try {
    const res = await client.answerTmuxPrompt(req.id, body);
    if (res.ok && res.held) {
      // Claude refused the confirm and the card came back: it is still waiting.
      out(c.yellow(`${TMUX_HELD_HINT} Run \`agetor answer\` again.`));
    } else {
      out(res.ok ? c.green("✓ answered") : c.red(escapeFreeText(res.error ?? "failed to answer")));
    }
  } catch (e) {
    // The route's refusal (409 the prompt changed or is being answered, 410 the
    // session is gone, 400 invalid input) carries a fixed sentence that never
    // quotes a typed code. Nothing was answered: exit nonzero, and stop here
    // rather than walk on to the next card as if this one went through.
    if (e instanceof ApiError) {
      out(c.red(escapeFreeText(tmuxAnswerFailure(e.status, e.message, e.body))));
      process.exitCode = 1;
      return false;
    }
    throw e;
  }
  return true;
}

async function answerFx(client: AgetorClient, req: FxPermissionRequest): Promise<boolean> {
  const title = req.toolCall.title ?? req.toolCall.kind ?? "tool call";
  const kindBadge = req.toolCall.kind ? c.dim(` [${req.toolCall.kind}]`) : "";
  out(`${title}${kindBadge} ${c.dim(`(${req.mode})`)}`);
  // Values are indexes into req.options, not fx's wire-provided optionIds —
  // an fx option literally named "__dismiss__" would otherwise collide with
  // the sentinel and get misread as a rejection. -1 marks the dismiss row.
  const DISMISS = -1;
  const choice = await p.select({
    message: "Choose",
    options: [
      ...req.options.map((o, i) => ({ value: i, label: o.name })),
      { value: DISMISS, label: "Dismiss (reject)" },
    ],
  });
  // Esc mirrors every sibling (answerAsk/answerTmux): it aborts the whole
  // `agetor answer` loop via cancel(), leaving the interaction pending —
  // only the explicit "Dismiss (reject)" row posts `{ cancel: true }`.
  if (p.isCancel(choice)) return cancel();
  const selected = choice === DISMISS ? null : req.options[choice as number];
  const body: { optionId: string } | { cancel: true } = selected
    ? { optionId: selected.optionId }
    : { cancel: true };
  const res = await client.answerFxPermission(req.id, body);
  out(res.ok ? c.green("✓ answered") : c.dim("already resolved (answered elsewhere or cancelled)"));
  return true;
}

function cancel(): boolean {
  p.cancel("cancelled");
  return false;
}
