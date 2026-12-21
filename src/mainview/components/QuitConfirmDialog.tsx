import { useRef } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
  forceQuitTasksFor,
  quitDialogModel,
  type QuitDialogAction,
  type QuitRequestEvent,
} from "@/lib/quit-dialog";

const TITLE_ID = "agetor-quit-dialog-title";
const DESC_ID = "agetor-quit-dialog-desc";

/**
 * Confirm-on-quit modal for a `quit_request` AppEvent (docs/specs/session-
 * survival.md, "Quit"). Two choices and Cancel: "Quit and keep tasks running"
 * (the default, focused first) and "Stop all tasks and quit". The wording and
 * the button set come from the pure `quitDialogModel`. A quit button posts
 * `/app/force-quit {tasks}` (fire-and-forget: the response races the process
 * exit) and Cancel just closes.
 *
 * It is the top layer whatever is open (the extensions manager, Settings, a confirmation, an image): it portals to the end of
 * `document.body` when it opens, and a second Cmd+Q while something came over it brings it to the front again. Without a DOM
 * (the markup tests) it renders in place.
 */
export function QuitConfirmDialog({
  request,
  onClose,
}: {
  /** The pending `quit_request`, or `null` while the dialog is closed. */
  request: QuitRequestEvent | null;
  onClose: () => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const model = request ? quitDialogModel(request) : null;

  const run = (action: QuitDialogAction) => {
    const tasks = forceQuitTasksFor(action);
    if (!request || tasks === null) {
      onClose();
      return;
    }
    const completely = request.completely;
    onClose();
    void api.forceQuit({ tasks, completely }).catch(() => { /* response races process exit */ });
  };

  const dialog = (
    <Dialog
      open={request !== null}
      onClose={onClose}
      className="max-w-md"
      labelledBy={TITLE_ID}
      describedBy={DESC_ID}
      initialFocusRef={keepRef}
      frontKey={request}
      // The quit question stays above every dialog that opens after it, such as a stack's replace question (ui/dialog.tsx).
      topLayer
    >
      {model && (
        <div data-testid="quit-dialog">
          <h2 id={TITLE_ID} className="text-sm font-semibold">{model.title}</h2>
          <div id={DESC_ID} className="mt-2 space-y-2 text-xs text-muted-foreground">
            <div>{model.body}</div>
            {model.titlesPreview && (
              <div className="font-mono text-foreground/80">{model.titlesPreview}</div>
            )}
            <ul className="space-y-1.5">
              <li data-testid="quit-dialog-keep-description">
                <span className="font-medium text-foreground">{model.labels.keep}.</span> {model.descriptions.keep}
              </li>
              <li data-testid="quit-dialog-stop-description">
                <span className="font-medium text-foreground">{model.labels.stop}.</span> {model.descriptions.stop}
              </li>
            </ul>
            {model.notes.map((note) => (
              <div key={note} data-testid="quit-dialog-note">{note}</div>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            {model.actions.map((action) => (
              <Button
                key={action}
                ref={action === "keep" ? keepRef : undefined}
                variant={action === "cancel" ? "outline" : action === "stop" ? "destructive" : "default"}
                data-testid={`quit-dialog-${action}`}
                onClick={() => run(action)}
              >
                {model.labels[action]}
              </Button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
