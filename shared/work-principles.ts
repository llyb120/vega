/** Titles and IDs are for the editor only. Only the joined bodies reach the model. */
export type PrincipleItem = { id: string; title: string; content: string; enabled: boolean };
export const WORK_PRINCIPLES_MAX = 8000;
export const MAX_PRINCIPLE_ITEMS = 100;

export function principleItems(text = "", items?: PrincipleItem[]): PrincipleItem[] {
  return items ?? (text.trim() ? [{ id: "original", title: "原有原则", content: text, enabled: true }] : []);
}

export function mergePrinciples(items: PrincipleItem[]) {
  return items.filter(item => item.enabled).map(item => item.content.trim()).filter(Boolean).join("\n\n");
}

export function principleLength(items: PrincipleItem[]) {
  return items.map(item => item.content.trim()).join("\n\n").length;
}

export function principleIssue(items: PrincipleItem[]) {
  if (items.length > MAX_PRINCIPLE_ITEMS) return "最多可添加 100 条原则";
  const missing = items.findIndex(item => !item.title.trim() || !item.content.trim());
  if (missing >= 0) return `请补全第 ${missing + 1} 条的标题和内容`;
  if (principleLength(items) > WORK_PRINCIPLES_MAX) return "正文合计不能超过 8000 字，含分隔空行和已停用的条目";
  return "";
}

export function samePrinciples(a: PrincipleItem[], b: PrincipleItem[]) {
  return a.length === b.length && a.every((item, i) => item.id === b[i].id &&
    item.title === b[i].title && item.content === b[i].content && item.enabled === b[i].enabled);
}
