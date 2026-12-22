import { interimLine } from "./interim-delivery";

type Question = { id: string; title: string; priority: boolean };

// Surface only user-facing questions under a dedicated heading. Explanations,
// candidate answers, references and raw observations stay in the report.
export function deliveryQuestions(report: string) {
  const questions: Question[] = [];
  let active = false, fence = "";
  for (const line of report.split("\n")) {
    const trimmed = line.trim();
    const code = trimmed.match(/^(?:\x60{3,}|~{3,})/)?.[0];
    if (code) {
      if (!fence) fence = code;
      else if (code.startsWith(fence)) fence = "";
      continue;
    }
    if (fence || /^>/.test(trimmed)) continue;
    const plain = trimmed.replace(/\*\*/g, "");
    if (/^(?:#{1,6}\s*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:待澄清|需(?:要)?(?:你|用户)?确认|待确认)(?:清单|问题|事项|项)(?:[（(].{0,80}[）)])?[：:]?$/.test(plain)) {
      active = true;
      continue;
    }
    if (!active || !plain) continue;
    const hit = plain.match(/^(?:[-+*]\s+)?([A-Z]|\d{1,2})(?:[、.．:：)）]\s*|\s+|(?=[（(]))(?:[（(]([^()（）]{1,14})[）)]\s*)?([^?？]{1,94}[?？])/);
    if (!hit) { active = false; continue; }
    const [, id, tag, text] = hit;
    if (questions.some(q => q.id === id)) break;
    const title = text.trim();
    if (!interimLine(title, 96) || /密码|密钥|验证码|授权|审批|豁免|凭据|令牌|口令|secret|token|password|https?:|\/api\/|#\d+|[。；]/i.test(title)) continue;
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
