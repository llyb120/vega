import type { Message } from "./store";
import { assert } from "./util";
export function builtinCommand(text: string) {
  const raw = text.replace(/^\[m\d+\]\s*/, ""),
    match = /^\s*\/(easy)(?:\s+|$)([\s\S]*)$/i.exec(raw);
  if (!match) return;
  const command = match[1].toLowerCase(),
    goal = match[2].trim();
  assert(goal, `/${command} requires a goal`);
  return { command, goal };
}
export function expandBuiltin(message: Message) {
  const parsed = builtinCommand(message.text || "");
  if (!parsed) return message.text;
  const { goal } = parsed,
    tag = /^\[m\d+\]\s*/.exec(message.text || "")?.[0] || "";
  return `${tag}请以快速小改动方式完成任务：只读直接相关代码，实施最小清晰修改，不重构不扩大范围。修改后只做最低成本编译/类型检查；不要运行或新增测试，不运行lint、集成、端到端或性能检查。发现任务不简单或需复杂验证时停止并说明原因，向用户确认。\n任务：${goal}`;
}
