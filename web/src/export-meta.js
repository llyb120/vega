// Lightweight export/preview metadata & CSRF helpers — zero heavy dependencies (no fflate or markdown parser).

let previewCsrfToken = "";

export function setPreviewCsrf(token) {
  previewCsrfToken = token || "";
}

export function getPreviewCsrf() {
  return previewCsrfToken;
}

export function canPreviewHtml(markdown) {
  return Boolean(String(markdown || "").trim());
}

export function publicationTaskPath({ employeeId, taskId, groupId }) {
  const employee = encodeURIComponent(employeeId);
  const scope = groupId ? "/groups/" + encodeURIComponent(groupId) + "/tasks/" + employee : "/employees/" + employee + "/tasks";
  return scope + "/" + encodeURIComponent(taskId);
}
export function deliveryVersionPath(scope,id) {
  return publicationTaskPath(scope) + "/delivery-versions/" + encodeURIComponent(id);
}

/** A short document title from a task's request: its first line without Markdown markers, at most 60 chars. */
export function exportTitleOf(text, fallback = "任务结果") {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((row) => row.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "").replace(/[*_`]/g, "").trim())
    .find(Boolean) || "";
  return line ? (line.length > 60 ? line.slice(0, 60) + "…" : line) : fallback;
}
