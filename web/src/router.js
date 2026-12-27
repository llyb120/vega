// A tiny history router: the address bar mirrors which page is open, so refresh and links land on it.
// Paths only describe the page; App.vue checks that the ids exist and are visible before opening them.
export const PAGES = ["workspace", "resources", "usage", "browser", "experiences", "debug", "settings", "account"];
export const ADMIN_PAGES = ["browser", "debug"];
/** Page sub-views kept in the path: a fixed list, or any id (the selected item) when true. */
const PAGE_SUBS = { settings: ["providers", "scenes", "scheduler", "token-budget", "vault", "external-mcp", "principles", "triggers"], debug: true, experiences: true };
const pageSub = (page, sub) => PAGE_SUBS[page] === true || PAGE_SUBS[page]?.includes(sub);
export const EMPLOYEE_TABS = ["tasks", "intent", "artifacts", "intentions", "schedule", "browser", "memories", "capabilities", "settings", "sharing", "experience"];
/** First path segments that are app pages; the server answers these with index.html. */
export const ROUTE_ROOTS = ["employees", "groups", "chat", ...PAGES];

const decode = (part) => { try { return decodeURIComponent(part); } catch { return part; } };
const encode = encodeURIComponent;

/** "/employees/e1/tasks/t1" → { view: "employee", employee: "e1", tab: "tasks", task: "t1" }. Unknown paths → the default page. */
export function parseRoute(href = "/") {
  const url = new URL(href, "http://x");
  const [root, id, sub, extra, ...rest] = url.pathname.split("/").filter(Boolean).map(decode);
  // Old mention links: /?employee=ID
  if (!root) { const old = url.searchParams.get("employee"); return old ? { view: "employee", employee: old } : { view: "employee" }; }
  if (root === "employees") {
    if (!id || rest.length) return { view: "employee", ...(id ? { employee: id } : {}) };
    if (id === "new" && !sub) return { view: "employee", creating: true };
    if (sub === "intent" && extra && extra.length<=128 && !/[\u0000-\u001f\/]/.test(extra)) return { view:"employee",employee:id,tab:"intent",matter:extra };
    if (sub === "tasks" && extra) return { view: "employee", employee: id, tab: "tasks", task: extra };
    if (sub === "sessions" && extra) return { view: "employee", employee: id, session: extra };
    if (EMPLOYEE_TABS.includes(sub) && !extra) return { view: "employee", employee: id, tab: sub };
    return { view: "employee", employee: id };
  }
  if (root === "groups" && id && id !== "new" && sub === "tasks" && extra && (rest.length === 1 || (rest.length === 3 && rest[1] === "sessions")))
    return { view: "group", group: id, groupTask: { employeeId: extra, taskId: rest[0], ...(rest[2] ? { session: rest[2] } : {}) } };
  // Opening the task list or member panel alone doesn't change the URL.
  if (root === "groups" && id && !extra) return { view: "group", group: id === "new" ? "" : id };
  if (root === "chat" && !sub) return id ? { view: "chat", session: id } : { view: "chat" };
  if (PAGES.includes(root) && !sub) return { view: root, ...(id && pageSub(root, id) ? { sub: id } : {}) };
  return { view: "employee" };
}

/** The inverse of parseRoute for the page state App.vue holds. */
export function formatRoute(route) {
  const { view, employee, creating, tab, task, session, group, groupTask, sub, matter } = route;
  if (view === "employee") {
    if (creating) return "/employees/new";
    if (!employee) return "/";
    const base = "/employees/" + encode(employee);
    if (tab === "intent" && matter && matter.length<=128 && !/[\u0000-\u001f\/]/.test(matter)) return base + "/intent/" + encode(matter);
    if (tab === "intent") return base + "/intent";
    if (tab==="artifacts"||tab==="intentions") return base+"/"+tab;
    if (session) return base + "/sessions/" + encode(session);
    if (tab === "tasks" && task) return base + "/tasks/" + encode(task);
    return EMPLOYEE_TABS.includes(tab) ? base + "/" + tab : base;
  }
  if (view === "group") {
    if (!group) return "/groups/new";
    const base = "/groups/" + encode(group);
    if (!groupTask?.employeeId || !groupTask.taskId) return base;
    const taskPath = base + "/tasks/" + encode(groupTask.employeeId) + "/" + encode(groupTask.taskId);
    return groupTask.session ? taskPath + "/sessions/" + encode(groupTask.session) : taskPath;
  }
  if (view === "chat") return session ? "/chat/" + encode(session) : "/chat";
  if (!PAGES.includes(view)) return "/";
  return "/" + view + (sub && pageSub(view, sub) ? "/" + encode(sub) : "");
}

export const employeePath = (id) => "/employees/" + encode(id);
