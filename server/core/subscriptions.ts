import { Vault } from "./vault";
import { Mutex } from "./util";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import TOML from "@iarna/toml";
import { parse as jsonc } from "jsonc-parser";
import type { Store } from "./store";
import {
  assert,
  expand,
  httpURL,
  jsonRequest,
  localJSONAsync,
  object,
  sleep,
  type Obj,
} from "./util";
const exec = promisify(execFile);
export const CODEX = "https://chatgpt.com/backend-api/codex",
  CLAUDE = "https://api.anthropic.com";
const readAsync = async (path: string, optional = false) => {
  try {
    const st = await stat(path);
    assert(
      st.isFile() && st.size <= 4 << 20,
      "Invalid CLI config file size/type",
    );
    return await readFile(path, "utf8");
  } catch (e: any) {
    if (optional && e.code === "ENOENT") return "";
    throw Error("Cannot read local CLI configuration; check CLI login");
  }
};
const parseTOMLAsync = async (path: string) => {
  try {
    return object(TOML.parse(await readAsync(path, true)));
  } catch {
    throw Error("Invalid CLI TOML configuration");
  }
};
export class Subscriptions {
  pending = new Map<
    string,
    {
      source: string;
      site: string;
      origin: string;
      created: number;
      close?: () => void;
      owner?: string;
      complete?: boolean;
    }
  >();
  loginRequest = jsonRequest;
  vault: Vault;
  refreshLocks = new Map<string, Mutex>();
  loginLocks = new Map<string, Mutex>();
  // Keep the old constructor call shape compatible; the helper is no longer read or executed.
  constructor(public store: Store, _legacyHelper?: string) {
    this.vault = new Vault(store);
  }
  async saveLogin(source: string, value: Obj) {
    await this.store.put("subscription:" + source, {
            encrypted: await this.vault.sealObject(value),
          });
  }
  origin(source: string, site = "global") {
    assert(["codebuddy", "workbuddy"].includes(source), "Invalid login source");
    return source === "workbuddy"
      ? "https://www.workbuddy.cn"
      : site === "cn"
        ? "https://www.codebuddy.cn"
        : "https://www.codebuddy.ai";
  }
  normalizeAuth(data: Obj, domain: string): Obj {
    assert(
      typeof data.accessToken === "string" && data.accessToken,
      "Login did not return an accessToken",
    );
    const now = Date.now();
    return {
      ...data,
      domain: data.domain || domain,
      expiresAt:
        data.expiresAt ??
        (Number.isInteger(data.expiresIn) && data.expiresIn >= 0
          ? now + data.expiresIn * 1000
          : undefined),
      refreshExpiresAt:
        data.refreshExpiresAt ??
        (Number.isInteger(data.refreshExpiresIn) && data.refreshExpiresIn >= 0
          ? now + data.refreshExpiresIn * 1000
          : undefined),
    };
  }
  async saved(source: string) {
    let gate = this.refreshLocks.get(source);
    if (!gate) {
      gate = new Mutex();
      this.refreshLocks.set(source, gate);
    }
    return gate.run(() => this.readSaved(source));
  }
  async readSaved(source: string) {
    const persisted = await this.store.get<Obj | null>(
          "subscription:" + source,
          null,
        );
    const saved: Obj | null = persisted?.encrypted
      ? await this.vault.openObject(persisted.encrypted)
      : persisted;
    assert(saved, `Login to ${source} first`);
    if (saved.auth.expiresAt <= Date.now() + 300000) {
      assert(saved.auth.refreshToken, "Login expired; sign in again");
      assert(
        saved.origin === this.origin(source, saved.site),
        "Invalid stored login origin",
      );
      const data = await this.loginRequest(
        saved.origin + "/v2/plugin/auth/token/refresh",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + saved.auth.accessToken,
            "X-Refresh-Token": saved.auth.refreshToken,
            "X-Auth-Refresh-Source": "plugin",
            "X-Domain": saved.auth.domain,
            "Content-Type": "application/json",
          },
          body: "{}",
        },
      );
      saved.auth = this.normalizeAuth(data.data, saved.auth.domain);
      await this.saveLogin(source, saved);
    }
    return saved;
  }
  async loginStart(
    source: string,
    site = "global",
    context: { owner?: string } = {},
  ) {
    for (const [key, p] of this.pending)
      if (Date.now() - p.created > 600000) {
        p.close?.();
        this.pending.delete(key);
      }
    if (this.pending.size >= 64) throw Error("待完成的登录过多，请稍后重试");
    assert(["codebuddy", "workbuddy"].includes(source), "Unknown subscription source");
    const origin = this.origin(source, site);
    const data = await this.loginRequest(
      origin + "/v2/plugin/auth/state?platform=CLI",
      { method: "POST", headers: this.noAuth(), body: "{}" },
    );
    const { state, authUrl } = object(data.data);
    const parsed = new URL(authUrl || "");
    const family =
      source === "workbuddy"
        ? "workbuddy.cn"
        : site === "cn"
          ? "codebuddy.cn"
          : "codebuddy.ai";
    assert(
      typeof state === "string" &&
        state &&
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        (parsed.hostname === family || parsed.hostname.endsWith("." + family)),
      "Invalid official login URL",
    );
    this.pending.set(state, {
      source,
      site,
      origin,
      created: Date.now(),
      owner: context.owner,
    });
    return { state, url: authUrl };
  }
  noAuth() {
    return {
      "Content-Type": "application/json",
      "X-No-Authorization": "true",
      "X-No-User-Id": "true",
      "X-No-Enterprise-Id": "true",
      "X-No-Department-Info": "true",
    };
  }
  async loginPoll(
    source: string,
    state: string,
    owner?: string,
  ) {
    let lock = this.loginLocks.get(state);
    if (!lock) {
      lock = new Mutex();
      this.loginLocks.set(state, lock);
    }
    try {
      return await lock.run(() => this.pollLogin(source, state, owner));
    } finally {
      if (!this.pending.has(state)) this.loginLocks.delete(state);
    }
  }
  async pollLogin(
    source: string,
    state: string,
    owner?: string,
  ) {
    const p = this.pending.get(state);
    assert(
      p &&
        p.source === source &&
        (!p.owner || p.owner === owner) &&
        Date.now() - p.created < 600000,
      "Login state expired or belongs to another source",
    );
    if (p.complete) return true;
    const data = await this.loginRequest(
      p.origin + "/v2/plugin/auth/token?state=" + encodeURIComponent(state),
      { headers: this.noAuth() },
    );
    if (data.code === 11217) return false;
    const domain = new URL(p.origin).host,
      auth = this.normalizeAuth(object(data.data), domain);
    let account;
    for (let i = 0; i < 10; i++) {
      const response = await this.loginRequest(
        p.origin + "/v2/plugin/account",
        {
          headers: {
            Authorization: "Bearer " + auth.accessToken,
            "X-Domain": domain,
          },
        },
      );
      if (response.code !== 12151) {
        account = response.data;
        break;
      }
      await sleep(1000);
    }
    assert(
      account && typeof account === "object",
      "Cannot read account after login",
    );
    await this.saveLogin(source, {
            origin: p.origin,
            site: p.site,
            auth,
            account,
          });
    this.completeLogin(state);
    return true;
  }
  completeLogin(state: string) {
    const p = this.pending.get(state)!;
    p.close?.();
    p.complete = true;
    // A mobile browser can lose a poll response while switching apps; never exchange its code twice.
    const expiry = setTimeout(
      () => {
        this.pending.delete(state);
        this.loginLocks.delete(state);
      },
      Math.max(0, 600000 - (Date.now() - p.created)),
    );
    expiry.unref();
    p.close = () => clearTimeout(expiry);
  }
  async logout(source: string) {
    await this.store.put("subscription:" + source, null);
    for (const [key, p] of this.pending)
      if (p.source === source) {
        p.close?.();
        this.pending.delete(key);
      }
  }
  close() {
    for (const p of this.pending.values()) p.close?.();
  }
  async load(source: string): Promise<Obj> {
    if (["codebuddy", "workbuddy"].includes(source))
      return this.buddy(source);
    assert(["codex", "claude-code"].includes(source), "Unknown subscription source");
    return this.local(source);
  }
  async buddy(source: string) {
    const work = source === "workbuddy",
      prefix = source.toUpperCase(),
      key = process.env[prefix + "_AUTH_TOKEN"] || process.env[prefix + "_API_KEY"],
      session = key ? {} : await this.saved(source);
    // shortcut: fixed verified protocol versions; update when upstream header requirements change.
    const version = work ? "5.8.2" : "2.169.0";
    const accessToken = key || session.auth?.accessToken;
    assert(
      typeof accessToken === "string" && accessToken.trim(),
      `Login to ${source} in Vega first`,
    );
    const origin =
      process.env["NOVA_" + prefix + "_ENDPOINT"] ||
      session.origin ||
      "https://" +
        (session.auth?.domain ||
          (work ? "www.workbuddy.cn" : "www.codebuddy.ai"));
    const url = httpURL(origin, true);
    assert(
      url.protocol === "https:" ||
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
      "Subscription endpoint must be HTTPS",
    );
    const label = work ? "WorkBuddy" : "CodeBuddy";
    const headers: Obj = {
      "User-Agent": `CLI/${version} ${label}/${version}`,
      "X-IDE-Type": work ? "WorkBuddy" : "CLI",
      "X-IDE-Version": version,
      "X-Product": label,
      "X-Agent-Intent": "craft",
      "X-Agent-Runtime": "local-agent",
    };
    for (const [h, k] of [
      ["X-User-Id", "uid"],
      ["X-Enterprise-Id", "enterpriseId"],
    ])
      if (session.account?.[k] != null) headers[h] = String(session.account[k]);
    return {
      name: "CodeBuddy / WorkBuddy",
      api: "codebuddy",
      options: {
        baseURL: url.origin + "/v2",
        apiKey: accessToken,
        headers,
        codebuddySource: source,
        codebuddyModel: process.env[prefix + "_MODEL"],
        requiresReasoningContentOnAssistantMessages: true,
      },
      models: {},
    };
  }
  async local(source: string) {
    assert(["codex", "claude-code"].includes(source), "Unknown local provider");
    if (source === "codex") {
      const root = process.env.CODEX_HOME || join(homedir(), ".codex");
      let cfg = await parseTOMLAsync(join(root, "config.toml"));
      if (cfg.profile) {
        assert(cfg.profiles?.[cfg.profile], "Codex profile not found");
        cfg = { ...cfg, ...cfg.profiles[cfg.profile] };
      }
      const provider = cfg.model_provider || "openai",
        p = object(cfg.model_providers?.[provider]);
      assert(
        provider === "openai" || Object.keys(p).length,
        "Codex custom provider not found",
      );
      assert(
        !Object.keys(p.query_params || {}).length,
        "Codex query_params not supported by source protocol",
      );
      const auth = await localJSONAsync(join(root, "auth.json"), true);
      const apiKey = p.env_key
        ? process.env[p.env_key]
        : p.experimental_bearer_token ||
          auth.OPENAI_API_KEY ||
          process.env.OPENAI_API_KEY ||
          "";
      const headers: Obj = { ...p.http_headers };
      for (const [h, key] of Object.entries(p.env_http_headers || {})) {
        assert(process.env[String(key)], `Missing ${key}`);
        headers[h] = process.env[String(key)];
      }
      const direct =
        provider !== "openai" ||
        p.base_url ||
        process.env.OPENAI_BASE_URL ||
        apiKey ||
        Object.keys(headers).some((k) => /authorization|api-key/i.test(k));
      const baseURL =
        p.base_url ||
        process.env.OPENAI_BASE_URL ||
        "https://api.openai.com/v1";
      const model = cfg.model;
      return {
        name: "本地 Codex",
        api: direct
          ? p.wire_api === "chat"
            ? "openai-completions"
            : "openai-responses"
          : "openai-responses",
        localAuth: direct ? undefined : "codex",
        options: { baseURL: direct ? baseURL : CODEX, apiKey, headers },
        models: model
          ? {
              [model]: {
                modalities: { input: ["text", "image"] },
                ...(cfg.model_reasoning_effort
                  ? { options: { reasoningEffort: cfg.model_reasoning_effort } }
                  : {}),
              },
            }
          : {},
      };
    }
    const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      cfg = jsonc((await readAsync(join(root, "settings.json"), true)) || "{}"),
      env = { ...process.env, ...cfg.env };
    const direct =
      env.ANTHROPIC_BASE_URL ||
      env.ANTHROPIC_API_KEY ||
      env.ANTHROPIC_AUTH_TOKEN;
    assert(!cfg.apiKeyHelper, "Will not execute Claude apiKeyHelper");
    const selected =
      env.ANTHROPIC_MODEL ||
      (typeof cfg.model === "string" ? cfg.model.trim() : "") ||
      env.ANTHROPIC_DEFAULT_MODEL ||
      (direct ? "" : "sonnet");
    const effort =
      env.CLAUDE_CODE_EFFORT_LEVEL ||
      (typeof cfg.effortLevel === "string" ? cfg.effortLevel.trim() : "");
    const names = [
      ...new Set(
        [
          selected,
          env.ANTHROPIC_DEFAULT_OPUS_MODEL,
          env.ANTHROPIC_DEFAULT_SONNET_MODEL,
          env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
        ].filter(Boolean),
      ),
    ];
    return {
      name: "本地 Claude Code",
      api: "anthropic-messages",
      localAuth: direct ? undefined : "claude-code",
      options: {
        baseURL: env.ANTHROPIC_BASE_URL || CLAUDE,
        apiKey: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || "",
      },
      models: Object.fromEntries(
        names.map((n) => [
          n,
          {
            modalities: { input: ["text", "image"] },
            ...(n === selected && effort ? { options: { reasoningEffort: effort } } : {}),
          },
        ]),
      ),
    };
  }
  async credentials(source: string): Promise<{ key: string; headers: Obj }> {
    const now = Date.now() + 60000;
    if (source === "codex") {
      const root = process.env.CODEX_HOME || join(homedir(), ".codex"),
        cfg = await parseTOMLAsync(join(root, "config.toml"));
      let auth: Obj;
      const mode = cfg.cli_auth_credentials_store || "file";
      if (mode === "file") auth = await localJSONAsync(join(root, "auth.json"));
      else if (
        ["keyring", "auto"].includes(mode) &&
        process.platform === "darwin" &&
        !cfg.features?.secret_auth_storage
      ) {
        const account =
          "cli|" +
          createHash("sha256").update(resolve(root)).digest("hex").slice(0, 16);
        try {
          auth = JSON.parse(
            (
              await exec(
                "/usr/bin/security",
                [
                  "find-generic-password",
                  "-s",
                  "Codex Auth",
                  "-a",
                  account,
                  "-w",
                ],
                { timeout: 5000, maxBuffer: 1 << 20 },
              )
            ).stdout,
          );
        } catch (e: any) {
          assert(
            mode === "auto" && e.code === 44,
            "Cannot read Codex keychain",
          );
          auth = await localJSONAsync(join(root, "auth.json"));
        }
      } else throw Error("Unsupported Codex credential storage");
      assert(
        (!auth.auth_mode || auth.auth_mode === "chatgpt") &&
          !auth.OPENAI_API_KEY,
        "Codex is not using ChatGPT subscription login",
      );
      const key = auth.tokens?.access_token;
      assert(
        typeof key === "string" &&
          key.length <= 65536 &&
          /^[!-~]+$/.test(key) &&
          key.split(".").length === 3 &&
          key.split(".").every(Boolean),
        "Invalid Codex subscription token",
      );
      const jwt = (s: string) => {
        try {
          return JSON.parse(
            Buffer.from(s.split(".")[1], "base64url").toString(),
          );
        } catch {
          return {};
        }
      };
      const claims = jwt(key || ""),
        idClaims = jwt(auth.tokens?.id_token || ""),
        a = claims["https://api.openai.com/auth"] || {},
        b = idClaims["https://api.openai.com/auth"] || {};
      assert(
        claims.exp * 1000 > now &&
          !a.chatgpt_account_is_fedramp &&
          !b.chatgpt_account_is_fedramp,
        "Codex login expired or requires dedicated upstream",
      );
      const account =
        auth.tokens?.account_id || a.chatgpt_account_id || b.chatgpt_account_id;
      assert(
        typeof account === "string" &&
          account.length <= 65536 &&
          /^[!-~]+$/.test(account) &&
          key,
        "Codex login is missing account",
      );
      return {
        key,
        headers: {
          "chatgpt-account-id": account,
          "OpenAI-Beta": "responses=experimental",
          originator: "nova",
        },
      };
    }
    assert(source === "claude-code", "Unknown subscription source");
    const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      settings = jsonc((await readAsync(join(root, "settings.json"), true)) || "{}"),
      env = { ...process.env, ...settings.env };
    assert(
      !settings.apiKeyHelper &&
        !env.ANTHROPIC_API_KEY &&
        !env.ANTHROPIC_AUTH_TOKEN,
      "Claude Code is using API authentication; use ordinary API provider",
    );
    assert(
      ![
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
      ].some((k) => /^(1|true|yes|on)$/i.test(String(env[k] || ""))),
      "Claude uses cloud platform authentication",
    );
    let key = env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!key) {
      assert(
        !env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR,
        "Cannot borrow another process token descriptor",
      );
      let auth: Obj | undefined;
      if (process.platform === "darwin") {
        const suffix = process.env.CLAUDE_CONFIG_DIR
          ? "-" + createHash("sha256").update(root).digest("hex").slice(0, 8)
          : "";
        try {
          auth = JSON.parse(
            (
              await exec(
                "/usr/bin/security",
                [
                  "find-generic-password",
                  "-s",
                  "Claude Code-credentials" + suffix,
                  "-a",
                  process.env.USER || "",
                  "-w",
                ],
                { timeout: 5000, maxBuffer: 1 << 20 },
              )
            ).stdout,
          );
        } catch (e: any) {
          assert(e.code === 44, "Cannot read Claude keychain");
        }
      }
      auth ??= await localJSONAsync(join(root, ".credentials.json"));
      const oauth = auth.claudeAiOauth;
      assert(
        oauth?.expiresAt > now &&
          (!oauth.scopes || oauth.scopes.includes("user:inference")),
        "Claude login expired or lacks inference permission",
      );
      key = oauth.accessToken;
    }
    assert(
      typeof key === "string" &&
        key.startsWith("sk-ant-oat") &&
        !/[\s\r\n]/.test(key),
      "Invalid Claude subscription token",
    );
    return { key, headers: { "anthropic-beta": "oauth-2025-04-20" } };
  }
}
