import { lookup } from "node:dns/promises";
import { request as httpRequest, validateHeaderName, validateHeaderValue } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { check, type User } from "./auth";
import type { Store } from "./store";
import type { Vault } from "./vault";
import { httpURL, id, type Obj } from "./util";
import {
  MAX_TRIGGER_BODY_BYTES,
  SCRIPT_MAX_CHARS,
  TRIGGER_EVENT_TYPES,
  TriggerScriptRuntime,
  VALID_TRIGGER_SCRIPT_EVENT_FILTERS,
  redactScriptError,
  scriptHash,
  validateScriptSource,
  type TriggerArtifact,
  type TriggerArtifactFile,
  type TriggerArtifactPreview,
  type TriggerEventType,
  type TriggerHttpHandler,
  type TriggerHttpRequest,
  type TriggerHttpResponse,
  type TriggerScriptEvent,
  type TriggerScriptEventFilter,
  type TriggerScriptGenerateInput,
  type TriggerScriptGenerateResult,
  type TriggerScriptRunResult,
} from "./trigger-script";

const MAX_TRIGGERS = 20, MAX_PENDING = 100, MAX_IN_FLIGHT = 100, MAX_SCRIPT_META = 2000, MAX_ARTIFACT_TEXT_CHARS = 16_000;
const SCRIPT_HTTP_MAX_RESPONSE_BYTES = 64 * 1024;
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const kind = (userId: string) => "trigger:user:" + userId;
export const TRIGGER_CONDITIONS = TRIGGER_EVENT_TYPES;
export type TriggerCondition = TriggerEventType;
const TRIGGER_CONDITION_SET = new Set<string>(TRIGGER_CONDITIONS);
export type TriggerMode = "template" | "script";
type Secret = { url: string; headers: string; body: string; script?: string; siteOrigin?: string };
export type TriggerScope = { employees: string[]; groups?: string[] | null };
type Trigger = {
  id: string;
  name: string;
  enabled: boolean;
  condition: TriggerCondition | "script";
  action: "http" | "script";
  mode?: TriggerMode;
  scriptEvents?: TriggerScriptEventFilter[];
  scope?: TriggerScope;
  secret: string;
  updatedAt: number;
  lastAt?: number;
  lastResult?: string;
};
export type EmployeeMessage = {
  type?: TriggerEventType;
  employeeId: string;
  employeeName: string;
  message: string;
  groupName: string;
  groupId?: string;
  taskIds?: string[];
  tasks?: { id: string; title: string; status: string }[];
  delivery?: boolean;
  progress?: boolean;
  stepOutput?: boolean;
  hasImages?: boolean;
  hasFiles?: boolean;
  hasPreview?: boolean;
  outcome?: "" | "success" | "failed";
  artifact?: TriggerArtifact | null;
  at?: number;
};
export type TriggerEvent = EmployeeMessage;
export type TriggerScriptGenerator = (
  userId: string,
  input: TriggerScriptGenerateInput,
  runtime: TriggerScriptRuntime,
  dryRunHttp: TriggerHttpHandler,
) => Promise<TriggerScriptGenerateResult>;

