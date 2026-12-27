import { useRef, useState } from "react";
import { CheckCircle2, ChevronRight, Circle, CircleSlash, Eye, Loader2, Play, RotateCcw, Square, XCircle } from "lucide-react";
import { toast } from "sonner";
import { REPLY_FIELD_CLASS, ReplyField } from "@/components/kanban/ReplyField";
import { AuthedImg } from "@/components/ui/authed-img";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { useAuthedObjectUrl } from "@/lib/authed-blob";
import { setBrowserOpen, useBrowserOpen } from "@/lib/browser";
import { isImeKey } from "@/lib/ime-key";
import { type MessageTarget, NOT_ADDED, useMessageTarget } from "@/lib/message-target";
import { areaBetween, saveMarked } from "@/lib/page-comment";
import { pageCommentDefault, type ReplyAction } from "@/lib/reply-default";
import { secondsOf, type TaskTests, testReply } from "@/lib/task-tests";
import { cn } from "@/lib/utils";
import { type BrowserOwner, browserOwnerKey, type BrowserRect } from "../../../shared/browser.ts";
import { countResults, isFailed, rowsOf, type WebTestAsk, type WebTestResult, type WebTestRow, type WebTestRun, type WebTestSuite } from "../../../shared/web-tests.ts";
import { Shots } from "./BrowserShotsCard";

interface Props {
  /** The task whose tests they are, and whose browser. */
  owner: Extract<BrowserOwner, { kind: "task" }>;
  tests: TaskTests;
}

/**
 * The Tests tab of the task panel (docs/architecture/browser.md#tests-of-the-project):
 * the end-to-end tests of the project, a button to run them, and for each that
 * failed the step, a picture, a video and a field to tell the agent about it.
 */
