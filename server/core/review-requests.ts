/** Historical diagnostics schema only. No request/retry/timeout execution. */
import type { ShapeIssue } from "./review-text";
type ReadIssue="read_duplicate"|"read_target"|"read_offset"|"read_format";
type FormatNote=ShapeIssue & {action:"normalized"|"discarded"|"correcting"|"stopped"};
// Only allow fixed diagnostic codes. Provider error messages can include
// credentials, snippets of a page, or a private model response.
export const REVIEW_FAILURES = {
  length: "复核输出达到模型或上下文上限",
  silent_thinking: "复核模型仅返回推理，未生成结论",
  empty: "复核模型未返回正文",
  truncated: "复核响应流未正常结束",
  read_duplicate: "连续三次补读无效，最后一次重复请求了已读材料",
  read_target: "连续三次补读无效，最后一次未提供可读的页号或回执编号",
  read_offset: "连续三次补读无效，最后一次偏移量越界",
  read_format: "连续三次补读无效，最后一次指令格式错误",
  read_count: "复核补读超过本段 12 轮上限（含纠错）",
  read_size: "复核补读超过本段 48000 字符上限",
  read_no_progress: "连续补读未获得新的原文范围或查询进展，已停止。已有证据保留；请修正具体缺口。",
  invalid: "复核结论格式或引用无效",
  invalid_json: "复核模型未返回可读取的 JSON 判定",
  invalid_shape: "复核模型返回的判定字段缺失或互相矛盾",
  invalid_refs: "复核模型引用了未提供或无效的回执编号",
  invalid_scope: "复核模型未提供可核对的范围变更原文或补查回执",
  repetitive: "复核模型重复输出",
  byte_limit: "复核响应体过大",
  thinking_limit: "复核推理内容超出安全上限",
  context: "复核输入已占满上下文",
  http: "复核服务返回请求错误",
  upstream: "复核请求失败",
} as const;
// Stored on the tool row, never in the model's receipt. No prompt or generated text.
export class ReviewDecisionError extends Error {
  constructor(readonly code: ReadIssue | "read_count" | "read_size" | "read_no_progress" | "invalid_json" | "invalid_shape" | "invalid_refs" | "invalid_scope", readonly detail?: ShapeIssue) {
    super(REVIEW_FAILURES[code]);
  }
}

export type ReviewAttempt = {
  section: number; retry: boolean; model?: string; inputChars: number;
  formatIssue?: FormatNote; formatRound?: number;
  flowCallId?: string;
  hostDecision?: {basis:"receipts"|"answer"; refCount:number; missingCount:number};
  backup?: true; finishReason?: string; read?: number; readCorrection?: ReadIssue;
  referenceRepair?: true; reducedThinking?: boolean; emptyRecovery?: true; verdict?: "passed" | "gaps";
  outputBudget?: number; outputTokens?: number; contextWindow?:number; contextReserve?:number; systemTokens?:number; failure?: keyof typeof REVIEW_FAILURES; httpStatus?: number;
  elapsedMs: number; firstOutputMs?: number; firstTextMs?: number; thinkingMs?: number;
  outcome: "received" | "reused" | "failed" | "cancelled" | "first_output" | "idle" | "total" | "handoff" | "upstream_timeout";
};
