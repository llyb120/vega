import { assert } from "./util";

export function vaultSite(value: unknown): string {
  assert(typeof value === "string" && value.length <= 2048, "网站地址必须是 2048 字符以内的 HTTP(S) 地址");
  const text = value.trim();
  if (!text) return "";
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : "https://" + text); }
  catch { throw Error("网站地址无效，请填写实际登录页面的 HTTP(S) 地址"); }
  assert(["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hostname.includes("*"), "网站地址必须使用 HTTP(S)，且不能包含账号密码或通配符");
  return url.origin;
}

/**
 * Normalize an optional `vault_get` target URL for condition verification.
 * Accepts HTTP(S) URLs (strict origin via `vaultSite`) and SSH / Git SSH endpoints
 * (`ssh://git@host/repo`, `git+ssh://...`, `git@host:org/repo.git`) without passwords or wildcards.
 */
export function vaultTarget(value: unknown): string {
  assert(typeof value === "string" && value.length <= 2048, "服务地址必须是 2048 字符以内的字符串");
  const text = value.trim();
  if (!text) return "";
  const scp = /^([a-zA-Z0-9._-]+)@(\[[^\]]+\]|[a-zA-Z0-9.-]+):([^\s?#]+)$/.exec(text);
  if (scp && !/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(`ssh://${scp[1]}@${scp[2]}/${scp[3].replace(/^\/+/, "")}`); }
    catch { throw Error("SSH 服务地址无效，请检查主机名与仓库路径"); }
    assert(!url.password && !!url.hostname && !url.hostname.includes("*"), "SSH 服务地址不能包含密码或通配符");
    return `ssh://${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
  }
  if (/^(?:ssh|git\+ssh):\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text.replace(/^git\+ssh:\/\//i, "ssh://")); }
    catch { throw Error("SSH 服务地址无效，请检查主机名与路径"); }
    assert(url.protocol === "ssh:" && !url.password && !!url.hostname && !url.hostname.includes("*"), "SSH 服务地址不能包含密码或通配符");
    const host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    return `ssh://${host}${url.pathname === "/" ? "" : url.pathname}`;
  }
  return vaultSite(text);
}

export function assertCredentialInput(text: unknown, context: "browser" | "bash" = "browser") {
  const message = context === "bash"
    ? "命令含历史脱敏占位符（如 [credential redacted]），未执行。[credential redacted] 仅用于隐藏历史记录显示，真实执行时不会提前篡改命令中的有效凭据；请直接使用本轮 vault_get 取得的真实凭据（或用 delivery=\"file\" 写入临时文件），严禁复制占位符或拆段拼接绕过脱敏。"
    : "输入含脱敏占位符，不是真实凭据；本次未输入。请针对当前登录页面重新读取密码本，不能从历史记录复制占位符。";
  assert(typeof text !== "string" || !/\[(?:credential )?redacted\]|\[withheld from transcript[^\]]*\]|__stored_secret__/i.test(text), message);
}

const SECRET_QUERY_RE = /[?&](?:key|token|secret|access_token|api[_-]?key|apikey|sig|signature|auth|webhook)=([^&#\s'"]+)/gi;
const URL_WITH_SECRET_RE = /https?:\/\/[^\s,'"`<>()[\]{}]+/gi;
const POSIX_ENV_LINE_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})=(.*)$/;
const SAFE_UNQUOTED_POSIX_VAL_RE = /^[^\s'"`$&|;<>()\\#]*$/;
const NON_SECRET_META_KEY_RE = /^(?:url|site|website|host|hostname|name|condition|description|region|zone|env|environment|mode|note|remark|网站|网址|地址|链接|域名|主机|区域|地域|环境|模式|名称|条件|说明|备注)$/i;
const NON_SECRET_META_SUFFIX_RE = /(?:^|[_.-])(?:region|zone|env|environment|mode)$|(?:网站|网址|地址|链接|区域|地域|环境|备注|说明)$/i;

function isNonSecretMetaKey(key: string): boolean {
  return NON_SECRET_META_KEY_RE.test(key) || NON_SECRET_META_SUFFIX_RE.test(key);
}

function isSafePosixValue(rhs: string): boolean {
  if (rhs === "") return true;
  if (rhs.length >= 2 && rhs.startsWith("'") && rhs.endsWith("'") && !rhs.slice(1, -1).includes("'")) return true;
  if (rhs.length >= 2 && rhs.startsWith('"') && rhs.endsWith('"')) {
    const inner = rhs.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\") {
        if (i + 1 >= inner.length) return false;
        i++;
        continue;
      }
      if (ch === '"' || ch === "`" || ch === "$") return false;
    }
    return true;
  }
  return SAFE_UNQUOTED_POSIX_VAL_RE.test(rhs);
}

