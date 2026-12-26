// The end-to-end tests of the project a task works in, as the Tests tab shows
// them (docs/architecture/browser.md#tests-of-the-project).

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { BrowserRect } from "../../shared/browser.ts";
import type { QuotedReply } from "../../shared/types.ts";
import { failedStep, type TaskWebTests, type WebTestResult } from "../../shared/web-tests.ts";

/** An agent can write new ones at any time. */
const LOOK_MS = 15_000;
const RUNNING_MS = 1000;

export interface TaskTests {
  tests: TaskWebTests;
  /** After something was done about them, with what the core answered. */
  refresh(now?: TaskWebTests): void;
}

/** Null while there are none, which is so for most projects. `taskId` is null when there is no folder to look in. */
export function useTaskTests(taskId: string | null, visible: boolean): TaskTests | null {
  const [got, setGot] = useState<{ taskId: string; tests: TaskWebTests } | null>(null);
  const [asked, ask] = useState(0);
  const tests = got && got.taskId === taskId ? got.tests : null;
  const running = tests?.running != null;
  useEffect(() => {
    if (taskId === null || !visible) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      try {
        const now = await api.getTaskTests(taskId);
        if (!over) setGot({ taskId, tests: now });
      } catch {
        /* the next look says */
      }
      if (!over) timer = setTimeout(look, running ? RUNNING_MS : LOOK_MS);
    };
    void look();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [taskId, visible, running, asked]);
  const id = useRef(taskId);
  id.current = taskId;
  const refresh = useCallback((now?: TaskWebTests) => {
    if (now && id.current) setGot({ taskId: id.current, tests: now });
    ask((n) => n + 1);
  }, []);
  return tests && (tests.suites.length > 0 || tests.running) ? { tests, refresh } : null;
}

/** A comment on a test that failed, for the agent. */
export function testReply(result: WebTestResult, text: string, picture: string | null, marked: BrowserRect | null): QuotedReply {
  const what = `the test “${result.title.join(" > ")}”, which failed`;
  const step = failedStep(result);
  return {
    id: crypto.randomUUID(),
    quote: what,
    text,
    page: {
      url: result.device ? "" : (result.url ?? ""),
      title: "",
      width: result.size?.width ?? result.picture?.width ?? 0,
      height: result.size?.height ?? result.picture?.height ?? 0,
      what,
      lines: [
        `Test: ${result.file}:${result.line}`,
        ...(step ? [`Step: ${step.label}`] : []),
        ...(result.error ? [`Error: ${result.error.message}`] : []),
        ...(marked ? [`Marked in the picture: ${marked.width} × ${marked.height} px at ${marked.x}, ${marked.y}`] : []),
      ],
      picture,
      ...(result.device && { device: result.device }),
    },
  };
}

export const secondsOf = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
