/**
 * Shared step-output projection, display title resolution, timeline projection,
 * and chat-to-artifact index matching.
 */

/**
 * @param {unknown} value
 * @param {number} [cap]
 */
function cleanLine(value, cap = 160) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const chars = [...text];
  return chars.length > cap ? chars.slice(0, cap).join("") + "…" : text;
}

/**
 * Extract an explicit top-level Markdown `# Heading` only when it is the very first
 * non-empty line of the body. Never scans further lines or guesses document kinds.
 * @param {unknown} text
 */
function markdownHeadingTitle(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const firstLine = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  const match = /^#(?!#)\s+(.+?)(?:\s+#+)?$/.exec(firstLine);
  return match ? cleanLine(match[1]) : "";
}

/**
 * Display title for a step output record without mutating its stored `label`.
 * @param {any} output
 * @param {string} [fallback]
 * @returns {string}
 */
export function stepOutputTitle(output, fallback = "步骤产物") {
  if (!output || typeof output !== "object") return fallback;
  if (output.explicitLabel === true) {
    const explicit = cleanLine(output.label);
    if (explicit) return explicit;
  }
  const heading = markdownHeadingTitle(output.text);
  if (heading) return heading;
  if (!String(output.text || "").trim()) {
    const previewTitle = cleanLine(output.preview?.title);
    if (previewTitle) return previewTitle;
  }
  const label = cleanLine(output.label);
  if (label) return label;
  if (Array.isArray(output.files) && output.files.length === 1) {
    const fileName = cleanLine(output.files[0]?.name);
    if (fileName) return fileName;
  }
  return fallback;
}

/**
 * Build newest-first independent timeline entries from an append-only `task.stepOutputs` array,
 * pairing updates only when `step + explicit label` reliably identifies the same artifact.
 * @param {any[] | undefined | null} stepOutputs
 * @param {string} [taskId]
 * @param {any} [taskFrame]
 */
export function stepOutputTimeline(stepOutputs, taskId = "", taskFrame = undefined) {
  if (!Array.isArray(stepOutputs) || !stepOutputs.length) return [];
  const families = new Map();
  const chronological = stepOutputs.map((output, index) => {
    const label = output?.explicitLabel === true && typeof output.label === "string" ? output.label.trim() : "";
    const knownLegacy = typeof output?.session === "string" && output.session &&
      (taskFrame ? ["runSeq","cycleBoundaryAt","cycleBoundarySeq"].every(k=>taskFrame[k]==null||output[k]!=null) :
       [output.runSeq,output.cycleBoundaryAt,output.cycleBoundarySeq].some(v=>v!=null));
    const scope = output?.revisionFamily ? ["host", output.revisionFamily] :
      output?.legacyRevisionScope ? ["legacy", output.legacyRevisionScope] :
      knownLegacy
        ? ["legacy-frame", output.session, output.generation ?? null, output.runSeq ?? null, output.cycleBoundarySeq ?? null, output.cycleBoundaryAt ?? null] : null;
    const key = scope && label && Number.isSafeInteger(output.step) && output.step > 0 ? JSON.stringify([scope, output.step, label]) : "";
    const family = key ? families.get(key) : null;
    const previous = family?.at(-1) || null;
    const entry = {
      key: `${taskId}:${index}:${output?.at || 0}`, index, number: index + 1,
      step: output?.step || 0, title: stepOutputTitle(output), output,
      previous: previous && { index: previous.index, number: previous.number, title: previous.title, output: previous.output },
      canDiff: Boolean(previous && String(previous.output?.text || "").trim() && String(output?.text || "").trim()),
      revision: 0, latestRevision: 0,
    };
    if (key) { if (family) family.push(entry); else families.set(key, [entry]); }
    return entry;
  });
  for (const family of families.values()) {
    if (family.length > 1) family.forEach((entry, i) => { entry.revision = i + 1; entry.latestRevision = family.length; });
  }
  return chronological.reverse();
}

/**
 * Allocate a strictly increasing timestamp (ms) within a task so same-millisecond
 * submissions and recurring rolling truncations never collide or reuse an evicted `at`.
 * @param {number} now
 * @param {number} [lastAt]
 * @returns {number}
 */
export function nextStepOutputAt(now, lastAt = 0) {
  const base = Number.isSafeInteger(now) && now > 0 ? now : Date.now();
  const prev = Number.isSafeInteger(lastAt) && lastAt > 0 ? lastAt : 0;
  return base > prev ? base : prev + 1;
}

/**
 * Resolve a chat/navigation artifact target to the exact 0-based index in `task.stepOutputs`.
 * Returns -1 when missing or ambiguous so callers never highlight the wrong version.
 * @param {any[] | undefined | null} stepOutputs
 * @param {any} target
 * @returns {number}
 */
export function resolveStepOutputIndex(stepOutputs, target) {
  if (!target || target.versionId || !Array.isArray(stepOutputs) || !stepOutputs.length) return -1;
  const matchesStepAndLabel = (/** @type {any} */ item) =>
    Boolean(item) &&
    (target.step == null || item.step === target.step) &&
    (!target.label || item.label === target.label) &&
    (!target.revisionFamily || item.revisionFamily === target.revisionFamily);
  const hasIndex = Number.isSafeInteger(target.index) && target.index >= 0;
  const hasAt = Number.isSafeInteger(target.at) && target.at > 0;
  if (hasAt) {
    const byAt = [];
    for (let i = 0; i < stepOutputs.length; i++) {
      if (stepOutputs[i]?.at === target.at && matchesStepAndLabel(stepOutputs[i])) byAt.push(i);
    }
    if (byAt.length === 1) return byAt[0];
    if (byAt.length > 1 && hasIndex && byAt.includes(target.index)) return target.index;
    return -1;
  }
  if (hasIndex) {
    return matchesStepAndLabel(stepOutputs[target.index]) ? target.index : -1;
  }
  if (target.step == null && !target.label) return -1;
  const matches = [];
  for (let i = 0; i < stepOutputs.length; i++) {
    if (matchesStepAndLabel(stepOutputs[i])) matches.push(i);
  }
  return matches.length === 1 ? matches[0] : -1;
}

/** Chat lists keep only the label and record identity; originals remain in the task and message history. */
export function stepSummary(/** @type {any} */ message) {
  const output = message.stepOutput;
  if (output && typeof output === "object") {
    const hasIndex = Number.isSafeInteger(output.index) && output.index >= 0;
    const hasAt = Number.isSafeInteger(output.at) && output.at > 0;
    return {
      ...message,
      stepOutput: {
        step: output.step,
        label: output.label,
        ...(output.revisionFamily && { revisionFamily: output.revisionFamily }),
        ...(hasIndex ? { index: output.index } : {}),
        ...(hasAt ? { at: output.at } : {}),
        omitted: true,
        ...(output.legacy ? { legacy: true } : {}),
      },
    };
  }
  const prefix = "**步骤产物（任务未完成）**\n\n", text = message.text || "";
  if (output === true && text.startsWith(prefix)) {
    const rest = text.slice(prefix.length), split = rest.indexOf("\n\n");
    return {
      ...message,
      text: "步骤产物已保存。",
      displayText: undefined,
      stepOutput: { step: 0, label: split < 0 ? "历史步骤产物" : rest.slice(0, split), omitted: true, legacy: true },
    };
  }
  return message;
}
