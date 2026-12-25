import { useEffect, useState } from "react";
import { ExternalLink } from "@/components/kanban/md-components";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { followedText, placeText, type TaskFollow } from "../../../shared/crew-follow.ts";
import type { Task } from "../../../shared/types.ts";

const LOOK_AGAIN_MS = 15_000;

/** In the details of a project's task: the pull requests and the issue it follows, how they stand, and the switch for this one task. */
export function TaskFollowing({ task: { id, updatedAt } }: { task: Pick<Task, "id" | "updatedAt"> }) {
  const [follow, setFollow] = useState<TaskFollow | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    const load = (): void => {
      if (document.hidden) return;
      // Kept as it is while the core can't be asked: the next look comes soon.
      api.getTaskFollow(id).then((got) => !gone && setFollow(got), () => {});
    };
    load();
    const timer = setInterval(load, LOOK_AGAIN_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [id, updatedAt]);
  if (!follow) return null;
  const { on, project, items } = follow;
  const set = (next: boolean): void => {
    setFailed(null);
    api.setTaskFollow(id, next).then(setFollow, (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  };
  return (
    <>
      <dt className="self-start text-muted-foreground">Follows</dt>
      <dd className="min-w-0 space-y-1" data-testid="task-following">
        {project === "off" ? (
          <p className="text-muted-foreground">Off in the settings of its project</p>
        ) : (
          <div className="flex items-center gap-2">
            <Switch checked={on} onCheckedChange={set} aria-label="Follow the pull requests and the issue of this task" data-testid="task-following-switch" />
            <span className="text-muted-foreground">{!on ? "Off for this task" : project === "act" ? "It goes on when something happens" : "You are told when something happens"}</span>
          </div>
        )}
        {project !== "off" && on && items.length === 0 && <p className="text-muted-foreground">It has no pull request yet</p>}
        {items.map((item) => (
          <div key={item.url} data-testid="task-following-item" title={item.error ?? undefined}>
            <ExternalLink href={item.url}>{item.repo}#{item.number}</ExternalLink>
            <span className="sr-only">{placeText(item)}</span>
            <span className={cn("text-muted-foreground", (item.error || item.conflict || item.failing.length > 0) && "text-warning")}> {followedText(item)}</span>
          </div>
        ))}
        {failed && <p role="alert" className="text-danger">That did not work: {failed}</p>}
      </dd>
    </>
  );
}
