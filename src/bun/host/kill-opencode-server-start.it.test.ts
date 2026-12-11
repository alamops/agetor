// T80b, OpenCode 2.x, K4, K5: see kill-opencode-server.it.test.ts and kill2-opencode-cases-test-util.ts.

import { defineOpencodeKillCases } from "./kill2-opencode-cases-test-util.ts";

await defineOpencodeKillCases({ prefix: "k2q-", port: 4572, cases: ["K4", "K5"] });
