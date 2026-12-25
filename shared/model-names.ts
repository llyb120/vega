// Catalog and manual names are scoped to the exact provider/model, independently of capabilities.
type Row = Record<string, any>;
const present = (v: unknown): v is string => typeof v === "string" && !!v.trim();

export function syncCatalogName(row: Row, saved: Row | undefined, catalogName: unknown): Row {
  if (!present(catalogName)) return row;
  const keep = saved && present(saved.name) &&
    (saved.nameSource === "manual" ||
      // Account for raw config edits and older clients that change only the effective name.
      (saved.nameSource === "catalog" && present(saved.catalogName) && saved.name !== saved.catalogName) ||
      (saved.nameSource !== "catalog" && saved.name !== catalogName));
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
