// The phones and tablets that run on this computer: the iOS simulators of
// Xcode and the Android emulators of Google's tools
// (docs/architecture/devices.md). Free of imports from either side.

export const DEVICE_PLATFORMS = ["ios", "android"] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

/** `android:` with the name its tools give it, or `ios:` with a simulator's id. */
export type DeviceId = `${DevicePlatform}:${string}`;

export function parseDeviceId(v: unknown): DeviceId | null {
  return typeof v === "string" && v.length <= 200 && /^(ios|android):[\w.-]+$/.test(v) ? (v as DeviceId) : null;
}

export const platformOf = (id: DeviceId): DevicePlatform => (id.startsWith("ios:") ? "ios" : "android");
/** What the system's own tools call it. */
export const nameInTools = (id: DeviceId): string => id.slice(id.indexOf(":") + 1);

export interface Device {
  id: DeviceId;
  name: string;
  /** Like `Android 16` or `iOS 26.5`. */
  os: string;
  /** Also when somebody else started it. */
  running: boolean;
}

/** What a computer has for one system, and in words what it lacks. */
export interface DevicesFound {
  platform: DevicePlatform;
  devices: Device[];
  missing: string | null;
}

/** The programs a device needs besides those of its maker, which Agetor can get. */
export type DeviceTool = "serve-sim" | "agent-device";

/** One on its way. */
export interface ToolDownload {
  progress: { got: number; total: number } | null;
  failed: string | null;
}

/** Which device a tab, or a task, has. */
export interface ChosenDevice extends Pick<Device, "id" | "name" | "os"> {
  /** One of the same model and system that starts empty, and is deleted when nobody uses it any more. */
  fresh?: true;
}

/** Only what makes it that one, to be kept. */
export const chosenDevice = ({ id, name, os, fresh }: ChosenDevice): ChosenDevice => ({ id, name, os, ...(fresh && { fresh }) });

export const titleOfDevice = ({ name, fresh }: Pick<ChosenDevice, "name" | "fresh">): string => (fresh ? `Fresh ${name}` : name);

/** The device in a tab. */
export interface DeviceState extends ChosenDevice {
  /** `off`: nobody uses it, and it starts when somebody looks. */
  power: "off" | "starting" | "on";
  /** Turned on its side. */
  landscape: boolean;
}

/** `turn`: on its side, and back. */
export const DEVICE_BUTTONS = ["home", "back", "recents", "turn"] as const;
export type DeviceButton = (typeof DEVICE_BUTTONS)[number];

/** Which of them there are. */
export const buttonsOf = (platform: DevicePlatform): DeviceButton[] => (platform === "ios" ? ["home", "turn"] : ["back", "home", "recents", "turn"]);

/** Which one a project uses unless another is chosen. */
export type DefaultDevices = Partial<Record<DevicePlatform, DeviceId>>;
export type DefaultDevicesPatch = Partial<Record<DevicePlatform, DeviceId | null>>;

export function parseDefaultDevices(raw: unknown): { value: DefaultDevicesPatch } | { error: string } {
  const error = { error: "devices must have a device's id or null for ios and android" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return error;
  const value: DefaultDevicesPatch = {};
  for (const [platform, v] of Object.entries(raw)) {
    const id = v === null ? null : parseDeviceId(v);
    if (!DEVICE_PLATFORMS.includes(platform as DevicePlatform) || (v !== null && (id === null || platformOf(id) !== platform))) return error;
    value[platform as DevicePlatform] = id;
  }
  return { value };
}

export const TEXT_SIZES = ["small", "normal", "large", "largest"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/** What an app has to look right with. Null: the device doesn't say. */
export interface DeviceSettings {
  dark: boolean | null;
  text: TextSize | null;
  /** Where it was told it is, in degrees; null: nobody told it. */
  place: { latitude: number; longitude: number } | null;
}

/** `48.8584, 2.2945` as a map gives it, or null. */
export function parsePlace(text: string): DeviceSettings["place"] {
  const [, a, b] = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(text) ?? [];
  const [latitude, longitude] = [Number(a), Number(b)];
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

/** What of it is to change. */
export function parseDeviceSettings(raw: unknown): Partial<DeviceSettings> {
  const { dark, text, place } = (typeof raw === "object" && raw ? raw : {}) as Record<string, unknown>;
  const out: Partial<DeviceSettings> = {};
  if (typeof dark === "boolean") out.dark = dark;
  if (TEXT_SIZES.includes(text as TextSize)) out.text = text as TextSize;
  if (place === null) out.place = null;
  else if (place) {
    const { latitude, longitude } = place as Record<string, unknown>;
    const checked = parsePlace(`${String(latitude)},${String(longitude)}`);
    if (checked) out.place = checked;
  }
  return out;
}

/** How many of them Agetor has running, and how many it may. */
export interface DevicesInUse {
  running: number;
  /** Null: any number. */
  limit: number | null;
}

export const parseDeviceLimit = (v: unknown): number | null => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 100 ? Number(v) : null);

/** The setting for how many may run at once. Without one there is no limit. */
export const DEVICE_LIMIT_PREF = "deviceLimit";
