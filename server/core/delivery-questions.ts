import type { TaskAssist, TaskAssistOption } from "../../shared/task-assist";
import { interimLine } from "./interim-delivery";

type Question = { id: string; title: string; priority: boolean };

function* reportLines(report: string) {
  let fence = "";
  for (const line of report.split("\n")) {
    const trimmed = line.trim();
    const code = trimmed.match(/^(?:\x60{3,}|~{3,})/)?.[0];
    if (code) {
      if (!fence) fence = code;
      else if (code.startsWith(fence)) fence = "";
      yield "";
      continue;
    }
    if (fence || /^>/.test(trimmed)) { yield ""; continue; }
    if (trimmed) yield trimmed.replace(/\*\*/g, "");
  }
}

const privateOrApproval = /密码|密钥|验证码|授权|审批|豁免|凭据|令牌|口令|secret|token|password|https?:|\/api\/|#\d+/i;

// Only recover an explicit, single decision from an authored response. Do
// not turn a comparison, quoted example or the model's default into consent.
export function deliveryChoice(report: string) {
  let active = false, question = "";
  const options: TaskAssistOption[] = [];
  for (const line of reportLines(report)) {
    if (!active) {
      active = /^(?:#{1,6}\s*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:需(?:要)?|请|等)(?:你|您|用户)(?:来)?(?:定|决定|决策|拍板|选择|确认)(?:的)?(?:一件事|一个问题|一项|事|事项)?[：:]?$/.test(line);
      continue;
    }
    const plain = line.replace(/\x60([\w.-]+)\x60/g, "$1");
    if (!question) {
      const title = plain.match(/^([^?？]{1,139}[?？])\s*(?:有?[一二两三四五六七八几\d]+(?:种|个)(?:做法|方案|选择|选项)[：:]?)?$/)?.[1];
      if (!interimLine(title, 140) || privateOrApproval.test(title)) return;
      question = title;
      continue;
    }
    const hit = plain.match(/^(?:[-+*]\s+)?(?:方案\s*)?([A-Z]|\d+)[.．、)）:：]\s*(.+)$/);
    if (!hit) {
      if (!plain || /^#{1,6}\s|^(?:你|您|请|如果|若|不说|默认|没有回复)/.test(plain)) break;
      return; // Do not silently drop a continuation or an unsupported option.
    }
    const [, id, text] = hit;
    const expected = options[0]?.label.startsWith("A.") || (!options.length && id === "A")
      ? String.fromCharCode(65 + options.length) : String(options.length + 1);
    if (id !== expected || options.length >= 8 || !interimLine(id + ". " + text, 304) ||
        privateOrApproval.test(text) || /部分交付|直接交付|放弃验收|跳过复核|接受草稿/.test(text)) return;
    const split = text.search(/[：:]/);
    const label = (split > 0 ? text.slice(0, split) : text).trim();
    const description = split > 0 ? text.slice(split + 1).trim() : "";
    if (!label || label.length > 96) return;
    options.push({ label: id + ". " + label, ...(description && { description }) });
  }
  if (options.length < 2) return;
  const assist: TaskAssist = { kind: "choice", title: "需要你做决定", options, allowCustom: true,
    hint: "请选择一项或补充其他做法。回复后继续原任务，交付前仍会复核。" };
  return { question, assist };
}

export function choicePrompt(question: string, assist: TaskAssist) {
  return [question, ...(assist.options || []).map(o => o.label + (o.description ? " · " + o.description : ""))].join("\n");
}

// Surface only user-facing questions under a dedicated heading. Explanations,
// candidate answers, references and raw observations stay in the report.
export function deliveryQuestions(report: string) {
  const questions: Question[] = [];
  let active = false;
  for (const plain of reportLines(report)) {
    if (!plain) { active = false; continue; }
    if (/^(?:#{1,6}\s*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:待澄清|需(?:要)?(?:你|用户)?确认|待确认)(?:清单|问题|事项|项)(?:[（(].{0,80}[）)])?[：:]?$/.test(plain)) {
      active = true;
      continue;
    }
    if (!active) continue;
    const hit = plain.match(/^(?:[-+*]\s+)?([A-Z]|\d{1,2})(?:[、.．:：)）]\s*|\s+|(?=[（(]))(?:[（(]([^()（）]{1,14})[）)]\s*)?([^?？]{1,94}[?？])/);
    if (!hit) { active = false; continue; }
    const [, id, tag, text] = hit;
    if (questions.some(q => q.id === id)) break;
    const title = text.trim();
    if (!interimLine(title, 96) || privateOrApproval.test(title) || /[。；]/.test(title)) continue;
    questions.push({ id, title, priority: /必须|拍板|优先/.test(tag || "") });
    if (questions.length >= 12) break;
  }
  return questions;
}

export function questionNotice(questions: Question[]) {
  if (!questions.length) return "";
  const urgent = questions.filter(q => q.priority).map(q => q.id);
  const lead = urgent.length ? "，请优先确认 " + urgent.join("、") : "";
  return "**有 " + questions.length + " 项待你确认" + lead + "**\n\n" +
    questions.map(q => "- " + q.id + " · " + q.title).join("\n") +
    "\n\n可以直接按编号回复，选项和依据见报告。";
}
