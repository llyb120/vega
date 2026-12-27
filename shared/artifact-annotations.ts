// The same Markdown renderer runs without the DOM on the server. Offsets count
// UTF-16 textContent units, so repeated phrases and inline markup are unambiguous.
import { taskExportMarkdown } from "../web/src/task-result-format.js";
import { filesArchiveBase, renderMarkdown } from "../web/src/markdown.js";
import { stepOutputTitle } from "./step-output.js";

export const DELIVERY = -1;
export const MAX_COMMENTS = 20;
export const MAX_QUOTE = 1200;
export const MAX_COMMENT = 1000;

// Coordinates are integer pixels on the displayed original (after EXIF orientation).
export type ImageRegion = {
  image: number; key: string; imageWidth: number; imageHeight: number;
  x: number; y: number; width: number; height: number;
};
export type ArtifactNote = { start: number; quote: string; comment: string; asset?: number; region?: ImageRegion };
type ArtifactFile = { name: string; mime?: string; url?: string; blobId?: string };
type ArtifactImage = { url: string; label: string; key: string; asset?: number };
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
  deliverableFiles?: ArtifactFile[];
  preview?: { title?: string; url: string };
  stepOutputs?: { step: number; label: string; explicitLabel?: boolean; at?: number; text?: string; files?: Artifact["deliverableFiles"]; preview?: Artifact["preview"] }[];
};

export function artifactLabel(task: Artifact, target: number) {
  const output = task.stepOutputs?.[target];
  if (target === DELIVERY) return "最终结论报告";
  if (!output) return "";
  const title = stepOutputTitle(output, output.label || "步骤产物");
  return `第 ${output.step} 步 · ${title}（产物 ${target + 1}）`;
}

export function imageFileURL(file: ArtifactFile) {
  const url = file.url || (file.blobId ? "/api/blobs/" + file.blobId : "");
  if (!/^(?:\/api\/(?:files|blobs)\/|\/api\/employees\/[^/]+\/tasks\/[^/]+\/delivery-versions\/[^/]+\/files\/\d+$|https?:\/\/|data:image\/)/i.test(url)) return "";
  return /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.mime || "") ||
    /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name) ? url : "";
}

// A change detector, never an access token. Keep even large inline data URLs out of the note.
function imageKey(url: string) {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i++) hash = Math.imul(hash ^ url.charCodeAt(i), 16777619);
  return url.length + "-" + (hash >>> 0).toString(36);
}
function unescapeText(value: string) {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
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
  const images: ArtifactImage[] = [];
  const body = html.replace(/<div class="code-head">[\s\S]*?<\/div>/g, "")
    .replace(/<details class="code-fold"><summary>.*?<\/summary>/g, "<details open>")
    // Count only images emitted by the Markdown renderer, never text in a code block.
    .replace(/<img src="([^"]+)" alt="([^"]*)"/g, (tag: string, src: string, alt: string) => {
      const url = unescapeText(src), index = images.length;
      const label = unescapeText(alt).trim().slice(0, 160) || `图片 ${index + 1}`;
      images.push({ url, label, key: imageKey(url) });
      return tag + ` data-review-image="${index}" role="button" tabindex="0" aria-label="查看图片区域 · ${index + 1}"`;
    });
  files?.forEach((file, asset) => {
    const url = imageFileURL(file);
    if (url) images.push({ url, label: file.name, key: imageKey(url), asset });
  });
  return { html: body, plain: unescapeText(body.replace(/<[^>]*>/g, "")), assets, images };
}
