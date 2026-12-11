/**
 * Whether a key event belongs to an input method (R7-S4 of docs/plans/agetor-whisper-review-7.md).
 *
 * The Enter that confirms a word in an input method (Japanese, Chinese, Korean) is the method's, not the field's: it must not send a
 * message, save a draft, pick a menu row or submit a form. Chromium reports it with `isComposing` true. WebKit ends the composition
 * first and then delivers that Enter with `isComposing` false and `keyCode` 229, so both are read. A React synthetic event carries
 * `keyCode` itself and `isComposing` on its `nativeEvent`.
 *
 * Every handler of a text field that does something on Enter asks `isImeKey(e)` first and returns when it is true. A test
 * (`ime-key.test.ts`) scans `src/mainview` for Enter handlers that do not.
 */
export interface ImeKeyEvent {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function isImeKey(e: ImeKeyEvent): boolean {
  return e.isComposing === true || e.nativeEvent?.isComposing === true || e.keyCode === 229 || e.nativeEvent?.keyCode === 229;
}
