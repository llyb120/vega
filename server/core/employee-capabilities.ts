import type { Employee } from "./employee";
import type { Store } from "./store";
import type { Config } from "./config";
import { maskedConfig, mergeSecrets } from "./config";
import { check } from "./auth";
import { validateMcpServer } from "../../shared/mcp-config";
import { uploadSkill } from "./skill-upload";
import { skillKind } from "./skills";
import { cloudEnabled, cloudFor } from "./cloud";
import { MCP, type McpServerTestResult } from "./mcp";
import {
  createMcpOAuthRuntime,
  listMcpOAuthRecords,
  McpOAuthManager,
  pruneMcpOAuthRecords,
  toPublicOAuthStatus,
} from "./mcp-oauth";
import { type Obj } from "./util";

export type EmployeeCapabilitiesOptions = {
  origin?: string;
  sessionHash?: string;
  oauth?: McpOAuthManager;
  onMcpChanged?: (employeeId: string) => void;
  /** Group-scoped override (only passed by /api/groups/:groupId/employees/:employeeId/... routes). */
  groupAccess?: { canEdit: boolean; deniedMessage?: string };
  /** Shared-BOT granular capability access (only passed by /api/employees/:employeeId/... for shared members). */
  shareAccess?: { canEditSkills: boolean; canEditMcp: boolean };
};

const migratedStores = new WeakSet<Store>();

export async function migrateEmployeeCapabilities(store: Store) {
  if (migratedStores.has(store)) return;
  if (await store.get("employee-capabilities:migrated", false) || await store.get("employee:default-deleted", false)) {
    migratedStores.add(store);
    return;
  }
  await store.transaction(async () => {
        // Another request may have migrated while this one was waiting for the DB writer.
        if (await store.get("employee-capabilities:migrated", false) || await store.get("employee:default-deleted", false)) return;
        const config = await store.get<Config>("config", { model: "", provider: {} });
        await store.save("employee-capabilities", "default", {
                mcp: config.mcp || {}, skills: config.skills || [], skillsDirectory: config.skillsDirectory,
              });
        for (const skill of await store.objects<Obj>("skill")) {
          await store.save(skillKind("default"), skill.id, { ...skill, employeeId: "default" });
          await store.remove("skill", skill.id);
        }
        delete config.mcp; delete config.skills; delete config.skillsDirectory;
        await store.put("config", config);
        await store.put("employee-capabilities:migrated", true);
      });
  migratedStores.add(store);
}

export async function employeeConfig(store: Store, config: Config, employeeId: string): Promise<Config> {
  const own = await store.object<Obj>("employee-capabilities", employeeId) || {};
  return { ...config, employeeId, mcp: own.mcp || {}, skills: own.skills || [], skillsDirectory: own.skillsDirectory };
}

// This permission deliberately has no administrator override.
export async function canConfigureEmployee(employee: Employee, user: { id: string; role: string }) {
  return !!user.id && (await employee.profile()).ownerId === user.id && user.role !== "viewer";
}

