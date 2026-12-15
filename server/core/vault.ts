import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import type { Store } from "./store";
import { assert, id, type Obj } from "./util";
export const VAULT_USAGE = "先 vault_list 查看类型、名称与使用条件，再结合用户任务、当前系统/页面和登录方式选择唯一适用的条目；vault_get 的 purpose 必须说明本次用途及为什么符合 condition。网页填写前先观察实际登录页，取用时自动结合当前页面核对；缺少页面上下文时先观察再重新 vault_get，不要要求用户补网站配置。网站名/URL 只是可选上下文，不是必填配置；没有网站名也可根据明确的使用条件判断。不能因为用户名相同、同属一家公司或发生跳转就复用其他系统凭据；业务站独立账号密码登录、企业统一认证/SSO 与外部合作伙伴认证要分别判断；反之，当业务站经 SSO 跳转到统一认证中心（如太湖/合作伙伴身份认证中心）时，应按跳转后的实际认证页重新核对列表中 condition 明确覆盖该认证中心的条目（并查看是否有账号密码/Password 页签），不要仅因初始业务域名不匹配就提前禁止登录。不取用条件不符的条目，可以重新核对列表选择明确适用者；仍无匹配或无法确定时才询问，不能靠实际登录轮流试账号。若确认密码本无适用条目且必须由用户提供账号密码、API 密钥/多字段应用凭据或 SSH 私钥，优先调用 task_ask_user(kind=\"credential\", credential={ vaultType, name, condition, fields }) 弹出专用加密录入框（按实际需要列出单字段或多字段，并预填准确的 name 与 condition，例如实际站点/系统与登录方式），提交后系统会自动加密存入归属用户密码本并返回条目 ID，恢复任务后直接用 vault_get 取用，勿要求用户手工翻找设置页或在普通输入框粘贴明文密码。历史里的 [credential redacted]、[redacted]、__stored_secret__ 都不是真实凭据，续做或换会话需重新 vault_get，不能填入页面或命令；[credential redacted] 仅用于隐藏历史记录显示，不会在执行前篡改命令中的有效凭据，严禁把凭据拆段拼接（如 printf '%s%s'）或编码来绕过脱敏，也严禁写入 compress 压缩摘要。有适用密码本条目时优先 vault_get；若用户本轮已明文给出账号/密码/令牌并用于当前授权登录，可直接填表，不必先入库。凭据只用于当前授权操作，不写进回复、记忆或备注，未要求保存时不要写入密码本。命令行脚本所需的 API 密钥/令牌/Webhook 优先用 vault_get(delivery=\"file\") 写入本轮专用 0600 临时文件（本轮结束自动删除），避免明文进入对话上下文。SSH 私钥条目不给原文：vault_get 在当前执行位置写好本轮临时私钥文件并返回 GIT_SSH_COMMAND，直接用它跑 git，不要读取或复制私钥文件。";
/** Entry types: a label for the model and the editor; ssh_key alone changes how vault_get hands the secret out. */
export const VAULT_TYPES: Record<string, string> = { login: "账号密码", token: "API 密钥/令牌", ssh_key: "SSH 私钥", general: "万能" };
export const vaultType = (type: unknown) => (typeof type === "string" && VAULT_TYPES[type] ? type : "general");
/** A private key ssh can use unattended: PEM or OpenSSH format, not passphrase-protected; returned normalised (LF, final newline). */
export function sshPrivateKey(content: string) {
  const text = content.replace(/\r\n?/g, "\n").trim();
  const match = /^-----BEGIN ((?:OPENSSH|RSA|EC|DSA|ENCRYPTED) )?PRIVATE KEY-----\n([\s\S]+?)\n-----END \1PRIVATE KEY-----$/.exec(text);
  assert(match, "SSH 私钥格式不对：需要完整的私钥文本，从 -----BEGIN … PRIVATE KEY----- 到 -----END … PRIVATE KEY-----（不是 .pub 公钥）");
  const encrypted = "带口令的 SSH 私钥无法在无人值守时使用；请先用 ssh-keygen -p -f <私钥文件> 去掉口令再保存（密码本本身已加密存储）";
  assert(match[1] !== "ENCRYPTED " && !/^Proc-Type:\s*4,ENCRYPTED/m.test(match[2]), encrypted);
  if (match[1] === "OPENSSH ") {
    // openssh-key-v1\0, then the cipher name as a length-prefixed string: "none" for an unencrypted key.
    const body = Buffer.from(match[2].replace(/\s+/g, ""), "base64"), magic = "openssh-key-v1\0";
    assert(body.subarray(0, magic.length).toString("latin1") === magic && body.length > magic.length + 4, "SSH 私钥内容已损坏，请重新复制完整的私钥文件");
    const length = body.readUInt32BE(magic.length);
    assert(body.subarray(magic.length + 4, magic.length + 4 + length).toString("latin1") === "none", encrypted);
  }
  return text + "\n";
}
export const encrypt = (key: Buffer, aad: string, plain: Buffer | string) => {
  const nonce = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([
    nonce,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
};
export const decrypt = (key: Buffer, aad: string, blob: string) => {
  const b = Buffer.from(blob, "base64");
  assert(b.length > 28, "Invalid encrypted payload");
  const decipher = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(b.subarray(-16));
  return Buffer.concat([
    decipher.update(b.subarray(12, -16)),
    decipher.final(),
  ]);
};
/** One credential book per account, shared by its employees; an entry's employees list limits who may use it. */
export const vaultKind = (ownerId: string) => "vault:user:" + ownerId;
export class Vault {
  /** kind "vault" is only the key holder; account books use vaultKind(ownerId), employees use scoped(). */
  constructor(
    public store: Store,
    public kind = "vault",
    private keyLoad?: Promise<Buffer>,
    /** An employee's view: its owner's book, only entries that apply to it. */
    private view?: { owner: () => Promise<string>; employeeId: string },
  ) {}
  /** The encryption key: VEGA_VAULT_KEY, or one generated once and kept in settings. */
  key(): Promise<Buffer> {
    let key = this.keyLoad || keys.get(this.store);
    if (!key) {
      keys.set(this.store, (key = loadKey(this.store)));
      key.catch(() => {}); // reported to whoever uses the key
    }
    return (this.keyLoad = key);
  }
  /** The credential book of one account (the settings page). */
  book(ownerId: string) {
    return new Vault(this.store, vaultKind(ownerId), this.key());
  }
  /** The entries one employee may use: its owner's book, filtered to those that apply to it. */
  scoped(employeeId: string, owner: () => Promise<string>) {
    return new Vault(this.store, "vault", this.key(), { owner, employeeId });
  }
  private async bookKind() {
    return this.view ? vaultKind((await this.view.owner()) || this.view.employeeId) : this.kind;
  }
  private applies(entry: Obj) {
    return !this.view || !entry.employees?.length || entry.employees.includes(this.view.employeeId);
  }
  /** One raw entry (secret included, never leaves the server) if this view may use it. */
  private async stored(key: string) {
    const entry = await this.store.object<Obj>(await this.bookKind(), key);
    return entry && this.applies(entry) ? entry : undefined;
  }
  async sealObject(value: any, aad = "subscription") {
    return encrypt(await this.key(), aad, JSON.stringify(value));
  }
  async openObject(raw: string, aad = "subscription") {
    return JSON.parse(decrypt(await this.key(), aad, raw).toString());
  }
  async list() {
    return (await this.store.objects<any>(await this.bookKind()))
      .filter((entry) => this.applies(entry))
      .map(({ secret, ...e }) => ({ ...e, type: vaultType(e.type) }));
  }
  async save(a: Obj) {
    assert(
      typeof a.name === "string" && a.name.trim() && a.name.length <= 100,
      "Vault name required, max 100",
    );
    assert(
      typeof a.condition === "string" &&
        a.condition.trim() &&
        a.condition.length <= 500,
      "Vault usage condition required, max 500",
    );
    assert(
      !a.content ||
        (typeof a.content === "string" && a.content.length <= 16000),
      "Vault content too long",
    );
    assert(a.type === undefined || VAULT_TYPES[a.type], "Unknown vault entry type");
    const kind = await this.bookKind();
    const old = a.id ? await this.stored(String(a.id)) : undefined;
    if (a.id) assert(old, "Vault entry not found");
    assert(old || a.content, "New entry requires content");
    assert(old || (await this.list()).length < 200, "Vault capacity reached");
    // An employee's own saves stay in its owner's book and apply to that employee only.
    const declared = this.view ? [this.view.employeeId] : a.employees === undefined ? old?.employees : a.employees;
    assert(
      declared === undefined ||
        (Array.isArray(declared) &&
          declared.length <= 500 &&
          declared.every((value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 64)),
      "Invalid vault employees",
    );
    const type = a.type ?? vaultType(old?.type);
    let content: string | undefined = a.content || undefined;
    // An entry becoming an SSH key must hold one, even when its stored content is kept.
    if (type === "ssh_key") content = sshPrivateKey(content ?? decrypt(await this.key(), "vault", old!.secret).toString());
    const now = Date.now();
    const entry = {
      ...old,
      id: old?.id || id("v"),
      type,
      name: a.name,
      condition: a.condition,
      // No list at all means every employee of the owner may use it.
      employees: declared?.length ? declared : undefined,
      secret: content ? encrypt(await this.key(), "vault", content) : old!.secret,
      createdAt: old?.createdAt || now,
      updatedAt: now,
      ...(content || old?.secretUpdatedAt ? { secretUpdatedAt: content ? now : old!.secretUpdatedAt } : {}),
    };
    await this.store.save(kind, entry.id, entry);
    return { id: entry.id };
  }
  async get(key: string, purpose: string, task = "") {
    assert(
      typeof purpose === "string" && purpose.trim(),
      "Vault purpose required",
    );
    const kind = await this.bookKind(), e = await this.stored(key);
    assert(e, "Vault entry not found");
    const content = decrypt(await this.key(), "vault", e.secret).toString();
    e.usedAt = Date.now();
    e.usedFor = [...purpose].slice(0, 200).join("");
    await this.store.save(kind, key, e);
    return {
      id: e.id,
      type: vaultType(e.type),
      name: e.name,
      condition: e.condition,
      content,
      next: VAULT_USAGE,
    };
  }
  /** Read-only secret lookup solely for building an in-memory Redactor (never mutates usedAt/usedFor). */
  async redactionContents(keys: Iterable<string>): Promise<string[]> {
    const unique = [...new Set(keys)].filter(Boolean);
    if (!unique.length) return [];
    const cryptoKey = await this.key();
    const out: string[] = [];
    for (const key of unique) {
      const e = await this.stored(key);
      if (!e?.secret) continue;
      try {
        out.push(decrypt(cryptoKey, "vault", e.secret).toString());
      } catch {}
    }
    return out;
  }
  async remove(key: string) {
    assert(await this.stored(key), "Vault entry not found");
    await this.store.remove(await this.bookKind(), key);
  }
  /** Deleting an employee drops its scope; entries that pointed at nothing else go with it, never widening to all. */
  async dropEmployee(employeeId: string) {
    const kind = await this.bookKind();
    for (const entry of await this.store.objects<any>(kind)) {
      if (!entry.employees?.includes(employeeId)) continue;
      const employees = entry.employees.filter((value: string) => value !== employeeId);
      if (employees.length) await this.store.save(kind, entry.id, { ...entry, employees });
      else await this.store.remove(kind, entry.id);
    }
  }
}

/** Old per-employee books (vault:<employeeId>) fold into the owner's book, still visible to that employee only. */
export async function migrateVaultOwnership(store: Store) {
  if (await store.get("vault:owners", false)) return;
  await store.transaction(async () => {
    const kinds = (await store.all("SELECT DISTINCT kind FROM objects WHERE kind LIKE 'vault:%'"))
      .map((row: any) => String(row.kind))
      .filter((kind) => !kind.startsWith("vault:user:"));
    for (const kind of kinds) {
      const employeeId = kind.slice("vault:".length);
      // The built-in legacy employee is a settings row, not an objects row.
      const state = employeeId === "default" ? await store.get<any>("employee", undefined) : await store.object<any>("employee", employeeId);
      const owner = state?.ownerId || employeeId;
      for (const entry of await store.objects<any>(kind))
        await store.save(vaultKind(owner), entry.id, { ...entry, employees: [employeeId] });
      await store.removeKind(kind);
    }
    await store.put("vault:owners", true);
  });
}

/** One key load per store, shared by every Vault on it (the engine loads it at startup). */
const keys = new WeakMap<Store, Promise<Buffer>>();
async function loadKey(store: Store) {
  const env = process.env.VEGA_VAULT_KEY;
  const key = env
    ? Buffer.from(env, /^[a-f0-9]{64}$/i.test(env) ? "hex" : "base64")
    : await store.transaction(async () => {
        const saved = Buffer.from(await store.get("vault:key", ""), "base64");
        if (saved.length) return saved;
        const fresh = randomBytes(32);
        await store.put("vault:key", fresh.toString("base64"));
        return fresh;
      });
  assert(key.length === 32, "VEGA_VAULT_KEY must encode exactly 32 bytes");
  return key;
}
