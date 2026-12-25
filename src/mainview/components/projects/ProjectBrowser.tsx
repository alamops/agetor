import { useCallback, useEffect, useState } from "react";
import { ProfileAvatar } from "@/components/browser/Profiles";
import { ProfilesDialog } from "@/components/browser/ProfilesDialog";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { api } from "@/lib/api";
import { type BrowserProfile, INCOGNITO, MAIN_PROFILE } from "../../../shared/browser.ts";
import type { Crew, CrewPatch } from "../../../shared/crew.ts";

/** Settings of a project: whose accounts new tabs of the browser start with (docs/architecture/browser.md#profiles). */
export function ProjectBrowser({ crew, onChange }: { crew: Crew; onChange: (patch: CrewPatch) => void }) {
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [managing, setManaging] = useState(false);
  const load = useCallback(() => void api.browserProfiles().then(setProfiles, () => {}), []);
  // A new default can come with a profile made in the browser's own menu.
  useEffect(load, [load, crew.browserProfile]);
  const items = [...profiles.map((p) => ({ value: p.id, label: p.name })), { value: INCOGNITO, label: "Incognito" }];
  return (
    <div className="space-y-1.5">
      <span id="project-browser" className="block text-xs font-medium text-muted-foreground">Browser tabs start with</span>
      <div className="flex items-center gap-2">
        <Picker
          className="w-60"
          labelId="project-browser"
          testId="project-browser-profile"
          value={crew.browserProfile ?? MAIN_PROFILE}
          items={items}
          leadingIcon={<ProfileAvatar profiles={profiles} id={crew.browserProfile ?? MAIN_PROFILE} />}
          renderItem={(item) => <span className="flex min-w-0 items-center gap-2"><ProfileAvatar profiles={profiles} id={item.value} /><span className="truncate">{item.label}</span></span>}
          onChange={(id) => onChange({ browserProfile: id === MAIN_PROFILE ? null : id })}
        />
        <Button size="sm" variant="ghost" onClick={() => setManaging(true)}>Manage profiles</Button>
      </div>
      <p className="text-xs text-muted-foreground">A profile keeps its own accounts and sign-ins. You can change it on any tab.</p>
      {managing && <ProfilesDialog profiles={profiles} start="list" onClose={() => setManaging(false)} onChanged={load} />}
    </div>
  );
}
