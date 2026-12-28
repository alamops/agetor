import type { D1Database, RateLimit } from "@cloudflare/workers-types";

export interface Env {
  DB: D1Database;
  /** Requests of one address in a minute, and new registrations of one address in a minute. Both count in memory at Cloudflare's edge. */
  REQUESTS: RateLimit;
  REGISTRATIONS: RateLimit;
  APNS_TEAM_ID: string;
  /** The app's bundle id. */
  APNS_TOPIC: string;
  /** Which `APNS_P8_<key id>` signs for each of Apple's two services. */
  APNS_KEY_ID_DEVELOPMENT: string;
  APNS_KEY_ID_PRODUCTION: string;
  /** Overrides of `DEFAULT_LIMITS`, as JSON. */
  LIMITS?: string;
  /** See `Switches`, as JSON. */
  SWITCHES?: string;
  /** The secrets: `APNS_P8_<key id>`, a .p8 file's text, and `TOKEN_KEY_<n>`, 32 bytes in base64. */
  [secret: `APNS_P8_${string}`]: string;
  [secret: `TOKEN_KEY_${number}`]: string;
}
