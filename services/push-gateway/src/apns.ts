/** Hands one push to Apple (https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns). */
import type { PushBody, PushKind, PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";
import type { Config } from "./config.ts";

const HOSTS: Record<PushTokenFields["environment"], string> = {
  development: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** The only texts a push can show. The phone puts the real title in their place once it has opened the sealed part. */
const LOOKS: Record<PushKind, { title: string; level: string; priority: string; sound?: string }> = {
  "needs-you": { title: "A task needs you", level: "time-sensitive", priority: "10", sound: "default" },
  finished: { title: "A task finished", level: "active", priority: "5" },
  alert: { title: "Your paired devices changed", level: "active", priority: "10", sound: "default" },
};

const EXPIRES_SECONDS = 60 * 60;
/** Twice this is less than the ten seconds that a Mac waits for its answer. */
const TIMEOUT_MS = 4000;

export type Outcome = "accepted" | "dead" | "failed";

export async function sendToApple(config: Config, to: PushTokenFields, push: PushBody): Promise<Outcome> {
  const { title, level, priority, sound } = LOOKS[push.kind];
  const request = () =>
    fetch(`${HOSTS[to.environment]}/3/device/${to.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${config.apnsKeys[to.environment].token(Date.now())}`,
        "content-type": "application/json",
        "apns-topic": config.topic,
        "apns-push-type": "alert",
        "apns-priority": priority,
        "apns-expiration": String(Math.floor(Date.now() / 1000) + EXPIRES_SECONDS),
        "apns-collapse-id": push.collapse,
      },
      body: JSON.stringify({
        aps: { alert: { title }, "mutable-content": 1, "interruption-level": level, "thread-id": push.collapse, sound },
        sealed: push.sealed,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => null);
  // Once more when Apple is out of reach or shutting a server down. If both arrive, the second takes the place of the first.
  let answer = await request();
  if (!answer || answer.status >= 500) answer = await request();
  if (!answer) return "failed";
  const text = await answer.text().catch(() => "");
  if (answer.ok) return "accepted";
  // Not `DeviceTokenNotForTopic`: a wrong APNS_TOPIC would then delete every registration.
  return answer.status === 410 || (answer.status === 400 && text.includes('"BadDeviceToken"')) ? "dead" : "failed";
}
