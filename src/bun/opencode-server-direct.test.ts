// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// Direct-host half of opencode-server.test.ts so CI runs both host suites in parallel.
await setupOpencodeServerSuite("direct");
