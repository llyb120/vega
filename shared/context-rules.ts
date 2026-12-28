import { outputTokens } from "./output-limit";
export type ContextRule = { keyword: string; context: number };
export type ContextRuleDraft = { keyword: string; context: string };

export const DEFAULT_CHAT_CONTEXT_BUDGET = 128_000;
export const MIN_CHAT_CONTEXT_BUDGET = 16_000;

export function parseContextTokens(text: string): number | null {
  const match = /^(\d+)(k)?$/i.exec(text.trim());
  const tokens = match ? Number(match[1]) * (match[2] ? 1000 : 1) : NaN;
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export function formatContextTokens(tokens: number): string {
  return Number.isSafeInteger(tokens) && tokens >= 1000 && tokens % 1000 === 0
    ? `${tokens / 1000}K`
    : String(tokens);
}

export function validateChatContextBudget(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_CHAT_CONTEXT_BUDGET) {
    throw Error(`沟通会话压缩预算必须是至少 ${MIN_CHAT_CONTEXT_BUDGET} tokens 的整数（如 128K 或 128000）`);
  }
  return value;
}

export function resolveChatContextBudget(config?: { chatContextBudget?: unknown } | null): number {
  const raw = config?.chatContextBudget;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= MIN_CHAT_CONTEXT_BUDGET
    ? raw
    : DEFAULT_CHAT_CONTEXT_BUDGET;
}

export function validateContextRules(value: unknown): ContextRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error("contextRules 必须是数组");
  return value.map((rule, index) => {
    if (
      !rule || typeof rule !== "object" || Array.isArray(rule) ||
      Object.keys(rule).some((key) => !["keyword", "context"].includes(key)) ||
      typeof rule.keyword !== "string" || !rule.keyword.trim() ||
      !Number.isSafeInteger(rule.context) || rule.context < 1024
    ) throw Error(`上下文规则 ${index + 1} 需要非空关键词和至少 1024 tokens 的整数窗口（如 100k / 100000）`);
    return { keyword: rule.keyword.trim(), context: rule.context };
  });
}

export function serializeContextRules(rules: ContextRuleDraft[]): ContextRule[] {
  return validateContextRules(rules.map((rule) => ({
    keyword: rule.keyword.trim(), context: parseContextTokens(rule.context),
  })));
}

// 自动目录中的窗口不是手动覆盖；只标记来源，不改写原始窗口。
export function catalogContextModels(models: Record<string, any> = {}): Record<string, any> {
  return Object.fromEntries(Object.entries(models).map(([id, model]) => [id, {
    ...model, contextSource: model.contextSource ?? "catalog",
    ...(model.limit?.output && !model.outputSource ? { outputSource: "catalog" } : {}),
  }]));
}

export function modelContext(provider: { contextRules?: unknown }, id: string, model: Record<string, any>) {
  const rules = validateContextRules(provider.contextRules);
  // 旧配置未记录来源时按手填保留，避免覆盖已有显式窗口。
  const explicit = model.contextSource !== "catalog" && (model.limit?.context || model.contextWindow);
  const channel = outputTokens(model.providerContextCap);
  const withinChannel = (n: number) => Math.min(n, channel ?? Infinity);
  if (explicit) return { context: withinChannel(explicit as number), source: "manual", keyword: undefined };
  const name = String(model.name || "").toLowerCase(), key = id.toLowerCase();
  const rule = rules.find(({ keyword }) => {
    const word = keyword.toLowerCase();
    return key.includes(word) || name.includes(word);
  });
  const catalog = model.limit?.context || model.contextWindow;
  return {
    context: withinChannel(rule?.context || catalog || channel || 200000),
    source: rule ? "rule" : catalog ? "catalog" : channel ? "endpoint" : "default",
    keyword: rule?.keyword,
  };
}