// Only public destinations: validate every resolved address and pin the actual connection to one of them.
const blocked = new BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as [string, number][]) blocked.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as [string, number][]) blocked.addSubnet(address, bits, "ipv6");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
export function publicAddress(address: string) {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, "ipv4") : family === 6 && globalIPv6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}
function endpoint(value: unknown) {
  check(typeof value === "string" && value.trim().length > 0 && value.length <= 4096, 400, "请填写 4096 字符以内的 HTTP(S) 接口地址");
  let url: URL;
  try { url = httpURL(value.trim()); } catch { throw Error("接口地址必须是不能包含账号密码的 HTTP(S) 地址"); }
  check(!url.hash, 400, "接口地址不能包含片段标识");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  check(!isIP(host) || publicAddress(host), 400, "接口地址不能指向本机、内网或保留地址");
  return url;
}
function validateHeaderMap(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length <= 30, 400, "请求头必须是最多 30 项的 JSON 对象");
  const headers: Record<string, string> = {};
  for (const [name, content] of Object.entries(value as Obj)) {
    check(typeof content === "string" && content.length <= 8192 && !/^(host|content-length|transfer-encoding|connection|proxy-authorization)$/i.test(name), 400, "请求头名称或内容无效");
    try { validateHeaderName(name); validateHeaderValue(name, content); } catch { throw Error("请求头名称或内容无效"); }
    headers[name] = content;
  }
  return headers;
}
function headersOf(raw: string) {
  let value: unknown;
  try { value = JSON.parse(raw || "{}"); } catch { throw Error("请求头必须是 JSON 对象"); }
  return validateHeaderMap(value);
}
function taskLinksOf(event: Pick<EmployeeMessage, "employeeId" | "taskIds">, siteOrigin = "") {
  return siteOrigin ? [...new Set(event.taskIds || [])].map((taskId) => `${siteOrigin}/employees/${encodeURIComponent(event.employeeId)}/tasks/${encodeURIComponent(taskId)}`).join("\n") : "";
}
function resolveArtifactUrl(raw: string | undefined, siteOrigin = "") {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  return siteOrigin && value.startsWith("/") ? siteOrigin + value : value;
}
function normalizeArtifact(artifact: TriggerArtifact | null | undefined, siteOrigin = ""): TriggerArtifact | null {
  if (!artifact || typeof artifact !== "object") return null;
  const kindVal = artifact.kind === "step_output" || artifact.kind === "delivery" || artifact.kind === "attachment"
    ? artifact.kind
    : "attachment";
  const files: TriggerArtifactFile[] = Array.isArray(artifact.files)
    ? artifact.files.slice(0, 32).filter((f) => f && typeof f === "object").map((f) => ({
        name: String(f.name || "").slice(0, 256),
        mime: String(f.mime || "application/octet-stream").slice(0, 128),
        size: Number.isFinite(Number(f.size)) ? Math.max(0, Number(f.size)) : 0,
        url: resolveArtifactUrl(f.url, siteOrigin),
      }))
    : [];
  const rawPreview = artifact.preview;
  const preview: TriggerArtifactPreview | undefined = rawPreview && typeof rawPreview === "object"
    ? {
        id: String(rawPreview.id || "").slice(0, 128),
        title: String(rawPreview.title || "").slice(0, 256),
        entry: String(rawPreview.entry || "index.html").slice(0, 256),
        url: resolveArtifactUrl(rawPreview.url, siteOrigin),
        fileCount: Number.isFinite(Number(rawPreview.fileCount)) ? Math.max(0, Number(rawPreview.fileCount)) : 0,
        totalBytes: Number.isFinite(Number(rawPreview.totalBytes)) ? Math.max(0, Number(rawPreview.totalBytes)) : 0,
      }
    : undefined;
  const rawText = String(artifact.text || "");
  const text = rawText.length > MAX_ARTIFACT_TEXT_CHARS ? rawText.slice(0, MAX_ARTIFACT_TEXT_CHARS) : rawText;
  return {
    kind: kindVal,
    ...(typeof artifact.step === "number" && Number.isFinite(artifact.step) && artifact.step > 0 ? { step: Math.trunc(artifact.step) } : {}),
    label: String(artifact.label || "").slice(0, 256),
    text,
    files,
    ...(preview ? { preview } : {}),
  };
}
function artifactLinksOf(artifact: TriggerArtifact | null) {
  if (!artifact) return "";
  const urls: string[] = [];
  if (artifact.preview?.url) urls.push(artifact.preview.url);
  for (const file of artifact.files) {
    if (file.url && !urls.includes(file.url)) urls.push(file.url);
  }
  return urls.join("\n");
}
function subscribedEventsOf(record: Pick<Trigger, "mode" | "condition" | "scriptEvents">): TriggerScriptEventFilter[] {
  if ((record.mode || "template") === "script") {
    const valid = Array.isArray(record.scriptEvents)
      ? record.scriptEvents.filter((item): item is TriggerScriptEventFilter => typeof item === "string" && VALID_TRIGGER_SCRIPT_EVENT_FILTERS.has(item))
      : [];
    return valid.length ? [...new Set(valid)] : ["employee_message"];
  }
  const cond = typeof record.condition === "string" && TRIGGER_CONDITION_SET.has(record.condition)
    ? (record.condition as TriggerCondition)
    : "employee_message";
  return [cond];
}
function matchesEventType(record: Pick<Trigger, "mode" | "condition" | "scriptEvents">, eventType: TriggerEventType): boolean {
  const events = subscribedEventsOf(record);
  return events.includes("*") || events.includes(eventType);
}
function collectUserEnabledEvents(records: Trigger[]): Set<TriggerScriptEventFilter> {
  const next = new Set<TriggerScriptEventFilter>();
  for (const item of records) {
    if (!item?.enabled) continue;
    for (const ev of subscribedEventsOf(item)) next.add(ev);
  }
  return next;
}
function bodyOf(template: string, event: EmployeeMessage, siteOrigin = "") {
  const eventType: TriggerEventType = event.type || "employee_message";
  const taskLinks = taskLinksOf(event, siteOrigin);
  const artifact = normalizeArtifact(event.artifact, siteOrigin);
  const outcome = event.outcome === "success" || event.outcome === "failed" ? event.outcome : "";
  const values: Record<string, string> = {
    message: event.message,
    employeeName: event.employeeName,
    employeeId: event.employeeId,
    groupName: event.groupName,
    taskLinks,
    eventType,
    taskTitle: String(event.tasks?.[0]?.title || ""),
    taskOutcome: outcome,
    taskOutcomeLabel: outcome === "success" ? "成功" : outcome === "failed" ? "失败" : "",
    artifactLabel: artifact?.label || "",
    artifactKind: artifact?.kind || "",
    artifactLinks: artifactLinksOf(artifact),
  };
  const text = template.replace(
    /\{\{(message|employeeName|employeeId|groupName|taskLinks|eventType|taskTitle|taskOutcome|taskOutcomeLabel|artifactLabel|artifactKind|artifactLinks)\}\}/g,
    (_, name: string) => JSON.stringify(values[name]).slice(1, -1),
  );
  try { JSON.parse(text); } catch { throw Error("请求体必须是有效 JSON，变量须放在 JSON 字符串内"); }
  check(Buffer.byteLength(text) <= MAX_TRIGGER_BODY_BYTES, 400, "请求体超过 256 KiB");
  return text;
}
function buildScriptEvent(event: EmployeeMessage, siteOrigin = ""): TriggerScriptEvent {
  const type: TriggerEventType = event.type || "employee_message";
  const tasks = (event.tasks || []).map((t) => ({ id: String(t.id || ""), title: String(t.title || ""), status: String(t.status || "") }));
  const taskIds = [...new Set([...(event.taskIds || []), ...tasks.map((t) => t.id).filter(Boolean)])];
  const groupId = event.groupId || "";
  const artifact = normalizeArtifact(event.artifact, siteOrigin);
  const outcome = event.outcome === "success" || event.outcome === "failed" ? event.outcome : "";
  return {
    type,
    message: event.message || "",
    employeeId: event.employeeId || "",
    employeeName: event.employeeName || "",
    groupId,
    groupName: event.groupName || "",
    isGroup: Boolean(groupId),
    taskIds,
    taskLinks: taskLinksOf({ employeeId: event.employeeId || "", taskIds }, siteOrigin),
    tasks,
    delivery: Boolean(event.delivery),
    progress: Boolean(event.progress),
    stepOutput: Boolean(event.stepOutput),
    hasImages: Boolean(event.hasImages),
    hasFiles: Boolean(event.hasFiles || artifact?.files.length),
    hasPreview: Boolean(event.hasPreview || artifact?.preview),
    outcome,
    taskId: tasks[0]?.id || taskIds[0] || "",
    taskTitle: tasks[0]?.title || "",
    taskStatus: tasks[0]?.status || "",
    artifact,
    at: typeof event.at === "number" ? event.at : Date.now(),
  };
}
function formatScriptError(message: string) {
  const clean = redactScriptError(message);
  if (/^(脚本|请求体|接口)/.test(clean)) return clean;
  return "脚本执行失败：" + clean;
}

