import { isImeKey } from "@/lib/ime-key";
import { useEffect, useState } from "react";
import { useBooleanPreference } from "@/lib/use-boolean-preference";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { FX_AUTO_RESUME_MAX, parseFxAutoResumeDelayInput } from "@/lib/fx-auto-resume-prefs";
import {
  CLAUDE_SESSIONS_LAUNCH_SCAN_PREF,
  FX_AUTO_RESUME_MAX_DELAY_SEC,
  FX_AUTO_RESUME_MIN_DELAY_SEC,
} from "../../../shared/types.ts";

export interface HarnessBehaviourProps {
  fxAutoResume: { enabled: boolean; delaySec: number };
  onFxAutoResumeChange: (next: { enabled: boolean; delaySec: number }) => void;
}

/**
 * Settings → Harnesses → Behaviour: the settings that belong to one kind of
 * harness rather than to the app. Each control writes the same preference or
 * route it wrote when it lived on the General page.
 */
export function HarnessBehaviourSection({
  fxAutoResume,
  onFxAutoResumeChange,
}: HarnessBehaviourProps) {
  const [launchScan, setLaunchScan] = useBooleanPreference(
    CLAUDE_SESSIONS_LAUNCH_SCAN_PREF,
    (stored) => stored !== "0",
    (on) => (on ? "1" : "0"),
  );

  // Local text mirror of `fxAutoResume.delaySec` so the field can hold an
  // in-progress keystroke (e.g. a momentarily-empty box while retyping)
  // without that draft round-tripping through the parent/preferences store
  // on every keystroke. Committed (clamped) on blur or Enter; resynced
  // whenever the prop changes from outside (e.g. another Settings instance,
  // or a revert on write failure).
  const [fxDelayInput, setFxDelayInput] = useState(String(fxAutoResume.delaySec));
  useEffect(() => {
    setFxDelayInput(String(fxAutoResume.delaySec));
  }, [fxAutoResume.delaySec]);
  const commitFxDelay = () => {
    const clamped = parseFxAutoResumeDelayInput(fxDelayInput);
    setFxDelayInput(String(clamped));
    if (clamped !== fxAutoResume.delaySec) {
      onFxAutoResumeChange({ ...fxAutoResume, delaySec: clamped });
    }
  };

  return (
    <section className="space-y-4" data-testid="harness-behaviour-section" aria-label="Harness behaviour">
      <h3 className="text-xs font-medium text-muted-foreground">Behaviour</h3>

      <div className="space-y-3 rounded-md border p-3" data-testid="harness-behaviour-claude">
        <h4 className="text-xs font-medium">Claude Code</h4>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="claude-sessions-launch-scan" className="text-xs text-muted-foreground">
              Look for Claude Code and OpenCode sessions on launch
            </label>
            <Switch
              id="claude-sessions-launch-scan"
              data-testid="claude-sessions-launch-scan"
              checked={launchScan}
              onCheckedChange={setLaunchScan}
              aria-label="Look for Claude Code and OpenCode sessions on launch"
            />
          </div>
          <p className="text-[11px] text-muted-foreground">
            On startup, notice Claude Code and OpenCode sessions that were started outside Agetor so you can import them.
          </p>
        </div>
      </div>

      <div className="space-y-3 rounded-md border p-3" data-testid="harness-behaviour-fx">
        <h4 className="text-xs font-medium">fx</h4>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="fx-auto-resume" className="text-xs text-muted-foreground">
              Auto-resume fx after a rate limit
            </label>
            <Switch
              id="fx-auto-resume"
              data-testid="settings-fx-auto-resume"
              checked={fxAutoResume.enabled}
              onCheckedChange={(enabled) => onFxAutoResumeChange({ ...fxAutoResume, enabled })}
              aria-label="Auto-resume fx after a rate limit"
            />
          </div>
          <p className="text-[11px] text-muted-foreground">
            When fx pauses after repeated Gateway 429s, Agetor resumes the response automatically, up to {FX_AUTO_RESUME_MAX} times per pause.
          </p>
          <div className="flex items-center justify-between gap-4 pt-1">
            <label htmlFor="fx-auto-resume-delay" className="text-xs text-muted-foreground">
              Auto-resume delay (seconds)
            </label>
            <Input
              id="fx-auto-resume-delay"
              data-testid="settings-fx-auto-resume-delay"
              type="number"
              min={FX_AUTO_RESUME_MIN_DELAY_SEC}
              max={FX_AUTO_RESUME_MAX_DELAY_SEC}
              step={10}
              className="w-24"
              disabled={!fxAutoResume.enabled}
              value={fxDelayInput}
              onChange={(e) => setFxDelayInput(e.target.value)}
              onBlur={commitFxDelay}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || isImeKey(e)) return;
                e.preventDefault();
                commitFxDelay();
                e.currentTarget.blur();
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
