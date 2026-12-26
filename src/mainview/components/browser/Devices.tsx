import { useState } from "react";
import { ArrowLeft, ChevronDown, Circle, type LucideIcon, Pin, RotateCcwSquare, RotateCwSquare, Smartphone, Sparkles, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { Picker } from "@/components/ui/picker";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { buttonsOf, type DefaultDevices, type DeviceButton, type DeviceId, type DevicePlatform, type DeviceSettings as Settings, type DevicesFound, type DevicesInUse, type DeviceState, platformOf, titleOfDevice } from "../../../shared/device.ts";
import { DeviceSettings } from "./DeviceSettings";

const SYSTEMS: Record<DevicePlatform, string> = { ios: "iPhone and iPad", android: "Android" };

/** There is no room for a word beside a long name. */
const Mark = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <Tooltip label={label}>
    <span className="shrink-0">{children}</span>
  </Tooltip>
);

interface ListProps {
  found: DevicesFound[];
  use: DevicesInUse;
  /** The project's own. */
  standard: DefaultDevices;
  onOpen: (id: DeviceId, fresh: boolean) => void;
  onLimit: (limit: number | null) => void;
}

const NO_LIMIT = "none";
const LIMITS = [NO_LIMIT, "1", "2", "3", "4", "6", "8"];

