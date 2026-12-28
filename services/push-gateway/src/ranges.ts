/** Address ranges for the block switch: `203.0.113.0/24`, `2001:db8::/32`, or one address. */

export interface AddressRange {
  /** 32 or 128. */
  width: number;
  network: bigint;
  prefix: number;
}

function parseAddress(address: string): { width: number; bits: bigint } | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const bytes = v4.slice(1).map(Number);
    return bytes.every((b) => b <= 255) ? { width: 32, bits: bytes.reduce((all, b) => (all << 8n) | BigInt(b), 0n) } : null;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const [head, tail] = halves.map((half) => (half ? half.split(":") : []));
  const missing = 8 - head!.length - (tail?.length ?? 0);
  if (tail ? missing < 1 : missing !== 0) return null;
  const groups = [...head!, ...Array<string>(missing).fill("0"), ...(tail ?? [])];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { width: 128, bits: groups.reduce((all, g) => (all << 16n) | BigInt(`0x${g}`), 0n) };
}

export function parseRange(text: string): AddressRange | null {
  const [address = "", length, ...rest] = text.split("/");
  const parsed = parseAddress(address);
  if (!parsed || rest.length > 0 || (length !== undefined && !/^\d{1,3}$/.test(length))) return null;
  const prefix = length === undefined ? parsed.width : Number(length);
  if (prefix > parsed.width) return null;
  return { width: parsed.width, network: parsed.bits >> BigInt(parsed.width - prefix), prefix };
}

export function inRange(address: string, range: AddressRange): boolean {
  const parsed = parseAddress(address);
  return parsed?.width === range.width && parsed.bits >> BigInt(range.width - range.prefix) === range.network;
}
