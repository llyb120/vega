import type { ServerTabPool } from "./server-tab-pool";
import { tabScope } from "./server-tab-pool";
import type { Chrome } from "./chrome";
import type { Session } from "./store";
import type { TaskBrowserTabs } from "./task-browser-tabs";
import { normalizeAction } from "./browser-actions";
import { assert, httpURL, type Obj } from "./util";

const consumed = new WeakSet<object>();
const screenshotOptions = {
  fullPage: false,
  scope: "viewport",
  maxEdge: 1568,
  maxItems: 1,
  maxTextChars: 0,
  feedback: "screenshot",
};
export const remoteKeys = [
  "Enter",
  "Tab",
  "Shift+Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Space",
  "Ctrl+A",
  "Ctrl+Z",
  "Ctrl+Y",
];
export function assertBrowserConnected(chrome: Chrome, tabTag: unknown) {
  assert(
    typeof tabTag === "string" && tabTag.length > 0 && tabTag.length <= 200,
    "请从浏览器列表选择标签页",
  );
  assert(
    chrome.bridge.status().connected,
    "浏览器扩展已断开，请刷新标签页列表",
  );
}
export async function browserTarget(chrome: Chrome, tabTag: unknown) {
  assertBrowserConnected(chrome, tabTag);
  const { tabs } = await chrome.bridge.request("tabs", {});
  const tab = tabs.find((t: Obj) => t.tag === tabTag);
  assert(tab, "标签页已关闭或浏览器已变化，请刷新列表");
  assert(
    tab.controllable === true && /^(https?:\/\/|about:blank$)/i.test(tab.url),
    "此浏览器页面不可操作，请选择HTTP(S)标签页",
  );
  return tab as Obj;
}
function screenshotResult(observed: Obj, tab: Obj) {
  const image = observed.images?.[0],
    page = observed.pages?.[0];
  return {
    tabTag: observed.tabTag || tab.tag,
    title: page?.title || tab.title,
    url: page?.url || tab.url,
    capturedAt: Date.now(),
    snapshotId: observed.snapshotId,
    editable:
      observed.pages?.some((page: Obj) => page.focus?.editable) === true,
    image: image
      ? { url: image.url, width: image.pixelWidth, height: image.pixelHeight }
      : undefined,
  };
}

const mapTab = ({ tag, title, url, controllable, incognito, active, windowId }: Obj) => ({
  tag,
  title,
  url,
  controllable,
  incognito,
  active,
  windowId,
});

export async function browserTabs(chrome: Chrome) {
  return chrome.gate.run(async () => {
    await chrome.bridge.start();
    const status = chrome.bridge.status();
    const tabs: Obj[] = status.connected
      ? (await chrome.bridge.request("tabs", {})).tabs
      : [];
    return {
      ...status,
      tabs: tabs.map(mapTab),
    };
  });
}

export type TaskTabHint = {
  id: string;
  waitingAssist?: { browser?: { tabTag?: string; url?: string } };
};

/**
 * List only the live browser tabs related to a specific task:
 * - Tabs tracked in TaskBrowserTabs for this taskId
 * - Tab explicitly referenced by task.waitingAssist.browser (tag, or fallback URL match if no seed tag is live)
 * - Child tabs opened via openerTag from any of this task's tabs
 * Tabs owned by another active/waiting task are always excluded.
 */
export async function taskBrowserTabs(
  chrome: Chrome | undefined,
  task: TaskTabHint,
  taskTabs: TaskBrowserTabs,
) {
  if (!chrome || !chrome.bridge.status().connected) {
    return {
      connected: false,
      browser: "",
      tabs: [] as ReturnType<typeof mapTab>[],
      totalTabs: 0,
      scope: "task" as const,
    };
  }
  return chrome.gate.run(async () => {
    const status = chrome.bridge.status();
    const allTabs: Obj[] = status.connected
      ? (await chrome.bridge.request("tabs", {})).tabs || []
      : [];
    const allTags = allTabs.map((t) => String(t?.tag || "")).filter(Boolean);
    const [trackedTags, blocked] = await Promise.all([
      taskTabs.tagsFor(task.id),
      taskTabs.blockedTags(allTags, task.id),
    ]);
    const related = new Set<string>();
    for (const tag of trackedTags) {
      if (tag && !blocked.has(tag)) related.add(tag);
    }
    const assistBrowser = task.waitingAssist?.browser;
    if (assistBrowser?.tabTag && !blocked.has(assistBrowser.tabTag)) {
      related.add(assistBrowser.tabTag);
    }
    const hasLiveSeed = allTabs.some((t) => related.has(String(t?.tag || "")));
    if (!hasLiveSeed && assistBrowser?.url) {
      const exact = allTabs.find((t) => !blocked.has(String(t?.tag || "")) && t.url === assistBrowser.url);
      if (exact?.tag) {
        related.add(String(exact.tag));
      } else {
        try {
          const want = new URL(assistBrowser.url);
          const byPath = allTabs.find((t) => {
            if (blocked.has(String(t?.tag || ""))) return false;
            try {
              const u = new URL(String(t.url || ""));
              return u.origin === want.origin && u.pathname === want.pathname;
            } catch {
              return false;
            }
          });
          if (byPath?.tag) related.add(String(byPath.tag));
        } catch {}
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const tab of allTabs) {
        const tag = String(tab?.tag || "");
        const opener = typeof tab?.openerTag === "string" ? tab.openerTag : "";
        if (!tag || !opener || related.has(tag) || blocked.has(tag)) continue;
        if (related.has(opener)) {
          related.add(tag);
          changed = true;
        }
      }
    }
    const filtered = allTabs.filter((t) => related.has(String(t?.tag || "")));
    return {
      ...status,
      tabs: filtered.map(mapTab),
      totalTabs: allTabs.length,
      scope: "task" as const,
    };
  });
}

