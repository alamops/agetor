import { Globe } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { setBrowserOpen, useBrowserOpen } from "@/lib/browser";
import { cn } from "@/lib/utils";
import type { BrowserOwner } from "../../../shared/browser.ts";

/** Opens and closes the browser of a task or a project beside its conversation. */
export function BrowserButton({ owner, className }: { owner: BrowserOwner; className?: string }) {
  const open = useBrowserOpen(owner);
  return (
    <Tooltip align="end" label={open ? "Close the browser" : "Open the browser"}>
      <Button size="icon" variant="ghost" aria-label="Browser" aria-pressed={open} data-testid="browser-toggle" className={cn(open && "bg-accent text-accent-foreground", className)} onClick={() => setBrowserOpen(owner, !open)}>
        <Globe className="size-4" />
      </Button>
    </Tooltip>
  );
}
