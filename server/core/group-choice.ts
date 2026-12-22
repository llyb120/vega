import type { GroupDispatch } from "./group-dispatch";

export type GroupChoice = {
  requesterId: string;
  requestSeq: number;
  options: { key:string; label:string }[];
  route: "mention" | "automatic";
  mode: "read" | "work";
  bodyEnd:number;
  taskId?: string;
};

// A choice is a scope clarification, never an approval or a command. Accept
// the explicit closing question only, including the inline A、…；B、… form.
export function groupOptions(text: string) {
  const lines = text.trim().split("\n");
  let start = lines.length - 1;
  while (start >= 0 && /^\s*(?:[-*+]\s*)?\**(?:[A-H]|[1-8])[、.．:：)）]/.test(lines[start])) start--;
  if (start < 0 || lines.slice(0,start).filter(l=>/^\s*(?:```|~~~)/.test(l)).length % 2) return;
  const tail = lines.slice(start).join("\n").trim().replace(/\*\*/g,"");
  if (!/^(?:请(?:你|您)?(?:选(?:择)?|确认|决定)|需要(?:你|您)(?:选|决定|确认)|(?:你|您)?(?:要|想|希望)(?:修|改|选|处理)哪)/.test(tail)) return;
  if (/授权|审批|同意|密码|口令|凭据|密钥|验证码|令牌|豁免|跳过验收|接受草稿|部分交付|合并|推送|部署|(?<!预)发布|转账|付款|https?:|@|\[\[|\/new\b|^\s*>|\b(?:password|token|approve|secret)\b/im.test(tail)) return;
  const parts = tail.split(/(?:\r?\n|[?？：:；;])\s*(?:[-*+]\s*)?(?=(?:[A-H]|[1-8])[、.．:：)）])/);
  const title = parts.shift();
  if (!title || title.length>160 || parts.length<2 || parts.length>8) return;
  const options: GroupChoice["options"] = [];
  const letters = parts[0].startsWith("A");
  for (const part of parts) {
    const hit = /^([A-H1-8])[、.．:：)）]\s*(.+)$/.exec(part.trim());
    const key = letters ? String.fromCharCode(65+options.length) : String(options.length+1);
    if (!hit || hit[1]!==key || !hit[2].trim() || hit[2].length>160 || /[；;]\s*[A-Z0-9][、.．:：)）]/.test(hit[2])) return;
    options.push({key,label:hit[2].trim()});
  }
  const offset=lines.slice(0,start).reduce((n,line)=>n+line.length+1,0);
  const at=text.slice(offset).search(/(?:[?？：:；;]|\n)\s*(?:[-*+]\s*)?\**(?:A|1)[、.．:：)）]/);
  return {options,bodyEnd:at<0?text.length:offset+at+1};
}

export function groupChoice(text:string, dispatch:GroupDispatch, requesterId:string): GroupChoice | undefined {
  if ((dispatch.mode!=="work" && dispatch.mode!=="read") ||
      (dispatch.route!=="automatic" && dispatch.route!=="mention")) return;
  const parsed=groupOptions(text);
  if (parsed) return {requestSeq:dispatch.requestSeq, requesterId, route:dispatch.route,
    mode:dispatch.mode, taskId:dispatch.taskId, ...parsed};
}

export function choiceKey(text:string) {
  return /^(?:我?选(?:择)?\s*)?([a-h1-8])[。.!！]?$/i.exec(text.trim())?.[1].toUpperCase();
}
