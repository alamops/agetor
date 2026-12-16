// Test helper: remember the disclaim switch now, and give it back with the returned function (in `afterAll`). For a file
// whose code under test sets it, such as a host run in-process.
import { getDisclaimSwitch, setDisclaimSwitch } from "./disclaim.ts";

export function snapshotDisclaimSwitch(): () => void {
  const was = getDisclaimSwitch();
  return () => setDisclaimSwitch(was);
}