export async function openTaskBrowserTab(
  chrome: Chrome,
  session: Session,
  taskTabs: TaskBrowserTabs,
  rawUrl?: unknown,
  admission?: {pool:ServerTabPool; profile:string; actor:string; request:string; signal:AbortSignal; authorize:()=>Promise<boolean>},
) {
  let url = "about:blank";
  if (rawUrl !== undefined && rawUrl !== null && String(rawUrl).trim() !== "") {
    assert(typeof rawUrl === "string" && rawUrl.length <= 8192, "请输入有效的 HTTP(S) 网址");
    url = httpURL(rawUrl.trim()).href;
  }
  let opened: Obj | undefined;
  const physicalOpen = async (assertCurrent?:()=>void) => {
    assert(chrome.bridge.status().connected, "浏览器扩展未连接，请稍后重试");
    assertCurrent?.();
    opened = await chrome.bridge.request("open", url === "about:blank" ? {} : { url }, admission?.signal,undefined,assertCurrent?{managedTabAdmission:true}:undefined);
    return String(opened?.tabTag || "");
  };
  if (admission) {
    // Never park a queued call inside chrome.gate, the bridge command queue, or a Store transaction.
    // The extension itself serializes physical creates on its global:open lane.
    const tag=await admission.pool.open({
      ...admission, owner:admission.profile,
      scope:tabScope(admission.actor,session.employeeId || "",session.taskId || "",session.id),signature:tabScope(url),
    }, physicalOpen);
    opened ??= {tabTag:tag};
  } else {
    await chrome.gate.run(async()=>{await chrome.bridge.start();await physicalOpen();});
  }
  const tabTag = String(opened?.tabTag || "");
  assert(tabTag, "新建标签页失败，未获得标签标识");
  await taskTabs.attachForTask(session, tabTag, true);
  const tabs: Obj[] = Array.isArray(opened?.tabs) ? opened!.tabs : [];
  const created = tabs.find((t) => t.tag === tabTag) || {
    tag: tabTag,
    title: url === "about:blank" ? "新标签页" : url,
    url,
    controllable: true,
    active: true,
  };
  return {
    connected: true,
    tabTag,
    tab: mapTab(created),
  };
}

export async function browserScreenshot(
  chrome: Chrome,
  owner: string,
  tabTag: unknown,
) {
  assert(
    typeof tabTag === "string" && tabTag.length > 0 && tabTag.length <= 200,
    "Choose a tab from the current browser list",
  );
  return chrome.tabGate(tabTag).run(async () => {
    const tab = await browserTarget(chrome, tabTag);
    await chrome.protectTab?.(tab.tag);
    const observed = await chrome.feedback(
      owner,
      tabTag,
      screenshotOptions,
      "screenshot",
    );
    const result = screenshotResult(observed, tab);
    assert(result.image, "浏览器未返回截图，请等待页面加载后刷新");
    return { ...result, image: result.image };
  });
}

