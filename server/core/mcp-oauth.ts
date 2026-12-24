import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  auth,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { assert, expand, object, type Obj } from "./util";
import type { Store } from "./store";

export type McpOAuthConfig = {
  enabled?: boolean;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
};

export type McpOAuthRecord = {
  server: string;
  url: string;
  redirectUrl?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discoveryState?: OAuthDiscoveryState;
  updatedAt: number;
};

export type McpOAuthPublicStatus = {
  authorized: boolean;
  hasRefreshToken: boolean;
  scope?: string;
  expiresAt?: number;
  updatedAt?: number;
};

type PendingOAuth = {
  state: string;
  employeeId: string;
  ownerId: string;
  sessionHash: string;
  server: string;
  url: string;
  redirectUrl: string;
  codeVerifier: string;
  resourceMetadataUrl?: URL;
  scope?: string;
  configOAuth?: McpOAuthConfig;
  headers?: Record<string, string>;
  createdAt: number;
  status: "pending" | "awaiting_confirmation" | "exchanging" | "completed" | "failed";
  returned?: { code: string; proof: string; attempts: number };
  error?: string;
  timer: ReturnType<typeof setTimeout>;
};

export const MCP_OAUTH_TTL_MS = 10 * 60 * 1000;
const FALLBACK_REDIRECT_URL = "https://vega.invalid/api/mcp/oauth/callback";

export function mcpOAuthKind(employeeId: string) {
  return "mcp-oauth:" + employeeId;
}

export function normalizeMcpUrl(raw: string) {
  return new URL(raw).href;
}

