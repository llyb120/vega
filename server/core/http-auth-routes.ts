import { type H3Event, getCookie, getRequestURL, setHeader } from "h3";
import { app } from "./application";
import { check, type Principal } from "./auth";
import {
  evaluateBotCreation,
  getBotCreationSnapshot,
  getBotPolicy,
  parseUserBotLimitsPatch,
} from "./bot-policy";
import { dbToCanCreateOverride } from "../../shared/bot-policy";
import {
  COOKIE,
  setLogin,
  clearLogin,
  principal,
  httpError,
  readBodyText,
  bodyForm,
} from "./http-auth";
export { bodyForm };
export async function bodyJSON(event: H3Event, max: number) {
  const raw = await readBodyText(event, max);
  let data;
  try {
    data = JSON.parse(raw || "{}");
  } catch {
    check(false, 400, "Invalid JSON");
  }
  check(
    data && typeof data === "object" && !Array.isArray(data),
    400,
    "JSON object required",
  );
  return data as Record<string, any>;
}
const client = (event: H3Event) =>
  event.node.req.socket.remoteAddress || "unknown";
const publicSession = async (p: Principal) => ({
  user: p.user,
  csrfToken: p.csrf,
  expiresAt: p.expiresAt,
  setupRequired: false,
  onboarding: await app().auth.ensureOnboarding(p.user.id).catch(() => null),
});
export async function authRoute(event: H3Event, path: string[]) {
  const { auth } = app();
  try {
    if (path[0] === "auth") {
      const action = path[1],
        method = event.method;
      if (action === "me" && method === "GET") {
        const p = await auth.authenticate(getCookie(event, COOKIE));
        return p
          ? publicSession(p)
          : { user: null, csrfToken: null, setupRequired: !await auth.hasUsers() };
      }
      if (["setup", "login"].includes(action) && method === "POST") {
        const a = await bodyJSON(event, 4096);
        const result =
          action === "setup"
            ? await auth.setup(a, client(event))
            : await auth.login(a, client(event));
        setLogin(event, result.token, result.principal.expiresAt);
        return publicSession(result.principal);
      }
      const p = principal(event);
      if (action === "onboarding" && method === "POST" && path.length === 2) {
        const body = await bodyJSON(event, 1024);
        // The authenticated principal is the only account this route can change.
        check(Object.keys(body).every(key => key === "action" || key === "revision" || key === "lessonId"), 400, "Unexpected onboarding parameter");
        return auth.applyOnboarding(p.user.id, body.action, body.revision, body.lessonId);
      }
      if (action === "logout" && method === "POST") {
        await auth.logout(p.hash);
        clearLogin(event);
        return { ok: true };
      }
      if (action === "password" && method === "POST") {
        const a = await bodyJSON(event, 4096);
        await auth.changePassword(p.user.id, a.currentPassword, a.newPassword);
        clearLogin(event);
        return { ok: true, signInAgain: true };
      }
      check(false, 404, "Authentication route not found");
    }
    const p = principal(event);
    check(p.user.role === "admin", 403, "Administrator permission required");
    const { store, engine } = app();
    if (event.method === "GET" && path.length === 1) {
      const [users, botPolicy, limitsByUser, allMeta] = await Promise.all([
        auth.users(),
        getBotPolicy(store),
        store.listAllUserBotLimits(),
        store.listEmployeeMeta(),
      ]);
      const countByUser = new Map<string, number>();
      for (const row of allMeta) {
        countByUser.set(row.ownerId, (countByUser.get(row.ownerId) || 0) + 1);
      }
      const globalUsed = allMeta.length;
      return {
        botPolicy,
        users: users.map((u) => {
          const limits = limitsByUser.get(u.id);
          const botCount = countByUser.get(u.id) || 0;
          const snap = evaluateBotCreation(u, botPolicy, limits, botCount, globalUsed);
          return {
            ...u,
            botCount,
            canCreateBotOverride: dbToCanCreateOverride(limits?.canCreateBot ?? null),
            maxBotsOverride: limits?.maxBots ?? null,
            effectiveCanCreateBot: snap.canCreate,
            effectiveMaxBots: snap.limit,
          };
        }),
      };
    }
    if (event.method === "POST" && path.length === 1)
      return { user: await auth.add(await bodyJSON(event, 4096)) };
    if (event.method === "POST" && path.length === 3 && path[2] === "update")
      return { user: await auth.update(path[1], await bodyJSON(event, 4096)) };
    if (event.method === "POST" && path.length === 3 && path[2] === "login") {
      const targetId = decodeURIComponent(path[1]);
      const result = await auth.impersonate(p, targetId);
      setHeader(event, "Cache-Control", "no-store");
      setLogin(event, result.token, result.principal.expiresAt);
      console.info(
        `[Vega] 管理员 ${p.user.username} (${p.user.id}) 一键登录切换到用户 ${result.principal.user.username} (${result.principal.user.id})`,
      );
      return publicSession(result.principal);
    }
    if (event.method === "POST" && path.length === 3 && path[2] === "bot-limits") {
      const targetId = decodeURIComponent(path[1]);
      const targetUser = await auth.user(targetId);
      check(targetUser, 404, "User not found");
      const patch = parseUserBotLimitsPatch(await bodyJSON(event, 4096));
      const saved = await store.upsertUserBotLimits(targetId, patch);
      // Do NOT revoke targetUser's web sessions — bot-limit changes apply immediately via SSE/DB without kicking out active users.
      engine.emit({ type: "bot_policy_changed", targetUser: targetId });
      const botCreation = await getBotCreationSnapshot(store, targetUser);
      return {
        userId: targetId,
        canCreateBotOverride: dbToCanCreateOverride(saved.canCreateBot),
        maxBotsOverride: saved.maxBots,
        effectiveCanCreateBot: botCreation.canCreate,
        effectiveMaxBots: botCreation.limit,
        botCreation,
      };
    }
    if (event.method === "GET" && path.length === 3 && path[2] === "employees") {
      const targetId = decodeURIComponent(path[1]);
      const targetUser = await auth.user(targetId);
      check(targetUser, 404, "User not found");
      const metaRows = await store.listEmployeeMeta(targetId);
      const employeeIds = metaRows.map((row) => row.id);
      const [countsByEmployee, allEmployees] = await Promise.all([
        store.employeeTaskCountsByEmployees(employeeIds),
        engine.employee.all(),
      ]);
      const loaded = new Map(allEmployees.map((emp) => [emp.employeeId, emp]));
      const employees = await Promise.all(
        metaRows.map(async (row) => {
          const emp = loaded.get(row.id);
          let sleeping = false;
          if (emp && !emp.deleting) {
            try {
              sleeping = Boolean((await emp.profile()).sleeping);
            } catch {}
          }
          const counts = countsByEmployee.get(row.id) || {
            activeTasks: 0,
            runningTasks: 0,
            inProgressTasks: 0,
            attentionTasks: 0,
            waitingTasks: 0,
          };
          return {
            id: row.id,
            name: row.name,
            ownerId: row.ownerId,
            createdAt: row.createdAt,
            sleeping,
            activeTasks: counts.activeTasks,
          };
        }),
      );
      return { userId: targetId, employees };
    }
    if (
      event.method === "POST" &&
      path.length === 5 &&
      path[2] === "employees" &&
      path[4] === "delete"
    ) {
      const targetId = decodeURIComponent(path[1]);
      const empId = decodeURIComponent(path[3]);
      check(
        getRequestURL(event).searchParams.get("confirmed") === "true",
        400,
        "请确认永久删除这位热心市民",
      );
      const targetUser = await auth.user(targetId);
      check(targetUser, 404, "User not found");
      const employee = (await engine.employee.all()).find(
        (item) => item.employeeId === empId,
      );
      check(employee, 404, "Employee not found");
      check(!employee.deleting, 409, "正在删除这位热心市民，请稍候");
      const profile = await employee.profile();
      check(profile.ownerId === targetId, 404, "Employee not found");
      check(
        !employee.busy.size &&
          !(profile.chatSession && engine.active.has(profile.chatSession)),
        409,
        "请先停止这位热心市民的任务和当前对话，再删除",
      );
      await engine.removeEmployee(employee.employeeId, async () => {
        const live = app().employeeLives.get(employee.employeeId);
        if (live) {
          await live.close();
          app().employeeLives.delete(employee.employeeId);
        }
      });
      engine.emit({ type: "bot_policy_changed", targetUser: targetId });
      return { ok: true, id: employee.employeeId, userId: targetId };
    }
    check(false, 404, "User management route not found");
  } catch (error) {
    httpError(error);
  }
}
