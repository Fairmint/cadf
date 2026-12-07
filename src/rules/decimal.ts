/**
 * Exact decimal arithmetic on CADF decimal strings (no floating point).
 * A value is held as a bigint scaled by 10^scale.
 */
import { DECIMAL_RE } from "../core/types.js";

interface Dec {
  units: bigint;
  scale: number;
}

function parse(text: string): Dec {
  if (!DECIMAL_RE.test(text) && !/^-?[0-9]+(\.[0-9]+)?$/.test(text)) {
    throw new Error(`not a decimal string: ${JSON.stringify(text)}`);
  }
  const neg = text.startsWith("-");
  const [int = "0", frac = ""] = (neg ? text.slice(1) : text).split(".");
  const units = BigInt(int + frac) * (neg ? -1n : 1n);
  return { units, scale: frac.length };
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.units * 10n ** BigInt(scale - a.scale),
    b.units * 10n ** BigInt(scale - b.scale),
    scale,
  ];
}

function format(d: Dec): string {
  const neg = d.units < 0n;
  let digits = (neg ? -d.units : d.units).toString();
  if (d.scale > 0) {
    digits = digits.padStart(d.scale + 1, "0");
    const int = digits.slice(0, digits.length - d.scale);
    // Trim trailing zeros with a scan: `/0+$/` backtracks quadratically on long fractions.
    let fracEnd = digits.length;
    while (fracEnd > digits.length - d.scale && digits.charCodeAt(fracEnd - 1) === 0x30) fracEnd--;
    const frac = digits.slice(digits.length - d.scale, fracEnd);
    digits = frac.length > 0 ? `${int}.${frac}` : int;
  }
  if (/^0(\.0*)?$/.test(digits)) return "0";
  return neg ? `-${digits}` : digits;
}

/** True when `text` is a canonical CADF decimal string (`-0` is not: zero is `0`). */
export function isDecimal(text: unknown): text is string {
  return typeof text === "string" && DECIMAL_RE.test(text) && text !== "-0";
}

/** Normalizes a decimal string to its canonical CADF form (no trailing zeros, no `-0`). */
export function normalizeDecimal(text: string): string {
  return format(parse(text));
}

export function decAdd(a: string, b: string): string {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x + y, scale });
}

export function decSub(a: string, b: string): string {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x - y, scale });
}

export function decMul(a: string, b: string): string {
  const x = parse(a);
  const y = parse(b);
  return format({ units: x.units * y.units, scale: x.scale + y.scale });
}

export function decCmp(a: string, b: string): number {
  const [x, y] = align(parse(a), parse(b));
  return x < y ? -1 : x > y ? 1 : 0;
}

export function decSum(values: readonly string[]): string {
  return values.reduce((acc, v) => decAdd(acc, v), "0");
}

export function decAbs(a: string): string {
  return a.startsWith("-") ? normalizeDecimal(a.slice(1)) : normalizeDecimal(a);
}

/** Rounds `value` down (toward negative infinity) to a multiple of the positive `step`. */
export function decRoundDown(value: string, step: string): string {
  const [x, s, scale] = align(parse(value), parse(step));
  if (s <= 0n) throw new Error(`round_down step must be positive, got ${step}`);
  let q = x / s;
  if (x < 0n && q * s !== x) q -= 1n;
  return format({ units: q * s, scale });
}
