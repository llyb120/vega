// Only plain visible user/assistant bodies enter here. Omit rather than try to extract
// private blocks/secrets from mixed text, e.g. copied headers, model envelopes or data URIs.
export const diagnosticSensitive = /(?:-----BEGIN [^\r\n]{0,50}PRIVATE KEY|\b(?:basic|bearer)\s+[\w+/.=~-]+|\b(?:password|passwd|authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret)\b["']?\s*[:=]|(?:\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|vmcp_|AKIA)[\w-]{6,})|\beyJ[\w-]{6,}\.[\w-]+\.[\w-]+|data:\s*[^,\r\n]{0,120}(?:base64|image\/)|(?:<\/?(?:think(?:ing)?|analysis|reasoning|system|developer)(?:\s|>)|["']role["']\s*:\s*["'](?:system|developer)["']|["']?(?:frozenSystem|systemPrompt|system_prompt|promptCacheKey|reasoning_content|thinking|adminError|opaque|vault|headers)["']?\s*[:=]))/i;
// Recognize explicit secret fields (including nested/escaped JSON, environment
// assignments, Markdown and YAML) and copied password-vault tool envelopes.
// Do not remove a paragraph merely because it discusses cryptography or vault_get.
const secretField = /(?:^|[^a-z\d])(?:private[ _-]?key|secret[ _-]?(?:access[ _-]?)?key|signing[ _-]?key|ssh[ _-]?key|(?:api|access|auth|bearer|refresh|session|client|github|aws|db)[ _-]?(?:key|secret|token|password)|passphrase)\b[\s\\'"`]*[:=：]/i;
const vaultEnvelope = /\b(?:tool(?:[-_ ]?name)?|name|action|function|method|command|recipient|op)\b[\s\\'"`]*[:=：][\s\\'"`]*(?:[\w.-]{1,64}\.)?vault[-_](?:get|list)\b|\bvault[-_](?:get|list)\b[\s\\'"`]*[:=：]/i;
const vaultReceipt = /\bvault[-_](?:get|list)\b/i;
const receiptField = /\b(?:result|output|response|receipt|secret|data)\b[\s\\'"`]*[:=：]|(?:工具结果|返回值|回执|密钥)[\s\\'"`]*[:=：]/i;
export const cleanDiagnosticText = (value: unknown, cap: number) => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (/(?:密码|密钥|令牌|凭据|授权码|验证码|系统提示词)\s*[:：=]|[A-Za-z0-9+/]{180,}={0,2}/.test(value) || /(?:<\|(?:im_start|start)\|>\s*(?:system|developer|analysis)|-----BEGIN (?:SYSTEM|DEVELOPER) PROMPT-----|(?:^|\n)\s*\[?(?:system|developer) (?:prompt|instructions)\]?\s*[:：])/i.test(value) || diagnosticSensitive.test(value) || secretField.test(value) || vaultEnvelope.test(value) || (vaultReceipt.test(value) && receiptField.test(value))) return { omitted: "sensitive_content" };
  const persistedClip = value.endsWith("\n[truncated]");
  const clipped = value.length > cap || persistedClip;
  const text = value
    .replace(/\b(?:https?|file|ssh|s3|ftp|mongodb(?:\+srv)?|postgres(?:ql)?|mysql):\/\/[^\s"'<>)\]]+/gi, "[link]")
    // Consume maximal address-like tokens exactly once. Searching for an optional
    // '@' after an unanchored greedy local part repeatedly scanned entire Markdown
    // rules (e.g. thousands of '-') when no address existed.
    .replace(/[\w.+%@-]+/g, token => {
      const at = token.indexOf("@");
      return at > 0 && token.indexOf(".", at + 1) > at + 1 ? "[email]" : token;
    })
    .replace(/(?:[a-z]:[\\/]|\\\\[^\s\\/]+[\\/]|(?:^|(?<=[\s"'(=:\[]))\/(?!\/))[^\s"'<>)\]]+/gim, "[path]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[address]")
    .replace(/(?:^|(?<![\w]))\+?\d[\d ()-]{7,}\d(?!\w)/g, "[number]");
  return { text: text.slice(0, cap), ...(clipped && { truncated: true }) };
};
