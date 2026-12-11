// T80b, OpenCode 2.x, K10: see kill-opencode-server.it.test.ts and kill2-opencode-cases-test-util.ts.

import { defineOpencodeKillCases } from "./kill2-opencode-cases-test-util.ts";

await defineOpencodeKillCases({ prefix: "k2r-", port: 4573, cases: ["K10c", "K10a"] });
