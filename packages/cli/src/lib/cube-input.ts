/** Parse a `--vcpu`/`--ram`/`--disk` value. `integer` rejects fractions. RAM is parsed as a number here but the server only accepts whole GB, so a fraction is refused by the API. */
export function parseSize(flag: string, raw: string, integer: boolean): number {
  // Plain decimal digits only: Number() would also take 0x10, 1e1 and " 5 ".
  const n = Number(raw);
  if (!(integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(raw) || !Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive ${integer ? "whole number" : "number"}`);
  }
  return n;
}

// Control characters, the line and paragraph separators (U+2028, U+2029) and the bidi controls (U+202A to U+202E, U+2066 to U+2069).
const UNPRINTABLE = new RegExp("[\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]", "u");

/** Trim a new Cube name and check it locally: 1 to 64 characters, no control, line-separator or bidi characters. */
export function parseCubeName(raw: string): string {
  const name = raw.trim();
  const length = [...name].length;
  if (length < 1 || length > 64 || UNPRINTABLE.test(name)) {
    throw new Error("the new name must be 1 to 64 printable characters");
  }
  return name;
}
