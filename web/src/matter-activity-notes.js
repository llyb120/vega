// The matter feed has already authenticated each exact frame's publication
// receipt and immutable report snapshot. The separate activity API describes
// execution status, never content authority. If the latest report has no
// authenticated complete preview, don't resurrect an older result.
export function publishedActivityNotes(cards) {
  const latest = new Map();
  for (const c of cards || []) {
    if (!c?.task || !["report","archive_report"].includes(c.kind) || !Number.isFinite(c.at)) continue;
    const previous = latest.get(c.task);
    if (!previous || c.at > previous.at || c.at === previous.at && String(c.key) > String(previous.key))
      latest.set(c.task,c);
  }
  const notes = new Map();
  for(const [task,c] of latest) {
    if(c.kind!=="report" || typeof c.version!=="string" || !c.version ||
       typeof c.text!=="string" || !c.text.trim()) continue;
    // A version-navigation neighbor may be a saved but unpublished version.
    // It never substitutes for this exact publication. Keep the receipt's
    // complete bounded statement intact; CSS controls its two-line display.
    notes.set(task,c.text);
  }
  return notes;
}
export function activityPreview(item,notes) {
  // Discard untrusted result fields defensively even when an older backend
  // still supplies them during a rolling update.
  const {note,noteKind,...base}=item;
  if(["done","completed"].includes(item.status)) {
    const published=notes.get(item.task);
    return published?{...base,note:published,noteKind:"result"}:base;
  }
  if(["failed","stopped","cancelled","sealed","deleted","approval","waiting","review_pending","review_paused"].includes(item.status))return base;
  return noteKind==="progress"&&typeof note==="string"&&note.trim()?{...base,note,noteKind}:base;
}
