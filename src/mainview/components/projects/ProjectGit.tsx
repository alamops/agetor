import { useCallback, useEffect, useId, useState } from "react";
import { CredentialFixButton } from "@/components/git-credentials/GitCredentialsFix";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { api } from "@/lib/api";
import { updateCrew } from "@/lib/crews";
import type { Crew, CrewPatch } from "../../../shared/crew.ts";
import { CREW_FOLLOW, type CrewFollow, FOLLOW_TEXT } from "../../../shared/crew-follow.ts";
import { GIT_GRANT_LEVELS, GIT_GRANT_TEXT, GIT_GRANTS, GIT_LEVEL_LABEL, type GitLevel } from "../../../shared/crew-git.ts";

/** Settings of a project: its repositories on their Git hosts, what its agents may do there, and whose words they may trust. */
export function ProjectGit({ crew, onChange }: { crew: Crew; onChange: (patch: CrewPatch) => void }) {
  const uid = useId();
  return (
    <section aria-labelledby={`${uid}-title`} className="space-y-4 border-t border-border/60 pt-4" data-testid="project-git">
      <div>
        <h2 id={`${uid}-title`} className="text-sm font-medium">Git</h2>
        <p className="text-xs text-muted-foreground">What the orchestrator and the tasks of this project may do on GitHub, GitLab and Bitbucket, under your account.</p>
      </div>
      {crew.folders.length > 0 && (
        <ul aria-label="Repositories" className="divide-y divide-border/60 rounded-md border border-border/60">
          {crew.folders.map((f) => <Repository key={f.path} path={f.path} />)}
        </ul>
      )}
      <div className="space-y-3">
        {GIT_GRANTS.map((grant) => (
          <div key={grant} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
            <div className="min-w-0 flex-1 basis-52">
              <p id={`${uid}-${grant}`} className="text-sm">{GIT_GRANT_TEXT[grant].label}</p>
              <p className="text-xs text-muted-foreground">{GIT_GRANT_TEXT[grant].what}</p>
            </div>
            <SegmentedControl
              size="sm"
              className="[&>button]:flex-none"
              aria-labelledby={`${uid}-${grant}`}
              value={crew.git[grant]}
              items={GIT_GRANT_LEVELS[grant].map((level) => ({ value: level, label: GIT_LEVEL_LABEL[level], testId: `project-git-${grant}-${level}` }))}
              onChange={(level) => onChange({ git: { ...crew.git, [grant]: level as GitLevel } })}
            />
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        “Ask if public” asks you first where everybody can read the repository. A task's agent also has your shell. If it runs git or gh by itself,
        its instructions hold it back, not these switches.
      </p>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
          <p id={`${uid}-follow`} className="min-w-0 flex-1 basis-52 text-sm">When something happens on a pull request</p>
          <SegmentedControl
            size="sm"
            className="[&>button]:flex-none"
            aria-labelledby={`${uid}-follow`}
            value={crew.follow}
            items={CREW_FOLLOW.map((f) => ({ value: f, label: FOLLOW_TEXT[f].label, testId: `project-follow-${f}` }))}
            onChange={(follow) => onChange({ follow: follow as CrewFollow })}
          />
        </div>
        <p className="text-xs text-muted-foreground" data-testid="project-follow-what">
          {crew.git.read === "off" && crew.follow !== "off" ? `“${GIT_GRANT_TEXT.read.label}” is off, so nobody looks.` : FOLLOW_TEXT[crew.follow].what}
          {crew.follow === "act" && crew.git.read !== "off" && " What people write who can't write to the repository waits for your OK."}
        </p>
      </div>
      {crew.trustedAuthors.length > 0 && <Trusted crew={crew} />}
    </section>
  );
}

type Access = { name: string; login: string | null; error: string | null };

/** One folder: whose account works for its repository, or what is missing. */
function Repository({ path }: { path: string }) {
  const [access, setAccess] = useState<Access | null>(null);
  const [asked, setAsked] = useState(0);
  const again = useCallback(() => setAsked((n) => n + 1), []);
  useEffect(() => {
    let gone = false;
    const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    void (async (): Promise<Access> => {
      try {
        const { owner, name } = await api.getProviderInfo(path);
        return await api.getGitHubViewer({ path }).then(({ login }) => ({ name: `${owner}/${name}`, login, error: null }), (e: unknown) => ({ name: `${owner}/${name}`, login: null, error: why(e) }));
      } catch {
        return { name: path, login: null, error: null };
      }
    })().then((got) => {
      if (!gone) setAccess(got);
    });
    return () => {
      gone = true;
    };
  }, [path, asked]);
  return (
    <li className="flex items-center justify-between gap-4 px-3 py-2 text-xs" data-testid="project-git-repository">
      <span className="min-w-0 truncate" title={path}>{access?.name ?? path}</span>
      {access === null ? <span className="shrink-0 text-muted-foreground">Checking…</span>
        : access.login !== null ? <span className="shrink-0 text-success">Connected{access.login && ` as ${access.login}`}</span>
        : access.error === null ? <span className="shrink-0 text-muted-foreground">Not on GitHub, GitLab or Bitbucket</span>
        : (
          <span className="flex min-w-0 items-center justify-end gap-2">
            <span className="min-w-0 truncate text-danger" title={access.error}>{access.error}</span>
            <CredentialFixButton error={access.error} scope={{ path, onFixed: again }} label="Connect" />
          </span>
        )}
    </li>
  );
}

/** The people the user always trusts here. Each can be taken off again. */
function Trusted({ crew }: { crew: Crew }) {
  const [failed, setFailed] = useState<string | null>(null);
  const remove = (key: string): void => {
    setFailed(null);
    updateCrew(crew.id, { trustedAuthors: crew.trustedAuthors.flatMap((a) => (a.key === key ? [] : [a.key])) }).catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div className="space-y-1.5">
      <p className="text-sm">People you always trust</p>
      <p className="text-xs text-muted-foreground">They can't write to the repository, and what they write still doesn't wait for your OK.</p>
      <ul className="space-y-1">
        {crew.trustedAuthors.map((a) => (
          <li key={a.key} className="flex items-center justify-between gap-4 text-xs" data-testid="project-git-trusted">
            <span className="min-w-0 truncate" title={a.key}>{a.name}</span>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => remove(a.key)} aria-label={`Don't trust ${a.name} any more`}>Remove</Button>
          </li>
        ))}
      </ul>
      {failed && <Notice tone="danger">{failed}</Notice>}
    </div>
  );
}
