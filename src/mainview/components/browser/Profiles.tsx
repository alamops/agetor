import { useState } from "react";
import { AppWindow, ChevronDown, HatGlasses, Pin, Plus, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { BROWSER_COLORS, type BrowserProfile, INCOGNITO } from "../../../shared/browser.ts";

export const profileName = (profiles: BrowserProfile[], id: string): string => (id === INCOGNITO ? "Incognito" : profiles.find((p) => p.id === id)?.name ?? "");

/** A profile's color with the first letter of its name. */
export function ProfileAvatar({ profiles, id, className }: { profiles: BrowserProfile[]; id: string; className?: string }) {
  const profile = profiles.find((p) => p.id === id);
  return (
    <span
      aria-hidden
      className={cn("flex size-4 shrink-0 select-none items-center justify-center rounded-full text-[0.625rem] font-medium leading-none text-white", className)}
      style={{ background: BROWSER_COLORS[profile?.color ?? "gray"] }}
    >
      {id === INCOGNITO ? <HatGlasses className="size-3" /> : [...(profile?.name ?? "")][0]?.toUpperCase()}
    </span>
  );
}

interface Props {
  profiles: BrowserProfile[];
  /** The shown tab's, or the one a new tab gets. */
  current: string;
  standard: string;
  /** There is room for its name beside the address. */
  named: boolean;
  onPick: (id: string) => void;
  /** Null without a project, which is what has a default. */
  onStandard: ((id: string) => void) | null;
  /** Null when the tab has nothing to go on with in a Chrome window. */
  onWindow: (() => void) | null;
  onNew: () => void;
  onManage: () => void;
}

/** Whose accounts the shown tab works with, and the menu that changes it (docs/architecture/browser.md#profiles). */
export function ProfileButton({ profiles, current, standard, named, onPick, onStandard, onWindow, onNew, onManage }: Props) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const name = profileName(profiles, current);
  const open = (at: DOMRect) => {
    const choice = (id: string): ContextMenuItem => ({
      id,
      label: profileName(profiles, id),
      avatar: <ProfileAvatar profiles={profiles} id={id} className="-mx-px" />,
      hint: id === standard ? "Default" : undefined,
      checked: id === current,
      onSelect: () => onPick(id),
    });
    setMenu({
      x: at.left,
      y: at.bottom + 4,
      items: [
        ...profiles.map((p) => choice(p.id)),
        choice(INCOGNITO),
        { type: "separator", id: "more" },
        ...(onStandard && current !== standard ? [{ id: "standard", label: `Start this project's tabs with ${name}`, icon: Pin, onSelect: () => onStandard(current) }] : []),
        ...(onWindow ? [{ id: "window", label: "Open in a Chrome window", icon: AppWindow, onSelect: onWindow }] : []),
        { id: "new", label: "New profile…", icon: Plus, onSelect: onNew },
        { id: "manage", label: "Manage profiles…", icon: SlidersHorizontal, onSelect: onManage },
      ],
    });
  };
  return (
    <>
      <Tooltip align="end" label="The accounts and sign-ins this tab works with">
        <Button
          size="sm"
          variant="outline"
          className="h-7 min-w-0 max-w-40 shrink-0 gap-1.5 px-1.5 text-xs font-normal"
          aria-label={`Profile: ${name}`}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          data-testid="browser-profile"
          // The press that closes the menu does not open it again.
          onMouseDown={(e) => menu && e.stopPropagation()}
          onClick={(e) => (menu ? setMenu(null) : open(e.currentTarget.getBoundingClientRect()))}
        >
          <ProfileAvatar profiles={profiles} id={current} />
          {named && <span className="truncate">{name}</span>}
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </Tooltip>
      <ContextMenu open={menu !== null} x={menu?.x ?? 0} y={menu?.y ?? 0} items={menu?.items ?? []} onClose={() => setMenu(null)} label="Profile of this tab" testId="browser-profile-menu" />
    </>
  );
}
