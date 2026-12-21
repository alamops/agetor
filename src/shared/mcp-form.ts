/** One choice of a form field: what is shown, and the value its server takes for it. */
export interface McpFormOption {
  label: string;
  value: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The fixed choices of one MCP form field (a property of an elicitation's `requestedSchema`), or none when it takes typed
 * text. One choice is written on the property itself, several on a list's `items`, and either way as `enum` with optional
 * `enumNames` (the older form) or as `oneOf` / `anyOf` entries of `{ const, title }`. Entries count only when every one of
 * them has a `const`: otherwise they are schemas, not choices.
 *
 * An answer may come back as the label, so two choices never share one: a repeated label carries its value.
 */
export function mcpFormOptions(property: unknown): McpFormOption[] {
  const p = isRecord(property) ? property : {};
  const schema = p.type === "array" ? (isRecord(p.items) ? p.items : {}) : p;
  const made = fromEnum(schema) ?? fromEntries(schema.oneOf) ?? fromEntries(schema.anyOf) ?? [];
  return made.map((o) => (made.filter((x) => x.label === o.label).length > 1 ? { ...o, label: `${o.label} (${String(o.value)})` } : o));
}

function fromEnum(schema: Record<string, unknown>): McpFormOption[] | null {
  if (!Array.isArray(schema.enum)) return null;
  const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  return schema.enum.map((value, i) => ({ label: String(names[i] ?? value), value }));
}

function fromEntries(entries: unknown): McpFormOption[] | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!entries.every((e): e is Record<string, unknown> => isRecord(e) && Object.hasOwn(e, "const"))) return null;
  return entries.map((e) => ({ label: typeof e.title === "string" && e.title !== "" ? e.title : String(e.const), value: e.const }));
}