export async function employeeCapabilities(
  employee: Employee,
  user: { id: string; role: string },
  method: string,
  path: string[],
  body: Obj = {},
  options: EmployeeCapabilitiesOptions = {},
) {
  await migrateEmployeeCapabilities(employee.store);
  if (!options.groupAccess && !options.shareAccess) check(await employee.accessible(user), 404, "Employee not found");
  check(!employee.deleting, 409, "正在删除这位热心市民，请稍候");
  const store = employee.store, id = employee.employeeId;
  const ownerCanEdit = options.groupAccess || options.shareAccess ? false : await canConfigureEmployee(employee, user);
  const canEditSkills = options.groupAccess ? options.groupAccess.canEdit : options.shareAccess ? options.shareAccess.canEditSkills : ownerCanEdit;
  const canEditMcp = options.groupAccess ? options.groupAccess.canEdit : options.shareAccess ? options.shareAccess.canEditMcp : ownerCanEdit;
  const canEdit = canEditSkills || canEditMcp;
  const config = await store.object<Obj>("employee-capabilities", id) || {};
  if (method === "GET" && path[0] === "capabilities" && path.length === 1) {
    const masked = canEditMcp ? maskedConfig({ model: "", provider: {}, mcp: config.mcp || {} }).mcp : undefined;
    const oauthRecords = canEditMcp ? await listMcpOAuthRecords(store, id) : undefined;
    const profile = options.groupAccess && canEdit ? await employee.profile() : undefined;
    return {
      canEdit,
      canEditSkills,
      canEditMcp,
      ...(profile ? { instruction: profile.instruction || "", instructionItems: profile.instructionItems } : {}),
      skills: (await store.objects<Obj>(skillKind(id))).map((skill) => canEditSkills
        ? { id: skill.id, name: skill.name, description: skill.description, files: skill.assets?.map((asset: Obj) => asset.path) || ["SKILL.md"] }
        : { name: skill.name }),
      mcp: Object.keys(config.mcp || {}).map((name) => {
        if (!canEditMcp) return { name };
        const oauth = toPublicOAuthStatus(oauthRecords?.get(name), config.mcp?.[name]?.url);
        return { name, config: masked![name], ...(oauth ? { oauth } : {}) };
      }),
    };
  }
  const deniedMessage = options.groupAccess
    ? (options.groupAccess.deniedMessage || "只有群主、群管理员或这位热心市民的归属用户可以查看或修改 Skill / MCP 配置详情")
    : options.shareAccess
      ? "未获得此项共享配置权限"
      : "只有这位热心市民的创建者可以查看或修改 Skill / MCP 配置详情";
  check(canEdit, 403, deniedMessage);
  if (path[0] === "mcp") check(canEditMcp, 403, options.shareAccess ? "未获得 MCP 配置权限" : deniedMessage);
  if (path[0] === "skills") check(canEditSkills, 403, options.shareAccess ? "未获得 Skill 配置权限" : deniedMessage);
  if (path[0] === "mcp" && path.length === 1 && method === "POST") {
    const mcp = body.mcp;
    check(mcp && typeof mcp === "object" && !Array.isArray(mcp) && Object.keys(mcp).length <= 50, 400, "MCP配置必须为对象，最多50项");
    const next = structuredClone(mcp);
    mergeSecrets(next, config.mcp || {});
    for (const [name, value] of Object.entries(next)) {
      check(!!name.trim() && name.length <= 100 && !/[\x00-\x1f]/.test(name) && !["__proto__", "constructor", "prototype"].includes(name), 400, "MCP 名称须为 1–100 个字符且不含换行：名称填在名称框，JSON 配置写在下方配置框里");
      validateMcpServer(value, name);
    }
    await store.save("employee-capabilities", id, { ...config, mcp: next });
    await pruneMcpOAuthRecords(store, id, next);
    options.onMcpChanged?.(id);
  } else if (path[0] === "mcp" && path[1] === "test" && path.length === 2 && method === "POST") {
    const saved: Record<string, Obj> = config.mcp || {};
    let names: string[];
    if (body.name !== undefined && body.name !== "") {
      check(typeof body.name === "string" && Object.hasOwn(saved, body.name), 404, "未找到已保存的 MCP 配置，请先保存");
      names = [body.name];
    } else {
      names = Object.keys(saved);
    }
    const profile = await employee.profile();
    const cloud = cloudFor({ ownerId: profile.ownerId || user.id, localAgent: false });
    const cwd = cloud ? "" : process.cwd();
    const oauthRuntime = createMcpOAuthRuntime(store, id, () => options.onMcpChanged?.(id));
    const results: Record<string, McpServerTestResult> = {};
    const queue = [...names];
    const concurrency = Math.min(4, Math.max(1, queue.length));
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const name = queue.shift()!;
        const client = new MCP({ [name]: saved[name] }, cwd, cloud, oauthRuntime);
        try {
          results[name] = await client.testServer(name);
        } finally {
          await client.close().catch(() => {});
        }
      }
    }));
    return { results };
  } else if (path[0] === "mcp" && path[1] === "oauth" && path[2] === "start" && path.length === 3 && method === "POST") {
    check(options.oauth && options.origin && options.sessionHash, 500, "当前环境未启用 MCP OAuth 服务");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const saved: Record<string, Obj> = config.mcp || {};
    check(name && Object.hasOwn(saved, name), 404, "请先保存该 MCP 配置后再发起 OAuth 授权");
    const cfg = saved[name];
    check(typeof cfg?.url === "string" && cfg.url.trim(), 400, "只有远程 HTTP(S) MCP 支持 OAuth 授权");
    return await options.oauth!.startAuthorization({
      employeeId: id,
      ownerId: user.id,
      sessionHash: options.sessionHash!,
      server: name,
      config: cfg,
      origin: options.origin!,
      cloud: cloudEnabled(),
      force: Boolean(body.force),
    });
  } else if (path[0] === "mcp" && path[1] === "oauth" && path[2] === "finish" && path.length === 3 && method === "POST") {
    const { name, state, proof } = body;
    check(options.oauth && options.sessionHash, 500, "当前环境未启用 MCP OAuth 服务");
    check(typeof name === "string" && typeof state === "string" && typeof proof === "string"
      && Object.hasOwn(config.mcp || {}, name), 400, "授权确认无效");
    await options.oauth!.finish({ state, proof, employeeId: id, ownerId: user.id, sessionHash: options.sessionHash!, server: name, config: config.mcp[name] });
    return { ok: true };
  } else if (path[0] === "mcp" && path[1] === "oauth" && path[2] === "status" && path.length === 4 && method === "GET") {
    check(options.oauth, 500, "当前环境未启用 MCP OAuth 服务");
    return options.oauth!.getFlowStatus(decodeURIComponent(path[3]), id, user.id);
  } else if (path[0] === "mcp" && path[1] === "oauth" && path[2] === "revoke" && path.length === 3 && method === "POST") {
    check(options.oauth, 500, "当前环境未启用 MCP OAuth 服务");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    check(name, 400, "请指定要断开授权的 MCP 名称");
    await options.oauth!.revoke(id, name);
    await employee.emitChanged();
    return { ok: true };
  } else if (path[0] === "skills" && path[1] === "upload" && path.length === 2 && method === "POST") {
    const result = await uploadSkill(store, body, id);
    await employee.emitChanged();
    return result;
  } else if (path[0] === "skills" && path.length === 2 && method === "GET") {
    const name = decodeURIComponent(path[1]);
    const skill = await store.object<Obj>(skillKind(id), name);
    check(skill, 404, "Skill not found");
    return { id: skill.id, name: skill.name, description: skill.description, content: skill.content, files: skill.assets?.map((asset: Obj) => asset.path) || ["SKILL.md"] };
  } else if (path[0] === "skills" && path.length === 3 && path[2] === "delete" && method === "POST") {
    const name = decodeURIComponent(path[1]);
    const skill = await store.object<Obj>(skillKind(id), name);
    check(skill, 404, "Skill not found");
    await store.remove(skillKind(id), name);
  } else check(false, 404, "Capability route not found");
  await employee.emitChanged();
  return { ok: true };
}
