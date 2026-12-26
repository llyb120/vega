// Label order is BOT-wide creation metadata, never task status or activity.
// Legacy labels without timestamps preserve the server's stable known order;
// unmarked tasks are not tags and remain at the end.
const labelKey = task => task.tag || "";
function tagSort(a, b) {
  if (!a.tag || !b.tag) return !a.tag === !b.tag ? 0 : a.tag ? -1 : 1;
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  if (a.order !== b.order) return b.order - a.order;
  return a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0;
}
export function sortedTaskTags(tasks) {
  const tags = new Map();
  for (const task of tasks) {
    const tag = labelKey(task), entry = { tag,
      createdAt: Number.isFinite(task.tagCreatedAt) ? task.tagCreatedAt : 0,
      order: Number.isSafeInteger(task.tagOrder) ? task.tagOrder : 0 };
    const old = tags.get(tag);
    if (!old || tagSort(entry, old) < 0) tags.set(tag, entry);
  }
  return [...tags.values()].sort(tagSort).map(entry => entry.tag);
}

// Partition before building chains so a later iteration on the same chain is
// still discoverable under its own tag. Keep the original order within each tag.
export function tagGroups(visible, all, build) {
  const visibleByTag = new Map(), byTag = new Map();
  function push(map, task) {
    const tag = labelKey(task);
    if (!map.has(tag)) map.set(tag, []);
    map.get(tag).push(task);
  }
  for (const task of visible) push(visibleByTag, task);
  if (!visibleByTag.size) return [];
  if (visibleByTag.size === 1 && visibleByTag.has("") && !all.some(t => t.tag)) return build(visible, all);
  for (const task of all) push(byTag, task);
  const groups = [];
  for (const tag of sortedTaskTags([...all, ...visible])) {
    const tasks = visibleByTag.get(tag);
    if (!tasks) continue;
    for (const group of build(tasks, byTag.get(tag) || tasks)) {
      groups.push({ ...group, tag, tagCount: tasks.length });
    }
  }
  return groups;
}
