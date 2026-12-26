const TRUE_STRINGS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_STRINGS = new Set(["0", "off", "f", "false", "n", "no"]);

/** Pydantic's lax bool parsing: accepts 0/1 and common true/false strings. */
export function coerceBool(value: unknown): unknown {
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (TRUE_STRINGS.has(s)) return true;
    if (FALSE_STRINGS.has(s)) return false;
  }
  return value;
}

/** Integers from the environment arrive as strings. */
export function coerceInt(value: unknown): unknown {
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) return Number(value);
  if (typeof value === "bigint") return Number(value);
  return value;
}
