// Use an exact longest common subsequence for ordinary edits. On large ranges, match
// each occurrence at most once so repeated lines cannot create a quadratic matrix.
const LINE_CELLS = 160_000;
const INLINE_CELLS = 24_000;
const CONTEXT = 2;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function exactMatches(a, b, same = (left, right) => left === right) {
  const width = b.length + 1;
  const lengths = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const pos = i * width + j;
      lengths[pos] = same(a[i], b[j]) ? 1 + lengths[pos + width + 1] : Math.max(lengths[pos + width], lengths[pos + 1]);
    }
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const pos = i * width + j;
    if (same(a[i], b[j])) pairs.push([i++, j++]);
    else if (lengths[pos + width] >= lengths[pos + 1]) i++;
    else j++;
  }
  return pairs;
}

function sparseMatches(a, b, uniqueOnly) {
  const locations = new Map();
  for (let j = 0; j < b.length; j++) {
    if (!locations.has(b[j])) locations.set(b[j], { indexes: [], used: 0 });
    locations.get(b[j]).indexes.push(j);
  }
  if (uniqueOnly) {
    const seen = new Set();
    for (const value of a) {
      if (seen.has(value)) locations.delete(value);
      else seen.add(value);
    }
  }
  // Keep the longest increasing sequence of new positions among the occurrence pairs.
  const tails = [];
  for (let i = 0; i < a.length; i++) {
    const entry = locations.get(a[i]);
    if (!entry || entry.used === entry.indexes.length) continue;
    if (uniqueOnly && entry.indexes.length !== 1) continue;
    const j = entry.indexes[entry.used++];
    let low = 0, high = tails.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (tails[mid].j < j) low = mid + 1;
      else high = mid;
    }
    tails[low] = { i, j, previous: tails[low - 1] };
  }
  const pairs = [];
  for (let item = tails.at(-1); item; item = item.previous) pairs.push([item.i, item.j]);
  return pairs.reverse();
}

function commonEdges(a, b, limit = Infinity) {
  const shorter = Math.min(a.length, b.length, limit);
  let prefix = 0, suffix = 0;
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++;
  while (suffix < shorter - prefix && a[a.length - suffix - 1] === b[b.length - suffix - 1]) suffix++;
  return [prefix, suffix];
}

function middleMatches(a, b, maxCells, useAnchors) {
  if (a.length * b.length <= maxCells) return exactMatches(a, b);
  // Anchor unique paragraphs first. Extra blank lines near the top should not
  // shift every later occurrence of a blank line into the preceding paragraph.
  const anchors = useAnchors ? sparseMatches(a, b, true) : [];
  if (!anchors.length) return sparseMatches(a, b, false);
  const pairs = [];
  let oldStart = 0, newStart = 0;
  anchors.push([a.length, b.length]);
  for (const [i, j] of anchors) {
    if (i > oldStart && j > newStart) {
      for (const [x, y, length] of matchingRuns(a.slice(oldStart, i), b.slice(newStart, j), maxCells, false)) {
        for (let k = 0; k < length; k++) pairs.push([oldStart + x + k, newStart + y + k]);
      }
    }
    if (i < a.length) pairs.push([i, j]);
    oldStart = i + 1;
    newStart = j + 1;
  }
  return pairs;
}

// Yield contiguous runs instead of creating one display row per unchanged line.
function* matchingRuns(a, b, maxCells, useAnchors = true) {
  const [prefix, suffix] = commonEdges(a, b);
  if (prefix) yield [0, 0, prefix];
  const left = a.slice(prefix, a.length - suffix), right = b.slice(prefix, b.length - suffix);
  if (left.length && right.length) {
    const matches = middleMatches(left, right, maxCells, useAnchors);
    for (let k = 0; k < matches.length;) {
      const [i, j] = matches[k];
      let length = 1;
      while (k + length < matches.length && matches[k + length][0] === i + length && matches[k + length][1] === j + length) length++;
      yield [prefix + i, prefix + j, length];
      k += length;
    }
  }
  if (suffix) yield [a.length - suffix, b.length - suffix, suffix];
}

function addPart(parts, text, changed) {
  if (text) parts.push({ text, changed });
}

// For very long lines only scan the common edges. Round inward to whole graphemes,
// including emoji sequences, combining accents and flags.
function longLineParts(a, b) {
  let [prefix, suffix] = commonEdges(a, b);
  const segments = [segmenter.segment(a), segmenter.segment(b)];
  const startAt = (side, offset) => segments[side].containing(offset)?.index ?? offset;
  const endAt = (side, offset) => {
    const item = segments[side].containing(offset);
    return !item || item.index === offset ? offset : item.index + item.segment.length;
  };
  prefix = Math.min(startAt(0, prefix), startAt(1, prefix));
  suffix = Math.min(a.length - endAt(0, a.length - suffix), b.length - endAt(1, b.length - suffix));
  // Regional indicator pairs can have opposite boundaries throughout a common suffix.
  if (startAt(0, a.length - suffix) !== a.length - suffix || startAt(1, b.length - suffix) !== b.length - suffix) suffix = 0;
  return [a, b].map((text) => {
    const parts = [];
    addPart(parts, text.slice(0, prefix), false);
    addPart(parts, text.slice(prefix, text.length - suffix), true);
    addPart(parts, text.slice(text.length - suffix), false);
    return parts;
  });
}

