/**
 * Structured user-assistance metadata for tasks in `waiting` state.
 * Shared between server tools/state and Vue UI components.
 */

export const ASSIST_KINDS = [
  "general",
  "choice",
  "qr_login",
  "browser_action",
  "verification",
  "form",
  "credential",
  "settings",
] as const;

export type TaskAssistKind = (typeof ASSIST_KINDS)[number];

export const CREDENTIAL_VAULT_TYPES = ["login", "token", "ssh_key", "general"] as const;
export type CredentialVaultType = (typeof CREDENTIAL_VAULT_TYPES)[number];

export const CREDENTIAL_FIELD_TYPES = ["text", "password", "textarea", "select"] as const;
export type CredentialFieldType = (typeof CREDENTIAL_FIELD_TYPES)[number];

export const CREDENTIAL_FORMATS = ["auto", "lines", "env", "raw"] as const;
export type CredentialFormat = (typeof CREDENTIAL_FORMATS)[number];

export type TaskAssistCredentialField = {
  key: string;
  label: string;
  type?: CredentialFieldType;
  placeholder?: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string;
  options?: string[];
};

export type TaskAssistCredential = {
  vaultType?: CredentialVaultType;
  name?: string;
  condition?: string;
  format?: CredentialFormat;
  fields?: TaskAssistCredentialField[];
};

export const ASSIST_SETTINGS_ROUTES = [
  "scenes",
  "vault",
  "external-mcp",
  "principles",
  "triggers",
] as const;

export type TaskAssistSettingsRoute = (typeof ASSIST_SETTINGS_ROUTES)[number];

export type TaskAssistOption = {
  id?: string;
  label: string;
  value?: string;
  description?: string;
  recommended?: boolean;
  tone?: "default" | "primary" | "danger";
  needsDetail?: boolean;
  /** Marks this single-select option as authorizing partial delivery for the task's displayed unmet steps. */
  partialDelivery?: boolean;
  /** Server-resolved list of unmet step contents waived when this partialDelivery option is chosen. */
  waiveSteps?: string[];
};

const PARTIAL_DELIVERY_LABEL_RE =
  /^(?:接受|同意)(?:按)?(?:当前(?:已有)?(?:结果|成果|结论)|现有(?:结果|成果|结论)|部分)(?:并)?(?:直接|作为最终)?交付$/u;

/** Conservative check for whether a single-select option explicitly represents partial delivery acceptance. */
export function looksLikePartialDeliveryOption(option: {
  label?: string;
  value?: string;
  needsDetail?: boolean;
  partialDelivery?: boolean;
}): boolean {
  if (option.needsDetail === true) return false;
  if (option.partialDelivery === true) return true;
  const val = typeof option.value === "string" ? option.value.trim().toLowerCase() : "";
  if (val === "partial_delivery") return true;
  const label = typeof option.label === "string" ? option.label.trim() : "";
  return !!label && PARTIAL_DELIVERY_LABEL_RE.test(label);
}

export type TaskAssistField = {
  key: string;
  label: string;
  type?: "text" | "textarea" | "code" | "select" | "checkbox";
  placeholder?: string;
  description?: string;
  required?: boolean;
  defaultValue?: string | boolean;
  options?: string[];
};

export type TaskAssistAction = {
  label: string;
  reply: string;
  tone?: "primary" | "default" | "danger";
};

export type TaskAssistBrowser = {
  tabTag?: string;
  url?: string;
  title?: string;
};

export type TaskAssistImage = {
  url: string;
  caption?: string;
  capturedAt?: number;
  volatile?: boolean;
};

export type TaskAssist = {
  /** Host only. The task detail route may resolve a draft during a review outage. */
  reviewDraft?: boolean;
  /** Live host presentation only; the actual choice remains independently fenced. */
  recoveryDisplay?: "continue_only" | "review_available";
  kind?: TaskAssistKind;
  title?: string;
  hint?: string;
  options?: TaskAssistOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  fields?: TaskAssistField[];
  credential?: TaskAssistCredential;
  images?: TaskAssistImage[];
  browser?: TaskAssistBrowser;
  quickActions?: TaskAssistAction[];
  externalUrl?: { url: string; label?: string };
  settingsRoute?: TaskAssistSettingsRoute;
  settingsLabel?: string;
  capturedAt?: number;
};

