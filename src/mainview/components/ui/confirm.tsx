import * as React from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

export interface ConfirmOptions {
  title: string;
  /** Body content. Plain string or any JSX. */
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `destructive` paints the confirm button red and defaults focus to Cancel. */
  variant?: "default" | "destructive";
}

type Resolver = (ok: boolean) => void;

/** One question; `id` tells it from the one it replaced, which may have asked the same thing. */
interface Question extends ConfirmOptions {
  id: number;
}

const ConfirmContext = React.createContext<
  ((opts: ConfirmOptions) => Promise<boolean>) | null
>(null);

const TITLE_ID = "agetor-confirm-title";
const DESC_ID = "agetor-confirm-desc";

/**
 * Mount once near the React root. Renders a single dialog driven by whatever
 * the latest `useConfirm()` call requested — so callers stay simple:
 *
 *     const confirm = useConfirm();
 *     if (await confirm({ title: "Delete?" })) doIt();
 *
 * The promise resolves `true` on confirm and `false` on Cancel, backdrop click,
 * Escape, or a superseding `confirm()` call. For `variant: "destructive"` we
 * default focus to Cancel so a fat-finger Enter doesn't fire the destructive
 * action.
 *
 * The dialog portals to `document.body`: `Dialog` renders nothing while
 * closed, so an opening confirm is appended after every other body-level
 * dialog (the bundle import/export dialogs portal there too) and stacks above
 * the dialog that asked, instead of under it. It stays there (`question`)
 * while another dialog is opened or raised, and a question that replaces the
 * one shown comes to the front again (`frontKey`). Only the quit question is
 * above it.
 */
export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = React.useState<Question | null>(null);
  // Single source of truth for the active resolver. `pending` only describes
  // what to render.
  const activeResolver = React.useRef<Resolver | null>(null);
  const lastId = React.useRef(0);

  // A pair of refs per question: a new question is a new initial focus, which the dialog applies again, so a question that
  // replaces another one of the same kind starts on its own button, not on the one the user had moved to in the last one. Beneath
  // the quit question the dialog leaves the focus where it is.
  const questionId = pending?.id;
  const { cancelBtnRef, confirmBtnRef } = React.useMemo(
    () => ({ cancelBtnRef: React.createRef<HTMLButtonElement>(), confirmBtnRef: React.createRef<HTMLButtonElement>(), questionId }),
    [questionId],
  );

  const confirm = React.useCallback((opts: ConfirmOptions) => {
    // If a dialog is already open and a new confirm() is requested, resolve
    // the previous one with `false` so its caller doesn't hang.
    activeResolver.current?.(false);
    return new Promise<boolean>((resolve) => {
      activeResolver.current = resolve;
      setPending({ ...opts, id: ++lastId.current });
    });
  }, []);

  const settle = React.useCallback((ok: boolean) => {
    activeResolver.current?.(ok);
    activeResolver.current = null;
    setPending(null);
  }, []);

  // For destructive variants, focus Cancel; otherwise focus Confirm. The ref
  // identity changes with each question, which causes the Dialog to re-apply
  // initial focus.
  const initialFocusRef =
    pending?.variant === "destructive" ? cancelBtnRef : confirmBtnRef;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {createPortal(
        <Dialog
          open={!!pending}
          onClose={() => settle(false)}
          // A long description scrolls here: the buttons stay in reach on a small window.
          className="max-h-[85vh] max-w-sm overflow-y-auto"
          labelledBy={TITLE_ID}
          describedBy={pending?.description !== undefined ? DESC_ID : undefined}
          initialFocusRef={initialFocusRef}
          question
          frontKey={pending?.id}
        >
          {pending && (
            // Its own elements: nothing of the question it replaced stays, the focus included.
            <React.Fragment key={pending.id}>
              <h2 id={TITLE_ID} className="break-words text-sm font-semibold">{pending.title}</h2>
              {pending.description !== undefined && (
                <div id={DESC_ID} className="mt-2 break-words text-xs text-muted-foreground">
                  {pending.description}
                </div>
              )}
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  ref={cancelBtnRef}
                  variant="outline"
                  onClick={() => settle(false)}
                >
                  {pending.cancelLabel ?? "Cancel"}
                </Button>
                <Button
                  ref={confirmBtnRef}
                  variant={pending.variant === "destructive" ? "destructive" : "default"}
                  onClick={() => settle(true)}
                >
                  {pending.confirmLabel ?? "Confirm"}
                </Button>
              </div>
            </React.Fragment>
          )}
        </Dialog>,
        document.body,
      )}
    </ConfirmContext.Provider>
  );
}

export function useConfirm() {
  const ctx = React.useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm must be used inside <ConfirmProvider>");
  return ctx;
}
