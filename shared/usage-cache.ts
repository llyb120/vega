/** A hit is a read of input tokens, not output or cache creation.
 * New aggregates only include rows whose input was actually known. The fallback
 * uses prior normalized, disjoint input/read/write counts (old server responses). */
export function inputCacheHitRate(row: {input?:number; cacheRead?:number; cacheWrite?:number; cacheHitInput?:number; cacheHitRead?:number} | null | undefined): number | null {
  if (!row) return null;
  const input = row.cacheHitInput ?? (typeof row.input === "number" ? row.input + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0) : undefined);
  const read = row.cacheHitRead ?? row.cacheRead ?? 0;
  return typeof input === "number" && Number.isFinite(input) && input > 0 && Number.isFinite(read) && read >= 0 && read <= input ? read / input : null;
}
