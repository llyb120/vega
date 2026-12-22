import { getCurrentScope, onScopeDispose, ref, watch } from "vue";
// A delayed list may know more about the latest message, but less about our read receipt.
export function mergeChatSnapshot(old, row) {
  if (!old || old.chatSession !== row.chatSession || !Number.isSafeInteger(row.lastSeq)) return row;
  const stale = old.lastSeq > row.lastSeq;
  if (!stale && !(old.readSeq > row.readSeq)) return row;
  const head = stale ? old : row;
  const readSeq = Math.max(old.readSeq || 0, row.readSeq || 0);
  const unread = old.lastSeq === row.lastSeq && old.readSeq > row.readSeq ? old.unread : head.unread;
  return {
    ...row,
    ...(stale && "lastText" in old ? { lastAt: old.lastAt, lastText: old.lastText } : {}),
    ...(stale && old.lastUnreadSeq ? { lastUnreadSeq: old.lastUnreadSeq } : {}),
    lastSeq: head.lastSeq, readSeq,
    unread: Math.min(unread || 0, Math.max(0, head.lastSeq - readSeq)),
  };
}

// Unread badges for employee chats and groups. The server keeps one read marker per user and conversation
// (POST …/read); a conversation on screen is marked read, other new messages update counts incrementally
// (when `options.incremental` is enabled or event carries `data.unread`) or refresh on demand.
// `app()` returns the App state lazily, so this can be set up before that state is declared.
export function useUnread(app, options = {}) {
  const incremental = Boolean(options?.incremental);
  const visible = ref(typeof document === "undefined" || !document.hidden);
  const viewing = (id) => {
    const a = app();
    return visible.value && a.view.value === "employee" && !a.creatingEmployee?.value && !a.employeeSession.value && a.employeeTab.value === "chat" && a.selectedEmployee.value === id;
  };
  const viewingGroup = (id) => {
    const a = app();
    return visible.value && a.view.value === "group" && a.selectedGroup?.value === id;
  };
  const entry = (id) => app().employees.value.find((e) => e.id === id);
  const entryBySession = (session) => app().employees.value.find((e) => e.chatSession === session);
  const groupEntry = (id) => app().groups.value.find((g) => g.id === id);

  const UNREAD_MAX = 100;
  const unreadVersion = new Map();
  const seenMessageSeq = new Map();
  const seenEventSeq = new Map();
  const bumpUnreadVersion = (id) => {
    unreadVersion.set(id, (unreadVersion.get(id) || 0) + 1);
  };
  const resetSession = (session) => {
    if (!session) return;
    for (const [id, ack] of confirmed) if (ack.session === session) confirmed.delete(id);
    for (const [id, synced] of lastSynced) if (synced.session === session) lastSynced.delete(id);
    const row = entryBySession(session);
    if (options.confirmRead && row) { row.readSeq = row.lastSeq = row.unread = 0; row.chatSession = ""; }
    seenMessageSeq.delete(session);
    seenEventSeq.delete(session);
  };
  const recordEventSeq = (event) => {
    const session = event?.session;
    if (!session) return false;
    if (typeof event.messageSeq === "number" && Number.isSafeInteger(event.messageSeq) && event.messageSeq > 0) {
      const prev = seenMessageSeq.get(session) || 0;
      if (event.messageSeq <= prev) return true;
      seenMessageSeq.set(session, event.messageSeq);
      return false;
    }
    if (typeof event.seq === "number" && Number.isSafeInteger(event.seq) && event.seq > 0) {
      const prev = seenEventSeq.get(session) || 0;
      if (event.seq <= prev) return true;
      seenEventSeq.set(session, event.seq);
      return false;
    }
    return false;
  };

  let refreshing = null, again = false;
  async function refresh() {
    if (refreshing) { again = true; return refreshing; }
    let settled = false;
    const run = (async () => {
      try {
        do {
          again = false;
          for (const row of await app().api("/employees")) {
            const e = entry(row.id);
            if (e) {
              const next = viewing(row.id) ? 0 : row.unread;
              if (next > 0) bumpUnreadVersion(row.id);
              Object.assign(e, { unread: next, chatSession: row.chatSession });
            }
          }
        } while (again);
      } finally {
        settled = true;
        refreshing = null;
      }
    })();
    if (!settled) refreshing = run;
    return run;
  }

  // A visible tab is not proof of delivery. Only acknowledge the tail confirmed by the rendered chat.
  const confirmed = new Map();
  const lastSynced = new Map();
  function received(id, session, seq) {
    if (!options.confirmRead || !session || !Number.isSafeInteger(seq) || seq < 1 || !viewing(id)) return;
    const row = entry(id);
    if (!row || (row.chatSession && row.chatSession !== session)) return;
    row.chatSession = session;
    if (app().employee.value?.id === id && !app().employee.value.chatSession) app().employee.value.chatSession = session;
    const prev = confirmed.get(id);
    const nextSeq = prev?.session === session ? Math.max(prev.seq, seq) : seq;
    const readSeq = row.readSeq || 0;
    if (prev?.session === session && prev.seq >= seq && readSeq >= seq && !row.unread) return;
    confirmed.set(id, { session, seq: nextSeq });
    if (readSeq >= nextSeq) {
      const noNewerUnread = (seenMessageSeq.get(session) || 0) <= readSeq;
      if (noNewerUnread && (row.lastSeq || 0) <= readSeq) {
        row.unread = 0;
        return;
      }
      if (row.unread > 0 && noNewerUnread) app().background(markEmployee(id));
      return;
    }
    app().background(markEmployee(id));
  }
  const markInFlight = new Map();
  const markQueued = new Set();
  function markEmployee(targetId) {
    const id = targetId ?? app().selectedEmployee.value;
    if (!id || !viewing(id)) return Promise.resolve();
    if (markInFlight.has(id)) {
      markQueued.add(id);
      return markInFlight.get(id);
    }
    let settled = false;
    const run = (async () => {
      try {
        while (true) {
          markQueued.delete(id);
          if (!viewing(id)) break;
          const version = unreadVersion.get(id) || 0;
          const ack = confirmed.get(id);
          const row = entry(id);
          if (options.confirmRead) {
            if (!ack || ack.session !== row?.chatSession) break;
            const readSeq = row.readSeq || 0;
            const noNewerUnread = (seenMessageSeq.get(ack.session) || 0) <= Math.max(readSeq, ack.seq);
            if (readSeq >= ack.seq) {
              if (noNewerUnread && (row.lastSeq || 0) <= readSeq) { row.unread = 0; break; }
              const synced = lastSynced.get(id);
              if (!row.unread || !noNewerUnread || (synced?.session === ack.session && synced.seq === ack.seq && synced.version === version)) break;
            }
          }
          const result = await app().api(`/employees/${id}/chat/read`, "POST",
            options.confirmRead ? { session: ack.session, through: ack.seq } : {});
          if (options.confirmRead) {
            const current = entry(id);
            if (current?.chatSession !== ack.session || !confirmed.has(id)) break;
            current.readSeq = Math.max(current.readSeq || 0, result?.seq || ack.seq);
            lastSynced.set(id, { session: ack.session, seq: ack.seq, version });
            const noNewerUnread = (seenMessageSeq.get(ack.session) || 0) <= current.readSeq;
            if (typeof result?.unread === "number") {
              if (noNewerUnread) current.unread = Math.min(UNREAD_MAX, Math.max(0, result.unread));
            } else if (noNewerUnread && (current.lastSeq || 0) <= current.readSeq) {
              current.unread = 0;
            }
            if (markQueued.has(id) && viewing(id)) continue;
            break;
          }
          if (markQueued.has(id) && viewing(id)) continue;
          const e = entry(id);
          if (e && (viewing(id) || (unreadVersion.get(id) || 0) === version)) e.unread = 0;
          break;
        }
      } finally {
        settled = true;
        markInFlight.delete(id);
        markQueued.delete(id);
      }
    })();
    if (!settled) markInFlight.set(id, run);
    return run;
  }

  /** Increment one employee's unread count locally (+delta) without refetching `/api/employees`. */
  function incrementEmployee(idOrSession, delta = 1) {
    const e = entry(idOrSession) || entryBySession(idOrSession);
    if (!e) return 0;
    if (viewing(e.id)) {
      e.unread = 0;
      app().background(markEmployee(e.id));
      return 0;
    }
    const next = Math.min(UNREAD_MAX, Math.max(0, (Number(e.unread) || 0) + (Number(delta) || 0)));
    if (next > 0) bumpUnreadVersion(e.id);
    e.unread = next;
    return next;
  }

  /** Set a single employee's unread count (and optional chatSession) locally. */
  function setEmployeeUnread(id, count, chatSession) {
    const e = entry(id);
    if (!e) return;
    const next = viewing(e.id) ? 0 : Math.min(UNREAD_MAX, Math.max(0, Number(count) || 0));
    if (next > 0) bumpUnreadVersion(e.id);
    e.unread = next;
    if (chatSession !== undefined) e.chatSession = chatSession;
  }

  /** Patch a single employee's unread/chatSession fields from an incremental SSE payload or detail response. */
  function updateEmployee(patch) {
    if (!patch?.id) return;
    const e = entry(patch.id);
    if (!e) return;
    if (typeof patch.unread === "number") {
      const next = viewing(e.id) ? 0 : Math.min(UNREAD_MAX, Math.max(0, patch.unread));
      if (next > 0) bumpUnreadVersion(e.id);
      e.unread = next;
    }
    if (patch.chatSession !== undefined) e.chatSession = patch.chatSession;
  }

  /** Increment one group's unread count locally unless it is currently visible on screen. */
  function incrementGroup(id, delta = 1) {
    const g = groupEntry(id);
    if (!g) return 0;
    if (viewingGroup(id)) {
      g.unread = 0;
      return 0;
    }
    const next = Math.min(UNREAD_MAX, Math.max(0, (Number(g.unread) || 0) + (Number(delta) || 0)));
    g.unread = next;
    return next;
  }

  /** Set one group's unread count locally. */
  function setGroupUnread(id, count) {
    const g = groupEntry(id);
    if (!g) return;
    g.unread = viewingGroup(id) ? 0 : Math.min(UNREAD_MAX, Math.max(0, Number(count) || 0));
  }

  /** A new message: mark the employee chat on screen read, else apply local +1 / authoritative count or refresh. */
  function onEvent(event) {
    if (!event || event.type !== "message_end" || !event.session) return;
    if (event.unreadEligible === false) return;
    const duplicate = recordEventSeq(event);
    const a = app();
    if (options.confirmRead) {
      const row = entryBySession(event.session);
      if (!row || duplicate || (event.messageSeq && event.messageSeq <= Math.max(row.lastSeq || 0, row.readSeq || 0))) return;
      if (event.messageSeq) row.lastSeq = event.messageSeq;
      bumpUnreadVersion(row.id);
      row.unread = Math.min(UNREAD_MAX, (row.unread || 0) + 1);
      return;
    }
    const selected = a.selectedEmployee.value;
    const emp = a.employee.value;
    if (event.session === emp?.chatSession && (!emp?.id || emp.id === selected) && viewing(selected)) {
      a.background(markEmployee(selected));
      return;
    }
    const target = entryBySession(event.session);
    if (!target) return;
    if (viewing(target.id)) {
      target.unread = 0;
      a.background(markEmployee(target.id));
      return;
    }
    if (typeof event.data?.unread === "number") {
      setEmployeeUnread(target.id, event.data.unread);
      return;
    }
    if (incremental || event.local === true) {
      if (duplicate) return;
      incrementEmployee(target.id, 1);
      return;
    }
    if (duplicate) return;
    a.background(refresh());
  }

  function groupRead(id, remaining = 0, through = 0) {
    const g = groupEntry(id);
    if (g && through) {
      if (through < g.readSeq) return;
      g.readSeq = through;
      if ((g.lastUnreadSeq || 0) > through && !remaining) return;
    }
    if (g) g.unread = Math.min(UNREAD_MAX, Math.max(0, Number(remaining) || 0));
  }

  // Opening an employee chat (or coming back to the tab) marks it read.
  watch(() => {
    const a = app();
    const e = entry(a.selectedEmployee.value);
    return [a.selectedEmployee.value, a.view.value, a.creatingEmployee?.value, a.employeeTab.value, a.employeeSession.value, visible.value, e, e?.unread];
  }, () => {
    const a = app();
    if (viewing(a.selectedEmployee.value) && entry(a.selectedEmployee.value)?.unread) a.background(markEmployee());
  }, { immediate: true });

  const track = () => { visible.value = !document.hidden; };
  if (getCurrentScope() && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    track();
    document.addEventListener("visibilitychange", track);
    const hasWindow = typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (hasWindow) {
      window.addEventListener("pageshow", track);
      window.addEventListener("focus", track);
    }
    onScopeDispose(() => {
      document.removeEventListener("visibilitychange", track);
      if (hasWindow) {
        window.removeEventListener("pageshow", track);
        window.removeEventListener("focus", track);
      }
    });
  }

  return {
    onEvent,
    received,
    clear() {
      confirmed.clear(); lastSynced.clear(); seenMessageSeq.clear(); seenEventSeq.clear(); unreadVersion.clear();
      markQueued.clear(); markInFlight.clear();
    },
    groupRead,
    incrementEmployee,
    setEmployeeUnread,
    updateEmployee,
    incrementGroup,
    setGroupUnread,
    markEmployee,
    refresh,
    resetSession,
  };
}
