import { api } from "./api";
import { ONBOARDING_DISMISSED_PREF } from "./onboarding";

/**
 * The one writer of the `onboardingDismissed` preference in this window, shared by the app (Get started,
 * Dismiss, Finish) and Settings ("Show getting started guide"), so every choice obeys one ordering rule.
 *
 * Each write goes out without the API client's own retry (a late replay of an old value could land after a
 * newer one). A failed write is tried again with backoff, up to five more times, but only while it is still
 * the latest choice made here: a newer choice cancels it.
 */
let latest: { value: "true" | "false" } | null = null;

export function writeOnboardingChoice(value: "true" | "false"): Promise<void> {
  const choice = { value };
  latest = choice;
  const attempt = async (n: number): Promise<void> => {
    try {
      await api.setPreference(ONBOARDING_DISMISSED_PREF, value, { retry: false });
    } catch {
      if (latest !== choice || n >= 5) return;
      setTimeout(() => {
        if (latest === choice) void attempt(n + 1);
      }, 1000 * 2 ** n);
    }
  };
  return attempt(0);
}