export type BrowserAssistContext = {
  tabTag?: string;
  url?: string;
  title?: string;
  screenshotUrl?: string;
  capturedAt?: number;
};

export function defaultAssistTitle(kind?: TaskAssistKind): string {
  switch (kind) {
    case "qr_login":
      return "需要扫码登录";
    case "choice":
      return "需要你做决定";
    case "browser_action":
      return "需要你在浏览器中操作";
    case "verification":
      return "需要提供验证码";
    case "form":
      return "需要补充以下信息";
    case "credential":
      return "需要安全录入凭据";
    case "settings":
      return "需要完成相关配置";
    default:
      return "需要补充信息";
  }
}

export function defaultAssistHint(assist?: TaskAssist): string {
  if (!assist) return "";
  if (assist.kind === "qr_login") {
    return "二维码通常具有时效性，因时间原因当前截图可能已过期；如扫码提示失效，请点击下方按钮前往浏览器标签页刷新或直接操作。";
  }
  if (assist.kind === "browser_action") {
    return "请前往对应浏览器标签页完成操作，完成后点击下方按钮通知热心市民继续。";
  }
  if (assist.kind === "credential") {
    return "凭据将加密存入你的个人密码本，不会写入聊天记录；保存后热心市民会自动从密码本取用并继续任务。";
  }
  if (assist.images?.some((img) => img.volatile)) {
    return "当前截图内容可能随时间失效，如已过期请前往浏览器标签页查看最新画面。";
  }
  return "";
}

export function defaultQuickActions(assist?: TaskAssist): TaskAssistAction[] {
  if (assist?.quickActions?.length) {
    // Read-only compatibility for an older live/cached review card. Keep the
    // stored source unchanged and do not remap ordinary verifier/repair/decision actions.
    return assist.reviewDraft ? assist.quickActions.map(action =>
      (action.reply || action.label) === "重试复核" ? {...action,label:"重新校验原稿",reply:"重新校验原稿"} : action
    ) : assist.quickActions;
  }
  switch (assist?.kind) {
    case "qr_login":
      return [
        { label: "我已扫码完成，继续任务", reply: "我已完成扫码登录，请继续原任务", tone: "primary" },
        { label: "二维码已过期，重新截图", reply: "二维码已过期，请刷新页面并重新截图发给我", tone: "default" },
      ];
    case "browser_action":
      return [
        { label: "我已操作完成，继续任务", reply: "我已在浏览器中完成操作，请继续原任务", tone: "primary" },
      ];
    case "settings":
      return [
        { label: "我已配置完成，继续任务", reply: "我已完成配置，请继续原任务", tone: "primary" },
      ];
    case "verification":
      return [
        { label: "未收到，请重新发送", reply: "未收到验证码，请帮我重新发送一次", tone: "default" },
      ];
    default:
      return [];
  }
}

export function defaultSettingsLabel(route?: TaskAssistSettingsRoute): string {
  switch (route) {
    case "scenes":
      return "前往设置 · 场景模型";
    case "vault":
      return "前往设置 · 密码本";
    case "external-mcp":
      return "前往设置 · 外部 MCP";
    case "principles":
      return "前往设置 · 工作原则";
    case "triggers":
      return "前往设置 · 触发器";
    default:
      return "前往设置";
  }
}

