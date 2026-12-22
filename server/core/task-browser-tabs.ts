import type { Chrome } from "./chrome";
import type { Session, Store } from "./store";

const TABS = "task-browser-tab", INDEX = "task-browser-tabs";
export const taskTabsFinished = (status: string) => ["done", "cancelled", "sealed"].includes(status);
export const taskTabsProtected = (status: string) =>
  ["running", "queued", "recovering", "deferred", "background_wait", "waiting", "approval", "review_paused"].includes(status);
/** Default max idle time to keep a server Chromium alive solely for human-waiting (`waiting`/`approval`) task tabs. */
export const DEFAULT_WAITING_BROWSER_GRACE_MS = 2 * 60 * 60 * 1000;

function defaultWaitingBrowserGraceMs() {
  const raw = Number(process.env.VEGA_BROWSER_WAITING_IDLE_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : DEFAULT_WAITING_BROWSER_GRACE_MS;
}
type OwnedTab = {
  taskId: string;
  tag: string;
  session: Session;
  shared?: boolean;
  closing?: boolean;
  phaseSessionId?: string;
  pinned?: boolean;
};

/** Only tabs known to have been created by a task or specialist phase are candidates for cleanup. */
export class TaskBrowserTabs {
  private pending = new Set<string>();
  private running = new Map<string, Promise<void>>();
  private held = new Map<string, number>();
  private phaseTabs = new Map<string, Map<string, { session: Session; shared?: boolean; pinned?: boolean }>>();
  private stopped = false;
  constructor(
    private store: Store,
    private browser: (session: Session) => Promise<Chrome | undefined>,
    private release: (session: Session) => Promise<void>,
    private busy: (taskId: string, employeeId: string) => boolean,
  ) {}

  private snapshotSession(session: Session): Session {
    // Keep the browser's location at creation: the task can later be handed to another machine.
    const {
      id,
      title,
      cwd,
      taskId,
      employeeId,
      ownerId,
      localAgent,
      localBrowser,
      clientId,
      browserClientId,
      localPlatform,
      phaseRole,
      phaseParent,
      createdAt,
    } = session;
    return {
      id,
      title,
      cwd,
      taskId,
      employeeId,
      ownerId,
      localAgent,
      localBrowser,
      clientId,
      browserClientId,
      localPlatform,
      ...(phaseRole ? { phaseRole } : {}),
      ...(phaseParent ? { phaseParent } : {}),
      createdAt,
    };
  }

  private async isTaskProtected(taskId: string, employeeId?: string): Promise<boolean> {
    const row = await this.store.employeeTask(taskId);
    if (!row) return !!(employeeId && this.busy(taskId, employeeId));
    return taskTabsProtected(row.task.status) || !!row.task.backgroundWait || this.busy(taskId, row.employee);
  }

  async ownerOf(tag: string, requesterTaskId: string | undefined): Promise<string | undefined> {
    if (!tag) return undefined;
    const current = await this.store.object<OwnedTab>(TABS, tag);
    if (!current || current.closing || (requesterTaskId && current.taskId === requesterTaskId)) return undefined;
    return (await this.isTaskProtected(current.taskId, current.session.employeeId)) ? current.taskId : undefined;
  }

  async blockedTags(tags: string[], requesterTaskId: string | undefined): Promise<Set<string>> {
    const blocked = new Set<string>();
    if (!tags.length) return blocked;
    const cache = new Map<string, boolean>();
    for (const tag of tags) {
      if (!tag) continue;
      const current = await this.store.object<OwnedTab>(TABS, tag);
      if (!current || current.closing || (requesterTaskId && current.taskId === requesterTaskId)) continue;
      let protectedOwner = cache.get(current.taskId);
      if (protectedOwner === undefined) {
        protectedOwner = await this.isTaskProtected(current.taskId, current.session.employeeId);
        cache.set(current.taskId, protectedOwner);
      }
      if (protectedOwner) blocked.add(tag);
    }
    return blocked;
  }

  private async attach(session: Session, tag: string, shared: boolean) {
    const taskId = session.taskId;
    if (!taskId || !tag || tag.length > 200) return;
    const saved = this.snapshotSession(session);
    await this.store.transaction(async () => {
      const existing = await this.store.object<OwnedTab>(TABS, tag);
      if (existing) {
        if (existing.taskId === taskId) return;
        if (await this.isTaskProtected(existing.taskId, existing.session.employeeId)) return;
        const oldIndex = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, existing.taskId);
        if (oldIndex) {
          oldIndex.tags = oldIndex.tags.filter((value) => value !== tag);
          if (oldIndex.tags.length) await this.store.save(INDEX, existing.taskId, oldIndex);
          else await this.store.remove(INDEX, existing.taskId);
        }
      }
      const index = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, taskId);
      const tags = index?.tags.includes(tag) ? index.tags : [...(index?.tags || []), tag];
      await this.store.save(TABS, tag, {
        taskId,
        tag,
        session: saved,
        ...(shared ? { shared: true } : {}),
        ...(!shared && session.phaseRole ? { phaseSessionId: session.id } : {}),
      } satisfies OwnedTab);
      await this.store.save(INDEX, taskId, { taskId, tags });
    });
  }

  async opened(session: Session, tag: string) {
    if (session.phaseRole && tag && tag.length <= 200) {
      let set = this.phaseTabs.get(session.id);
      if (!set) this.phaseTabs.set(session.id, (set = new Map()));
      if (!set.has(tag)) set.set(tag, { session: this.snapshotSession(session) });
    }
    await this.attach(session, tag, false);
  }

  /** Attach an existing or user-opened tab to a task; defaults to shared so auto-cleanup won't close it unexpectedly. */
  async attachForTask(session: Session, tag: string, shared = true) {
    await this.attach(session, tag, shared);
  }

  /** Return all non-closing tab tags currently tracked for a task. */
  async tagsFor(taskId: string): Promise<string[]> {
    if (!taskId) return [];
    const index = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, taskId);
    if (!index?.tags?.length) return [];
    const tags: string[] = [];
    for (const tag of index.tags) {
      if (!tag) continue;
      const current = await this.store.object<OwnedTab>(TABS, tag);
      if (current && current.taskId === taskId && !current.closing) tags.push(tag);
    }
    return tags;
  }

  /**
   * Check whether a server-private Chromium (`profileKey`, e.g. `user_<ownerId>`) currently holds at least
   * one live tab owned by an active or waiting task (`running`, `deferred` via `task_wait`, or a recent
   * `waiting`/`approval` pause) so idle process reclamation does not kill in-progress browser state mid-task.
   *
   * Uses a silent `tabs` probe (`touchActivity: false`) only when candidate tabs exist so idle timers are
   * never artificially reset once protected tabs close or tasks finish.
   */
  async hasProtectedServerTabs(
    profileKey: string,
    chrome: Chrome | undefined,
    opts?: {
      now?: number;
      lastUsedAt?: number;
      waitingGraceMs?: number;
      profileKeyForSession?: (session: Session) => string | undefined;
    },
  ): Promise<boolean> {
    if (!profileKey || !chrome || !chrome.bridge.status().connected) return false;
    const matchesProfile = (session: Session | undefined): boolean => {
      if (!session || session.localBrowser) return false;
      if (opts?.profileKeyForSession) return opts.profileKeyForSession(session) === profileKey;
      if (session.ownerId) return `user_${session.ownerId}` === profileKey;
      return session.employeeId === profileKey;
    };
    const candidates = (await this.store.objects<OwnedTab>(TABS)).filter(
      (tab) => !tab.closing && tab.tag && tab.taskId && matchesProfile(tab.session),
    );
    if (!candidates.length) return false;

    const now = opts?.now ?? Date.now();
    const idleMs = opts?.lastUsedAt !== undefined ? Math.max(0, now - opts.lastUsedAt) : 0;
    const waitingGraceMs = opts?.waitingGraceMs ?? defaultWaitingBrowserGraceMs();
    const keepByTask = new Map<string, boolean>();
    for (const tab of candidates) {
      if (keepByTask.has(tab.taskId)) continue;
      const row = await this.store.employeeTask(tab.taskId);
      let keep = false;
      if (!row) {
        keep = Boolean(tab.session.employeeId && this.busy(tab.taskId, tab.session.employeeId));
      } else if (this.busy(tab.taskId, row.employee) || row.task.backgroundWait) {
        keep = true;
      } else {
        const status = row.task.status;
        if (["running", "queued", "recovering", "background_wait"].includes(status)) {
          keep = true;
        } else if (status === "deferred") {
          const idleScheduleTemplate = Boolean(
            row.task.schedule &&
            !row.task.scheduleTemplateId &&
            row.task.deferKind !== "task_wait" &&
            !row.task.waitStreak,
          );
          keep = row.task.deferKind !== "reschedule" && !idleScheduleTemplate;
        } else if (status === "waiting" || status === "approval" || status === "review_paused") {
          keep = idleMs < waitingGraceMs;
        }
      }
      keepByTask.set(tab.taskId, keep);
    }

    const protectedCandidates = candidates.filter((tab) => keepByTask.get(tab.taskId));
    if (!protectedCandidates.length) return false;

    try {
      const res = await chrome.bridge.request(
        "tabs",
        {},
        AbortSignal.timeout(3000),
        undefined,
        { touchActivity: false },
      );
      const liveTabs: Array<{ tag?: string }> = Array.isArray(res?.tabs) ? res.tabs : [];
      const liveTags = new Set(liveTabs.map((t) => String(t?.tag || "")).filter(Boolean));
      return protectedCandidates.some((tab) => liveTags.has(tab.tag));
    } catch {
      return chrome.bridge.status().connected;
    }
  }

  /** A person inspecting or controlling a task-created page takes it out of automatic cleanup without releasing task lock. */
  async protect(tag: string) {
    if (!tag) return;
    for (const map of this.phaseTabs.values()) {
      const entry = map.get(tag);
      if (entry) entry.shared = true;
    }
    const current = await this.store.object<OwnedTab>(TABS, tag);
    if (!current || current.shared) return;
    await this.store.transaction(async () => {
      const latest = await this.store.object<OwnedTab>(TABS, tag);
      if (latest && !latest.shared) await this.store.save(TABS, tag, { ...latest, shared: true });
    });
  }

  /** Pin a phase-opened tab so phase-exit cleanup preserves it (task-completion cleanup still applies unless shared). */
  async pin(tag: string) {
    if (!tag) return;
    for (const map of this.phaseTabs.values()) {
      const entry = map.get(tag);
      if (entry) entry.pinned = true;
    }
    const current = await this.store.object<OwnedTab>(TABS, tag);
    if (!current || current.pinned) return;
    await this.store.transaction(async () => {
      const latest = await this.store.object<OwnedTab>(TABS, tag);
      if (latest && !latest.pinned) await this.store.save(TABS, tag, { ...latest, pinned: true });
    });
  }

  async closed(taskId: string | undefined, tag: string) {
    if (!tag) return;
    for (const [phaseId, map] of this.phaseTabs) {
      map.delete(tag);
      if (map.size === 0) this.phaseTabs.delete(phaseId);
    }
    const current = await this.store.object<OwnedTab>(TABS, tag);
    if (current && (!taskId || current.taskId === taskId)) await this.forget(current.taskId, tag);
  }

  /**
   * Track tab usage for a task or session:
   * - Active/waiting/sleeping task tabs cannot be hijacked by another task or non-task session.
   * - Pre-existing unowned tabs are reserved (`shared: true`) while the task is active so it will never auto-close them,
   *   yet other tasks cannot hijack them until this task ends.
   * - Tabs of ended tasks (e.g. stopped/failed/done before cleanup) can be taken over (`shared: true` preserves them).
   */
  async used(owner: Session | string | undefined, tag: string) {
    if (!tag) return;
    if (owner === undefined) {
      await this.protect(tag);
      return;
    }
    const taskId = typeof owner === "string" ? owner : owner.taskId;
    const session = typeof owner === "object" ? owner : undefined;
    const current = await this.store.object<OwnedTab>(TABS, tag);
    if (current) {
      if (taskId && current.taskId === taskId) return;
      if (!current.closing && await this.isTaskProtected(current.taskId, current.session.employeeId)) {
        throw Error(`标签 ${tag} 正由另一个未完成/等待中的任务（${current.taskId}）占用，不能跨任务抢占；请用 browser_tabs(action="open") 新开你自己的独立标签，或只操作本任务已打开的标签。`);
      }
      if (session?.taskId) {
        await this.attach(session, tag, true);
        return;
      }
      if (!current.shared) {
        await this.store.transaction(async () => {
          const latest = await this.store.object<OwnedTab>(TABS, tag);
          if (latest && !latest.shared && latest.taskId !== taskId) await this.store.save(TABS, tag, { ...latest, shared: true });
        });
      }
      return;
    }
    if (session?.taskId) {
      await this.attach(session, tag, true);
    }
  }

  private async forget(taskId: string, tag: string) {
    for (const [phaseId, map] of this.phaseTabs) {
      map.delete(tag);
      if (map.size === 0) this.phaseTabs.delete(phaseId);
    }
    await this.store.transaction(async () => {
      const current = await this.store.object<OwnedTab>(TABS, tag);
      if (current?.taskId === taskId) await this.store.remove(TABS, tag);
      const index = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, taskId);
      if (!index) return;
      index.tags = index.tags.filter((value) => value !== tag);
      if (index.tags.length) await this.store.save(INDEX, taskId, index);
      else await this.store.remove(INDEX, taskId);
    });
  }

  async hold(taskId: string) {
    this.held.set(taskId, (this.held.get(taskId) || 0) + 1);
    await this.running.get(taskId);
    return () => {
      const count = (this.held.get(taskId) || 1) - 1;
      if (count) this.held.set(taskId, count);
      else {
        this.held.delete(taskId);
        if (this.pending.has(taskId)) this.finish(taskId);
      }
    };
  }
  finish(taskId: string) {
    if (this.stopped) return;
    this.pending.add(taskId);
    if (this.held.has(taskId)) return;
    const current = this.running.get(taskId);
    if (current) {
      void current.then(() => { if (!this.stopped && this.pending.has(taskId)) this.finish(taskId); });
      return;
    }
    const work = this.cleanup(taskId).catch((error) => {
      this.pending.add(taskId);
      console.warn("[Vega] task tab cleanup deferred:", String(error?.message || error));
    }).finally(() => { this.running.delete(taskId); });
    this.running.set(taskId, work);
  }
  retry() { if (!this.stopped) for (const taskId of this.pending) this.finish(taskId); }
  async dropEmployee(employeeId: string, taskIds: string[] = []) {
    const targets = new Set(taskIds.filter(Boolean));
    for (const tab of await this.store.objects<OwnedTab>(TABS)) {
      if (tab.session?.employeeId === employeeId && tab.taskId) targets.add(tab.taskId);
    }
    for (const taskId of targets) {
      this.pending.delete(taskId);
      const index = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, taskId);
      for (const tag of index?.tags || []) {
        const tab = await this.store.object<OwnedTab>(TABS, tag);
        if (tab && tab.taskId === taskId && !tab.shared && !tab.closing) {
          let chrome: Chrome | undefined;
          try {
            chrome = await this.browser(tab.session);
            if (chrome && chrome.bridge.status().connected) {
              const signal = AbortSignal.timeout(5000);
              await chrome.inner(tab.session.id, tab.session.cwd, { operation: "close_tab", tabTag: tag }, signal).catch(() => {});
            }
          } catch { /* best effort when browser is offline */ }
          finally { if (chrome) await this.release(tab.session).catch(() => {}); }
        }
        await this.forget(taskId, tag);
      }
      await this.store.remove(INDEX, taskId);
    }
  }
  async restore() {
    for (const index of await this.store.objects<{ taskId: string }>(INDEX)) this.finish(index.taskId);
  }
  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.running.values()]);
  }

  /** Return all non-shared, non-pinned, non-closing ephemeral tab tags currently tracked for a phase session. */
  async phaseTagsFor(phaseSessionId: string): Promise<string[]> {
    if (!phaseSessionId) return [];
    const tags = new Set<string>();
    const mem = this.phaseTabs.get(phaseSessionId);
    if (mem) {
      for (const [tag, entry] of mem) {
        if (!entry.shared && !entry.pinned) tags.add(tag);
      }
    }
    for (const tab of await this.store.objects<OwnedTab>(TABS)) {
      if (tab.phaseSessionId === phaseSessionId && !tab.shared && !tab.pinned && !tab.closing) {
        tags.add(tab.tag);
      }
    }
    return [...tags];
  }

  /**
   * Close ephemeral (non-shared, non-pinned) browser tabs opened during a specific specialist phase
   * so finished/errored phases do not leak active tabs until task completion.
   */
  async closePhaseTabs(
    phaseSessionId: string,
    opts?: { keepTags?: Iterable<string> },
  ): Promise<string[]> {
    if (!phaseSessionId || this.stopped) return [];
    const keep = new Set(opts?.keepTags || []);
    const candidates = new Map<string, { session: Session; shared?: boolean; pinned?: boolean; closing?: boolean; taskId?: string }>();
    const mem = this.phaseTabs.get(phaseSessionId);
    if (mem) {
      for (const [tag, entry] of mem) {
        candidates.set(tag, {
          session: entry.session,
          shared: entry.shared,
          pinned: entry.pinned,
          taskId: entry.session.taskId,
        });
      }
      // Preserve explicitly kept/pinned/shared entries so a paused/login-blocked non-task phase still cleans up on resumed exit.
      for (const [tag, entry] of [...mem]) {
        if (!keep.has(tag) && !entry.shared && !entry.pinned) mem.delete(tag);
      }
      if (mem.size === 0) this.phaseTabs.delete(phaseSessionId);
    }
    for (const tab of await this.store.objects<OwnedTab>(TABS)) {
      if (tab.phaseSessionId !== phaseSessionId) continue;
      const existing = candidates.get(tab.tag);
      candidates.set(tab.tag, {
        session: tab.session,
        shared: Boolean(existing?.shared || tab.shared),
        pinned: Boolean(existing?.pinned || tab.pinned),
        closing: Boolean(tab.closing),
        taskId: tab.taskId,
      });
    }

    const closedTags: string[] = [];
    for (const [tag, candidate] of candidates) {
      if (keep.has(tag) || candidate.shared || candidate.pinned || candidate.closing) continue;
      let chrome: Chrome | undefined;
      try {
        chrome = await this.browser(candidate.session);
        if (!chrome || !chrome.bridge.status().connected) continue;
        await chrome.tabGate(tag).run(async () => {
          const stored = candidate.taskId ? await this.store.object<OwnedTab>(TABS, tag) : undefined;
          if (candidate.taskId) {
            if (!stored || stored.taskId !== candidate.taskId || stored.shared || stored.pinned || stored.closing) {
              return;
            }
            if (stored.phaseSessionId && stored.phaseSessionId !== phaseSessionId) return;
          }
          const activeOwner = chrome!.tabOwners.get(tag);
          if (activeOwner && activeOwner !== phaseSessionId) return;
          const signal = AbortSignal.timeout(5000);
          const { tabs } = await chrome!.bridge.request("tabs", {}, signal);
          if (!tabs.some((item: { tag: string }) => item.tag === tag)) {
            if (candidate.taskId) await this.forget(candidate.taskId, tag);
            return;
          }
          if (stored) {
            await this.store.save(TABS, tag, { ...stored, closing: true });
          }
          try {
            await chrome!.inner(
              candidate.session.id,
              candidate.session.cwd,
              { operation: "close_tab", tabTag: tag },
              signal,
            );
            closedTags.push(tag);
          } catch (error) {
            console.warn(
              "[Vega] phase tab close unconfirmed; not replaying:",
              String((error as Error)?.message || error),
            );
          }
          if (candidate.taskId) await this.forget(candidate.taskId, tag);
        });
      } catch (error) {
        console.warn(
          "[Vega] phase tab cleanup skipped:",
          String((error as Error)?.message || error),
        );
      } finally {
        if (chrome) await this.release(candidate.session).catch(() => {});
      }
    }
    return closedTags;
  }

  private async state(taskId: string, employeeId?: string) {
    const row = await this.store.employeeTask(taskId);
    if (!row) return employeeId && this.busy(taskId, employeeId) ? "busy" : "ended";
    if (!taskTabsFinished(row.task.status) || !!row.task.backgroundWait) return "active";
    return this.busy(taskId, row.employee) ? "busy" : "ended";
  }
  private async cleanup(taskId: string) {
    this.pending.delete(taskId);
    const state = await this.state(taskId);
    if (state === "busy") { this.pending.add(taskId); return; }
    if (state === "active") return;
    const index = await this.store.object<{ taskId: string; tags: string[] }>(INDEX, taskId);
    for (const tag of index?.tags || []) {
      const tab = await this.store.object<OwnedTab>(TABS, tag);
      if (!tab || tab.taskId !== taskId || tab.shared || tab.closing) {
        await this.forget(taskId, tag);
        continue;
      }
      let chrome: Chrome | undefined;
      try {
        chrome = await this.browser(tab.session);
        if (!chrome || !chrome.bridge.status().connected) { this.pending.add(taskId); continue; }
        await chrome.tabGate(tag).run(async () => {
          const current = await this.store.object<OwnedTab>(TABS, tag);
          if (!current || current.taskId !== taskId || current.shared || current.closing) { await this.forget(taskId, tag); return; }
          const currentState = await this.state(taskId, tab.session.employeeId);
          if (currentState !== "ended" || this.held.has(taskId)) {
            if (currentState === "busy" || this.held.has(taskId)) this.pending.add(taskId);
            return;
          }
          const signal = AbortSignal.timeout(10000);
          const { tabs } = await chrome!.bridge.request("tabs", {}, signal);
          if (this.held.has(taskId) || await this.state(taskId, tab.session.employeeId) !== "ended") {
            if (this.held.has(taskId)) this.pending.add(taskId);
            return;
          }
          if (!tabs.some((item: { tag: string }) => item.tag === tag)) { await this.forget(taskId, tag); return; }
          // Mark before sending: an interrupted close is never blindly replayed.
          await this.store.save(TABS, tag, { ...current, closing: true });
          try { await chrome!.inner(tab.session.id, tab.session.cwd, { operation: "close_tab", tabTag: tag }, signal); }
          catch (error) { console.warn("[Vega] task tab close unconfirmed; not replaying:", String((error as Error)?.message || error)); }
          await this.forget(taskId, tag);
        });
      } catch (error) {
        this.pending.add(taskId);
        console.warn("[Vega] task tab cleanup deferred:", String((error as Error)?.message || error));
      } finally {
        if (chrome) await this.release(tab.session).catch(() => {});
      }
    }
  }
}