/** The phones and tablets a new tab can have, and what is missing for more (docs/architecture/devices.md#the-panel). */
export function DeviceList({ found, use: { running, limit }, standard, onOpen, onLimit }: ListProps) {
  const limits = [...new Set([...LIMITS, String(limit ?? NO_LIMIT)])];
  return (
    <div className="mt-4 flex w-full max-w-sm flex-col gap-4 text-left" data-testid="device-list">
      {found.map(({ platform, devices, missing }) => (
        <section key={platform} aria-label={SYSTEMS[platform]} className="space-y-1">
          <h3 className="text-2xs font-medium text-muted-foreground">{SYSTEMS[platform]}</h3>
          {missing ? <p className="text-xs text-muted-foreground">{missing}</p> : (
            <ul className="max-h-64 overflow-y-auto rounded-md border border-border">
              {[...devices].sort((a, b) => Number(b.id === standard[platform]) - Number(a.id === standard[platform])).map((d) => (
                <li key={d.id} className="flex items-stretch border-b border-border/60 last:border-b-0">
                  <button type="button" data-testid="device-open" onClick={() => onOpen(d.id, false)} className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-xs outline-none hover:bg-accent focus-visible:bg-accent">
                    <Smartphone className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{d.name}</span>
                    {d.id === standard[platform] && <Mark label="Default"><Pin className="size-3 text-muted-foreground" aria-hidden /></Mark>}
                    {d.running && <Mark label="Running"><Circle className="size-2 fill-current text-success" aria-hidden /></Mark>}
                    <span className="flex-1" />
                    <span className="shrink-0 text-muted-foreground">{d.os}</span>
                  </button>
                  <Tooltip align="end" label="One like it that starts empty and is deleted afterwards">
                    <button type="button" data-testid="device-open-fresh" aria-label={`Fresh ${d.name}`} onClick={() => onOpen(d.id, true)} className="h-full border-l border-border/60 px-2 text-2xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent">
                      Fresh
                    </button>
                  </Tooltip>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      {found.some(({ devices }) => devices.length > 0) && (
        <div className="flex items-center gap-2 text-2xs text-muted-foreground">
          <span data-testid="devices-running">{running === 0 ? "None runs for Agetor" : running === 1 ? "1 runs for Agetor" : `${running} run for Agetor`}</span>
          <span className="flex-1" />
          <span id="device-limit">At most</span>
          <Picker
            className="w-24"
            triggerClassName="h-7 text-xs"
            labelId="device-limit"
            testId="device-limit"
            value={String(limit ?? NO_LIMIT)}
            items={limits.map((value) => ({ value, label: value === NO_LIMIT ? "No limit" : value }))}
            onChange={(value) => onLimit(value === NO_LIMIT ? null : Number(value))}
          />
        </div>
      )}
    </div>
  );
}

interface BarProps {
  device: DeviceState;
  /** There is room for more than its name. */
  wide: boolean;
  /** Those there are, once they are known. */
  found: DevicesFound[] | null;
  /** Null without a project, which is what has a default. */
  onStandard: ((id: DeviceId) => void) | null;
  standard: DefaultDevices;
  /** Ask for them again. */
  onLook: () => void;
  onPick: (id: DeviceId, fresh: boolean) => void;
  onPress: (button: DeviceButton) => void;
  settings: Settings | null;
  onSet: (change: Partial<Settings>) => void;
  picker: React.RefObject<HTMLButtonElement | null>;
  comment: React.ReactNode;
}

function lookOf(button: DeviceButton, landscape: boolean): { label: string; icon: LucideIcon } {
  switch (button) {
    case "back":
      return { label: "Back (Esc)", icon: ArrowLeft };
    case "home":
      return { label: "Home", icon: Circle };
    case "recents":
      return { label: "Open apps", icon: Square };
    case "turn":
      return landscape ? { label: "Turn it upright", icon: RotateCwSquare } : { label: "Turn it on its side", icon: RotateCcwSquare };
  }
}

/** In the address' place while the tab has a device: which one, and the buttons it has on its case. */
export function DeviceBar({ device, wide, found, standard, onStandard, onLook, onPick, onPress, settings, onSet, picker, comment }: BarProps) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const platform = platformOf(device.id);
  const items = (found ?? []).flatMap(({ devices }) => devices).map((d): ContextMenuItem => ({
    id: d.id,
    label: d.name,
    hint: d.id === standard[platformOf(d.id)] ? `${d.os} · Default` : d.os,
    icon: Smartphone,
    checked: d.id === device.id && !device.fresh,
    onSelect: () => onPick(d.id, false),
  }));
  const more: ContextMenuItem[] = [
    { type: "separator", id: "more" },
    ...(device.fresh ? [] : [{ id: "fresh", label: `A fresh ${device.name}`, icon: Sparkles, onSelect: () => onPick(device.id, true) }]),
    ...(onStandard && standard[platform] !== device.id ? [{ id: "standard", label: `Use ${device.name} in this project`, icon: Pin, onSelect: () => onStandard(device.id) }] : []),
  ];
  return (
    <>
      <Tooltip label="The device in this tab">
        <Button
          ref={picker}
          size="sm"
          variant="outline"
          className="h-7 min-w-0 gap-1.5 px-2 text-xs font-normal"
          aria-label={`Device: ${titleOfDevice(device)}, ${device.os}`}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          data-testid="device-picker"
          // The press that closes the menu does not open it again.
          onMouseDown={(e) => menu && e.stopPropagation()}
          onClick={(e) => {
            if (menu) return setMenu(null);
            onLook();
            const at = e.currentTarget.getBoundingClientRect();
            setMenu({ x: at.left, y: at.bottom + 4 });
          }}
        >
          <Smartphone className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{titleOfDevice(device)}</span>
          {wide && <span className="shrink-0 text-muted-foreground">{device.os}</span>}
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </Tooltip>
      <ContextMenu open={menu !== null && items.length > 0} x={menu?.x ?? 0} y={menu?.y ?? 0} items={more.length > 1 ? [...items, ...more] : items} onClose={() => setMenu(null)} label="Device of this tab" testId="device-menu" />
      <span className="flex-1" />
      {buttonsOf(platform).map((button) => {
        const { label, icon: Icon } = lookOf(button, device.landscape);
        return (
          <Tooltip key={button} align="end" label={label}>
            <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={label} data-testid={`device-${button}`} blocked={device.power !== "on"} onClick={() => onPress(button)}>
              <Icon className={cn("size-4", (button === "home" || button === "recents") && "size-3.5")} />
            </Button>
          </Tooltip>
        );
      })}
      {comment}
      <DeviceSettings settings={settings} blocked={device.power !== "on"} onSet={onSet} />
    </>
  );
}
