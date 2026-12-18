import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleDot, FileMinus, FilePen, FilePlus, FileSymlink, GitCompare, RefreshCw, UploadCloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { diffTotals, gitStateLines } from "@/lib/task-panel-view";
import { cn } from "@/lib/utils";
import type { DiffFile, Task, TaskDiff, TaskGitStatus } from "../../../shared/types.ts";

/** How often the shown Changes tab checks the diff again on its own. */
export const CHANGES_REFRESH_MS = 15_000;

const STATUS_META: Record<DiffFile["status"], { label: string; icon: typeof FilePlus; cls: string }> = {
  added: { label: "added", icon: FilePlus, cls: "text-success" },
  modified: { label: "modified", icon: FilePen, cls: "text-warning" },
  deleted: { label: "deleted", icon: FileMinus, cls: "text-danger" },
  renamed: { label: "renamed", icon: FileSymlink, cls: "text-info" },
};

function splitPath(p: string): { dir: string; name: string } {
  const i = p.lastIndexOf("/");
  return i < 0 ? { dir: "", name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

/**
 * The Changes tab of the task panel: what the agent changed, at a glance. The
 * file list (with line counts) comes from the same `GET /tasks/:id/diff` the
 * diff dialog reads; the checkout's state (uncommitted, unpushed, on the
 * remote) from the panel's own 5 s git-status poll, passed in.
 *
 * The diff is fetched only while the tab is shown (it is not free on a big
 * worktree, and the webview has a small connection budget: run-panel.md),
 * again when the git status says something moved, and every
 * `CHANGES_REFRESH_MS` while it stays shown, because an edit inside an
 * already-dirty checkout changes none of the status facts. Mounted per task
 * by its call site (`key`), so nothing here needs a reset line.
 */
export function TaskChangesPane({
  task,
  repo,
  gitStatus,
  onShowDiff,
}: {
  task: Task;
  /** The repository tab of a multi-repository task, else null. */
  repo: string | null;
  gitStatus: TaskGitStatus | null;
  onShowDiff: (task: Task, repo?: string | null) => void;
}) {
  // Stamped with the repository it belongs to, so picking another repository
  // never shows the previous one's files beside the new one's state.
  const [diffState, setDiffState] = useState<{ repo: string | null; data: TaskDiff } | null>(null);
  const diff = diffState && diffState.repo === repo ? diffState.data : null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);
  // Refetch when the checkout moves: a new commit, new uncommitted work, or a
  // switched branch. The 5 s poll hands a new object every tick, so key on
  // the facts rather than the object.
  const statusKey = gitStatus
    ? `${gitStatus.hasChanges ? 1 : 0}:${gitStatus.ahead}:${gitStatus.branch ?? ""}:${gitStatus.hasUpstream ? 1 : 0}:${gitStatus.remoteSynced ? 1 : 0}`
    : "";

  useEffect(() => {
    const seq = ++seqRef.current;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    api.getTaskDiff(task.id, repo)
      .then((d) => {
        if (seq !== seqRef.current) return;
        setDiffState({ repo, data: d });
      })
      .catch((e: unknown) => {
        if (seq !== seqRef.current) return;
        setError(e instanceof Error ? e.message : "Couldn't load the changes");
      })
      .finally(() => {
        if (seq === seqRef.current) {
          inFlightRef.current = false;
          setLoading(false);
        }
      });
  }, [task.id, repo, statusKey, refreshTick]);

  // A bounded refresh while the tab is shown, skipped while a request is out.
  useEffect(() => {
    const id = setInterval(() => {
      if (!inFlightRef.current) setRefreshTick((n) => n + 1);
    }, CHANGES_REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  // A late answer for an earlier request must not land after unmount.
  useEffect(() => () => { seqRef.current++; }, []);

  const files = diff?.files ?? [];
  const totals = diffTotals(files);
  // Until the task has its own checkout, the git status reads the source
  // repository, not the task's work: say nothing about it here then.
  const entry = repo ? task.repositories?.find((r) => r.name === repo) : undefined;
  const checkoutReady = task.isolation !== "worktree" || Boolean(entry ? (entry.worktreePath ?? task.worktreePath) : task.worktreePath);
  const lines = checkoutReady ? gitStateLines(gitStatus) : [];

  return (
    <div
      role="tabpanel"
      id="task-panel-tabpanel-changes"
      aria-labelledby="task-panel-tab-changes"
      data-testid="changes-pane"
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
        <div className="min-w-0 text-xs">
          {diff == null && loading ? (
            <span className="text-muted-foreground">Loading changes…</span>
          ) : files.length === 0 ? (
            <span className="text-muted-foreground" data-testid="changes-empty">{diff?.note ?? "No changes yet."}</span>
          ) : (
            <span data-testid="changes-summary">
              <span className="font-medium">
                {totals.files} file{totals.files === 1 ? "" : "s"} changed
              </span>
              <span className="ml-2 font-mono text-success">+{totals.additions}</span>
              <span className="ml-1 font-mono text-danger">−{totals.deletions}</span>
              {diff?.base && <span className="ml-2 font-mono text-[10px] text-muted-foreground">vs {diff.base}</span>}
              {repo && <span className="ml-2 font-mono text-[10px] text-muted-foreground">in {repo}</span>}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip align="end" label="Check again">
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label="Refresh changes"
              disabled={loading}
              onClick={() => setRefreshTick((n) => n + 1)}
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
          </Tooltip>
          <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => onShowDiff(task, repo)} data-testid="changes-open-diff">
            <GitCompare className="size-3.5" /> Review diff
          </Button>
        </div>
      </div>

      {lines.length > 0 && (
        <ul className="space-y-1 border-b border-border/60 px-4 py-2.5 text-xs" data-testid="changes-git-state">
          {lines.map((l) => {
            const ok = l.startsWith("No uncommitted") || l.startsWith("No local commits");
            const Icon = ok ? CheckCircle2 : l.startsWith("Uncommitted") ? CircleDot : UploadCloud;
            return (
              <li key={l} className={cn("flex items-center gap-2", ok ? "text-muted-foreground" : "text-foreground")}>
                <Icon className={cn("size-3.5 shrink-0", ok ? "text-success" : "text-warning")} aria-hidden />
                {l}
              </li>
            );
          })}
        </ul>
      )}

      {error && <p className="px-4 py-2 text-xs text-destructive">{error}</p>}

      {files.length > 0 && (
        <ul aria-label="Changed files" className="py-1">
          {files.map((f) => {
            const meta = STATUS_META[f.status];
            const Icon = meta.icon;
            const { dir, name } = splitPath(f.path);
            return (
              <li key={`${f.oldPath ?? ""}→${f.path}`}>
                <button
                  type="button"
                  onClick={() => onShowDiff(task, repo)}
                  title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                  className="flex w-full items-center gap-2 px-4 py-1 text-left text-xs hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
                >
                  <Icon className={cn("size-3.5 shrink-0", meta.cls)} aria-label={meta.label} />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    <span className="text-muted-foreground">{dir}</span>
                    <span>{name}</span>
                  </span>
                  {f.binary ? (
                    <span className="shrink-0 text-[10px] text-muted-foreground">binary</span>
                  ) : (
                    <span className="shrink-0 font-mono text-[10px]">
                      <span className="text-success">+{f.additions}</span>{" "}
                      <span className="text-danger">−{f.deletions}</span>
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