function validateScriptHttpRequest(req: TriggerHttpRequest) {
  const method = String(req.method || (req.body !== undefined ? "POST" : "GET")).trim().toUpperCase();
  check(ALLOWED_HTTP_METHODS.has(method), 400, "不支持的 HTTP 方法：" + method.slice(0, 16));
  const url = endpoint(req.url);
  const headers = validateHeaderMap(req.headers || {});
  let body: string | undefined;
  if (req.body !== undefined && req.body !== "") {
    check(method !== "GET" && method !== "HEAD", 400, "GET/HEAD 请求不能包含请求体");
    check(typeof req.body === "string", 400, "请求体必须是字符串或可序列化对象");
    check(Buffer.byteLength(req.body, "utf8") <= MAX_TRIGGER_BODY_BYTES, 400, "请求体超过 256 KiB");
    body = req.body;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }
  const rawTimeout = typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) ? Math.round(req.timeoutMs) : 10_000;
  const timeoutMs = Math.max(500, Math.min(15_000, rawTimeout));
  return { url, method, headers, body, timeoutMs };
}

export const dryRunTriggerHttp: TriggerHttpHandler = async (req) => {
  validateScriptHttpRequest(req);
  return {
    ok: true,
    status: 200,
    headers: { "content-type": "application/json" },
    text: '{"ok":true,"errcode":0,"dryRun":true}',
  };
};

/** General SSRF-safe HTTP request for async trigger scripts: public IP only, DNS pinned, no redirects, 64 KiB response cap. */
export async function sendTriggerHttp(req: TriggerHttpRequest, parentSignal?: AbortSignal): Promise<TriggerHttpResponse> {
  const { url, method, headers, body, timeoutMs } = validateScriptHttpRequest(req);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(Error("接口请求超时")), { once: true })),
  ]);
  check(addresses.length && addresses.every((entry) => publicAddress(entry.address)), 400, "接口解析到本机、内网或保留地址，已阻止调用");
  const chosen = addresses[0];
  return await new Promise<TriggerHttpResponse>((resolve, reject) => {
    const out = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method, signal, agent: false, headers,
      lookup: ((_host: string, options: any, callback: any) => options.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family)) as any,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > SCRIPT_HTTP_MAX_RESPONSE_BYTES) response.destroy(Error("接口响应超过 64 KiB"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        const status = response.statusCode || 0;
        const respHeaders: Record<string, string> = {};
        let count = 0;
        for (const [k, v] of Object.entries(response.headers || {})) {
          if (count >= 50 || v === undefined) continue;
          respHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
          count++;
        }
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: respHeaders,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    out.on("error", (err: any) => {
      const msg = String(err?.message || "");
      reject(Error(err?.name === "AbortError" || /timeout|abort/i.test(msg) ? "接口请求超时" : (msg.includes("接口响应超过") ? msg : "接口调用失败，请检查地址、网络和请求配置")));
    });
    if (body !== undefined) out.end(body);
    else out.end();
  });
}

