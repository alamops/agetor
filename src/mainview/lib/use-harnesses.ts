import { useEffect, useState } from "react";
import type { Harness } from "../../shared/types.ts";
import { api } from "./api";

/**
 * The harness rows, fetched once on mount. Starts (and stays, on a failed
 * fetch) as `[]`: callers that resolve a live `AgentProfile`'s harness id
 * to a kind/label degrade to their unresolved fallback rather than erroring.
 */
export function useHarnesses(): Harness[] {
  const [harnesses, setHarnesses] = useState<Harness[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.listHarnesses()
      .then((payload) => {
        if (!cancelled) setHarnesses(payload.harnesses);
      })
      .catch(() => { /* degrade to unresolved harness labels */ });
    return () => {
      cancelled = true;
    };
  }, []);
  return harnesses;
}