function inlineParts(oldText, newText) {
  if (!segmenter) return [oldText, newText].map(text => [{ text, changed: true }]);
  if (oldText.length + newText.length > 8192) return longLineParts(oldText, newText);

  const tokens = text => Array.from(segmenter.segment(text), item => item.segment);
  const a = tokens(oldText), b = tokens(newText);
  const removed = [], added = [];
  let oldPos = 0, newPos = 0;
  for (const [i, j, length] of matchingRuns(a, b, INLINE_CELLS)) {
    addPart(removed, a.slice(oldPos, i).join(""), true);
    addPart(added, b.slice(newPos, j).join(""), true);
    const common = a.slice(i, i + length).join("");
    addPart(removed, common, false);
    addPart(added, common, false);
    oldPos = i + length;
    newPos = j + length;
  }
  addPart(removed, a.slice(oldPos).join(""), true);
  addPart(added, b.slice(newPos).join(""), true);
  return [removed, added];
}

function similarLines(a, b) {
  const [prefix, suffix] = commonEdges(a, b, 120);
  return prefix + suffix > 0 && 2 * (prefix + suffix) >= Math.min(120, Math.max(a.length, b.length));
}

function appendChanges(rows, a, b, oldStart, newStart, oldEnd, newEnd) {
  const removed = oldEnd - oldStart, added = newEnd - newStart;
  const oldParts = [], newParts = [];
  if (removed === added && removed <= 128) {
    for (let k = 0; k < removed; k++) [oldParts[k], newParts[k]] = inlineParts(a[oldStart + k], b[newStart + k]);
  } else if (removed && added && Math.max(removed, added) <= 32) {
    // A newly inserted paragraph often sits right beside a lightly edited one.
    const pairs = exactMatches(a.slice(oldStart, oldEnd), b.slice(newStart, newEnd), similarLines);
    for (const [i, j] of pairs) [oldParts[i], newParts[j]] = inlineParts(a[oldStart + i], b[newStart + j]);
  }
  for (let i = oldStart; i < oldEnd; i++) {
    const text = a[i], parts = oldParts[i - oldStart] ?? [{ text, changed: true }];
    rows.push({ type: "remove", oldLine: i + 1, newLine: null, text, parts });
  }
  for (let j = newStart; j < newEnd; j++) {
    const text = b[j], parts = newParts[j - newStart] ?? [{ text, changed: true }];
    rows.push({ type: "add", oldLine: null, newLine: j + 1, text, parts });
  }
}

function appendContext(rows, lines, oldStart, newStart, length, atStart, atEnd) {
  const leading = atStart ? 0 : CONTEXT, trailing = atEnd ? 0 : CONTEXT;
  for (let k = 0; k < length;) {
    const hidden = length - leading - trailing;
    if (k === leading && hidden > 1) {
      rows.push({ type: "skip", count: hidden, oldLine: oldStart + k + 1, newLine: newStart + k + 1 });
      k += hidden;
    } else {
      const text = lines[oldStart + k];
      rows.push({ type: "equal", oldLine: oldStart + k + 1, newLine: newStart + k + 1, text, parts: [{ text, changed: false }] });
      k++;
    }
  }
}

/** Unified plain-text diff. Line numbers are 1-based; edits count as one removal and one addition. */
export function diffDeliveryText(previousText, currentText) {
  const previous = String(previousText ?? "").replace(/\r\n?/g, "\n");
  const current = String(currentText ?? "").replace(/\r\n?/g, "\n");
  const rows = [];
  if (previous === current) return { changed: false, added: 0, removed: 0, rows };
  const a = previous ? previous.split("\n") : [], b = current ? current.split("\n") : [];
  let oldPos = 0, newPos = 0, unchanged = 0;
  for (const [i, j, length] of matchingRuns(a, b, LINE_CELLS)) {
    appendChanges(rows, a, b, oldPos, newPos, i, j);
    oldPos = i + length;
    newPos = j + length;
    appendContext(rows, a, i, j, length, i === 0 && j === 0, oldPos === a.length && newPos === b.length);
    unchanged += length;
  }
  appendChanges(rows, a, b, oldPos, newPos, a.length, b.length);
  return { changed: true, added: b.length - unchanged, removed: a.length - unchanged, rows };
}
