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

function remember<T>(key: string, ask: () => Promise<T>, isAnswer: (value: T) => boolean = () => true): Promise<T> {
  const known = kept.get(key);
  if (known && known.until > Date.now()) return known.value as Promise<T>;
  if (kept.size >= MAX_KEPT) kept.clear();
  const value = ask();
  kept.set(key, { until: Date.now() + KEEP_MS, value });
  const forget = () => void (kept.get(key)?.value === value && kept.delete(key));
  value.then((v) => isAnswer(v) || forget(), forget);
  return value;
}

/** Whether anybody can read the repository. One whose host doesn't tell counts as public. */
export const isPublic = async (dir: string): Promise<boolean> => (await remember(`public ${dir}`, () => repoIsPublic({ dir }))) !== false;

/** Where nobody is named, the user can only trust the text. */
const NOBODY: GitAuthor = { key: "", name: "an unknown account" };

export interface Outsiders {
  isOne(user: GitHubUser | null): boolean;
  all: GitAuthor[];
  /** The account the user connected. */
  isMe(user: GitHubUser | null): boolean;
  /** Null: the host names nobody. */
  authorOf(user: GitHubUser | null): GitAuthor | null;
}

/** A host that could not be asked is asked again next time: until then the user's own words would count as a stranger's. */
const viewerOf = (dir: string) => remember(`viewer ${dir}`, () => viewer({ dir }), (me) => me.ok && me.login !== "");

/** Why nobody's account works for the repository in `dir`; null when one does. */
export async function accountProblem(dir: string): Promise<string | null> {
  const me = await viewerOf(dir);
  if (!me.ok) return me.error;
  return me.login ? null : "No account is connected for this repository";
}

/** Which of these accounts are outsiders for the repository in `dir`. */
export async function outsidersAmong(crew: Pick<Crew, "trustedAuthors">, dir: string, users: (GitHubUser | null)[]): Promise<Outsiders> {
  const info = await providerInfoForDir(dir);
  const me = await viewerOf(dir);
  /** Bitbucket's names are not unique, so its accounts go by their id. */
  const idOf = (user: Pick<GitHubUser, "id" | "login">): string => user.id ?? user.login;
  const authorOf = (user: GitHubUser): GitAuthor => ({ key: `${info.ok ? info.webHost : "unknown"}/${idOf(user)}`, name: user.login });
  const isMe = (user: GitHubUser): boolean => me.ok && me.login !== "" && idOf(me) === idOf(user);
  const trusted = async (user: GitHubUser): Promise<boolean> =>
    crew.trustedAuthors.some((a) => a.key === authorOf(user).key)
    || isMe(user)
    || (await remember(`write ${dir} ${idOf(user)}`, () => userMayWrite({ dir, user }), (may) => may !== null)) === true;
  const found = new Map<string, GitAuthor>();
  await Promise.all([...new Map(users.map((u) => [u ? idOf(u) : null, u])).values()].map(async (user) => {
    if (!user) found.set("", NOBODY);
    else if (!(await trusted(user))) found.set(idOf(user), authorOf(user));
  }));
  return {
    isOne: (user) => found.has(user ? idOf(user) : ""),
    all: [...found.values()],
    isMe: (user) => user !== null && isMe(user),
    authorOf: (user) => user && authorOf(user),
  };
}

export const __testing = { forget: () => kept.clear() };
