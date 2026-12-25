import { type BrowserShots, browserShotsText } from "../shared/browser-tools.ts";
import { type GitNotice, gitNoticeText } from "../shared/crew-git.ts";
import type { CrewTaskNotice } from "../shared/crew-lead.ts";
import { escapeFreeText } from "../shared/terminal-text.ts";

/** Something an agent did on a Git host, in the same places. */
export const gitNoticeLine = (notice: GitNotice): string => escapeFreeText([`+ ${gitNoticeText(notice)}`, notice.url].filter(Boolean).join(" "));

/** A task the orchestrator prepared, in `agetor logs`, `agetor chat` and the dashboard. */
export const crewTaskNoticeText = (notice: CrewTaskNotice): string =>
  `+ Prepared the task "${escapeFreeText(notice.title)}" (${notice.taskId.slice(0, 8)}): agetor start ${notice.taskId.slice(0, 8)}`;

/** Pictures an agent took in the browser, in the same places. */
export const browserShotsLine = (shots: BrowserShots): string => escapeFreeText([`+ ${browserShotsText(shots)}`, ...shots.shots.map((s) => s.path)].join(" "));