export async function browserControl(chrome: Chrome, owner: string, args: Obj) {
  assert(
    args &&
      typeof args === "object" &&
      Object.keys(args).every((key) =>
        ["tabTag", "snapshotId", "action"].includes(key),
      ),
    "远程操作参数无效",
  );
  assert(
    typeof args.snapshotId === "string" &&
      args.snapshotId.length > 0 &&
      args.snapshotId.length <= 200,
    "请刷新截图后操作",
  );
  const raw = args.action;
  assert(
    raw && typeof raw === "object" && !Array.isArray(raw),
    "请选择一种远程操作",
  );
  const navigation = ["goto", "back", "forward", "reload"].includes(raw.action);
  let action: Obj;
  if (navigation) {
    assert(
      Object.keys(raw).every((key) =>
        ["action", ...(raw.action === "goto" ? ["url"] : [])].includes(key),
      ),
      "导航参数无效",
    );
    action = { action: raw.action };
    if (raw.action === "goto") {
      assert(
        typeof raw.url === "string" && raw.url.length <= 8192,
        "请输入HTTP(S)网址",
      );
      action.url = httpURL(raw.url).href;
    }
  } else {
    assert(
      ["click_at", "drag", "scroll_at", "type", "press"].includes(raw.action),
      "不支持此远程操作",
    );
    action = normalizeAction(raw);
    if (action.action === "press")
      assert(remoteKeys.includes(action.key), "不支持此按键");
    if (action.action === "type") assert(action.text.length > 0, "请输入文字");
  }
  return chrome.tabGate(String(args.tabTag)).run(async () => {
    const tab = await browserTarget(chrome, args.tabTag),
      key = owner + ":" + tab.tag,
      o = chrome.observations.get(key);
    await chrome.protectTab?.(tab.tag);
    assert(
      o &&
        o.id === args.snapshotId &&
        Date.now() - o.captured <= 180000 &&
        !consumed.has(o),
      "截图已变化、过期或已经操作过，请刷新截图",
    );
    assert(
      o.screenshot &&
        !o.fullPage &&
        o.images.length === 1 &&
        !o.images[0].readOnlyImage,
      "请使用当前视口截图操作",
    );
    const image = o.images[0];
    for (const [x, y] of action.action === "drag"
      ? [
          [action.x, action.y],
          [action.to_x, action.to_y],
        ]
      : ["click_at", "scroll_at"].includes(action.action)
        ? [[action.x, action.y]]
        : [])
      assert(
        x >= 0 && y >= 0 && x < image.pixelWidth && y < image.pixelHeight,
        "操作位置超出截图",
      );
    const signal = AbortSignal.timeout(30000),
      page = o.pages[0];
    const current = await chrome.evaluate(
      tab.tag,
      o.frames[0],
      `__novaWebview.evaluate("__novaWebview.stamp()",${JSON.stringify(page.document)},${JSON.stringify(page.url)})`,
      signal,
    );
    assert(
      current?.status === "executed" && current.value === page.stamp,
      "网页或视口已变化，请刷新截图后操作",
    );
    if (action.action === "press") {
      for (const [i, frame] of o.frames.entries())
        if (await chrome.frameFocused(o, i)) {
          const focus = await chrome.evaluate(
            tab.tag,
            frame,
            "__novaWebview.inputState()",
            signal,
          );
          assert(
            focus.identity === o.pages[i].focus?.identity,
            "网页焦点已变化，请刷新截图后按键",
          );
        }
    }
    // Consume before sending any input: a lost HTTP response must never replay a click or submission.
    consumed.add(o);
    let result: Obj;
    try {
      result = await chrome.inner(
        owner,
        process.cwd(),
        {
          ...screenshotOptions,
          tabTag: tab.tag,
          snapshotId: o.id,
          imageId: image.imageId,
          ...(navigation
            ? {
                operation: action.action,
                ...(action.url ? { url: action.url } : {}),
                observe: "screenshot",
              }
            : { operation: "act", action }),
        },
        signal,
      );
      if (navigation)
        result = {
          status: "executed",
          inputAttempted: true,
          completedActions: 1,
          ...result,
        };
    } catch (e: any) {
      result = {
        status: "needs_review",
        inputAttempted: true,
        reason: e.message,
      };
      try {
        Object.assign(
          result,
          await chrome.feedback(
            owner,
            tab.tag,
            screenshotOptions,
            "screenshot",
          ),
        );
      } catch (error: any) {
        result.observationError = error.message;
      }
    }
    if (result.inputAttempted) {
      for (const [otherKey, observation] of chrome.observations)
        if (
          !otherKey.startsWith(owner + ":") &&
          [tab.tag, result.tabTag].includes(observation.tabTag)
        )
          chrome.observations.delete(otherKey);
    }
    return {
      ...screenshotResult(result, tab),
      status: result.status,
      inputAttempted: result.inputAttempted,
      reason: result.reason || result.observationError,
      openedTabs: result.openedTabs?.map(
        ({ tag, title, url, controllable, active }: Obj) => ({
          tag,
          title,
          url,
          controllable,
          active,
        }),
      ),
    };
  });
}
