import { outputTokens } from "./output-limit";

// Row-local observations. A present but empty directory record is an authoritative miss;
// absence means the directory could not be read. Neither a channel ceiling nor a budget is a catalog value.
type Row = Record<string, any>;
type LimitField = "context" | "output";
type DirectoryOrigin = { kind: "model" | "provider"; reference: string };
export type DirectoryLimits = {
  kind?: "model" | "provider"; reference?: string; context?: number; output?: number;
  // A positive but incomplete provider row cannot disprove a previously known lab field.
  partial?: true;
  fieldSources?: Partial<Record<LimitField, DirectoryOrigin>>;
  retained?: LimitField[];
};
export function directoryLimitSource(limits: DirectoryLimits | undefined, field: LimitField): DirectoryOrigin | undefined {
  return limits?.fieldSources?.[field] ?? (limits?.kind && limits?.reference
    ? { kind: limits.kind, reference: limits.reference } : undefined);
}
export type LimitObservation = { directoryLimits?: DirectoryLimits; channelLimits?: { context?: number; output?: number; retained?: ("context" | "output")[] } };
export function observeLimits(row: Row): LimitObservation {
  return {
    ...(row.directoryLimits !== undefined ? { directoryLimits: row.directoryLimits } : {}),
    ...(row.channelLimits !== undefined ? { channelLimits: row.channelLimits } : {}),
  };
}

export function applyObservedLimits(target: Row, saved: Row, observed: LimitObservation) {
  if (observed.directoryLimits !== undefined) {
    const limits = { ...observed.directoryLimits };
    const priorDirectory: DirectoryLimits | undefined = saved.directoryLimits;
    if (limits.partial) {
      const sources = { ...limits.fieldSources };
      const retained = new Set(limits.retained || []);
      for (const field of ["context", "output"] as const) {
        if (outputTokens(limits[field])) continue;
        const priorValue = outputTokens(priorDirectory?.[field]);
        const priorOrigin = directoryLimitSource(priorDirectory, field);
        if (!priorValue || !priorOrigin) continue;
        // This value belongs to the earlier exact source, not to the currently
        // incomplete provider row. Record the origin individually for display.
        limits[field] = priorValue;
        sources[field] = priorOrigin;
        retained.add(field);
      }
      if (Object.keys(sources).length) limits.fieldSources = sources;
      if (retained.size) limits.retained = [...retained];
    }
    target.directoryLimits = limits;
    for (const field of ["context", "output"] as const) {
      const key = field + "Source", legacy = field === "context" ? "contextWindow" : "maxOutputTokens";
      const previous = outputTokens(saved.limit?.[field] ?? saved[legacy]);
      const automatic = !previous || saved[key] === "catalog";
      if (!automatic) {
        // Unmarked legacy values might be handwritten. Never infer manual/automatic from the other field.
        target[key] = saved[key] === "manual" ? "manual" : "legacy";
        target.limit = { ...target.limit, [field]: previous };
      } else {
        target[key] = "catalog";
        delete target[legacy];
        const value = outputTokens(limits[field]);
        if (value) target.limit = { ...target.limit, [field]: value };
        else if (target.limit) { target.limit = { ...target.limit }; delete target.limit[field]; }
      }
    }
    delete target.catalogOutput;
    delete target.outputBudget;
    if (target.limit && !Object.keys(target.limit).length) delete target.limit;
  }
  if (observed.channelLimits !== undefined) {
    const channel: NonNullable<LimitObservation["channelLimits"]> = {};
    const retained: ("context" | "output")[] = [];
    for (const [field, marker] of [["context","providerContextCap"], ["output","providerOutputCap"]] as const) {
      const incoming = outputTokens(observed.channelLimits[field]);
      const prior = outputTokens(saved.channelLimits?.[field] ?? saved[marker]);
      // Omission is not an explicit increase. Callers must pass only the same
      // connection's saved row, never a draft from a different connection.
      const historical = !incoming || observed.channelLimits.retained?.includes(field);
      const value = historical && prior ? Math.min(incoming ?? Infinity, prior) : incoming;
      if (value) {
        channel[field] = value;
        target[marker] = value;
        if (historical) retained.push(field);
      } else delete target[marker];
    }
    if (retained.length) channel.retained = retained;
    target.channelLimits = channel;
  }
}
