export type ChatAuthor = { kind: "user" | "employee"; id: string; name: string };
export type ChatQuote = { seq: number; role: string; text: string; author?: ChatAuthor; taskId?: string; routeDigest?: string };
export type ChatTaskRef = {
  id: string;
  title: string;
  status?: string;
  chainId?: string;
  chainSeq?: number;
  employeeId?: string;
  intent?: "follow_up" | "retry" | "fork";
  scheduleTemplateId?: string;
  runSeq?: number;
  silent?: boolean;
  isScheduleTemplate?: boolean;
};

type QuoteSource = {
  seq?: number;
  role: string;
  text?: string;
  displayText?: string;
  delivery?: boolean;
  deliveryQuality?: string;
  conclusion?: string;
  excerptLength?: number;
  author?: ChatAuthor;
  notice?: boolean;
  images?: readonly unknown[];
  files?: readonly { name: string }[];
  tasks?: readonly { id: string; title: string; status?: string }[];
  stepOutput?: boolean | { label: string };
};

/** Project only the stored chat receipt. Do not read or expand the linked task.
 * Keep ordinary replies, failed/waiting instructions and real short conclusions verbatim.
 * Old versions prefixed some accepted receipts with a length-tagged report excerpt. */
export function chatReceiptText(message: QuoteSource): string {
  const text = message.displayText || message.text || "";
  if (!message.delivery || message.role !== "assistant" || message.displayText ||
      message.conclusion === "failed" || /^\*\*(?:需要(?:你)?处理|等待确认)\*\*/.test(text) ||
      (message.tasks?.length && message.tasks.some(task => task.status && task.status !== "done"))) return text;
  const count = message.excerptLength;
  if (Number.isSafeInteger(count) && count! > 0 && count! <= text.length) return text.slice(count).trim();
  // Older receipts without excerpt metadata can contain the full report. Never
  // abbreviate a normal answer or a waiting/approval/failure prompt.
  const receipt = /^\*\*(已交付|部分交付)\*\*\r?\n\r?\n/.exec(text);
  if (!message.deliveryQuality && !receipt && !/^\s*\|[^\n]+\n\s*\|[ :|\-]+\|/.test(text)) return text;
  const body = receipt ? text.slice(receipt[0].length) : text;
  if (!message.deliveryQuality && (body.length > 800 || /^(?:\s*\|.+\||\s*```|!\[)/m.test(body))) {
    return (receipt?.[0] || "") + "完整报告请在任务详情中查看。";
  }
  return text;
}

export function quoteOf(message: QuoteSource): ChatQuote | undefined {
  const { seq, role, author, tasks } = message;
  if (!seq || !Number.isSafeInteger(seq) || seq < 1 || message.notice || (role !== "user" && role !== "assistant")) return;
  const text = chatReceiptText(message).replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim()
    || [message.images?.length ? "[图片]" : "", message.files?.length ? message.files.map((file) => file.name).join("、") : ""].filter(Boolean).join(" ")
    || (typeof message.stepOutput === "object" && message.stepOutput.label) || tasks?.[0]?.title;
  if (!text) return;
  return {
    seq, role, text: text.length > 160 ? text.slice(0, 160) + "…" : text,
    ...(author ? { author: { kind: author.kind, id: author.id, name: author.name } } : {}),
    taskId: tasks?.length === 1 ? tasks[0].id : undefined,
  };
}
