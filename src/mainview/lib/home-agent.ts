/**
 * The general agent behind the Home page (docs/architecture/home-page.md):
 * the agent profile the `homeAgentProfileId` preference names. With none
 * picked (or the picked one deleted) it is the profile named "Code", created
 * on first use on Claude Code with the default instructions.
 */
import {
  DEFAULT_HOME_AGENT_HARNESS,
  DEFAULT_HOME_AGENT_INSTRUCTIONS,
  DEFAULT_HOME_AGENT_NAME,
  HOME_AGENT_PREF,
  pickHomeAgentProfile,
} from "../../shared/home-chat.ts";
import { DEFAULT_MODEL, type AgentProfile } from "../../shared/types.ts";
import { api, type AgentProfileInput } from "./api";

export function defaultHomeAgentInput(): AgentProfileInput {
  return {
    name: DEFAULT_HOME_AGENT_NAME,
    harness: DEFAULT_HOME_AGENT_HARNESS,
    model: DEFAULT_MODEL[DEFAULT_HOME_AGENT_HARNESS],
    effort: null,
    mode: null,
    speed: "off",
    maxMode: false,
    instructions: DEFAULT_HOME_AGENT_INSTRUCTIONS,
    skills: [],
  };
}

/**
 * Resolve the general agent's profile, creating the default one when nothing
 * fits, and record its id in the preference. A create that loses a race to
 * another window (a name conflict) re-reads the list instead of failing.
 * `created` says whether this call made the profile, so the caller can
 * refresh its profile cache.
 */
export async function ensureHomeAgentProfile(): Promise<{ profile: AgentProfile; created: boolean }> {
  const [prefs, profiles] = await Promise.all([api.listPreferences(), api.listAgentProfiles()]);
  const preferredId = prefs[HOME_AGENT_PREF] ?? null;
  let profile = pickHomeAgentProfile(profiles, preferredId);
  let created = false;
  if (!profile) {
    try {
      profile = await api.createAgentProfile(defaultHomeAgentInput());
      created = true;
    } catch (e) {
      profile = pickHomeAgentProfile(await api.listAgentProfiles(), null);
      if (!profile) throw e;
    }
  }
  if (preferredId !== profile.id) {
    // Best-effort: Home still works this session if the write fails.
    await api.setPreference(HOME_AGENT_PREF, profile.id).catch(() => {});
  }
  return { profile, created };
}
