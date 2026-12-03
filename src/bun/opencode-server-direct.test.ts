import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// Direct-host half of opencode-server.test.ts so CI runs both host suites in parallel.
await setupOpencodeServerSuite("direct");
