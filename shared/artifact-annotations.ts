// The same Markdown renderer runs without the DOM on the server. Offsets count
// UTF-16 textContent units, so repeated phrases and inline markup are unambiguous.
import { taskExportMarkdown } from "../web/src/task-result-format.js";
import { filesArchiveBase, renderMarkdown } from "../web/src/markdown.js";

export const DELIVERY = -1;
export const MAX_COMMENTS = 20;
export const MAX_QUOTE = 1200;
export const MAX_COMMENT = 1000;

export type ArtifactNote = { start: number; quote: string; comment: string; asset?: number };
export type ArtifactReview = {
  target: number; // -1 = final delivery. Step outputs are append-only, even for the same step/label.
  version: number;
  notes: ArtifactNote[];
};

type Artifact = {
  id: string;
  summary?: string;
  result?: string;
  deliverable?: string;
  completion?: string;
  deliverableFiles?: { name: string; url?: string; blobId?: string }[];
  preview?: { title?: string; url: string };
  stepOutputs?: { step: number; label: string; text?: string; files?: Artifact["deliverableFiles"]; preview?: Artifact["preview"] }[];
};

export function artifactLabel(task: Artifact, target: number) {
  const output = task.stepOutputs?.[target];
  return target === DELIVERY ? "最终结论报告" : output ? `第 ${output.step} 步 · ${output.label}（产物 ${target + 1}）` : "";
}

export function annotationDocument(task: Artifact, target: number, employeeId: string) {
  const output = task.stepOutputs?.[target];
  const final = target === DELIVERY;
  // Keep existing anchors stable. Older tasks may store only the separate report and evidence.
  const result = task.result?.trim() || (final ? taskExportMarkdown(task) : "");
  const summary = task.summary?.trim();
  const markdown = final
    ? (summary && !result.startsWith(summary) ? summary + "\n\n" : "") + result
    : output?.text || "";
  const files = final ? task.deliverableFiles : output?.files;
  const preview = final ? task.preview : output?.preview;
  const assets = (files || []).map(file => ({
    label: file.name, url: file.url || (file.blobId ? "/api/blobs/" + file.blobId : ""),
  }));
  if (preview?.url) assets.push({ label: "预览 · " + (preview.title || "网页"), url: preview.url });
  const { html } = renderMarkdown(markdown, { archiveBase: filesArchiveBase(employeeId, task.id) });
  // Remove presentation controls before computing anchors. The Vega renderer
  // escapes all user HTML and only emits the four entities below.
  const body = html.replace(/<div class="code-head">[\s\S]*?<\/div>/g, "")
    .replace(/<details class="code-fold"><summary>.*?<\/summary>/g, "<details open>");
  const plain = body.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return { html: body, plain, assets };
}
