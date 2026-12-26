type ModelRow = Record<string, any>;

// Some compatible gateways return decimal strings or use 0 for an unknown limit.
export function outputTokens(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function modelOutput(model: ModelRow): number {
  const requested = model.limit?.output || model.maxOutputTokens || 32000;
  const cap = outputTokens(model.providerOutputCap);
  return cap ? Math.min(requested, cap) : requested;
}

// Keep what was typed separately from the current channel ceiling. A discovery response
// has already passed through the server-side merge and may echo a manual preference.
export function mergeOutputLimit(merged: ModelRow, live: ModelRow, saved: ModelRow, discovery: boolean) {
  const incoming = discovery && live.outputSource === "manual"
    ? outputTokens(live.catalogOutput)
    : outputTokens(live.limit?.output);
  const previous = outputTokens(saved.limit?.output ?? saved.maxOutputTokens);
  // Older OpenDesign discoveries persisted the gateway budget without a source marker.
  // Only migrate a matching budget on a catalog row. Unmarked handwritten limits stay pinned.
  const copiedBudget = !saved.outputSource && saved.contextSource === "catalog" &&
    previous && previous === live.outputBudget;
  const manual = previous && saved.outputSource !== "catalog" && !copiedBudget;
  const output = manual ? previous : incoming ?? previous;
  if (output) {
    merged.limit = { ...merged.limit, output };
    merged.outputSource = manual ? "manual" : "catalog";
  }
  if (manual && incoming) merged.catalogOutput = incoming;
  else if (!manual) delete merged.catalogOutput;
  // Never reuse a stale ceiling after a change to the endpoint.
  for (const key of ["providerOutputCap", "outputBudget"]) {
    if (live[key] !== undefined) merged[key] = live[key];
    else delete merged[key];
  }
}
