// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// The direct-host run of the OpenCode server suite, apart from the three host files so CI runs them in parallel.
await setupOpencodeServerSuite("direct");
