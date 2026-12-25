/**
 * Whose words on a Git host count as text from outside
 * (docs/architecture/crew-lead.md#reading-git): those of an account that can't
 * write to the repository, or of one the host doesn't tell this about. The
 * user's own account never does, nor one the user trusts in this project.
 */
import type { Crew } from "../../shared/crew.ts";
import type { GitAuthor } from "../../shared/crew-git.ts";
import type { GitHubUser } from "../../shared/types.ts";
import { providerInfoForDir, repoIsPublic, userMayWrite, viewer } from "../git-host.ts";

/** A right that was taken away counts at most this long. */
const KEEP_MS = 5 * 60_000;
const MAX_KEPT = 2_000;
const kept = new Map<string, { until: number; value: Promise<unknown> }>();

function remember<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const known = kept.get(key);
  if (known && known.until > Date.now()) return known.value as Promise<T>;
  if (kept.size >= MAX_KEPT) kept.clear();
  const value = ask();
  kept.set(key, { until: Date.now() + KEEP_MS, value });
  value.catch(() => kept.delete(key));
  return value;
}

/** Whether anybody can read the repository. One whose host doesn't tell counts as public. */
export const isPublic = async (dir: string): Promise<boolean> => (await remember(`public ${dir}`, () => repoIsPublic({ dir }))) !== false;

/** Where nobody is named, the user can only trust the text. */
const NOBODY: GitAuthor = { key: "", name: "an unknown account" };

export interface Outsiders {
  isOne(user: GitHubUser | null): boolean;
  all: GitAuthor[];
}

/** Which of these accounts are outsiders for the repository in `dir`. */
export async function outsidersAmong(crew: Pick<Crew, "trustedAuthors">, dir: string, users: (GitHubUser | null)[]): Promise<Outsiders> {
  const info = await providerInfoForDir(dir);
  const me = await remember(`viewer ${dir}`, () => viewer({ dir }));
  /** Bitbucket's names are not unique, so its accounts go by their id. */
  const idOf = (user: Pick<GitHubUser, "id" | "login">): string => user.id ?? user.login;
  const authorOf = (user: GitHubUser): GitAuthor => ({ key: `${info.ok ? info.webHost : "unknown"}/${idOf(user)}`, name: user.login });
  const trusted = async (user: GitHubUser): Promise<boolean> =>
    crew.trustedAuthors.some((a) => a.key === authorOf(user).key)
    || (me.ok && idOf(me) === idOf(user))
    || remember(`write ${dir} ${idOf(user)}`, () => userMayWrite({ dir, user }));
  const found = new Map<string, GitAuthor>();
  await Promise.all([...new Map(users.map((u) => [u ? idOf(u) : null, u])).values()].map(async (user) => {
    if (!user) found.set("", NOBODY);
    else if (!(await trusted(user))) found.set(idOf(user), authorOf(user));
  }));
  return { isOne: (user) => found.has(user ? idOf(user) : ""), all: [...found.values()] };
}

export const __testing = { forget: () => kept.clear() };
