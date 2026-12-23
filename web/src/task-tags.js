// Partition before building chains so a later iteration on the same chain is
// still discoverable under its own tag. Keep the original order within each tag.
export function tagGroups(visible, all, build) {
  const visibleByTag = new Map(), byTag = new Map();
  function push(map, task) {
    const tag = task.tag || "";
    if (!map.has(tag)) map.set(tag, []);
    map.get(tag).push(task);
  }
  for (const task of visible) push(visibleByTag, task);
  if (!visibleByTag.size) return [];
  if (visibleByTag.size === 1 && visibleByTag.has("") && !all.some(t => t.tag)) return build(visible, all);
  for (const task of all) push(byTag, task);
  const groups = [];
  for (const [tag, tasks] of visibleByTag) {
    for (const group of build(tasks, byTag.get(tag) || tasks)) {
      groups.push({ ...group, tag, tagCount: tasks.length });
    }
  }
  return groups;
}
