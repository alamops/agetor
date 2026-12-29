/**
 * The phone push sink (docs/specs/remote-readiness-spec.md "Push notifications"). The core's notification policy decides once
 * (`src/bun/notification-policy.ts`) and tells every sink; this one turns a decision into a SEALED push for each paired device.
 *
 *  - Nothing goes out while remote access is off: neither a push nor an alert.
 *  - Only `needs-you` kinds, and nothing while the Mac window had focus in the last 2 minutes (`presence.atTheMac`; a background core
 *    with no app counts as away).
 *  - The payload `{v, taskId, kind, title, subtitle, ts}` is padded to 1 KB and sealed with HPKE to the device's push key; the
 *    gateway, Apple and Google see ciphertext, one constant size and timing, never a title, a path or a plan. The collapse id is an HMAC of
 *    the task id under the device's link secret: opaque and stable, so one task keeps one lock-screen entry.
 *  - The request to the gateway names the device's opaque `push_ref` and is authenticated by an HMAC under the device's push send key
 *    (registered with the phone over its session): docs/specs/push-gateway-contract.md. A 410 means the token is dead: the device is
 *    marked and skipped until it registers again. Revoking a device deletes its registration at the gateway, also while remote access is off,
 *    and a deletion that failed is tried again (`unregisterRevoked`). `push_dead` marks one that is done.
 *  - No gateway known yet (`pushUrl()` null): nothing is sent, and `status()` says why.
 */
import { toBase64, toBase64Url, toHex, fromHex, utf8 } from "@agetor/remote-protocol/bytes";
import { collapseId } from "@agetor/remote-protocol/derive";
import { newStamp, pushRequest, unregisterRequest, type PushBody, type PushKind } from "@agetor/remote-protocol/push-gateway";
import { sealPush } from "@agetor/remote-protocol/push-payload";
import { notificationUrgency } from "../../shared/os-notification.ts";
import type { RemoteDeviceRow } from "../../shared/remote-types.ts";
import { registerLogSecret } from "../core-log.ts";
import type { NotificationDecision, NotificationSink } from "../notification-policy.ts";
import { atTheMac } from "../presence.ts";
import { remoteAddresses } from "./relay-config.ts";

export interface PushDeps {
  /** The trusted, active devices (registry), each with its push registration. */
  devices(): Promise<RemoteDeviceRow[]>;
  /** The remote access switch. */
  remoteOn(): Promise<boolean>;
  /** The gateway's base URL, or null. */
  pushUrl?: () => string | null;
  fetch?: typeof fetch;
  now?: () => number;
  /** Whether someone is at the Mac (window focus within 2 minutes). Default: `presence.atTheMac`. */
  atTheMac?: () => boolean;
  /** A device's row whatever its status: a revoked one is no longer among `devices`. */
  device?(deviceId: string): Promise<RemoteDeviceRow | null>;
  /** Every row, the revoked ones too. */
  allDevices(): Promise<RemoteDeviceRow[]>;
  /** Only while `pushRef` is still the device's: it may have registered anew since the push went out. */
  markDead?(deviceId: string, pushRef: string): Promise<void>;
  setPushRef?(deviceId: string, pushRef: string, sendKey: Uint8Array): Promise<void>;
  /** Test seam: a fixed ephemeral key so a seal is reproducible. */
  ephemeral?: () => Uint8Array | undefined;
}

export type { PushBody };

export interface PhoneSink extends NotificationSink {
  /** A generic sealed alert to every device but one: "a device was paired", "a device was revoked". */
  alertOtherDevices(exceptDeviceId: string, kind: "device-paired" | "device-revoked"): Promise<void>;
  /** The `push-register` session op: store the device's push address and send key, and register them as log secrets. */
  registerPush(deviceId: string, pushRef: string, sendKey: Uint8Array): Promise<void>;
  /** Delete a revoked device's registration at the gateway. When that fails, `unregisterRevoked` tries again. */
  unregister(deviceId: string): Promise<void>;
  /** Delete what is still at the gateway of the devices that were revoked. */
  unregisterRevoked(): Promise<void>;
  /** For Settings and the CLI: why pushes would not go out right now. */
  status(): { configured: boolean };
}

