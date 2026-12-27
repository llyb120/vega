/** Browser-local receipt only for a tutorial that actually opened, not one merely reserved.
 * The server remains authoritative for progress. If a presentation ACK is lost,
 * the same browser must not keep opening the tutorial while the user works. */
const shownInDocument = new Set<string>();
function receiptKey(account: string, version: number) {
  return `vega:tutorial-presented:${encodeURIComponent(account)}:${version}`;
}
export function shownLocally(account: string | undefined, version: number | undefined): boolean {
  if (!account || !Number.isSafeInteger(version) || version! < 1) return false;
  const key = receiptKey(account, version!);
  if (shownInDocument.has(key)) return true;
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}
export function rememberShownLocally(account: string | undefined, version: number | undefined): void {
  if (!account || !Number.isSafeInteger(version) || version! < 1) return;
  const key = receiptKey(account, version!);
  shownInDocument.add(key);
  try { localStorage.setItem(key, "1"); } catch { /* private storage may be disabled */ }
}