/** Extract env-var keys (e.g. TENCENTCLOUD_SECRET_ID) from strict POSIX KEY=VALUE lines without exposing values. */
export function extractEnvKeys(content: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(content || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = POSIX_ENV_LINE_RE.exec(line);
    if (match && !seen.has(match[1])) {
      seen.add(match[1]);
      keys.push(match[1]);
    }
  }
  return keys;
}

/** True only when every non-empty, non-comment line is a strict POSIX `sh` assignment safe to source via `. file`. */
export function isShellSourceableEnv(content: string): boolean {
  let assignments = 0;
  for (const raw of String(content || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = POSIX_ENV_LINE_RE.exec(line);
    if (!match || !isSafePosixValue(match[2])) return false;
    assignments++;
  }
  return assignments > 0;
}

/** Extract common credential formats without guessing a website from secret content. */
export function credentialValues(content: string): string[] {
  const values = new Set<string>([content]);
  const add = (value: string) => { if (value.trim()) values.add(value.trim()); };
  const addEmbeddedSecrets = (text: string) => {
    for (const urlMatch of text.matchAll(URL_WITH_SECRET_RE)) {
      const url = urlMatch[0].replace(/[.,;!?]+$/, "");
      const hasSecretParam = /[?&](?:key|token|secret|access_token|api[_-]?key|apikey|sig|signature|auth|webhook)=/i.test(url);
      const isWebhookPath = /\/(?:webhook|hooks?)\//i.test(url);
      if (hasSecretParam || isWebhookPath) add(url);
      for (const param of url.matchAll(SECRET_QUERY_RE)) {
        const val = param[1]?.trim() || "";
        if (val.length >= 6) add(val);
      }
    }
  };
  const visitEmbedded = (value: any) => {
    if (typeof value === "string") addEmbeddedSecrets(value);
    else if (Array.isArray(value)) value.forEach(visitEmbedded);
    else if (value && typeof value === "object") Object.values(value).forEach(visitEmbedded);
  };
  try {
    const visit = (value: any) => {
      if (typeof value === "string") {
        add(value);
        addEmbeddedSecrets(value);
      }
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object")
        for (const [key, child] of Object.entries(value)) {
          if (isNonSecretMetaKey(key)) visitEmbedded(child);
          else visit(child);
        }
    };
    visit(JSON.parse(content));
  } catch {
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      add(line);
      addEmbeddedSecrets(line);
      const named = /^(?:[^\r\n:：=]{0,24}?(?:user(?:name)?|account|login|email|password|passwd|pwd|token|(?:api|access|secret|private|app|client|auth)[\s_-]?key|secret|passphrase|账号|帐号|账户|帐户|用户名|邮箱|手机号|密码|口令|密钥|令牌|私钥|凭据|签名))\s*[:：=]\s*(.+)$/i.exec(line);
      const generic = !named ? /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,63})\s*[:：=]\s*(.+)$/.exec(line) : null;
      const namedKey = named ? line.slice(0, line.search(/[:：=]/)).trim() : "";
      const skipRhs = (!!named && isNonSecretMetaKey(namedKey)) || (!!generic && isNonSecretMetaKey(generic[1]));
      const rhsRaw = (named?.[1] || generic?.[2])?.trim();
      if (rhsRaw) {
        const rhs = rhsRaw.replace(/^(['"])(.*)\1$/, "$2").trim();
        if (!skipRhs && (named ? rhs.length > 0 : rhs.length >= 6)) add(rhs);
        addEmbeddedSecrets(rhs);
        // Comma/semicolon-separated multi-item values (e.g. multiple webhooks or tokens on one line).
        const parts = rhs.split(/[,;]+/).map((p) => p.trim().replace(/^(['"])(.*)\1$/, "$2").trim()).filter(Boolean);
        if (parts.length >= 2) {
          for (const part of parts) {
            if (!skipRhs && part.length >= 12 && !/\s/.test(part)) add(part);
            addEmbeddedSecrets(part);
          }
        }
      } else {
        const parts = line.split(/[,;]+/).map((p) => p.trim().replace(/^(['"])(.*)\1$/, "$2").trim()).filter(Boolean);
        if (parts.length >= 2) {
          for (const part of parts) {
            if (part.length >= 12 && !/\s/.test(part)) add(part);
            addEmbeddedSecrets(part);
          }
        }
      }
    }
  }
  return [...values].filter(Boolean);
}

// Scope comes from this execution's observed page, not a website field in the vault.
export type CredentialBinding = { site: string; values: string[] };

export function credentialOrigins(text: unknown, bindings: CredentialBinding[]) {
  assertCredentialInput(text);
  const matches = new Map<string, Set<string>>();
  if (typeof text !== "string") return [];
  for (const binding of bindings) for (const value of binding.values) {
    if (!(value.length >= 4 ? text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1)) : text === value)) continue;
    let sites = matches.get(value);
    if (!sites) matches.set(value, sites = new Set());
    if (binding.site) sites.add(binding.site);
  }
  return [...matches.values()];
}
