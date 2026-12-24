import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { ApiError, type AgetorClient } from "../api-client.ts";
import type { AnyRequest, AskQuestionsRequest, FxPermissionRequest } from "../../bun/interactions.ts";
import {
  askQuestionTakesText,
  askTextTooLong,
  buildAskAnswer,
  buildOpencodeAnswerByIndex,
  isFormAsk,
  isOpencodePermission,
  noteTargetIndexes,
  OPENCODE_REJECT_OPTION,
  planOpencodePermissionReply,
} from "../answer-logic.ts";
import { escapeControlChars, escapeFreeText } from "../../shared/terminal-text.ts";
import { askCanBeSkipped } from "../../shared/ask-draft.ts";
import { cursorAskOptionChoiceLabel, cursorAskOptionValue, cursorAskPicksFromValues } from "../../shared/cursor-ask.ts";
import { sanitizeDrop } from "./paste.ts";
import {
  claudeCardAnswerBody,
  claudeCardAnswerFailure,
  claudeCardRows,
} from "../answer-logic.ts";

const OTHER = "✎ Other — type a custom answer";
const SKIP = "Skip";

/**
 * Answer a task's pending interaction inline — the in-dashboard equivalent of
 * `agetor answer`. Walks an ask_questions request question-by-question (↑/↓ to
 * move, space to toggle in multi-select, enter to advance/submit), with an
 * "Other" row that drops into a one-line text field for a free-text answer; or
 * a Claude host card (`tmux_prompt`) or fx_permission as a single choice list (fx's trailing row is
 * "Dismiss (reject)" rather than "Reject / Esc"). OpenCode cards differ in
 * three ways: a permission has its own Reject, which asks for an optional
 * reason (none skips the action and the agent continues); a question has the "Other" row only
 * where it takes typed text; and a "Skip" row that also asks for a reason.
 * An Antigravity question is the same form card, and its Skip asks for none.
 * On any question that takes typed text, `n` on an option opens the text box
 * as a note for it: single choice sends the option and the note together;
 * multiple choice sends the ticked rows plus the highlighted one, with the
 * text (the core joins an option and its note). Esc in the box returns to the
 * list; on Other, Skip or a question that takes no text, `n` does nothing.
 * Esc otherwise always just closes the
 * overlay (`onCancel`) without answering — the interaction stays pending for
 * a later `agetor answer` / re-open, it does not submit a rejection to the
 * server. Mounted only in answer mode, so its useInput owns the keyboard.
 */