/** How long a push request may take before it is given up (a push is best effort). */
export const PUSH_TIMEOUT_MS = 10_000;

export function createPhoneSink(deps: PushDeps): PhoneSink {
  const now = deps.now ?? Date.now;
  const gateway = deps.pushUrl ?? (() => remoteAddresses().pushUrl());
  const away = deps.atTheMac ?? (() => atTheMac());
  const doFetch = deps.fetch ?? fetch;

  /** The gateway's answer, or null when it can't be reached: a push is best effort, the Mac's own notification already went. */
  const ask = ([url, init]: ReturnType<typeof pushRequest | typeof unregisterRequest>): Promise<Response | null> =>
    // A gateway that accepts the connection and never answers must not hold a notification delivery open.
    doFetch(url, { ...init, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) }).catch(() => null);

  async function post(device: RemoteDeviceRow, kind: PushKind, sealed: Uint8Array, taskKey: string): Promise<void> {
    const base = gateway();
    if (!base || !device.pushRef || !device.pushSendKey || device.pushDead) return;
    if (!(await deps.remoteOn())) return; // asked for each phone: it can go off while an earlier one's push waits
    const push = { push_ref: device.pushRef, kind, collapse: toBase64Url(collapseId(device.linkSecret, taskKey)), sealed: toBase64(sealed) };
    const res = await ask(pushRequest(base, device.pushSendKey, push, newStamp(now())));
    if (res?.status === 410) await deps.markDead?.(device.id, device.pushRef).catch(() => undefined); // the next push finds out again
  }

  async function unregister(device: RemoteDeviceRow | null | undefined): Promise<void> {
    const base = gateway();
    if (!base || !device?.pushRef || !device.pushSendKey || device.pushDead) return;
    const res = await ask(unregisterRequest(base, device.pushSendKey, device.pushRef, newStamp(now())));
    if (res?.status === 204 || res?.status === 410) await deps.markDead?.(device.id, device.pushRef).catch(() => undefined); // the next try gets a 410
  }

  return {
    id: "phone",

    async deliver(d: NotificationDecision) {
      if (notificationUrgency(d.kind) !== "needs-you") return;
      if (!gateway()) return;
      if (away()) return; // someone is at the Mac: no push
      const taskId = d.notification.taskId;
      if (!taskId) return;
      const devices = await deps.devices();
      for (const device of devices) {
        const sealed = sealPush(
          { v: 1, taskId, kind: d.kind ?? "waiting", title: d.notification.title, subtitle: d.notification.body ?? null, ts: now() },
          device.pushPub,
          deps.ephemeral?.(),
        );
        await post(device, "needs-you", sealed, taskId);
      }
    },

    async alertOtherDevices(exceptDeviceId, kind) {
      if (!gateway()) return;
      for (const device of await deps.devices()) {
        if (device.id === exceptDeviceId) continue;
        const sealed = sealPush(
          { v: 1, taskId: "agetor", kind, title: kind === "device-paired" ? "A phone was paired" : "A phone was revoked", subtitle: null, ts: now() },
          device.pushPub,
          deps.ephemeral?.(),
        );
        await post(device, "alert", sealed, `alert:${kind}`);
      }
    },

    async registerPush(deviceId, pushRef, sendKey) {
      // Secrets: never in a log line, whatever prints one (invariant 11).
      registerLogSecret(pushRef);
      registerLogSecret(toHex(sendKey));
      await deps.setPushRef?.(deviceId, pushRef, sendKey);
    },

    async unregister(deviceId) {
      await unregister(await deps.device?.(deviceId));
    },

    async unregisterRevoked() {
      if (!gateway()) return;
      for (const device of await deps.allDevices()) if (device.status === "revoked") await unregister(device);
    },

    status: () => ({ configured: gateway() !== null }),
  };
}

export { fromHex, utf8 };
