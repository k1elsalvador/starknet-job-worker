// Exact decimal <-> integer token amounts (no floats).

/** "0.05" → 50000 at 6 decimals. */
export function units(decimal, decimals = 6) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(decimal));
  if (!m) throw new Error(`not a decimal amount: ${decimal}`);
  const frac = (m[2] ?? "").padEnd(decimals, "0");
  if (frac.length > decimals) throw new Error(`too many decimals: ${decimal}`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac || "0");
}
export const formatUnits = (x, decimals = 6) => {
  const s = BigInt(x).toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return `${s.slice(0, -decimals)}${frac ? `.${frac}` : ""}`;
};
