// Presentation of the already-frozen, audience-safe index of one delivery version.
// Sequence numbers never imply an edge. Unknown, omitted and ambiguous endpoints
// remain unlinked, even when another source happens to use the same identifier.
export const causalStateLabels = {
  observed_at: "已记录",
  invalidated: "已失效",
  failure: "失败 / 未完成",
  unknown: "待确认",
};
export const causalKindLabels = {
  action: "操作", observation: "观察", process: "过程",
  action_observation: "操作与观察", unknown: "未确定类型",
};
const relationLabels = {
  read_after_write: "写入后的读取",
  same_tab_observed_later: "同一标签页的后续观察",
  job_completed: "作业完成记录",
  check_launched_after_edit: "修改后发起检查",
};
const own = (object, key) => Object.hasOwn(object, key);
const nonempty = value => typeof value === "string" && value.length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function causalDisplay(index) {
  if (index?.version !== 1 || !["bounded", "recorded_subset"].includes(index.completeness) || !Array.isArray(index.events)) return null;
  const groups = new Map(), events = [], byId = new Map(), duplicates = new Set();
  for (const [position, raw] of index.events.entries()) {
    if (!raw || !nonempty(raw.id) || !nonempty(raw.label) || !nonempty(raw.sourceGroup) ||
      !["main", "expert"].includes(raw.source) || count(raw.order) === null) continue;
    const groupKey = JSON.stringify([raw.source, raw.sourceGroup]);
    const event = {
      key: position, id: raw.id, label: raw.label, order: raw.order, groupKey,
      kind: own(causalKindLabels, raw.kind) ? raw.kind : "unknown",
      state: own(causalStateLabels, raw.state) ? raw.state : "unknown",
      proofRef: nonempty(raw.proofRef) ? raw.proofRef : undefined,
      after: raw.after, relation: raw.relation, invalidatedBy: raw.invalidatedBy,
      processResult: raw.processResult?.kind === "exit" && Number.isSafeInteger(raw.processResult.code) ? {kind:"exit",code:raw.processResult.code} :
        raw.processResult?.kind === "running" ? {kind:"running"} : undefined,
    };
    let group = groups.get(groupKey);
    if (!group) {
      group = {key: groups.size, source: raw.source, events: []};
      groups.set(groupKey, group);
    }
    group.events.push(event);
    events.push(event);
    if (byId.has(event.id)) duplicates.add(event.id);
    else byId.set(event.id,event);
  }
  // A duplicate identifier is not a unique endpoint. Do not guess which copy.
  const endpoint = (event, value, later) => {
    if (!value || value.unavailable === true || !nonempty(value.id) ||
      duplicates.has(value.id) || duplicates.has(event.id)) return null;
    const target = byId.get(value.id);
    return target && target.groupKey === event.groupKey && (later ? target.order > event.order : target.order < event.order)
      ? {key:target.key,label:target.label,order:target.order,state:target.state} : null;
  };
  for (const event of events) {
    const edges = [];
    if (event.after || event.relation) {
      const relation = own(relationLabels,event.relation) ? relationLabels[event.relation] : "";
      edges.push({
        kind:"after",
        label:relation || "关联类型未确定",
        target:relation ? endpoint(event,event.after,false) : null,
        missing:relation ? "前一条记录未保存或不可见" : "无法确认关联类型",
      });
    }
    if (event.state === "invalidated") {
      edges.push({
        kind:"invalidated",
        label:"使此前记录失效的后续记录",
        target:endpoint(event,event.invalidatedBy,true),
        missing:event.invalidatedBy ? "后续记录未保存或不可见" : "影响来源未确定",
      });
    }
    event.edges = edges;
  }
  let main = 0, expert = 0;
  const orderedGroups = [...groups.values()].map(group => ({
    key:group.key,
    label:group.source === "main" ? "主控来源 " + ++main : "专家来源 " + ++expert,
    events:group.events.sort((a,b)=>a.order-b.order || a.key-b.key),
  }));
  return {
    completeness:index.completeness, groups:orderedGroups,
    retained:events.length, total:count(index.total), omitted:count(index.omitted),
    unrendered:index.events.length-events.length,
  };
}
