// Fixtures only. No runtime service, user content, account ID or credential.
export const DEMO_MATTERS = {
  club: { name: "筹备读书会", tasks: [["09:00", "对比两家场地"], ["09:20", "写活动海报"]], intent: "为 20 人读书会找场地并制作海报；每人预算 300 元。" },
  archive: { name: "整理旧书", tasks: [["14:00", "盘点待捐书籍"]], intent: "把可捐的旧书按年龄段整理成清单，不安排活动。" },
} as const;
export const CLUB_CORRECTED = "为 20 人读书会找场地并制作海报；总预算 300 元。";
export const DEMO_RULES = {
  report: { title: "汇报顺序", versions: { V1: "先给结论，再列依据。", V2: "先列比较过程，再给结论。" } },
  price: { title: "报价口径", versions: { V1: "报价注明是否含税。", V2: "报价分别列出含税价和未税价。" } },
} as const;
export type DemoRuleId = keyof typeof DEMO_RULES;
export type DemoVersion = "V1" | "V2";
export type DemoPicks = Record<DemoRuleId, DemoVersion>;
export type SharedDemoRule = { title: string; text: string };
export type ImportedDemoRule = SharedDemoRule & { localId: number; localVersion: "V1" };
export function initialDemoPicks(): DemoPicks { return {report:"V2",price:"V1"}; }
// Project only the selected versions; later edits to the author's picks must
// not change a publication, and unselected version texts never enter it.
export function publishDemoRules(picks: DemoPicks): SharedDemoRule[] {
  return (Object.keys(DEMO_RULES) as DemoRuleId[]).map(id=>({
    title:DEMO_RULES[id].title, text:DEMO_RULES[id].versions[picks[id]],
  }));
}

// These locally unique example titles correspond to fixed source rule IDs.
// Import adds a new independent rule for changed text and deduplicates
// previously imported content; it never overwrites a teammate's own copy.
export function importDemoRules(current: readonly ImportedDemoRule[], snapshot: readonly SharedDemoRule[]): ImportedDemoRule[] {
  const next=[...current];
  for(const rule of snapshot) {
    if(next.some(item=>item.title===rule.title && item.text===rule.text)) continue;
    next.push({title:rule.title,text:rule.text,localId:next.length+1,localVersion:"V1"});
  }
  return next;
}