/** Validate an external URL (http/https only, no embedded credentials). */
export function safeExternalUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function extractMarkdownImageUrls(text: string): string[] {
  const source = String(text || "");
  if (!source.includes("![")) return [];
  const urls: string[] = [];
  const pattern = /!\[[^\]\n]*\]\([ \t]*(?:<([^<>\n]+)>|((?:\\[()\\]|[^()\s\\]|\([^()\s]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g;
  for (const match of source.matchAll(pattern)) {
    const dest = (match[1] || match[2] || "").replace(/\\([()\\])/g, "$1").trim();
    if (dest && (/^\/api\/(?:files|blobs)\//.test(dest) || /^sqlite:blob\//.test(dest))) {
      urls.push(dest);
    }
  }
  return [...new Set(urls)];
}

export type FormatAssistInput = {
  selectedOptions?: number[];
  fieldValues?: Record<string, string | boolean>;
  verificationCode?: string;
  customText?: string;
};

export type FormatAssistResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

/** Format structured option/form/code/custom answers into the final reply string sent to employee.control("answer"). */
export function formatAssistAnswer(
  assist: TaskAssist | undefined,
  input: FormatAssistInput,
): FormatAssistResult {
  const options = assist?.options || [];
  const fields = assist?.fields || [];
  const selectedIndices = [...new Set((input.selectedOptions || []).filter((i) => Number.isInteger(i) && i >= 0 && i < options.length))];
  const chosen = selectedIndices.map((i) => options[i]!);
  const custom = String(input.customText || "").trim();
  const code = String(input.verificationCode || "").trim();

  if (chosen.some((opt) => opt.needsDetail) && !custom && !code) {
    return { ok: false, error: "所选选项需要补充具体说明" };
  }

  const fieldLines: string[] = [];
  for (const field of fields) {
    const raw = input.fieldValues?.[field.key];
    if (field.type === "checkbox") {
      if (field.required && raw !== true) {
        return { ok: false, error: `请勾选必填项：${field.label}` };
      }
      if (raw === true || raw === false) {
        fieldLines.push(`${field.label}：${raw ? "是" : "否"}`);
      }
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (field.required && !text) {
      return { ok: false, error: `请填写必填项：${field.label}` };
    }
    if (text) {
      fieldLines.push(`${field.label}：${text}`);
    }
  }

  // User-facing prose only. Protocol values are transported separately, never interpolated into a reply.
  if (!assist?.multiSelect && chosen.length === 1 && !fieldLines.length && !code && !custom) {
    const opt = chosen[0]!;
    const out = opt.label.trim();
    if (!out) return { ok: false, error: "请补充有效回复" };
    return out.length > 8000 ? { ok: false, error: "回复内容不能超过 8000 字" } : { ok: true, text: out };
  }

  const parts: string[] = [];
  if (chosen.length === 1) {
    const opt = chosen[0]!;
    parts.push(`选择：${opt.label}`);
  } else if (chosen.length > 1) {
    const list = chosen.map((opt) => opt.label).join("；");
    parts.push(`选择：${list}`);
  }
  if (code) {
    parts.push(fields.length || chosen.length ? `验证码：${code}` : code);
  }
  if (fieldLines.length) {
    parts.push(fieldLines.join("\n"));
  }
  if (custom) {
    parts.push(parts.length ? `补充说明：${custom}` : custom);
  }

  const combined = parts.join("\n").trim();
  if (!combined) {
    return { ok: false, error: options.length ? "请至少选择一项或填写回复" : "请填写需要补充的信息" };
  }
  if (combined.length > 8000) {
    return { ok: false, error: "回复内容不能超过 8000 字" };
  }
  return { ok: true, text: combined };
}


/** Plain text remains the wire shape for legacy clients and free-form replies. For clicks,
 * bind every option to the particular task/question, and rebuild its meaning on the host. */
type AssistQuestion = { id: string; attentionSeq?: number; waiting?: string; waitingAssist?: TaskAssist };
type ChoiceRef = { index: number; key: string };
export type AssistChoice = {
  taskId: string; prompt: number | string; refs: ChoiceRef[];
  fieldValues?: FormatAssistInput["fieldValues"]; customText?: string; verificationCode?: string;
};
export type ChoiceReceipt = { prompt: number | string; options: { index: number; key: string; label: string }[] };
export const assistPromptKey = (task: AssistQuestion) => task.attentionSeq ? `attention:${task.attentionSeq}:${task.waitingAssist?.capturedAt ?? 0}` : task.waitingAssist?.capturedAt ?? task.waiting ?? "";
type AssistTask = AssistQuestion & { status?: string; partialDelivery?: unknown; partialReviewRequired?: unknown };
/** Exact host-generated legacy prompt. Do not confuse a user's or model's
 * quotation of its ordinary words with this special delivery decision. */
export const RECOVERY_WAIT_SUFFIX = "回复前不会自动恢复执行。请选择处理方式：可补充继续处理的具体步骤；若已有可核验的报告，可选择核对后交付。";
export const LEGACY_SETTLE_CHOICE = "请选择：1) 接受当前已有结论作为最终交付；2) 说明仍需继续的具体步骤。回复前不会自动恢复执行。";
/** Legacy "1/2" settle questions predate the explicit partialDelivery option flag. */
export function partialTaskAssist(task: AssistTask | undefined) {
  return Boolean(task?.partialDelivery || task?.partialReviewRequired ||
    task?.waiting?.includes(LEGACY_SETTLE_CHOICE) ||
    task?.waitingAssist?.options?.some(o => o.partialDelivery || looksLikePartialDeliveryOption(o)));
}
/** Safe ordinary structured assistance; approval and partial delivery require their own versioned controls. */
export function inlineTaskAssist(task: AssistTask | undefined) {
  const a = task?.waitingAssist;
  return Boolean(task?.status === "waiting" && a && a.kind !== "credential" && !a.credential && a.settingsRoute !== "vault" &&
    !partialTaskAssist(task) &&
    (a.options?.length || a.fields?.length));
}
const optionKey = (option: TaskAssistOption) => option.id || option.value || option.label;

export function assistChoicePayload(task: AssistQuestion, input: FormatAssistInput, allowFieldOnly = false): AssistChoice | undefined {
  const { selectedOptions, fieldValues, customText, verificationCode } = input;
  if (!selectedOptions?.length && !(allowFieldOnly && task.waitingAssist?.fields?.length && fieldValues)) return;
  return { taskId: task.id, prompt: assistPromptKey(task),
    refs: (selectedOptions || []).map(index => ({ index, key: optionKey(task.waitingAssist!.options![index]!) })),
    ...(fieldValues && Object.keys(fieldValues).length ? { fieldValues } : {}),
    ...(customText ? { customText } : {}), ...(verificationCode ? { verificationCode } : {}) };
}

/** Never take a label, waiver, or routing id from untrusted presentation text. */
export function resolveAssistChoice(task: AssistQuestion, wire: AssistChoice) {
  const assist = task.waitingAssist, options = assist?.options || [];
  const fieldsOnly = assist?.fields?.length && inlineTaskAssist({ ...task, status: "waiting" }) && !!wire?.fieldValues;
  if (!assist || !wire || wire.taskId !== task.id || wire.prompt !== assistPromptKey(task) ||
      !Array.isArray(wire.refs) || (!wire.refs.length && !fieldsOnly) || wire.refs.length > options.length ||
      (!assist.multiSelect && wire.refs.length > 1)) throw Error("选项已失效，请刷新当前任务");
  const seen = new Set<number>();
  for (const ref of wire.refs) {
    if (!ref || !Number.isInteger(ref.index) || !options[ref.index] || seen.has(ref.index) ||
        ref.key !== optionKey(options[ref.index]!)) throw Error("选项已失效，请刷新当前任务");
    seen.add(ref.index);
  }
  if ((wire.customText !== undefined && typeof wire.customText !== "string") ||
      (wire.verificationCode !== undefined && typeof wire.verificationCode !== "string") ||
      (wire.fieldValues !== undefined && (!wire.fieldValues || typeof wire.fieldValues !== "object" || Array.isArray(wire.fieldValues))))
    throw Error("选项回复格式无效");
  const formatted = formatAssistAnswer(assist, { selectedOptions: [...seen], fieldValues: wire.fieldValues,
    customText: wire.customText, verificationCode: wire.verificationCode });
  if (!formatted.ok) throw Error(formatted.error);
  const first = wire.refs.length ? options[wire.refs[0]!.index] : undefined;
  const single = first && !assist.multiSelect && wire.refs.length === 1 && formatted.text === first.label.trim() ? first : undefined;
  const receipt: ChoiceReceipt = { prompt: wire.prompt, options: wire.refs.map(({ index, key }) =>
    ({ index, key, label: options[index]!.label })) };
  return { text: formatted.text, single, receipt };
}

/** Conservative fallback inference when the model invokes plain task_ask_user({ question }) without structured fields. */
export function inferAssistFromText(
  question: string,
  browserCtx?: BrowserAssistContext,
): Partial<TaskAssist> {
  const text = String(question || "");
  if (/computer\s*场景未配置模型/i.test(text)) {
    return {
      kind: "settings",
      settingsRoute: "scenes",
      settingsLabel: "前往配置电脑场景模型",
    };
  }
  if (/(?:去|到|前往|打开).*密码本|密码本.*(?:添加|配置|补充|录入)/.test(text)) {
    return {
      kind: "settings",
      settingsRoute: "vault",
      settingsLabel: "前往密码本配置",
    };
  }
  const hasQrCue = /扫码|二维码|QR\s*code|扫一扫/i.test(text);
  const hasCodeCue = /短信验证码|邮箱验证码|图形验证码|验证码|访问码|2FA|OTP|动态口令/i.test(text);
  const hasBrowserCue = /在浏览器|浏览器标签页|手动登录|页面上完成|人机验证|原生对话框|登录后继续|滑块验证/i.test(text);

  if (hasQrCue && (browserCtx?.tabTag || browserCtx?.url || browserCtx?.screenshotUrl || extractMarkdownImageUrls(text).length > 0)) {
    return { kind: "qr_login" };
  }
  if (hasQrCue) {
    return { kind: "qr_login" };
  }
  if (hasCodeCue) {
    return { kind: "verification" };
  }
  if (hasBrowserCue && (browserCtx?.tabTag || browserCtx?.url || browserCtx?.screenshotUrl)) {
    return { kind: "browser_action" };
  }
  return {};
}

const SECRET_FIELD_HINT_RE = /(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|passphrase|credential|密码|口令|密钥|令牌|私钥|凭据|签名)/i;
const POSIX_UPPER_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_UNQUOTED_ENV_VAL_RE = /^[^\s'"`$&|;<>()\\#]*$/;
const REDACTED_CREDENTIAL_RE = /\[(?:credential )?redacted\]|\[withheld from transcript[^\]]*\]|__stored_secret__/i;

export function defaultCredentialFields(vaultType: CredentialVaultType = "login"): TaskAssistCredentialField[] {
  switch (vaultType) {
    case "login":
      return [
        { key: "account", label: "账号", type: "text", required: true, secret: false, placeholder: "用户名 / 邮箱 / 手机号" },
        { key: "password", label: "密码", type: "password", required: true, secret: true, placeholder: "输入登录密码" },
      ];
    case "token":
      return [
        { key: "token", label: "API 密钥 / 令牌", type: "password", required: true, secret: true, placeholder: "粘贴 API Key、Access Token 等" },
      ];
    case "ssh_key":
      return [
        {
          key: "private_key",
          label: "SSH 私钥",
          type: "textarea",
          required: true,
          secret: true,
          placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----\n……\n-----END OPENSSH PRIVATE KEY-----",
          description: "请粘贴无口令的完整 PEM / OpenSSH 私钥文本（非 .pub 公钥）；热心市民不会收到私钥原文。",
        },
      ];
    default:
      return [
        { key: "content", label: "凭据内容", type: "textarea", required: true, secret: true, placeholder: "输入需要加密保存的凭据内容" },
      ];
  }
}

export function resolveCredentialFields(credential?: TaskAssistCredential): TaskAssistCredentialField[] {
  const vaultType: CredentialVaultType = credential?.vaultType && (CREDENTIAL_VAULT_TYPES as readonly string[]).includes(credential.vaultType)
    ? credential.vaultType
    : "login";
  if (vaultType === "ssh_key") {
    const first = credential?.fields?.[0];
    return [{
      key: first?.key || "private_key",
      label: first?.label || "SSH 私钥",
      type: "textarea",
      required: true,
      secret: true,
      placeholder: first?.placeholder || "-----BEGIN OPENSSH PRIVATE KEY-----\n……\n-----END OPENSSH PRIVATE KEY-----",
      ...(first?.description ? { description: first.description } : { description: "请粘贴无口令的完整 PEM / OpenSSH 私钥文本（非 .pub 公钥）；热心市民不会收到私钥原文。" }),
    }];
  }
  if (credential?.fields?.length) return credential.fields;
  return defaultCredentialFields(vaultType);
}

export function isCredentialFieldSecret(field: Pick<TaskAssistCredentialField, "key" | "label" | "type" | "secret">): boolean {
  if (typeof field.secret === "boolean") return field.secret;
  if (field.type === "password") return true;
  return SECRET_FIELD_HINT_RE.test(field.key || "") || SECRET_FIELD_HINT_RE.test(field.label || "");
}

function formatPosixEnvValue(value: string): string | undefined {
  if (/[\r\n\u0000]/.test(value)) return undefined;
  if (SAFE_UNQUOTED_ENV_VAL_RE.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  const escaped = value.replace(/[\\"`$]/g, "\\$&");
  return `"${escaped}"`;
}

export type SerializeCredentialResult =
  | { ok: true; content: string; vaultType: CredentialVaultType; filledLabels: string[] }
  | { ok: false; error: string };

/** Validate and serialize structured multi-field credential inputs into encrypted-ready Vault content. */
export function serializeCredentialFields(
  credential: TaskAssistCredential | undefined,
  fieldValues: Record<string, string | undefined>,
  overrideVaultType?: CredentialVaultType,
): SerializeCredentialResult {
  const vaultType: CredentialVaultType = overrideVaultType && (CREDENTIAL_VAULT_TYPES as readonly string[]).includes(overrideVaultType)
    ? overrideVaultType
    : (credential?.vaultType && (CREDENTIAL_VAULT_TYPES as readonly string[]).includes(credential.vaultType) ? credential.vaultType : "login");
  const effectiveSpec: TaskAssistCredential = { ...credential, vaultType };
  const fields = resolveCredentialFields(effectiveSpec);
  const filled: Array<{ field: TaskAssistCredentialField; value: string }> = [];

  for (const field of fields) {
    const raw = fieldValues?.[field.key];
    const str = typeof raw === "string" ? raw : "";
    let value: string;
    if (field.type === "textarea") {
      value = str.replace(/\r\n?/g, "\n").trim();
    } else if (field.type === "password") {
      value = str.replace(/[\r\n]+/g, "");
      if (!value.trim()) value = "";
    } else {
      value = str.trim();
    }
    if (field.required && !value) {
      return { ok: false, error: `请填写必填项：${field.label}` };
    }
    if (value) {
      if (REDACTED_CREDENTIAL_RE.test(value)) {
        return { ok: false, error: `「${field.label}」包含脱敏占位符，请填写实际凭据` };
      }
      filled.push({ field, value });
    }
  }

  if (!filled.length) {
    return { ok: false, error: "请至少填写一项凭据内容" };
  }

  let content = "";
  const requestedFormat: CredentialFormat = effectiveSpec.format && (CREDENTIAL_FORMATS as readonly string[]).includes(effectiveSpec.format)
    ? effectiveSpec.format
    : "auto";

  if (vaultType === "ssh_key") {
    content = filled[0]!.value;
  } else {
    const allPosixEnvKeys = filled.every((item) => POSIX_UPPER_ENV_KEY_RE.test(item.field.key));
    const singleRawAllowed =
      filled.length === 1 &&
      vaultType !== "login" &&
      (requestedFormat === "raw" || (requestedFormat === "auto" && !allPosixEnvKeys));

    if (singleRawAllowed) {
      content = filled[0]!.value;
    } else if (
      requestedFormat === "env" ||
      (requestedFormat === "auto" && vaultType !== "login" && allPosixEnvKeys)
    ) {
      const envLines: string[] = [];
      let canEnv = true;
      for (const item of filled) {
        const envKey = item.field.key.trim().replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1").toUpperCase();
        const encoded = envKey ? formatPosixEnvValue(item.value) : undefined;
        if (!envKey || encoded === undefined) {
          canEnv = false;
          break;
        }
        envLines.push(`${envKey}=${encoded}`);
      }
      if (canEnv && envLines.length) {
        content = envLines.join("\n");
      }
    }

    if (!content) {
      content = filled
        .map(({ field, value }) => {
          const label = field.label.replace(/[\r\n:：=]+/g, " ").trim() || field.key;
          return value.includes("\n") ? `${label}：\n${value}` : `${label}：${value}`;
        })
        .join("\n");
    }
  }

  if (content.length > 16000) {
    return { ok: false, error: "凭据总长度不能超过 16000 字符" };
  }

  return {
    ok: true,
    content,
    vaultType,
    filledLabels: filled.map((item) => item.field.label),
  };
}