/** One POST, no redirects or automatic retry. Never return the URL or response body in an error. */
export async function postTrigger(raw: string, headers: Record<string, string>, body: string) {
  const url = endpoint(raw), host = url.hostname.replace(/^\[|\]$/g, ""), signal = AbortSignal.timeout(10000);
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(Error("接口请求超时")), { once: true })),
  ]);
  check(addresses.length && addresses.every((entry) => publicAddress(entry.address)), 400, "接口解析到本机、内网或保留地址，已阻止调用");
  const chosen = addresses[0];
  return await new Promise<void>((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "POST", signal, agent: false,
      headers: { "Content-Type": "application/json", ...headers },
      lookup: ((_host: string, options: any, callback: any) => options.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family)) as any,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) response.destroy(Error("接口响应超过 4 KiB"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) return reject(Error("接口返回 HTTP " + response.statusCode));
        if (url.hostname === "qyapi.weixin.qq.com" && url.pathname === "/cgi-bin/webhook/send") {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString());
            if (result.errcode !== 0) return reject(Error("企业微信机器人返回错误码 " + String(result.errcode).slice(0, 30)));
          } catch { return reject(Error("企业微信机器人响应无效")); }
        }
        resolve();
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

export class Triggers {
  pending = new Set<Promise<void>>();
  dropped = new Map<string, number>();
  scripts = new TriggerScriptRuntime();
  private scriptMeta = new Map<string, { ciphertext: string; scriptHash: string; siteOrigin: string }>();
  private userEnabledEvents?: Map<string, Set<TriggerScriptEventFilter>>;
  private enabledUsersLoading?: Promise<Map<string, Set<TriggerScriptEventFilter>>>;
  private enabledUsersEpoch = 0;
  private inFlight = 0;
  post = postTrigger;
  request: TriggerHttpHandler = sendTriggerHttp;
  constructor(
    private store: Store,
    private vault: Vault,
    private canScope: (userId: string, scope: TriggerScope) => Promise<boolean>,
    private scriptGenerator?: TriggerScriptGenerator,
  ) {}
  private aad(userId: string, key: string) { return "trigger:" + userId + ":" + key; }
  private scriptKey(userId: string, key: string) { return userId + ":" + key; }
  private applyUserEnabled(userId: string, events: Set<TriggerScriptEventFilter>) {
    this.enabledUsersEpoch++;
    if (!this.userEnabledEvents) return;
    if (events.size) this.userEnabledEvents.set(userId, events);
    else this.userEnabledEvents.delete(userId);
  }
  private scheduleUserEnabled(userId: string, events: Set<TriggerScriptEventFilter>) {
    if (this.store.db.inTransaction) {
      this.store.afterCommit(() => this.applyUserEnabled(userId, events));
    } else {
      this.applyUserEnabled(userId, events);
    }
  }
  private async ensureEnabledUsers(): Promise<Map<string, Set<TriggerScriptEventFilter>>> {
    if (this.userEnabledEvents) return this.userEnabledEvents;
    if (!this.enabledUsersLoading) {
      const startEpoch = this.enabledUsersEpoch;
      this.enabledUsersLoading = (async () => {
        const rows = (await this.store.all("SELECT kind,data FROM objects WHERE kind LIKE ?", "trigger:user:%")) as { kind: string; data: string }[];
        const next = new Map<string, Set<TriggerScriptEventFilter>>();
        for (const row of rows) {
          if (!row.kind.startsWith("trigger:user:")) continue;
          try {
            const parsed = JSON.parse(row.data) as Trigger;
            if (!parsed?.enabled) continue;
            const userId = row.kind.slice("trigger:user:".length);
            let set = next.get(userId);
            if (!set) {
              set = new Set<TriggerScriptEventFilter>();
              next.set(userId, set);
            }
            for (const ev of subscribedEventsOf(parsed)) set.add(ev);
          } catch {}
        }
        if (this.enabledUsersEpoch === startEpoch) {
          this.userEnabledEvents = next;
          return next;
        }
        return next;
      })().finally(() => {
        this.enabledUsersLoading = undefined;
      });
    }
    const loaded = await this.enabledUsersLoading;
    if (!this.userEnabledEvents) return this.ensureEnabledUsers();
    return loaded;
  }
  /** Fast O(1) RAM check when hydrated; returns `undefined` prior to cold-start hydration. */
  hasEnabledTriggers(userId: string): boolean | undefined {
    return this.userEnabledEvents?.has(userId);
  }
  /** Cold-start-safe check of whether `userId` has at least one enabled trigger (0 DB reads once hydrated). */
  async hasEnabledTriggersFor(userId: string): Promise<boolean> {
    if (!userId) return false;
    return (await this.ensureEnabledUsers()).has(userId);
  }
  private rememberScript(userId: string, key: string, meta: { ciphertext: string; scriptHash: string; siteOrigin: string }) {
    const cacheKey = this.scriptKey(userId, key);
    this.scriptMeta.delete(cacheKey);
    if (this.scriptMeta.size >= MAX_SCRIPT_META) {
      const oldest = this.scriptMeta.keys().next().value;
      if (oldest !== undefined) this.scriptMeta.delete(oldest);
    }
    this.scriptMeta.set(cacheKey, meta);
  }
  private forgetScript(userId: string, key: string) {
    const cacheKey = this.scriptKey(userId, key);
    this.scriptMeta.delete(cacheKey);
    this.scripts.evict(cacheKey);
  }
  private async owned(userId: string, key: string) {
    const record = await this.store.object<Trigger>(kind(userId), key);
    check(record, 404, "触发器不存在");
    return record;
  }
  private async view(userId: string, record: Trigger) {
    const secret: Secret = await this.vault.openObject(record.secret, this.aad(userId, record.id));
    const { secret: _secret, ...visible } = record;
    const mode = record.mode || "template";
    return {
      ...visible,
      mode,
      ...(mode === "script" ? { scriptEvents: subscribedEventsOf(record) } : {}),
      url: secret.url,
      body: secret.body,
      script: secret.script || "",
      hasUrl: !!secret.url,
      hasHeaders: secret.headers !== "{}",
    };
  }
  /** For conversational settings, never open the encrypted destination, script or headers. */
  async controls(userId: string) {
    return (await this.store.objects<Trigger>(kind(userId))).map(({ id, name, enabled, updatedAt }) => ({ id, name, enabled, updatedAt }));
  }
  async list(userId: string) {
    return await Promise.all((await this.store.objects<Trigger>(kind(userId))).map((record) => this.view(userId, record)));
  }
  async save(userId: string, input: Obj, siteOrigin = "") {
    return await this.store.transaction(async () => {
      const old = input.id ? await this.owned(userId, String(input.id)) : undefined;
      check(old || (await this.store.objects(kind(userId))).length < MAX_TRIGGERS, 400, "最多创建 20 个触发器");
      check(typeof input.name === "string" && input.name.trim() && input.name.length <= 80 && !/[\x00-\x1f]/.test(input.name), 400, "名称需要 1–80 字，不能换行");
      const mode: TriggerMode = input.mode === undefined ? (old?.mode || "template") : (input.mode as TriggerMode);
      check(mode === "template" || mode === "script", 400, "触发方式无效");
      check(typeof input.enabled === "boolean", 400, "请选择启用或停用");
      let condition: TriggerCondition | "script";
      if (mode === "template") {
        check(typeof input.condition === "string" && TRIGGER_CONDITION_SET.has(input.condition) && input.action === "http", 400, "触发条件或动作无效");
        condition = input.condition as TriggerCondition;
      } else {
        check(
          (input.condition === undefined || input.condition === "script" || (typeof input.condition === "string" && TRIGGER_CONDITION_SET.has(input.condition))) &&
          (input.action === undefined || input.action === "http" || input.action === "script"),
          400,
          "触发条件或动作无效",
        );
        condition = "script";
      }
      let scope: TriggerScope | undefined;
      if (input.scope === undefined) {
        scope = old?.scope;
      } else if (input.scope != null) {
        check(typeof input.scope === "object" && !Array.isArray(input.scope), 400, "触发范围无效");
        const selected = input.scope as Obj;
        const validIds = (values: unknown, max: number) => Array.isArray(values) && values.length <= max && values.every((value) => typeof value === "string" && value.length > 0 && value.length <= 128);
        const rawEmployees = selected.employees == null ? [] : selected.employees;
        const rawGroups = selected.groups == null || selected.groups === "" ? [] : selected.groups;
        check(validIds(rawEmployees, 50) && validIds(rawGroups, 100), 400, "触发范围无效");
        const employees = [...new Set(rawEmployees as string[])];
        const groups = [...new Set(rawGroups as string[])];
        scope = { employees, ...(groups.length ? { groups } : {}) };
        check(employees.length || groups.length, 400, groups.length ? "请至少选择一位热心市民或一个群聊" : "请至少选择一位热心市民");
        check(await this.canScope(userId, scope), 400, groups.length ? "只能选择你名下的热心市民或已加入的群聊" : "只能选择你名下的热心市民");
      }
      const previous: Secret | undefined = old && await this.vault.openObject(old.secret, this.aad(userId, old.id));
      let url = "";
      let headers = "{}";
      let body = "";
      let script = "";
      if (mode === "template") {
        check(input.url === undefined || typeof input.url === "string", 400, "接口地址无效");
        check(input.headers === undefined || (typeof input.headers === "string" && input.headers.length <= 16000), 400, "请求头过长");
        const rawBody = input.body === undefined ? previous?.body : input.body;
        check(typeof rawBody === "string" && rawBody.length <= 16000, 400, "请求体需要 JSON，最多 16000 字符");
        url = input.url?.trim() || previous?.url || "";
        headers = input.headers?.trim() || previous?.headers || "{}";
        body = rawBody;
        if (input.script !== undefined) {
          check(typeof input.script === "string" && input.script.length <= SCRIPT_MAX_CHARS, 400, "JS 脚本不能超过 16000 字符");
          script = input.script;
        } else {
          script = previous?.script || "";
        }
        endpoint(url);
        headersOf(headers);
        bodyOf(body, {
          type: condition as TriggerCondition,
          message: '消息"\n\\',
          employeeName: "热心市民",
          employeeId: "id",
          groupName: "群聊",
          tasks: [{ id: "t1", title: "示例任务", status: "done" }],
          outcome: condition === "task_conclusion" ? "success" : "",
          artifact: condition === "artifact_created"
            ? { kind: "step_output", step: 1, label: "示例产物", text: "正文", files: [] }
            : null,
        });
      } else {
        script = validateScriptSource(input.script === undefined ? previous?.script : input.script);
        url = previous?.url || "";
        headers = previous?.headers || "{}";
        body = previous?.body || "";
      }
      const secret: Secret = {
        url,
        headers,
        body,
        ...(script ? { script } : {}),
        siteOrigin: siteOrigin ? httpURL(siteOrigin, true).origin : previous?.siteOrigin || "",
      };
      const key = old?.id || id("tr");
      let compiledHash = "";
      let scriptEvents: TriggerScriptEventFilter[] | undefined;
      if (mode === "script") {
        compiledHash = scriptHash(script);
        const compiled = await this.scripts.compile(this.scriptKey(userId, key), compiledHash, script);
        scriptEvents = compiled.events;
      }
      const record: Trigger = {
        ...old,
        id: key,
        name: input.name.trim(),
        enabled: input.enabled,
        condition,
        action: mode === "script" ? "script" : "http",
        mode,
        ...(mode === "script" ? { scriptEvents } : { scriptEvents: undefined }),
        scope,
        secret: await this.vault.sealObject(secret, this.aad(userId, key)),
        updatedAt: Date.now(),
      };
      if (mode !== "script") delete record.scriptEvents;
      await this.store.save(kind(userId), key, record);
      this.scheduleUserEnabled(userId, collectUserEnabledEvents(await this.store.objects<Trigger>(kind(userId))));
      if (mode === "script" && record.enabled) {
        this.rememberScript(userId, key, { ciphertext: record.secret, scriptHash: compiledHash, siteOrigin: secret.siteOrigin || "" });
      } else {
        this.forgetScript(userId, key);
      }
      return await this.view(userId, record);
    });
  }
  async setEnabled(userId: string, key: string, enabled: unknown) {
    check(typeof enabled === "boolean", 400, "请选择启用或停用");
    await this.store.transaction(async () => {
      const record = await this.owned(userId, key);
      await this.store.save(kind(userId), key, { ...record, enabled, updatedAt: Date.now() });
      this.scheduleUserEnabled(userId, collectUserEnabledEvents(await this.store.objects<Trigger>(kind(userId))));
    });
    if (!enabled) this.forgetScript(userId, key);
  }
  async remove(userId: string, key: string) {
    await this.store.transaction(async () => {
      await this.owned(userId, key);
      await this.store.remove(kind(userId), key);
      this.scheduleUserEnabled(userId, collectUserEnabledEvents(await this.store.objects<Trigger>(kind(userId))));
    });
    this.forgetScript(userId, key);
  }
  async testScript(input: Obj, siteOrigin = ""): Promise<TriggerScriptRunResult> {
    const script = validateScriptSource(input.script);
    const raw = input.event && typeof input.event === "object" && !Array.isArray(input.event) ? (input.event as Obj) : {};
    const type: TriggerEventType = typeof raw.type === "string" && TRIGGER_CONDITION_SET.has(raw.type)
      ? (raw.type as TriggerEventType)
      : "employee_message";
    const groupName = typeof raw.groupName === "string" ? raw.groupName.slice(0, 120) : "";
    const groupId = typeof raw.groupId === "string" ? raw.groupId.slice(0, 128) : (raw.isGroup ? "grp_test" : "");
    const rawOutcome = raw.outcome === "success" || raw.outcome === "failed" ? raw.outcome : (type === "task_conclusion" ? "success" : "");
    const defaultTaskStatus = type === "task_conclusion"
      ? (rawOutcome === "failed" ? "failed" : "done")
      : type === "artifact_created"
        ? (raw.artifact?.kind === "delivery" ? "done" : "running")
        : "done";
    const tasks = Array.isArray(raw.tasks)
      ? raw.tasks.slice(0, 20).filter((t) => t && typeof t === "object").map((t: any) => ({ id: String(t.id || ""), title: String(t.title || ""), status: String(t.status || "") }))
      : (type === "task_conclusion" || type === "artifact_created"
          ? [{ id: "task_demo", title: typeof raw.taskTitle === "string" && raw.taskTitle.trim() ? raw.taskTitle.trim().slice(0, 80) : "示例任务", status: defaultTaskStatus }]
          : []);
    const taskIds = Array.isArray(raw.taskIds)
      ? raw.taskIds.slice(0, 20).filter((v): v is string => typeof v === "string")
      : tasks.map((t) => t.id).filter(Boolean);
    const origin = siteOrigin ? httpURL(siteOrigin, true).origin : "";
    let artifact: TriggerArtifact | null = null;
    if (raw.artifact && typeof raw.artifact === "object" && !Array.isArray(raw.artifact)) {
      artifact = normalizeArtifact(raw.artifact as TriggerArtifact, origin);
    } else if (type === "artifact_created") {
      artifact = normalizeArtifact({
        kind: "step_output",
        step: 1,
        label: "示例步骤产物",
        text: typeof raw.message === "string" && raw.message.trim() ? raw.message : "# 示例产物\n\n已生成阶段性报告。",
        files: [{ name: "report.pdf", mime: "application/pdf", size: 2048, url: "/api/files/demo/report.pdf" }],
      }, origin);
    }
    const sample: EmployeeMessage = {
      type,
      employeeId: typeof raw.employeeId === "string" && raw.employeeId ? raw.employeeId.slice(0, 128) : "emp_test",
      employeeName: typeof raw.employeeName === "string" && raw.employeeName ? raw.employeeName.slice(0, 80) : "热心市民小周",
      message: typeof raw.message === "string" ? raw.message.slice(0, 16000) : "",
      groupName: groupId && !groupName ? "示例群聊" : groupName,
      groupId: groupId || undefined,
      taskIds,
      tasks,
      delivery: raw.delivery !== undefined ? Boolean(raw.delivery) : (type === "task_conclusion" || artifact?.kind === "delivery"),
      progress: raw.progress !== undefined ? Boolean(raw.progress) : (artifact?.kind === "step_output"),
      stepOutput: raw.stepOutput !== undefined ? Boolean(raw.stepOutput) : (artifact?.kind === "step_output"),
      hasImages: Boolean(raw.hasImages),
      hasFiles: Boolean(raw.hasFiles || artifact?.files.length),
      hasPreview: Boolean(raw.hasPreview || artifact?.preview),
      outcome: rawOutcome,
      artifact,
      at: typeof raw.at === "number" ? raw.at : Date.now(),
    };
    return await this.scripts.test(script, buildScriptEvent(sample, origin), dryRunTriggerHttp);
  }
  async generateScript(userId: string, input: Obj): Promise<TriggerScriptGenerateResult> {
    check(this.scriptGenerator, 503, "当前服务未启用脚本一键编写");
    return await this.scriptGenerator(userId, {
      prompt: typeof input.prompt === "string" ? input.prompt : "",
      currentScript: typeof input.currentScript === "string" ? input.currentScript : undefined,
      name: typeof input.name === "string" ? input.name : undefined,
    }, this.scripts, dryRunTriggerHttp);
  }
  /** 删除热心市民时从用户触发器范围里剔除它；若该触发器不再包含任何对象则停用（绝不退化为全员范围）。 */
  async dropEmployee(userId: string, employeeId: string) {
    if (!userId || !employeeId) return;
    let changed = false;
    const records = await this.store.objects<Trigger>(kind(userId));
    const updatedRecords: Trigger[] = [];
    for (const record of records) {
      if (!record.scope?.employees?.includes(employeeId)) {
        updatedRecords.push(record);
        continue;
      }
      changed = true;
      const employees = record.scope.employees.filter((id) => id !== employeeId);
      const groups = Array.isArray(record.scope.groups) ? record.scope.groups.filter((id) => typeof id === "string" && id.length > 0) : [];
      const enabled = employees.length > 0 || groups.length > 0 ? record.enabled : false;
      const nextScope: TriggerScope = record.scope.groups !== undefined ? { employees, groups: record.scope.groups } : { employees };
      const nextRecord: Trigger = {
        ...record,
        enabled,
        scope: nextScope,
        updatedAt: Date.now(),
      };
      updatedRecords.push(nextRecord);
      await this.store.save(kind(userId), record.id, nextRecord);
      if (!enabled) this.forgetScript(userId, record.id);
    }
    if (changed) this.scheduleUserEnabled(userId, collectUserEnabledEvents(updatedRecords));
  }
  async close() {
    this.scriptMeta.clear();
    this.userEnabledEvents = undefined;
    this.enabledUsersLoading = undefined;
    this.enabledUsersEpoch++;
    await this.scripts.close();
  }
  /** Best effort after commit; never delay a chat or block earlier/later triggers. */
  fire(userId: string, event: EmployeeMessage) {
    const eventType: TriggerEventType = event.type || "employee_message";
    if (this.userEnabledEvents !== undefined) {
      const subscribed = this.userEnabledEvents.get(userId);
      if (!subscribed || (!subscribed.has(eventType) && !subscribed.has("*"))) return;
    }
    if (this.pending.size >= MAX_PENDING) {
      this.dropped.set(userId, Date.now());
      if (this.dropped.size > 1000) this.dropped.delete(this.dropped.keys().next().value!);
      return;
    }
    const job = this.deliver(userId, event).catch(() => {});
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
  }
  private async recordResult(userId: string, entry: Trigger, result: string) {
    await this.store.transaction(async () => {
      const current = await this.store.object<Trigger>(kind(userId), entry.id);
      if (current && current.updatedAt === entry.updatedAt && current.secret === entry.secret && current.enabled === entry.enabled) {
        await this.store.save(kind(userId), entry.id, { ...current, lastAt: Date.now(), lastResult: result });
      }
    });
  }
  private createLiveHttpHandler(): TriggerHttpHandler {
    return async (req, signal) => {
      if (this.inFlight >= MAX_IN_FLIGHT) throw Error("接口调用过多，本次跳过");
      this.inFlight++;
      try {
        return await this.request(req, signal);
      } finally {
        this.inFlight--;
      }
    };
  }
  private async deliver(userId: string, event: EmployeeMessage) {
    const eventType: TriggerEventType = event.type || "employee_message";
    const enabledUsers = await this.ensureEnabledUsers();
    const subscribed = enabledUsers.get(userId);
    if (!subscribed || (!subscribed.has(eventType) && !subscribed.has("*"))) return;
    const account = await this.store.one("SELECT disabled,role FROM web_users WHERE id=?", userId);
    if (!account || account.disabled || account.role === "viewer") return;
    const entries = (await this.store.objects<Trigger>(kind(userId))).filter(
      (item) =>
        item.enabled &&
        matchesEventType(item, eventType) &&
        (!item.scope || (item.scope.employees || []).includes(event.employeeId) || (!!event.groupId && (item.scope.groups || []).includes(event.groupId))),
    );
    // One failed subscription must not drop still-running siblings from pending during shutdown.
    await Promise.allSettled(entries.map(async (entry) => {
      if ((entry.mode || "template") === "script") {
        const cacheKey = this.scriptKey(userId, entry.id);
        const cached = this.scriptMeta.get(cacheKey);
        const httpHandler = this.createLiveHttpHandler();
        let outcome: TriggerScriptRunResult | { cacheMiss: true };
        if (cached && cached.ciphertext === entry.secret) {
          outcome = await this.scripts.run(cacheKey, cached.scriptHash, buildScriptEvent(event, cached.siteOrigin), httpHandler);
          if ("cacheMiss" in outcome) {
            const opened: Secret = await this.vault.openObject(entry.secret, this.aad(userId, entry.id));
            const script = opened.script || "";
            const hash = scriptHash(script);
            outcome = await this.scripts.run(cacheKey, hash, buildScriptEvent(event, opened.siteOrigin || ""), httpHandler, script);
            this.rememberScript(userId, entry.id, { ciphertext: entry.secret, scriptHash: hash, siteOrigin: opened.siteOrigin || "" });
          }
        } else {
          const opened: Secret = await this.vault.openObject(entry.secret, this.aad(userId, entry.id));
          const script = opened.script || "";
          const hash = scriptHash(script);
          outcome = await this.scripts.run(cacheKey, hash, buildScriptEvent(event, opened.siteOrigin || ""), httpHandler, script);
          this.rememberScript(userId, entry.id, { ciphertext: entry.secret, scriptHash: hash, siteOrigin: opened.siteOrigin || "" });
        }
        if ("cacheMiss" in outcome) {
          await this.recordResult(userId, entry, "脚本执行失败：脚本引擎缓存未就绪");
          return;
        }
        if (!outcome.ok) {
          await this.recordResult(userId, entry, formatScriptError(outcome.error || "脚本执行出错"));
          return;
        }
        if (outcome.httpCount === 0) return;
        const failedReq = outcome.requests.find((r) => r.error || r.ok === false);
        const statusText = !failedReq
          ? (outcome.httpCount === 1 ? "成功" : `成功（发送 ${outcome.httpCount} 次请求）`)
          : (failedReq.status ? `已完成（发送 ${outcome.httpCount} 次请求，含 HTTP ${failedReq.status}）` : `已完成（发送 ${outcome.httpCount} 次请求，部分失败）`);
        await this.recordResult(userId, entry, statusText);
        return;
      }

      let result = "成功";
      if (this.inFlight >= MAX_IN_FLIGHT) result = "接口调用过多，本次跳过";
      else {
        this.inFlight++;
        try {
          const opened: Secret = await this.vault.openObject(entry.secret, this.aad(userId, entry.id));
          await this.post(opened.url, headersOf(opened.headers), bodyOf(opened.body, event, opened.siteOrigin));
        } catch (error: any) {
          // DNS/network exceptions can contain the secret URL: persist only vetted error categories.
          const message = String(error?.message || "");
          result = /^(接口返回 HTTP \d+|企业微信机器人返回错误码 \d+|企业微信机器人响应无效|接口响应超过 4 KiB|接口请求超时|接口解析到本机、内网或保留地址，已阻止调用|请求体超过 256 KiB)$/.test(message) ? message : "接口调用失败，请检查地址、网络和请求配置";
        } finally { this.inFlight--; }
      }
      await this.recordResult(userId, entry, result);
    }));
  }
}

export async function triggersApi(triggers: Triggers, user: User, method: string, path: string[], input: Obj, siteOrigin = "") {
  check(user.role !== "viewer", 403, "只读账号不能配置触发器");
  if (!path.length && method === "GET") return { triggers: await triggers.list(user.id), droppedAt: triggers.dropped.get(user.id) || null };
  if (!path.length && method === "POST") return { trigger: await triggers.save(user.id, input, siteOrigin) };
  if (path.length === 1 && path[0] === "generate-script" && method === "POST") return await triggers.generateScript(user.id, input);
  if (path.length === 1 && path[0] === "test-script" && method === "POST") return await triggers.testScript(input, siteOrigin);
  if (path.length === 2 && path[1] === "update" && method === "POST") { await triggers.setEnabled(user.id, path[0], input.enabled); return { ok: true }; }
  if (path.length === 2 && path[1] === "delete" && method === "POST") { await triggers.remove(user.id, path[0]); return { ok: true }; }
  check(false, 404, "触发器接口不存在");
}
