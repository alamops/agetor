import type { CrewTaskNotice } from "../shared/crew-lead.ts";
import { escapeFreeText } from "../shared/terminal-text.ts";

/** A task the orchestrator prepared, in `agetor logs`, `agetor chat` and the dashboard. */
export const crewTaskNoticeText = (notice: CrewTaskNotice): string =>
  `+ Prepared the task "${escapeFreeText(notice.title)}" (${notice.taskId.slice(0, 8)}): agetor start ${notice.taskId.slice(0, 8)}`;
