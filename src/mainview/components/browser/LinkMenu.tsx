import { useEffect, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { copyText } from "@/components/handoff/HandoffArtifactChips";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { type LinkAsked, linkProfiles, onLinkMenu, openInOwnBrowser, openLinkAs } from "@/lib/open-link";
import { INCOGNITO } from "../../../shared/browser.ts";
import { ProfileAvatar } from "./Profiles";

async function itemsFor(url: string): Promise<ContextMenuItem[]> {
  const here = await linkProfiles(url);
  const openAs = (id: string, label: string): ContextMenuItem => ({
    id,
    label,
    avatar: <ProfileAvatar profiles={here!.profiles} id={id} className="-mx-px" />,
    hint: id === here!.standard ? "Default" : undefined,
    onSelect: () => openLinkAs(url, id),
  });
  return [
    ...(here ? [...here.profiles.map((p) => openAs(p.id, `Open as ${p.name}`)), openAs(INCOGNITO, "Open in Incognito"), { type: "separator", id: "more" } as const] : []),
    { id: "own", label: "Open in your browser", icon: ExternalLink, onSelect: () => openInOwnBrowser(url) },
    { id: "copy", label: "Copy link", icon: Copy, onSelect: () => void copyText(url) },
  ];
}

/** The menu of every web link in Agetor: whose accounts it opens with (docs/architecture/browser.md#links). Mount it once. */
export function LinkMenu() {
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  useEffect(
    () =>
      onLinkMenu(({ url, x, y }: LinkAsked) => {
        // The core can be slow to name the profiles. Whoever went on meanwhile gets no menu any more.
        const wentOn = new AbortController();
        for (const type of ["mousedown", "keydown", "wheel"]) document.addEventListener(type, () => wentOn.abort(), { capture: true, passive: true, signal: wentOn.signal });
        void itemsFor(url).then((items) => {
          if (wentOn.signal.aborted) return;
          wentOn.abort();
          setMenu({ x, y, items });
        });
      }),
    [],
  );
  return <ContextMenu open={menu !== null} x={menu?.x ?? 0} y={menu?.y ?? 0} items={menu?.items ?? []} onClose={() => setMenu(null)} label="Open this link" testId="link-menu" />;
}
