// Catalog and manual names are scoped to the exact provider/model, independently of capabilities.
type Row = Record<string, any>;
const present = (v: unknown): v is string => typeof v === "string" && !!v.trim();

export function syncCatalogName(row: Row, saved: Row | undefined, catalogName: unknown): Row {
  if (!present(catalogName)) return row;
  // Legacy labels were also copied automatically. Only an explicitly pinned alias is an override.
  const keep = saved?.nameSource === "manual" && present(saved.name);
  return { ...row, catalogName, nameSource: keep ? "manual" : "catalog", name: keep ? saved.name : catalogName };
}

export function editModelName(row: Row, value: string) {
  row.name = value;
  row.nameSource = value.trim() ? "manual" : "catalog";
}
export function useCatalogName(row: Row) {
  row.nameSource = "catalog";
  if (present(row.catalogName)) row.name = row.catalogName;
  // No directory name yet: keep the previous text until one actually arrives.
}

export function keepOwnNameSource(merged: Row, own: Row) {
  for (const field of ["nameSource", "catalogName"])
    if (!Object.hasOwn(own, field)) delete merged[field];
  return merged;
}

/** Exact ID first; case-only matches are allowed, but never infer a different snapshot/alias. */
export function observedName(names: Row, id: string): unknown {
  if (Object.hasOwn(names, id)) return names[id];
  const keys = Object.keys(names).filter(k => k.toLowerCase() === id.toLowerCase());
  return keys.length === 1 ? names[keys[0]] : undefined;
}
export function catalogLabels(rows: Row): Record<string, string> {
  return Object.fromEntries(Object.entries(rows).flatMap(([id, row]) =>
    present(row?.name) ? [[id, row.name]] : []));
}
