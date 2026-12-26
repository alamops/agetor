import { useEffect, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { isImeKey } from "@/lib/ime-key";
import { type DeviceSettings as Settings, parsePlace, type TextSize } from "../../../shared/device.ts";

const SIZES: { value: TextSize; label: string }[] = [
  { value: "small", label: "Small" },
  { value: "normal", label: "Normal" },
  { value: "large", label: "Large" },
  { value: "largest", label: "Largest" },
];

interface Props {
  /** Null until the device has said it. */
  settings: Settings | null;
  blocked: boolean;
  /** Change something, or with nothing in it only ask. */
  onSet: (change: Partial<Settings>) => void;
}

const inWords = (place: Settings["place"]) => (place ? `${place.latitude}, ${place.longitude}` : "");

/** What an app has to look right with: dark, large text, somewhere else (docs/architecture/devices.md#how-it-is-set). */
export function DeviceSettings({ settings, blocked, onSet }: Props) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const shown = open && !blocked;

  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
    };
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [shown]);

  // What was typed stays until the device answered.
  useEffect(() => setTyped(null), [settings]);

  const place = typed ?? inWords(settings?.place ?? null);
  const wrong = typed !== null && typed.trim() !== "" && parsePlace(typed) === null;
  const go = () => {
    if (typed === null || wrong) return;
    if (typed === inWords(settings?.place ?? null)) setTyped(null);
    else onSet({ place: parsePlace(typed) });
  };
  return (
    <div ref={root} className="relative shrink-0" data-popover-open={shown ? "" : undefined}>
      <Tooltip align="end" label="Dark mode, text size and location">
        <Button
          ref={button}
          size="icon"
          variant="ghost"
          className="size-7"
          aria-label="Device settings"
          aria-haspopup="dialog"
          aria-expanded={shown}
          data-testid="device-settings"
          blocked={blocked}
          onClick={() => {
            setTyped(null);
            if (!shown) onSet({});
            setOpen(!shown);
          }}
        >
          <SlidersHorizontal className="size-3.5" />
        </Button>
      </Tooltip>
      {shown && (
        <div role="dialog" aria-label="Device settings" data-testid="device-settings-panel" className="absolute right-0 top-full z-40 mt-1 w-72 space-y-3 rounded-md border border-border bg-card p-3 text-card-foreground shadow-xl">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="device-dark" className="text-xs font-medium">Dark mode</label>
            <Switch id="device-dark" checked={settings?.dark === true} blocked={!settings} onCheckedChange={(dark) => onSet({ dark })} />
          </div>
          <div className="space-y-1.5">
            <span id="device-text" className="block text-xs font-medium">Text size</span>
            <SegmentedControl size="sm" columns={2} aria-labelledby="device-text" value={settings?.text ?? null} items={SIZES} disabled={!settings} onChange={(text) => onSet({ text: text as TextSize })} />
          </div>
          <Field>
            <FieldLabel className="text-foreground">Location</FieldLabel>
            <PlaceInput value={place} wrong={wrong} onType={setTyped} onDone={go} />
            <p className={wrong ? "text-2xs text-danger" : "text-2xs text-muted-foreground"}>
              {wrong ? "Write it as latitude, longitude." : "As a map gives it: latitude, longitude. Empty: where it is by itself."}
            </p>
          </Field>
        </div>
      )}
    </div>
  );
}

function PlaceInput({ value, wrong, onType, onDone }: { value: string; wrong: boolean; onType: (text: string) => void; onDone: () => void }) {
  return (
    <Input
      aria-label="Location"
      data-testid="device-place"
      className="h-7 px-2 text-xs"
      placeholder="48.8584, 2.2945"
      value={value}
      aria-invalid={wrong || undefined}
      onChange={(e) => onType(e.target.value)}
      onBlur={onDone}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || isImeKey(e)) return;
        e.preventDefault();
        onDone();
      }}
    />
  );
}