export function AnswerOverlay({
  client,
  taskId,
  onDone,
  onCancel,
}: {
  client: AgetorClient;
  taskId: string;
  onDone: (msg: string) => void;
  onCancel: () => void;
}) {
  const [req, setReq] = useState<AnyRequest | null>(null);
  // What the card's owner is when it isn't `taskId`; "task" until the lookup
  // answers, and for good when it fails.
  const [ownerNoun, setOwnerNoun] = useState<"step task" | "helper task" | "task">("task");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [qIndex, setQIndex] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [toggled, setToggled] = useState<Set<number>>(new Set());
  const [answers, setAnswers] = useState<Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }>>([]);
  // null = picking options; a string = typing a custom answer for this question.
  const [custom, setCustom] = useState<string | null>(null);
  // Set while the text box is a note (`n`): the option positions it belongs to.
  // null = the box, when open, is the Other row's custom answer.
  const [noteIndexes, setNoteIndexes] = useState<number[] | null>(null);
  const [hint, setHint] = useState("");
  // OpenCode only: null = no reason being typed; a string = typing the reason
  // for a Reject (`reject`) or a Skip (`skip`). Enter with nothing typed sends
  // no reason.
  const [reason, setReason] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<"reject" | "skip">("reject");
  // A Claude host card's text can be longer than the screen: the first row of the window onto it (PgUp / PgDn).
  const [paneTop, setPaneTop] = useState(0);

  useEffect(() => {
    let alive = true;
    client
      .pendingInteractions(taskId)
      .then((pending) => {
        if (!alive) return;
        if (!pending[0]) {
          onDone("nothing pending");
          return;
        }
        setReq(pending[0]);
        setLoading(false);
        const ownerId = pending[0].taskId;
        if (ownerId === taskId) return;
        // Wording only: the card is answerable while this is still in flight.
        void (async () => {
          const owner = (await client.getPipelineRun(taskId)).steps.find((t) => t.id === ownerId);
          if (alive && owner) setOwnerNoun(owner.helperOfTaskId ? "helper task" : "step task");
        })().catch(() => {});
      })
      .catch((e) => {
        if (alive) onDone(`! ${(e as Error).message}`);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, taskId]);

  const labels = optionLabels(req, qIndex);

  // Leave the text box (the note or the Other row) for the option list.
  const closeTextBox = () => {
    setHint("");
    setCustom(null);
    setNoteIndexes(null);
  };

  // Record this question's answer, then advance or submit. Returns false when
  // the (selected, custom) pair is empty so the caller can surface a hint.
  // `indexes` are the picked rows' positions in `question.options`: a form
  // card is answered by position, so a model-chosen id equal to a sentinel
  // (`__agetor_custom__`) is still just an option.
  const commitAnswer = (selected: string[], customText: string | null, indexes: number[] = []): boolean => {
    if (!req || req.kind !== "ask_questions") return true;
    const question = req.questions[qIndex];
    if (question && customText !== null) {
      // Checked before moving on; the box stays open with the text in it.
      const problem = askTextTooLong(req, question, question.options[indexes[0] ?? -1]?.label, customText);
      if (problem) {
        setHint(problem);
        return false;
      }
    }
    let posted: { selected: string[]; selectedOptionIds?: string[]; custom?: string };
    if (isFormAsk(req) && question) {
      // Option ids and typed text, checked against what the question takes.
      const built = buildOpencodeAnswerByIndex(question, indexes, customText);
      if (!built.ok) {
        closeTextBox();
        setHint(built.error);
        return false;
      }
      posted = built.entry;
    } else {
      // Option(s) and text together go out as one answer; the core joins a
      // single choice's pick and note.
      const entry = buildAskAnswer(selected, customText);
      if (!entry) return false;
      posted = entry;
      if (req.source === "cursor" && question) {
        const mapped = cursorAskPicksFromValues(question.options, entry.selected);
        posted = entry.custom ? { ...mapped, custom: entry.custom } : mapped;
      }
    }
    const next = [...answers, posted];
    if (qIndex + 1 < req.questions.length) {
      setAnswers(next);
      setQIndex((i) => i + 1);
      setCursor(0);
      setToggled(new Set());
      closeTextBox();
      setHint("");
    } else {
      setSubmitting(true);
      client
        .answerAskQuestions(req.id, next)
        .then((r) => onDone(r.ok ? "✓ answered" : "answer failed"))
        .catch((e) => {
          // A 400 leaves the card pending. Closing the overlay here stranded
          // the question with no way to pick an option except reopening.
          if (e instanceof ApiError && e.status === 400) {
            setSubmitting(false);
            closeTextBox();
            setHint(escapeFreeText(e.message) || "could not answer");
            return;
          }
          onDone(`! ${(e as Error).message}`);
        });
    }
    return true;
  };

  // Skip a question. `message` is the reason an OpenCode skip may carry.
  const postSkip = (r: AskQuestionsRequest, message?: string) => {
    setSubmitting(true);
    client
      .answerAskQuestions(r.id, { skip: true, ...(message ? { message } : {}) })
      .then((res) => onDone(res.ok ? "✓ skipped" : "answer failed"))
      .catch((e) => {
        // A 400 leaves the card pending. Closing here stranded Skip
        // the same way a refused submit used to.
        if (e instanceof ApiError && e.status === 400) {
          setSubmitting(false);
          setHint(escapeFreeText(e.message) || "could not skip");
          return;
        }
        onDone(`! ${(e as Error).message}`);
      });
  };

  // Answer an OpenCode permission card. A reason rides Reject only; a Reject
  // with none skips the action and the agent continues (the driver sends the
  // one space OpenCode needs for that), which the closing message says.
  const postOpencodePermission = (r: FxPermissionRequest, optionId: string, text: string | undefined) => {
    const plan = planOpencodePermissionReply(optionId, text);
    if (!plan.ok) {
      setHint(plan.error);
      return;
    }
    const rejected = optionId === OPENCODE_REJECT_OPTION;
    setSubmitting(true);
    client
      .answerFxPermission(r.id, plan.body)
      .then((res) => {
        if (!res.ok) return onDone("already resolved");
        if (!rejected) return onDone("✓ answered");
        onDone(plan.body.message ? "✓ rejected with a reason" : "✓ rejected — the agent continues without it");
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 400) {
          setSubmitting(false);
          setHint(e.message || "could not answer");
          return;
        }
        onDone(`! ${(e as Error).message}`);
      });
  };

  useInput(
    (input, key) => {
      if (loading || submitting || !req) {
        if (key.escape) return onCancel();
        return;
      }

      // A card text taller than its window scrolls by pages; the options below stay where they are.
      if (req.kind === "tmux_prompt" && (key.pageDown || key.pageUp)) {
        const count = optionLabels(req, qIndex).length;
        setPaneTop((top) => {
          const view = paneView(req.paneText, count, top);
          return key.pageDown ? Math.min(view.max, view.top + view.size) : Math.max(0, view.top - view.size);
        });
        return;
      }

      // Typing the reason for an OpenCode Reject or Skip. Enter with nothing
      // typed sends no reason; Esc goes back to the list.
      if (reason !== null) {
        if (key.escape) return setReason(null);
        if (key.return) {
          const text = reason.trim();
          setReason(null);
          if (reasonFor === "skip" && isFormAsk(req)) postSkip(req, text || undefined);
          else if (isOpencodePermission(req)) postOpencodePermission(req, OPENCODE_REJECT_OPTION, text || undefined);
          return;
        }
        if (key.backspace || key.delete) return setReason((s) => (s ?? "").slice(0, -1));
        if (input && !key.ctrl && !key.meta) {
          const chunk = input.length > 1 ? sanitizeDrop(input) : input;
          return setReason((s) => (s ?? "") + chunk);
        }
        return;
      }

      // Typing a custom (free-text) answer, or a note on the chosen option(s).
      if (custom !== null) {
        if (key.escape) return closeTextBox(); // back to the option list
        if (key.return) {
          const text = custom.trim();
          if (!text) return closeTextBox();
          const q = req.kind === "ask_questions" ? req.questions[qIndex] : undefined;
          if (q && noteIndexes) {
            // A note: the chosen option(s) and the text, as one answer.
            commitAnswer(noteIndexes.map((i) => optionPickValue(req, q.options[i]!)), text, noteIndexes);
            return;
          }
          const indexes = q?.multiSelect ? [...toggled].filter((i) => i < q.options.length) : [];
          const selected = q ? indexes.map((i) => optionPickValue(req, q.options[i]!)) : [];
          commitAnswer(selected, text, indexes);
          return;
        }
        if (key.backspace || key.delete) {
          setHint("");
          return setCustom((s) => (s ?? "").slice(0, -1));
        }
        if (input && !key.ctrl && !key.meta) {
          setHint("");
          const chunk = input.length > 1 ? sanitizeDrop(input) : input;
          return setCustom((s) => (s ?? "") + chunk);
        }
        return;
      }

      if (key.escape) return onCancel();
      if (key.upArrow || input === "k") {
        setHint("");
        if (labels.length > 0) setCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setHint("");
        if (labels.length > 0) setCursor((c) => Math.min(labels.length - 1, c + 1));
        return;
      }

      if (req.kind === "ask_questions") {
        const q = req.questions[qIndex]!;
        const form = isFormAsk(req);
        // A form question shows "✎ Other" only where it takes typed text.
        const hasOther = !form || q.allowCustom === true;
        const otherIndex = hasOther ? q.options.length : -1; // the appended "✎ Other" row
        const skipIndex = askCanBeSkipped(req.source) ? q.options.length + (hasOther ? 1 : 0) : -1;
        if (skipIndex >= 0 && cursor === skipIndex && (key.return || input === " ")) {
          if (form && req.allowReason) {
            setReasonFor("skip");
            setReason("");
            return;
          }
          postSkip(req);
          return;
        }
        // `n`: a note for the highlighted option (and, in a multiple choice,
        // the ticked ones). Nothing on Other, Skip or a question with no text.
        if (input === "n" && !key.ctrl && !key.meta) {
          if (!askQuestionTakesText(req, q)) return;
          const targets = noteTargetIndexes(!!q.multiSelect, q.options.length, cursor, toggled);
          if (!targets) return;
          setHint("");
          setNoteIndexes(targets);
          return setCustom("");
        }
        if (q.multiSelect && input === " ") {
          setHint("");
          return setToggled((s) => {
            const n = new Set(s);
            if (n.has(cursor)) n.delete(cursor);
            else n.add(cursor);
            return n;
          });
        }
        if (key.return) {
          if (q.multiSelect) {
            if (toggled.has(otherIndex)) return setCustom(""); // collect free text, then submit
            const indexes = [...toggled].filter((i) => i < q.options.length);
            const selected = indexes.map((i) => optionPickValue(req, q.options[i]!));
            if (!commitAnswer(selected, null, indexes)) setHint("pick an option or ✎ Other to answer");
            return;
          }
          if (cursor === otherIndex) return setCustom(""); // single-select "Other"
          const pick = q.options[cursor];
          if (!pick) return;
          commitAnswer([optionPickValue(req, pick)], null, [cursor]);
          return;
        }
        return;
      }

      // A Claude host card (`tmux_prompt`) — last entry is the synthetic "reject".
      if (key.return && req.kind === "tmux_prompt") {
        const row = claudeCardRows(req)[cursor];
        if (!row) return;
        setSubmitting(true);
        client
          .answerTmuxPrompt(req.id, claudeCardAnswerBody(row.value))
          .then((r) => onDone(r.ok ? "✓ answered" : `! ${r.error ?? "failed"}`))
          .catch((e) => onDone(`! ${cardFailureText(e)}`));
      }

      // fx_permission — last entry is the synthetic "Dismiss (reject)".
      if (key.return && req.kind === "fx_permission") {
        if (isOpencodePermission(req)) {
          // OpenCode's own three options, Reject included: no Dismiss row.
          const opt = req.options[cursor];
          if (!opt) return;
          if (opt.optionId === OPENCODE_REJECT_OPTION && req.allowReason) {
            setReasonFor("reject");
            setReason("");
            return;
          }
          postOpencodePermission(req, opt.optionId, undefined);
          return;
        }
        const isDismiss = cursor === req.options.length;
        setSubmitting(true);
        const body = isDismiss
          ? ({ cancel: true } as const)
          : { optionId: req.options[cursor]!.optionId };
        client
          .answerFxPermission(req.id, body)
          .then((r) =>
            onDone(r.ok ? (isDismiss ? "✓ dismissed" : "✓ answered") : "already resolved"),
          )
          .catch((e) => onDone(`! ${(e as Error).message}`));
      }
    },
    { isActive: true },
  );

  if (loading) return <Text dimColor>loading question…</Text>;
  if (submitting) return <Text dimColor>submitting…</Text>;
  if (!req) return <Text dimColor>nothing pending — esc to close</Text>;

  const multi = req.kind === "ask_questions" && !!req.questions[qIndex]?.multiSelect;
  const question = req.kind === "ask_questions" ? req.questions[qIndex] : undefined;
  // `n note` is listed only where it works: on an option of a question that
  // takes typed text.
  const canNote =
    req.kind === "ask_questions" && !!question && askQuestionTakesText(req, question)
    && noteTargetIndexes(multi, question.options.length, cursor, toggled) !== null;
  const keyHint = ["↑/↓ move", multi ? "space tick" : null, "enter answer", canNote ? "n note" : null, "esc close"]
    .filter(Boolean)
    .join(" · ");
  // The options a note in progress belongs to, as labels (model text, escaped).
  const noteTargets =
    question && noteIndexes
      ? noteIndexes.map((i) => escapeControlChars(question.options[i]?.label ?? "")).join(", ")
      : null;
  const width = (process.stdout.columns || 80) - 6;
  return (
    <Box flexDirection="column">
      {req.kind === "ask_questions" && req.title ? (
        <Text bold wrap="truncate-end">{shown(req, req.title)}</Text>
      ) : null}
      <Text bold color="yellow">
        {req.kind === "ask_questions"
          ? `Question ${qIndex + 1}/${req.questions.length}`
          : "Prompt"}
        {/* A pipeline parent's pending list aggregates the cards of its hidden
            step and helper tasks — name that task when it isn't the one the
            user pressed `g` on. */}
        {req.taskId !== taskId ? <Text dimColor> ↳ on {ownerNoun} {req.taskId.slice(0, 8)}</Text> : null}
      </Text>
      {req.kind === "ask_questions" ? (
        <Text wrap="truncate-end">{shown(req, req.questions[qIndex]?.question ?? "")}</Text>
      ) : req.kind === "fx_permission" ? (
        <Text dimColor wrap="truncate-end">
          {shown(
            req,
            (req.toolCall.title ?? req.toolCall.kind ?? "tool call") +
              (req.toolCall.kind ? `  [${req.toolCall.kind}]` : ""),
          ) + `  (${req.mode})`}
        </Text>
      ) : (
        // The whole card text, wrapped: for the folder-trust card it is the list of folders the user is trusting. A text taller
        // than the window scrolls (PgUp / PgDn). It is third-party text, escaped like every other stored string.
        <PaneText req={req} optionCount={labels.length} top={paneTop} />
      )}
      {reason !== null ? (
        <Box flexDirection="column" marginTop={1} width={width}>
          <Text dimColor wrap="truncate-end">
            {reasonFor === "skip"
              ? "Reason for skipping (Enter with none skips without one, Esc goes back)"
              : "Reason (Enter with none skips this action and the agent continues, Esc goes back)"}
          </Text>
          <Text wrap="truncate-start">
            <Text color="cyan">✎ </Text>
            {reason}
            <Text color="cyan">▏</Text>
          </Text>
        </Box>
      ) : custom !== null ? (
        <Box flexDirection="column" marginTop={1} width={width}>
          {noteTargets ? (
            <Text dimColor wrap="truncate-end">
              Note for {noteTargets} (Enter sends, Esc goes back)
            </Text>
          ) : null}
          <Text wrap="truncate-start">
            <Text color="cyan">✎ </Text>
            {custom}
            <Text color="cyan">▏</Text>
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {labels.map((label, i) => (
            <Text key={i} color={i === cursor ? "cyan" : undefined}>
              {i === cursor ? "▸ " : "  "}
              {multi ? (toggled.has(i) ? "[x] " : "[ ] ") : ""}
              {label}
            </Text>
          ))}
          {req.kind === "ask_questions" ? <Text dimColor>{keyHint}</Text> : null}
        </Box>
      )}
      {hint ? <Text color="yellow">{hint}</Text> : null}
    </Box>
  );
}

