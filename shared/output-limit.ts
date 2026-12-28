type ModelRow = Record<string, any>;

// Some compatible gateways return decimal strings or use 0 for an unknown limit.
export function outputTokens(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function modelOutput(model: ModelRow): number {
  const cap = outputTokens(model.providerOutputCap);
  // A valid observed channel maximum is the effective capacity fallback
  // when no catalog/manual value is known. It remains a ceiling otherwise.
  const requested = model.limit?.output || model.maxOutputTokens || cap || 32000;
  return cap ? Math.min(requested, cap) : requested;
}

// Keep what was typed separately from the current channel ceiling. A discovery response
// has already passed through the server-side merge and may echo a manual preference.
export function mergeOutputLimit(merged: ModelRow, live: ModelRow, saved: ModelRow, discovery: boolean) {
  const incoming = discovery && live.outputSource === "manual"
    ? outputTokens(live.catalogOutput)
    : outputTokens(live.limit?.output);
  const previous = outputTokens(saved.limit?.output ?? saved.maxOutputTokens);
  // Old data with no per-field source may be handwritten. Context provenance must
  // never determine ownership of the independent output field.
  const manual = previous && saved.outputSource !== "catalog";
  const output = manual ? previous : incoming ?? previous;
  if (output) {
    merged.limit = { ...merged.limit, output };
    merged.outputSource = manual ? (saved.outputSource === "manual" ? "manual" : "legacy") : "catalog";
  }
  if (manual && incoming) merged.catalogOutput = incoming;
  else if (!manual) delete merged.catalogOutput;
  // Never reuse a stale ceiling after a change to the endpoint.
  for (const key of ["providerOutputCap", "outputBudget"]) {
    if (live[key] !== undefined) merged[key] = live[key];
    else delete merged[key];
  }
}