export function parseMcpOAuthConfig(raw: unknown): McpOAuthConfig | undefined {
  if (raw === true) return { enabled: true };
  if (raw === false || !raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Obj;
  if (obj.enabled === false) return { enabled: false };
  return {
    enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
    clientId: typeof obj.clientId === "string" && obj.clientId.trim() ? obj.clientId.trim() : undefined,
    clientSecret: typeof obj.clientSecret === "string" ? obj.clientSecret : undefined,
    scope: typeof obj.scope === "string" && obj.scope.trim() ? obj.scope.trim() : undefined,
  };
}

export function isMcpOAuthEnabled(cfg: Obj | undefined): boolean {
  const oauth = parseMcpOAuthConfig(cfg?.oauth);
  return Boolean(oauth && oauth.enabled !== false);
}

export function toPublicOAuthStatus(record: McpOAuthRecord | undefined, expectedUrl?: string): McpOAuthPublicStatus | undefined {
  if (!record || !record.tokens?.access_token) return undefined;
  if (expectedUrl) {
    try {
      if (record.url !== normalizeMcpUrl(expectedUrl)) return undefined;
    } catch {
      return undefined;
    }
  }
  const expiresAt = typeof record.tokens.expires_in === "number" && Number.isFinite(record.tokens.expires_in)
    ? record.updatedAt + record.tokens.expires_in * 1000
    : undefined;
  return {
    authorized: true,
    hasRefreshToken: Boolean(record.tokens.refresh_token),
    scope: record.tokens.scope,
    expiresAt,
    updatedAt: record.updatedAt,
  };
}

export async function getMcpOAuthRecord(store: Store, employeeId: string, server: string, expectedUrl?: string): Promise<McpOAuthRecord | undefined> {
  const record = await store.object<McpOAuthRecord>(mcpOAuthKind(employeeId), server);
  if (!record) return undefined;
  if (expectedUrl) {
    try {
      if (record.url !== normalizeMcpUrl(expectedUrl)) return undefined;
    } catch {
      return undefined;
    }
  }
  return record;
}

export async function listMcpOAuthRecords(store: Store, employeeId: string): Promise<Map<string, McpOAuthRecord>> {
  const rows = await store.objects<McpOAuthRecord>(mcpOAuthKind(employeeId));
  return new Map(rows.map((row) => [row.server, row]));
}

export async function clearMcpOAuthRecord(store: Store, employeeId: string, server: string) {
  await store.remove(mcpOAuthKind(employeeId), server);
}

export async function pruneMcpOAuthRecords(store: Store, employeeId: string, mcpConfig: Record<string, Obj>) {
  const rows = await store.objects<McpOAuthRecord>(mcpOAuthKind(employeeId));
  for (const row of rows) {
    const cfg = Object.hasOwn(mcpConfig, row.server) ? mcpConfig[row.server] : undefined;
    let keep = false;
    if (cfg && typeof cfg.url === "string") {
      try {
        keep = normalizeMcpUrl(cfg.url) === row.url;
      } catch {
        keep = false;
      }
    }
    if (!keep) await store.remove(mcpOAuthKind(employeeId), row.server);
  }
}

export type McpOAuthProviderOptions = {
  store: Store;
  employeeId: string;
  server: string;
  url: string;
  redirectUrl?: string;
  configOAuth?: McpOAuthConfig;
  interactive: boolean;
  state?: string;
  initialCodeVerifier?: string;
  onSecrets?: (values: string[]) => void;
  onTokensSaved?: () => void;
  canWrite?: () => boolean | Promise<boolean>;
};

export class VegaMcpOAuthProvider implements OAuthClientProvider {
  capturedAuthorizationUrl?: URL;
  capturedCodeVerifier?: string;
  authRequired = false;
  private readonly normalizedUrl: string;

  constructor(private readonly opts: McpOAuthProviderOptions) {
    this.normalizedUrl = normalizeMcpUrl(opts.url);
    this.capturedCodeVerifier = opts.initialCodeVerifier;
  }

  get redirectUrl(): string {
    return this.opts.redirectUrl || FALLBACK_REDIRECT_URL;
  }

  get clientMetadata(): OAuthClientMetadata {
    const metadata: OAuthClientMetadata = {
      client_name: "Vega",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.opts.configOAuth?.clientSecret ? "client_secret_basic" : "none",
    };
    if (this.opts.configOAuth?.scope) metadata.scope = this.opts.configOAuth.scope;
    return metadata;
  }

  state(): string {
    return this.opts.state || randomBytes(24).toString("base64url");
  }

  private async loadRecord(): Promise<McpOAuthRecord | undefined> {
    return await getMcpOAuthRecord(this.opts.store, this.opts.employeeId, this.opts.server, this.normalizedUrl);
  }

  private guardedWrite(write: () => Promise<void>) {
    const guard = this.opts.canWrite;
    if (!guard) return write();
    // Re-check the live binding in the same writer transaction as persistence,
    // including when the provider takes a while or asks to invalidate a credential.
    return this.opts.store.transaction(async () => {
      assert(await guard(), "授权已撤销、被替换或过期");
      await write();
    });
  }

  private async updateRecord(mutate: (current: McpOAuthRecord) => McpOAuthRecord) {
    const current = (await this.loadRecord()) || {
      server: this.opts.server,
      url: this.normalizedUrl,
      redirectUrl: this.opts.redirectUrl,
      updatedAt: Date.now(),
    };
    const next = mutate({
      ...current,
      server: this.opts.server,
      url: this.normalizedUrl,
      redirectUrl: this.opts.redirectUrl || current.redirectUrl,
      updatedAt: Date.now(),
    });
    await this.guardedWrite(() => this.opts.store.save(mcpOAuthKind(this.opts.employeeId), this.opts.server, next));
  }

  private emitSecrets(values: (string | undefined)[]) {
    const secrets = values.filter((v): v is string => typeof v === "string" && v.length > 0);
    if (secrets.length) this.opts.onSecrets?.(secrets);
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const record = await this.loadRecord();
    if (this.opts.configOAuth?.clientId) {
      const pre: OAuthClientInformationMixed = {
        client_id: this.opts.configOAuth.clientId,
        ...(this.opts.configOAuth.clientSecret ? { client_secret: this.opts.configOAuth.clientSecret } : {}),
        ...(record?.clientInformation?.client_id === this.opts.configOAuth.clientId && record.clientInformation.issuer
          ? { issuer: record.clientInformation.issuer }
          : {}),
      };
      this.emitSecrets([this.opts.configOAuth.clientSecret]);
      return pre;
    }
    if (record?.clientInformation) {
      const info = record.clientInformation as { client_secret?: string };
      this.emitSecrets([info.client_secret]);
    }
    return record?.clientInformation;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    const info = clientInformation as { client_secret?: string };
    this.emitSecrets([info.client_secret]);
    await this.updateRecord((current) => ({ ...current, clientInformation }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const record = await this.loadRecord();
    if (record?.tokens) {
      this.emitSecrets([record.tokens.access_token, record.tokens.refresh_token]);
    }
    return record?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.emitSecrets([tokens.access_token, tokens.refresh_token]);
    await this.updateRecord((current) => ({ ...current, tokens }));
    this.opts.onTokensSaved?.();
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    assert(
      ["http:", "https:"].includes(authorizationUrl.protocol) && !authorizationUrl.username && !authorizationUrl.password,
      "OAuth 授权地址必须为不含凭据的 HTTP(S) URL",
    );
    this.authRequired = true;
    if (this.opts.interactive) {
      this.capturedAuthorizationUrl = authorizationUrl;
      return;
    }
    throw new UnauthorizedError("MCP server requires OAuth authorization");
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.capturedCodeVerifier = codeVerifier;
  }

  async codeVerifier(): Promise<string> {
    if (!this.capturedCodeVerifier) throw Error("OAuth PKCE code_verifier missing");
    return this.capturedCodeVerifier;
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.loadRecord())?.discoveryState;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.updateRecord((current) => ({ ...current, discoveryState: state }));
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "verifier") {
      this.capturedCodeVerifier = undefined;
      return;
    }
    if (scope === "all") {
      this.capturedCodeVerifier = undefined;
      await this.guardedWrite(() => clearMcpOAuthRecord(this.opts.store, this.opts.employeeId, this.opts.server));
      return;
    }
    const record = await this.loadRecord();
    if (!record) return;
    await this.updateRecord((current) => ({
      ...current,
      ...(scope === "client" ? { clientInformation: undefined } : {}),
      ...(scope === "tokens" ? { tokens: undefined } : {}),
      ...(scope === "discovery" ? { discoveryState: undefined } : {}),
    }));
  }
}

export type McpOAuthRuntime = {
  providerFor: (
    server: string,
    cfg: Obj,
    onSecrets?: (values: string[]) => void,
  ) => Promise<VegaMcpOAuthProvider | undefined>;
};

export function createMcpOAuthRuntime(
  store: Store,
  employeeId: string,
  onTokensSaved?: (employeeId: string, server: string) => void,
): McpOAuthRuntime {
  return {
    async providerFor(server: string, cfg: Obj, onSecrets?: (values: string[]) => void) {
      if (typeof cfg.url !== "string") return undefined;
      const record = await getMcpOAuthRecord(store, employeeId, server, cfg.url);
      // Only attach runtime OAuth provider when we already have persisted tokens.
      // When no token exists yet, letting the transport hit 401 cleanly reports auth_required
      // without attempting interactive registration during headless agent execution.
      if (!record?.tokens?.access_token && !record?.tokens?.refresh_token) return undefined;
      return new VegaMcpOAuthProvider({
        store,
        employeeId,
        server,
        url: cfg.url,
        redirectUrl: record.redirectUrl || FALLBACK_REDIRECT_URL,
        configOAuth: parseMcpOAuthConfig(cfg.oauth),
        interactive: false,
        onSecrets,
        onTokensSaved: () => onTokensSaved?.(employeeId, server),
      });
    },
  };
}

export class McpOAuthManager {
  private readonly pending = new Map<string, PendingOAuth>();
  private readonly starting = new Map<string, symbol>();

  constructor(
    private readonly store: Store,
    private readonly onChanged?: (employeeId: string, server: string) => void,
  ) {}

  close() {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.starting.clear();
  }

  private cancelFlow(employeeId: string, server: string) {
    this.starting.delete(JSON.stringify([employeeId, server]));
    for (const [state, entry] of this.pending) {
      if (entry.employeeId === employeeId && entry.server === server) {
        clearTimeout(entry.timer);
        this.pending.delete(state);
      }
    }
  }

  private async configMatches(employeeId: string, server: string, url: string, oauth?: McpOAuthConfig) {
    const cfg = (await this.store.object<Obj>("employee-capabilities", employeeId))?.mcp?.[server];
    return typeof cfg?.url === "string" && normalizeMcpUrl(cfg.url) === url &&
      JSON.stringify(parseMcpOAuthConfig(cfg.oauth)) === JSON.stringify(oauth);
  }

  private expandedHeaders(headers: unknown, cloud: boolean): Record<string, string> {
    return Object.fromEntries(
      Object.entries(object(headers)).map(([key, value]) => [key, cloud ? String(value) : expand(String(value))]),
    );
  }

  async startAuthorization(params: {
    employeeId: string;
    ownerId: string;
    sessionHash: string;
    server: string;
    config: Obj;
    origin: string;
    cloud?: boolean;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<{ status: "authorized" } | { status: "redirect"; state: string; authorizationUrl: string }> {
    const { employeeId, ownerId, server, config, origin, cloud = false, force = false, signal } = params;
    assert(typeof config.url === "string" && config.url.trim(), "OAuth 仅支持远程 HTTP(S) MCP 服务");
    assert(origin && /^https?:\/\//i.test(origin), "无法确定 Vega 回调地址（origin 无效）");
    const redirectUrl = new URL("api/mcp/oauth/callback", origin.replace(/\/$/, "") + "/").href;
    const normalizedUrl = normalizeMcpUrl(config.url);
    const configOAuth = parseMcpOAuthConfig(config.oauth);
    const rawHeaders = this.expandedHeaders(config.headers, cloud);
    const headers = Object.fromEntries(Object.entries(rawHeaders).filter(([key]) => key.toLowerCase() !== "authorization"));

    const state = randomBytes(24).toString("base64url");
    const key = JSON.stringify([employeeId, server]), start = Symbol();
    this.cancelFlow(employeeId, server);
    this.starting.set(key, start);
    const isCurrent = () => this.starting.get(key) === start;
    const provider = new VegaMcpOAuthProvider({
      store: this.store,
      employeeId,
      server,
      url: normalizedUrl,
      redirectUrl,
      configOAuth,
      interactive: true,
      canWrite: async () => await this.configMatches(employeeId, server, normalizedUrl, configOAuth) && isCurrent(),
      state,
      onTokensSaved: () => this.onChanged?.(employeeId, server),
    });

    const timeoutMs = Number.isSafeInteger(config.startupTimeoutMs) && config.startupTimeoutMs > 0
      ? Math.min(120000, config.startupTimeoutMs)
      : 20000;
    const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const transport = new StreamableHTTPClientTransport(new URL(normalizedUrl), {
      authProvider: provider,
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: "vega", version: "0.2.0" }, { capabilities: {} });

    const abortHandler = () => { void transport.close().catch(() => {}); };
    abort.addEventListener("abort", abortHandler, { once: true });
    try {
      if (force) {
        await this.store.transaction(async () => {
          const existing = await getMcpOAuthRecord(this.store, employeeId, server, normalizedUrl);
          assert(isCurrent(), "授权请求已替换");
          if (existing) await this.store.save(mcpOAuthKind(employeeId), server, {
            ...existing, tokens: undefined, updatedAt: Date.now(),
          });
        });
      }
      await client.connect(transport, { timeout: timeoutMs, signal: abort });
      return { status: "authorized" };
    } catch (error) {
      if (error instanceof UnauthorizedError && provider.capturedAuthorizationUrl && provider.capturedCodeVerifier) {
        const discovery = await provider.discoveryState();
        assert(isCurrent(), "授权请求已替换");
        const timer = setTimeout(() => {
          this.pending.delete(state);
        }, MCP_OAUTH_TTL_MS);
        timer.unref();
        this.pending.set(state, {
          state,
          employeeId,
          ownerId,
          sessionHash: params.sessionHash,
          server,
          url: normalizedUrl,
          redirectUrl,
          codeVerifier: provider.capturedCodeVerifier,
          resourceMetadataUrl: discovery?.resourceMetadataUrl ? new URL(discovery.resourceMetadataUrl) : undefined,
          scope: configOAuth?.scope,
          configOAuth,
          headers,
          createdAt: Date.now(),
          status: "pending",
          timer,
        });
        return { status: "redirect", state, authorizationUrl: provider.capturedAuthorizationUrl.href };
      }
      throw error;
    } finally {
      if (isCurrent()) this.starting.delete(key);
      abort.removeEventListener("abort", abortHandler);
      await client.close().catch(() => {});
    }
  }

  // A callback can arrive in a browser with no Vega cookies. Staging is synchronous:
  // a retry cannot replace the code, and possessing the original state is not enough
  // to link an external account to a Bot. Only the returning browser learns the proof.
  receiveCallback(state: string, result: { code: string } | { denied: true }, site: string) {
    const entry = this.pending.get(state);
    assert(entry && entry.status === "pending" && Date.now() - entry.createdAt < MCP_OAUTH_TTL_MS
      && entry.redirectUrl === new URL("api/mcp/oauth/callback", site.replace(/\/$/, "") + "/").href, "授权链接已过期或已使用");
    if ("denied" in result) {
      entry.status = "failed";
      entry.error = "授权已取消或被拒绝";
      return;
    }
    assert(typeof result.code === "string" && result.code.length > 0 && result.code.length <= 8192, "授权码无效");
    const proof = randomBytes(6).toString("hex").toUpperCase();
    entry.returned = { code: result.code, proof, attempts: 0 };
    entry.status = "awaiting_confirmation";
    return proof;
  }

  async finish(p: { state: string; proof: string; employeeId: string; ownerId: string; sessionHash: string; server: string; config: Obj }) {
    const entry = this.pending.get(p.state);
    assert(entry && entry.status === "awaiting_confirmation" && entry.returned && Date.now() - entry.createdAt < MCP_OAUTH_TTL_MS
      && entry.ownerId === p.ownerId && entry.sessionHash === p.sessionHash && entry.employeeId === p.employeeId && entry.server === p.server
      && typeof p.config.url === "string" && new URL(p.config.url).href === entry.url
      && JSON.stringify(parseMcpOAuthConfig(p.config.oauth)) === JSON.stringify(entry.configOAuth), "授权已过期，请在发起授权的 Vega 页面重试");
    if (entry.returned.proof !== p.proof) {
      if (++entry.returned.attempts >= 5) {
        entry.status = "failed";
        delete entry.returned;
        entry.error = "确认码输入错误次数过多，请重新发起授权";
      }
      throw Error("确认码不正确");
    }
    const { code } = entry.returned;
    // Reserve before any async provider call, both manual and automatic confirmation may arrive.
    entry.status = "exchanging";
    delete entry.returned;

    const provider = new VegaMcpOAuthProvider({
      store: this.store,
      employeeId: entry.employeeId,
      server: entry.server,
      url: entry.url,
      redirectUrl: entry.redirectUrl,
      configOAuth: entry.configOAuth,
      interactive: false,
      state: entry.state,
      initialCodeVerifier: entry.codeVerifier,
      canWrite: async () => await this.configMatches(entry.employeeId, entry.server, entry.url, entry.configOAuth) &&
        this.pending.get(p.state) === entry && Date.now() - entry.createdAt < MCP_OAUTH_TTL_MS,
      onTokensSaved: () => this.onChanged?.(entry.employeeId, entry.server),
    });

    try {
      const result = await auth(provider, {
        serverUrl: new URL(entry.url),
        authorizationCode: code,
        resourceMetadataUrl: entry.resourceMetadataUrl,
        scope: entry.scope,
      });
      if (result !== "AUTHORIZED") throw Error("OAuth 令牌交换未完成");
      entry.status = "completed";
      this.onChanged?.(entry.employeeId, entry.server);
    } catch {
      entry.status = "failed";
      entry.error = "OAuth 令牌交换失败，请重新发起授权";
      throw Error(entry.error);
    }
  }

  getFlowStatus(state: string, employeeId: string, ownerId: string): { status: "pending" | "awaiting_confirmation" | "completed" | "failed" | "expired"; error?: string } {
    const entry = this.pending.get(state);
    if (!entry || entry.employeeId !== employeeId || entry.ownerId !== ownerId || Date.now() - entry.createdAt >= MCP_OAUTH_TTL_MS) {
      return { status: "expired" };
    }
    return { status: entry.status === "exchanging" ? "pending" : entry.status, ...(entry.error ? { error: entry.error } : {}) };
  }

  async revoke(employeeId: string, server: string) {
    this.cancelFlow(employeeId, server);
    await clearMcpOAuthRecord(this.store, employeeId, server);
    this.onChanged?.(employeeId, server);
  }
}
