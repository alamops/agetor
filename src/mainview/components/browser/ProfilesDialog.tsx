import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl, type SegmentedItem } from "@/components/ui/segmented-control";
import { api } from "@/lib/api";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { isImeKey } from "@/lib/ime-key";
import { cn } from "@/lib/utils";
import { BROWSER_COLORS, BROWSER_LIMITS, type BrowserAgentUse, type BrowserColor, type BrowserProfile, type BrowserProfilePatch, MAIN_PROFILE } from "../../../shared/browser.ts";
import { ProfileAvatar } from "./Profiles";

const COLORS = Object.keys(BROWSER_COLORS) as BrowserColor[];
const NEW = "new";
const AGENT_USES: (SegmentedItem & { value: BrowserAgentUse })[] = [
  { value: "ask", label: "Ask per task", title: "You are asked once for each task" },
  { value: "always", label: "Always" },
  { value: "never", label: "Never" },
];

interface Props {
  profiles: BrowserProfile[];
  /** `new` asks for a new one and closes when it is made. */
  start: "list" | "new";
  onClose: () => void;
  onMade?: (profile: BrowserProfile) => void;
  /** After each change. An open browser is told by the core. */
  onChanged?: () => void;
}

/** The profiles of Agetor's browser, which all projects share (docs/architecture/browser.md#profiles). */
export function ProfilesDialog({ profiles, start, onClose, onMade, onChanged }: Props) {
  const uid = useId();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<string | null>(start === "new" ? NEW : null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const change = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setFailed(null);
    try {
      const got = await work();
      onChanged?.();
      return got;
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async (values: Required<BrowserProfilePatch>) => {
    const profile = await change(() => (editing === NEW ? api.addBrowserProfile(values) : api.updateBrowserProfile(editing!, values)));
    if (!profile) return;
    if (editing === NEW) onMade?.(profile);
    if (start === "new") onClose();
    else setEditing(null);
  };
  const signOut = async (p: BrowserProfile) => {
    const ok = await confirm({
      title: `Sign ${p.name} out everywhere?`,
      description: "Its sign-ins and everything sites kept for it are deleted. Its open tabs load again.",
      confirmLabel: "Sign out everywhere",
      variant: "destructive",
    });
    if (ok) await change(() => api.signOutBrowserProfile(p.id));
  };
  const remove = async (p: BrowserProfile) => {
    const ok = await confirm({
      title: `Delete "${p.name}"?`,
      description: "Its sign-ins and everything sites kept for it are deleted. Its tabs, and the projects that start with it, go on with the first profile.",
      confirmLabel: "Delete profile",
      variant: "destructive",
    });
    if (ok) await change(() => api.deleteBrowserProfile(p.id));
  };
  const form = (profile: BrowserProfile | null) => (
    <ProfileForm
      key={profile?.id ?? NEW}
      profile={profile}
      color={COLORS.find((c) => !profiles.some((p) => p.color === c)) ?? COLORS[0]!}
      busy={busy}
      onSave={save}
      onCancel={() => (start === "new" ? onClose() : setEditing(null))}
    />
  );

  // Out of the task panel, which is moved with a transform.
  return createPortal(
    <Dialog open onClose={onClose} labelledBy={`${uid}-title`} describedBy={`${uid}-what`} closeOnBackdrop={false} className="flex max-h-[calc(100vh-2rem)] w-[30rem] max-w-[92vw] flex-col p-0">
      <DialogHeader>
        <div className="min-w-0">
          <DialogTitle id={`${uid}-title`}>{start === "new" ? "New profile" : "Browser profiles"}</DialogTitle>
          <DialogDescription id={`${uid}-what`}>Each one keeps its own accounts, sign-ins and site data. All your projects can use it.</DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="space-y-3">
        {failed && <Notice tone="danger">{failed}</Notice>}
        {start === "new" ? form(null) : (
          <>
            <ul className="divide-y divide-border/60 rounded-md border border-border/60" data-testid="browser-profiles">
              {profiles.map((p) => (
                <li key={p.id} className="px-3 py-2">
                  {editing === p.id ? form(p) : (
                    <div className="flex items-center gap-2">
                      <ProfileAvatar profiles={profiles} id={p.id} className="size-5 text-2xs" />
                      <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" aria-label={`Edit ${p.name}`} onClick={() => setEditing(p.id)}>Edit</Button>
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" aria-label={`Sign ${p.name} out everywhere`} blocked={busy} onClick={() => void signOut(p)}>Sign out</Button>
                      {p.id !== MAIN_PROFILE && <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-danger hover:text-danger" aria-label={`Delete ${p.name}`} blocked={busy} onClick={() => void remove(p)}>Delete</Button>}
                    </div>
                  )}
                </li>
              ))}
              {editing === NEW && <li className="px-3 py-2">{form(null)}</li>}
            </ul>
            {editing !== NEW && (
              <Button size="sm" variant="outline" className="gap-1.5" blocked={profiles.length >= BROWSER_LIMITS.profiles} onClick={() => setEditing(NEW)}>
                <Plus className="size-3.5" aria-hidden />New profile
              </Button>
            )}
          </>
        )}
      </DialogBody>
      {start === "list" && <DialogFooter><Button size="sm" onClick={onClose}>Done</Button></DialogFooter>}
    </Dialog>,
    document.body,
  );
}

function ProfileForm({ profile, color: free, busy, onSave, onCancel }: { profile: BrowserProfile | null; color: BrowserColor; busy: boolean; onSave: (values: Required<BrowserProfilePatch>) => Promise<void>; onCancel: () => void }) {
  const uid = useId();
  const colors = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(profile?.name ?? "");
  const [color, setColor] = useState(profile?.color ?? free);
  const [agents, setAgents] = useState(profile?.agents ?? "ask");
  const submitScope = useSubmitScope();
  const save = (): Promise<void> => submitScope.track(async () => {
    if (name.trim() && !busy) await onSave({ name: name.trim(), color, agents });
  });
  return (
    <div ref={submitScope.ref} className="space-y-3">
      <Field controlId={`${uid}-name`}>
        <FieldLabel>Name</FieldLabel>
        <Input
          id={`${uid}-name`}
          data-testid="browser-profile-name"
          autoFocus
          value={name}
          maxLength={BROWSER_LIMITS.profileName}
          placeholder="Store owner"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || isImeKey(e)) return;
            e.preventDefault();
            void save();
          }}
          dictate="title"
        />
      </Field>
      <div className="space-y-1.5">
        <FieldLabel id={`${uid}-agents`}>Agents may use its accounts</FieldLabel>
        <SegmentedControl aria-labelledby={`${uid}-agents`} testId="browser-profile-agents" size="sm" items={AGENT_USES} value={agents} onChange={(v) => setAgents(v as BrowserAgentUse)} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          ref={colors}
          role="radiogroup"
          aria-label="Color"
          className="flex gap-1.5"
          onKeyDown={(e) => {
            const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!by) return;
            e.preventDefault();
            const next = COLORS[(COLORS.indexOf(color) + by + COLORS.length) % COLORS.length]!;
            setColor(next);
            colors.current?.querySelector<HTMLElement>(`[data-color="${next}"]`)?.focus();
          }}
        >
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === color}
              aria-label={c}
              data-color={c}
              tabIndex={c === color ? 0 : -1}
              onClick={() => setColor(c)}
              className={cn("size-5 rounded-full outline-none ring-offset-2 ring-offset-card focus-visible:ring-2 focus-visible:ring-ring", c === color && "ring-2 ring-foreground")}
              style={{ background: BROWSER_COLORS[c] }}
            />
          ))}
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button size="sm" blocked={busy || !name.trim()} onClick={() => void save()}>{profile ? "Save" : "Create profile"}</Button>
        </div>
      </div>
    </div>
  );
}
