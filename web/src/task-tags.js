import { isEnded, isScheduleTemplate } from "./task-status.js";

function isOpenTagTask(task) {
  return Boolean(task?.status && !isEnded(task.status) && !isScheduleTemplate(task));
}

export function taskActivityAt(task) {
  if (!task) return 0;
  let gateAt = 0;
  if (task.gateProgress && typeof task.gateProgress === "object") {
    for (const g of Object.values(task.gateProgress)) {
      const at = Number(g?.waitAt || g?.armedAt) || 0;
      if (at > gateAt) gateAt = at;
    }
  }
  return Math.max(
    Number(task.finishedAt) || 0,
    Number(task.updatedAt) || 0,
    Number(task.progress?.at?.(-1)?.at) || 0,
    Number(task.deliveryVersions?.at?.(-1)?.at) || 0,
    Number(task.interimDelivery?.at) || 0,
    Number(task.requirementHistory?.at?.(-1)?.at) || 0,
    gateAt,
    Number(task.scheduleFiredAt) || 0,
    Number(task.createdAt) || 0,
  );
}

// Partition before building chains so a later iteration on the same chain is
// still discoverable under its own tag. Keep the original order within each tag,
// while ordering tag sections by open-work presence and latest activity time.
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
  const sections = [];
  let order = 0;
  for (const [tag, tasks] of visibleByTag) {
    let hasOpen = false, openLatest = 0, allLatest = 0;
    for (const task of tasks) {
      const at = taskActivityAt(task);
      if (at > allLatest) allLatest = at;
      if (isOpenTagTask(task)) {
        hasOpen = true;
        if (at > openLatest) openLatest = at;
      }
    }
    sections.push({ tag, tasks, order: order++, untagged: tag === "", hasOpen, openLatest, allLatest });
  }
  sections.sort((a, b) => {
    if (a.hasOpen !== b.hasOpen) return a.hasOpen ? -1 : 1;
    if (a.untagged !== b.untagged) return a.untagged ? 1 : -1;
    if (a.hasOpen && a.openLatest !== b.openLatest) return b.openLatest - a.openLatest;
    if (a.allLatest !== b.allLatest) return b.allLatest - a.allLatest;
    return a.order - b.order;
  });
  const groups = [];
  for (const { tag, tasks } of sections) {
    for (const group of build(tasks, byTag.get(tag) || tasks)) {
      groups.push({ ...group, tag, tagCount: tasks.length });
    }
  }
  return groups;
}