export function TaskTestsPane({ owner, tests: { tests, refresh } }: Props) {
  const { suites, results, running, last } = tests;
  const [starting, setStarting] = useState(false);
  const watching = useBrowserOpen(owner);
  const run = async (ask: WebTestAsk) => {
    if (starting) return;
    setStarting(true);
    try {
      refresh(await api.runTaskTests(owner.id, ask));
    } catch (e) {
      toast.error("The tests did not start", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setStarting(false);
    }
  };
  const stop = () => void api.stopTaskTests(owner.id).then(() => refresh(), (e: unknown) => void toast.error(e instanceof Error ? e.message : String(e)));
  const held = running || starting ? "Tests are running" : null;
  return (
    <div role="tabpanel" id="task-panel-tabpanel-tests" aria-labelledby="task-panel-tab-tests" data-testid="task-tests" className="min-h-0 flex-1 overflow-y-auto">
      {running && <Running run={running} onStop={stop} onWatch={watching ? null : () => setBrowserOpen(owner, true)} />}
      {!running && last?.problem && (
        <div className="border-b border-border/60 px-4 py-2.5 text-xs" data-testid="task-tests-problem">
          <p className="font-medium text-danger">The last run had a problem</p>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]">{last.problem}</pre>
        </div>
      )}
      {!running && last?.stopped && <p className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground">The last run was stopped. These are the results from before.</p>}
      {suites.map((suite) => (
        <Suite key={suite.config} suite={suite} named={suites.length > 1} results={results} running={running?.config === suite.config ? running : null} held={held} owner={owner} onRun={run} />
      ))}
    </div>
  );
}

function Running({ run, onStop, onWatch }: { run: WebTestRun; onStop: () => void; onWatch: (() => void) | null }) {
  const failed = run.done.filter((d) => !d.ok).length;
  return (
    <div className="flex items-center gap-2 border-b border-info/30 bg-info/10 px-4 py-2 text-xs" data-testid="task-tests-running">
      <Loader2 className="size-3.5 shrink-0 animate-spin text-info" aria-hidden />
      <span className="min-w-0 flex-1">
        <span role="status" className="block truncate font-medium">
          {run.done.length === 0 ? "Running the tests" : `${run.done.length} done${failed ? `, ${failed} failed` : ""}`}{run.by !== null && `, started by ${run.by}`}
        </span>
        {run.says && <span className="block truncate font-mono text-2xs text-muted-foreground" title={run.says}>{run.says}</span>}
      </span>
      {onWatch && <Button size="sm" variant="outline" className="h-6 shrink-0 gap-1 px-2 text-2xs" onClick={onWatch}><Eye className="size-3" aria-hidden />Watch</Button>}
      <Button size="sm" variant="outline" className="h-6 shrink-0 gap-1 px-2 text-2xs" onClick={onStop} data-testid="task-tests-stop"><Square className="size-3" aria-hidden />Stop</Button>
    </div>
  );
}

function Suite({ suite, named, results, running, held, owner, onRun }: { suite: WebTestSuite; named: boolean; results: WebTestResult[]; running: WebTestRun | null; held: string | null; owner: BrowserOwner; onRun: (ask: WebTestAsk) => void }) {
  const files = rowsOf(suite, results);
  const shown = files.flatMap((f) => f.rows.flatMap((r) => r.results));
  const { passed, failed, skipped } = countResults(shown);
  const again = shown.filter((r) => isFailed(r.status)).map(({ file, line }) => ({ file, line }));
  const { config } = suite;
  return (
    <section aria-label={named ? config : "Tests"}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="min-w-0 text-xs" data-testid="task-tests-summary">
          {named && <span className="mr-2 font-mono text-2xs text-muted-foreground">{config}</span>}
          {suite.tests.length === 0 ? (
            <span className="text-muted-foreground">There are no tests yet. Ask the agent to write one.</span>
          ) : shown.length === 0 ? (
            <span className="text-muted-foreground">{suite.tests.length} test{suite.tests.length === 1 ? "" : "s"}, not run here yet</span>
          ) : (
            <span className="font-medium">
              <span className={passed ? "text-success" : "text-muted-foreground"}>{passed} passed</span>
              {failed > 0 && <span className="ml-2 text-danger">{failed} failed</span>}
              {skipped > 0 && <span className="ml-2 text-muted-foreground">{skipped} skipped</span>}
            </span>
          )}
        </div>
        {suite.tests.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            {again.length > 0 && again.length < shown.length && (
              <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" title={held ?? undefined} blocked={held !== null} onClick={() => onRun({ config, only: again })} data-testid="task-tests-run-failed">
                <RotateCcw className="size-3.5" aria-hidden />Run failed
              </Button>
            )}
            <Button size="sm" className="h-7 gap-1.5 text-xs" title={held ?? undefined} blocked={held !== null} onClick={() => onRun({ config, only: null })} data-testid="task-tests-run">
              <Play className="size-3.5" aria-hidden />Run
            </Button>
          </div>
        )}
      </div>
      {files.map(({ file, rows }) => (
        <div key={file} className="border-b border-border/60 py-1.5">
          <div className="group flex h-6 items-center gap-2 pl-4 pr-3">
            <h4 className="min-w-0 truncate font-mono text-2xs text-muted-foreground" title={file}>{file}</h4>
            <RunOne label={`Run the tests in ${file}`} held={held} onRun={() => onRun({ config, only: [{ file }] })} />
          </div>
          <ul>
            {rows.map((row) => (
              <Row key={row.test ? `${row.test.line}:${row.test.title}` : row.results[0]!.id} row={row} running={running} held={held} owner={owner} onRun={(line) => onRun({ config, only: [{ file, line }] })} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function RunOne({ label, held, onRun }: { label: string; held: string | null; onRun: () => void }) {
  return (
    <Tooltip align="end" label={held ?? label} className="ml-auto">
      <Button size="icon" variant="ghost" className="size-6 shrink-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100" aria-label={label} blocked={held !== null} onClick={onRun}>
        <Play className="size-3" aria-hidden />
      </Button>
    </Tooltip>
  );
}

const SAYS: Record<WebTestResult["status"], string> = { passed: "passed", flaky: "passed at the second try", failed: "failed", "timed-out": "took too long", interrupted: "was interrupted", skipped: "was skipped" };

function Mark({ results, now }: { results: WebTestResult[]; now: "waits" | "passed" | "failed" | null }) {
  const cls = "size-3.5 shrink-0";
  if (now === "waits") return <Circle className={cn(cls, "text-info")} aria-label="waits" />;
  const failed = now === "failed" || (now === null && results.some((r) => isFailed(r.status)));
  if (failed) return <XCircle className={cn(cls, "text-danger")} aria-label="failed" />;
  if (now === null && results.length === 0) return <Circle className={cn(cls, "text-muted-foreground/50")} aria-label="not run yet" />;
  if (now === null && results.every((r) => r.status === "skipped")) return <CircleSlash className={cn(cls, "text-muted-foreground")} aria-label="skipped" />;
  return <CheckCircle2 className={cn(cls, "text-success")} aria-label="passed" />;
}

function Row({ row: { test, results }, running, held, owner, onRun }: { row: WebTestRow; running: WebTestRun | null; held: string | null; owner: BrowserOwner; onRun: (line: number) => void }) {
  const failed = results.some((r) => isFailed(r.status));
  // One that failed is what the user came for.
  const [opened, setOpened] = useState<boolean | null>(null);
  const open = results.length > 0 && (opened ?? failed);
  const first = results[0];
  const title = test?.title ?? first!.title.at(-1)!;
  const file = test?.file ?? first!.file;
  const done = running?.done.findLast((d) => d.file === file && d.title === title);
  const line = test?.line ?? first!.line;
  const groups = first?.title.slice(0, -1).join(" > ");
  return (
    <li data-testid="task-test" data-status={first?.status ?? "none"}>
      <div className="group flex min-h-7 items-center gap-2 pl-2 pr-3 text-xs hover:bg-muted/50">
        <button
          type="button"
          aria-expanded={results.length > 0 ? open : undefined}
          disabled={results.length === 0}
          onClick={() => setOpened(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground transition-transform", open && "rotate-90", results.length === 0 && "invisible")} aria-hidden />
          <Mark results={results} now={done ? (done.ok ? "passed" : "failed") : running ? "waits" : null} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{groups && <span className="text-muted-foreground">{groups} › </span>}{title}</span>
        </button>
        {first && !running && <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{secondsOf(results.reduce((ms, r) => ms + r.ms, 0))}</span>}
        <RunOne label={`Run “${title}”`} held={held} onRun={() => onRun(line)} />
      </div>
      {open && results.map((r) => <Came key={r.id} result={r} named={results.length > 1} owner={owner} />)}
    </li>
  );
}

/** What came of a test. */
function Came({ result: r, named, owner }: { result: WebTestResult; named: boolean; owner: BrowserOwner }) {
  const target = useMessageTarget(browserOwnerKey(owner));
  const [marked, setMarked] = useState<BrowserRect | null>(null);
  const bad = isFailed(r.status);
  const label = r.title.join(" > ");
  const shots = [...(r.picture ? [{ ...r.picture, as: "Picture" }] : []), ...(r.video ? [{ ...r.video, as: "Video" }] : [])];
  return (
    <div className="space-y-2.5 pb-3 pl-[2.625rem] pr-4 text-xs" data-testid="task-test-result">
      {named && <p className="font-medium">{r.title.at(-1)} <span className="font-normal text-muted-foreground">on {r.device ?? r.target}, {SAYS[r.status]}</span></p>}
      {r.steps.length > 0 && (
        <ol className="space-y-0.5" aria-label="Steps">
          {r.steps.map((s, i) => (
            <li key={i} className={cn("flex items-baseline gap-1.5 font-mono text-2xs", s.ok ? "text-muted-foreground" : "font-medium text-danger")}>
              <span aria-label={s.ok ? "passed" : "failed"}>{s.ok ? "✓" : "×"}</span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{s.label}</span>
              <span className="shrink-0 tabular-nums">{secondsOf(s.ms)}</span>
            </li>
          ))}
        </ol>
      )}
      {r.error && (
        <div>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-md border border-danger/30 bg-danger/5 p-2 font-mono text-2xs [overflow-wrap:anywhere]">{r.error.message}</pre>
          {r.error.file && <p className="mt-1 font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]">{r.error.file}:{r.error.line}</p>}
        </div>
      )}
      {bad && r.picture && target && <Marking result={r} marked={marked} onMark={setMarked} />}
      <Shots label={label} shots={bad && r.picture && target ? shots.filter((s) => s.as === "Video") : shots} />
      {bad && target && (r.url || r.device) && <Tell result={r} target={target} marked={marked} onSent={() => setMarked(null)} />}
    </div>
  );
}

/** The picture of the failure, on which a box can be drawn. */
function Marking({ result: { picture, title }, marked, onMark }: { result: WebTestResult; marked: BrowserRect | null; onMark: (rect: BrowserRect | null) => void }) {
  const { path, width, height } = picture!;
  const from = useRef<{ x: number; y: number } | null>(null);
  const at = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const scale = width / r.width;
    const on = (v: number, most: number) => Math.round(Math.min(most, Math.max(0, v * scale)));
    return { x: on(e.clientX - r.left, width), y: on(e.clientY - r.top, height) };
  };
  return (
    <figure className="w-fit max-w-full space-y-1">
      <div
        data-testid="task-test-picture"
        className="relative w-fit max-w-full cursor-crosshair touch-none select-none overflow-hidden rounded-md border border-border/60"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          from.current = at(e);
          onMark(null);
        }}
        onPointerMove={(e) => from.current && onMark(areaBetween(from.current, at(e)))}
        onPointerUp={() => (from.current = null)}
        onPointerCancel={() => (from.current = null)}
      >
        <AuthedImg url={api.filePreviewUrl(path)} alt={`The screen when “${title.join(" > ")}” failed`} className="pointer-events-none block h-auto max-h-72 max-w-full" style={{ aspectRatio: `${width} / ${height}` }} />
        {marked && <div aria-hidden className="pointer-events-none absolute rounded-sm bg-info/15 outline outline-2 outline-info" style={{ left: `${(marked.x / width) * 100}%`, top: `${(marked.y / height) * 100}%`, width: `${(marked.width / width) * 100}%`, height: `${(marked.height / height) * 100}%` }} />}
      </div>
      <figcaption className="text-2xs text-muted-foreground">Draw a box on the picture to show the agent what you mean.</figcaption>
    </figure>
  );
}

function Tell({ result, target, marked, onSent }: { result: WebTestResult; target: MessageTarget; marked: BrowserRect | null; onSent: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const { src } = useAuthedObjectUrl(result.picture && api.filePreviewUrl(result.picture.path));
  if (target.blocked) return <p className="text-2xs text-muted-foreground">{target.blocked}</p>;
  const deliver = async (action: ReplyAction) => {
    if (busy) return;
    setBusy(true);
    try {
      // A copy: the next run replaces the one of the test.
      const { width, height } = result.picture ?? { width: 0, height: 0 };
      const picture = src ? await saveMarked(await createImageBitmap(await (await fetch(src)).blob()), marked, { x: 0, y: 0, width, height }) : null;
      const reply = testReply(result, text.trim(), picture, marked);
      if (action === "send" && target.canSendNow) {
        if (!(await target.send(reply))) return void toast.error("The comment was not sent. The conversation says why.");
        toast.success("Sent to the agent");
      } else {
        if (!target.add(reply)) return void toast.error(NOT_ADDED, { description: reply.text });
        toast.success("Added to your message");
      }
      setText("");
      onSent();
    } catch (e) {
      toast.error("Couldn't send the comment", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-dictation-scope="" data-testid="task-test-comment" className={cn(REPLY_FIELD_CLASS, "shadow-none")} onKeyDown={(e) => {
      if (e.key !== "Escape" || isImeKey(e) || !text) return;
      // It leaves the field, and the panel stays open.
      e.preventDefault();
      field.current?.blur();
    }}>
      <ReplyField
        text={text}
        onText={setText}
        fieldRef={field}
        label={`Tell the agent about “${result.title.join(" > ")}”`}
        placeholder="Tell the agent about it"
        preference={pageCommentDefault}
        disabled={busy || target.disabled}
        canSendNow={target.canSendNow}
        projectWords={target.projectWords}
        onDeliver={(action) => void deliver(action)}
      />
    </div>
  );
}