/** A Claude host card's text as terminal rows: each line escaped (no control character reaches the terminal) and cut to the width. */
function paneRows(paneText: string, width: number): string[] {
  const rows: string[] = [];
  for (const raw of paneText.split("\n")) {
    const chars = Array.from(escapeFreeText(raw));
    if (chars.join("").trim() === "") continue;
    for (let i = 0; i < chars.length; i += width) rows.push(chars.slice(i, i + width).join(""));
  }
  return rows;
}

/** The window onto a card's text: the rows, how many fit above `optionCount` option rows on this terminal, and the clamped first row. */
function paneView(paneText: string, optionCount: number, requestedTop: number): { rows: string[]; size: number; top: number; max: number } {
  const rows = paneRows(paneText, Math.max(20, (process.stdout.columns || 80) - 6));
  const size = Math.max(4, (process.stdout.rows || 24) - optionCount - 8);
  const max = Math.max(0, rows.length - size);
  return { rows, size, top: Math.min(Math.max(0, requestedTop), max), max };
}

function PaneText({ req, optionCount, top }: { req: Extract<AnyRequest, { kind: "tmux_prompt" }>; optionCount: number; top: number }) {
  const view = paneView(req.paneText, optionCount, top);
  const shownRows = view.rows.slice(view.top, view.top + view.size);
  return (
    <Box flexDirection="column">
      {shownRows.map((row, i) => (
        <Text key={i} dimColor wrap="truncate-end">{row}</Text>
      ))}
      {view.max > 0 ? (
        <Text color="yellow">
          {`lines ${view.top + 1}-${view.top + shownRows.length} of ${view.rows.length} · PgUp/PgDn to scroll`}
        </Text>
      ) : null}
    </Box>
  );
}

