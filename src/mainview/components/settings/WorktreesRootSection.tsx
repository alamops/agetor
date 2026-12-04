import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import type { WorktreesRootInfo } from "../../../shared/worktrees-root.ts";

/**
 * Settings → General → Tasks: the folder new task worktrees (and
 * multi-repository workspaces) are created in
 * (docs/architecture/task-lifecycle.md § Workspace folder). The core validates
 * the folder, creates it if needed and marks it; a refused folder shows the
 * core's reason. Existing tasks keep their folder.
 */
export function WorktreesRootSection() {
  const [info, setInfo] = useState<WorktreesRootInfo | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    api
      .getWorktreesRoot()
      .then((next) => {
        if (!mountedRef.current) return;
        setInfo(next);
        setDraft(next.path);
      })
      .catch((e: unknown) => {
        if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const save = async (path: string | null) => {
    if (saving) return;
    setSaving(true);
    try {
      const next = await api.setWorktreesRoot(path);
      if (!mountedRef.current) return;
      setInfo(next);
      setDraft(next.path);
      setError(null);
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const choose = async () => {
    const refs = await api.pickRefs("folder", info?.path).catch(() => []);
    const picked = refs[0]?.path;
    if (picked) await save(picked);
  };

  const dirty = info !== null && draft.trim() !== info.path;

  return (
    <section className="space-y-1" data-testid="settings-worktrees-root">
      <label htmlFor="worktrees-root-input" className="text-xs text-muted-foreground">
        Workspace folder for new tasks
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="worktrees-root-input"
          value={draft}
          disabled={!info || saving}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-8 font-mono text-xs"
          aria-describedby="worktrees-root-description"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && dirty) void save(draft);
          }}
        />
        {dirty ? (
          <Button size="sm" disabled={saving} onClick={() => void save(draft)}>
            Save
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={!info || saving} onClick={() => void choose()}>
            Choose…
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="aria-disabled:cursor-default aria-disabled:opacity-50"
          aria-disabled={!info || info.isDefault || saving}
          onClick={() => {
            if (!info || info.isDefault || saving) return;
            void save(null);
          }}
        >
          Use default
        </Button>
      </div>
      <p id="worktrees-root-description" className="text-2xs text-muted-foreground">
        Each new task's git worktree is created in a subfolder here. Existing tasks keep their folder. Choose an empty
        folder outside any git repository.
        {info && !info.isDefault && <> Default: <span className="font-mono">{info.defaultPath}</span></>}
      </p>
      {error && (
        <p className="text-2xs text-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
