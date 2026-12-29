import { useId } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "@/components/ui/dialog";
import { closeBrowserWindow, useBrowserInWindow } from "@/lib/browser";
import { browserOwnerKey } from "../../../shared/browser.ts";
import { BrowserPanel } from "./BrowserPanel";

/** The browser over everything else, for a link followed where a page beside it would not be seen
 *  (docs/architecture/browser.md#links). Mount it once. */
export function BrowserWindow() {
  const place = useBrowserInWindow();
  const title = useId();
  if (!place) return null;
  return createPortal(
    // Over a question too, when the link was in one. A text selected on the page can end outside: that press closes nothing.
    <Dialog open question closeOnBackdrop={false} onClose={closeBrowserWindow} labelledBy={title} className="flex h-[90vh] max-w-6xl overflow-hidden p-0">
      <h2 id={title} className="sr-only">Browser</h2>
      <BrowserPanel key={browserOwnerKey(place.owner)} owner={place.owner} crewId={place.crewId} active inWindow onClose={closeBrowserWindow} />
    </Dialog>,
    document.body,
  );
}