function optionPickValue(req: AnyRequest, option: { id?: string; label: string }): string {
  if (req.kind === "ask_questions" && req.source === "cursor") return cursorAskOptionValue(option);
  // A form option is picked by its id, so two options sharing a label stay distinct.
  if (isFormAsk(req)) return option.id ?? option.label;
  return option.label;
}

/** Text from a card for one terminal line. A form card's or an OpenCode
 *  permission's text comes from the model and the agent, so it is escaped; the
 *  other cards print as before. */
function shown(req: AnyRequest, text: string): string {
  return isFormAsk(req) || isOpencodePermission(req) ? escapeFreeText(text) : text;
}

function optionLabels(req: AnyRequest | null, qIndex: number): string[] {
  if (!req) return [];
  if (req.kind === "ask_questions") {
    const question = req.questions[qIndex];
    const options = question?.options ?? [];
    if (isFormAsk(req)) {
      return [
        ...options.map((option) => escapeFreeText(option.label)),
        ...(question?.allowCustom ? [OTHER] : []),
        SKIP,
      ];
    }
    const labels = [
      ...options.map((option) => req.source === "cursor" ? cursorAskOptionChoiceLabel(option, options) : escapeFreeText(option.label)),
      OTHER,
    ];
    if (askCanBeSkipped(req.source)) labels.push(SKIP);
    return labels;
  }
  if (req.kind === "fx_permission") {
    if (isOpencodePermission(req)) return req.options.map((o) => escapeControlChars(o.name));
    return [...req.options.map((o) => o.name), "Dismiss (reject)"];
  }
  return claudeCardRows(req).map((row) => escapeFreeText(row.label));
}

/** The line for a refused card answer: the route's fixed sentence, or the error's own message. */
function cardFailureText(e: unknown): string {
  return e instanceof ApiError ? claudeCardAnswerFailure(e.status, e.message, e.body) : (e as Error).message;
}
