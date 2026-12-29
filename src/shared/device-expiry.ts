/** How long a paired phone that isn't used stays paired (docs/architecture/remote-gateway.md). */

/** Written by Settings alone: an agent can read the CLI token, and must not be able to keep a phone paired. */
export const DEVICE_EXPIRY_PREF = "remoteDeviceExpiry";

/** Days, or never. */
export const DEVICE_EXPIRY_CHOICES = ["30", "60", "90", "180", "365", "never"] as const;
export type DeviceExpiry = (typeof DEVICE_EXPIRY_CHOICES)[number];
export const DEFAULT_DEVICE_EXPIRY: DeviceExpiry = "60";

export const isDeviceExpiry = (value: unknown): value is DeviceExpiry => DEVICE_EXPIRY_CHOICES.some((choice) => choice === value);

export const deviceExpiryMs = (choice: DeviceExpiry): number => (choice === "never" ? Infinity : Number(choice) * 24 * 60 * 60 * 1000);
