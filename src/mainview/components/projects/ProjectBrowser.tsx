import { useCallback, useEffect, useState } from "react";
import { ProfileAvatar } from "@/components/browser/Profiles";
import { ProfilesDialog } from "@/components/browser/ProfilesDialog";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { api } from "@/lib/api";
import { type BrowserProfile, INCOGNITO, MAIN_PROFILE } from "../../../shared/browser.ts";
import type { Crew, CrewPatch } from "../../../shared/crew.ts";
import { SettingRow, SettingsCard } from "./SettingRow";

/** Settings of a project: whose accounts new tabs of the browser start with (docs/architecture/browser.md#profiles). */
export function ProjectBrowser({ crew, onChange }: { crew: Crew; onChange: (patch: CrewPatch) => void }) {
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [managing, setManaging] = useState(false);
  const load = useCallback(() => void api.browserProfiles().then(setProfiles, () => {}), []);
  // A new default can come with a profile made in the browser's own menu.
  useEffect(load, [load, crew.browserProfile]);
  const items = [...profiles.map((p) => ({ value: p.id, label: p.name })), { value: INCOGNITO, label: "Incognito" }];
  return (
    <SettingsCard>
      <SettingRow label="New tabs start with" labelId="project-browser" what="A profile keeps its own accounts and sign-ins. You can change it on any tab.">
        <div className="flex max-w-full items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => setManaging(true)}>Manage profiles</Button>
          <Picker
            className="w-44"
            triggerClassName="h-8 text-xs"
            labelId="project-browser"
            testId="project-browser-profile"
            value={crew.browserProfile ?? MAIN_PROFILE}
            items={items}
            leadingIcon={<ProfileAvatar profiles={profiles} id={crew.browserProfile ?? MAIN_PROFILE} />}
            renderItem={(item) => <span className="flex min-w-0 items-center gap-2"><ProfileAvatar profiles={profiles} id={item.value} /><span className="truncate">{item.label}</span></span>}
            onChange={(id) => onChange({ browserProfile: id === MAIN_PROFILE ? null : id })}
          />
        </div>
      </SettingRow>
      {managing && <ProfilesDialog profiles={profiles} start="list" onClose={() => setManaging(false)} onChanged={load} />}
    </SettingsCard>
  );
}
