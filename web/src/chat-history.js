import { stepSummary } from "../../shared/step-output.js";

// Windowed employee chat history: cached messages render first, then stream events append server deltas.
export const CHAT_PAGE_SIZE = 60;

/** Fetch a single original artifact only when its task is no longer available. */
export async function loadStepOutput(api, path, seq, sessionId, expected) {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq === Number.MAX_SAFE_INTEGER) throw Error("产物消息编号无效");
  const page = await api(`${path}?before=${seq + 1}&limit=1`);
  if (sessionId && page.session?.id && page.session.id !== sessionId) throw Error("会话已变化，原产物可能已不可见；请刷新后再试");
  const message = page.messages?.find((row) => row.seq === seq), output = message?.stepOutput;
  if (expected) {
    const actual = message && stepSummary(message);
    const expectedTask = expected.tasks?.[0]?.id, actualTask = actual?.tasks?.[0]?.id;
    const expOut = expected.stepOutput, actOut = actual?.stepOutput;
    if (
      !actual ||
      actOut?.step !== expOut?.step ||
      actOut?.label !== expOut?.label ||
      (expOut?.index != null && actOut?.index !== expOut.index) ||
      (expOut?.at != null && actOut?.at !== expOut.at) ||
      expectedTask !== actualTask
    )
      throw Error("原产物已变化或不存在，请刷新会话后再试");
  }
  if (output && typeof output === "object" && !output.omitted) return output;
  const prefix = "**步骤产物（任务未完成）**\n\n", text = String(message?.text || "");
  if (output === true && text.startsWith(prefix)) {
    const rest = text.slice(prefix.length), split = rest.indexOf("\n\n");
    return { label: split < 0 ? "历史步骤产物" : rest.slice(0, split), text: split < 0 ? rest : rest.slice(split + 2) };
  }
  throw Error("原产物暂不可见或已不存在");
}

/** Merge two seq-sorted message lists, preferring the incoming copy of any duplicate. */
export function mergeMessages(current, incoming) {
  if (!incoming.length) return current;
  if (!current.length || current.at(-1).seq < incoming[0].seq) return current.concat(incoming);
  if (incoming.at(-1).seq < current[0].seq) return incoming.concat(current);
  const bySeq = new Map(current.map((message) => [message.seq, message]));
  for (const message of incoming) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * @param {{ api: Function, path: () => string, messages: {value:any[]}, running: {value:boolean}, hasMore: {value:boolean}, moodWeather?: {value:string}, pageSize?: number, cache?: any, needsTaskMeta?: (rows:any[])=>boolean, onVerifiedPage?: (page:any)=>void, onReset?: ()=>void, onDenied?: (error:any)=>void }} options
 */
export function createChatHistory({ api, path, messages, running, hasMore, moodWeather, pageSize = CHAT_PAGE_SIZE, cache, needsTaskMeta, onVerifiedPage, onReset, onDenied }) {
  let session = "", stream = 0, queue = Promise.resolve(), generation = 0, disposed = false;
  let olderRequest, historyEpoch = 0, verified = false, updateRev = 0;
  let controller = new AbortController();
  let pendingNewer = null;
  let activeNewer = null;
  const enqueue = (job) => { const next = queue.then(job, job); queue = next.catch(() => {}); return next; };
  const lastSeq = () => messages.value.at(-1)?.seq ?? 0;
  const valid = (current) => !disposed && current === generation && (!cache || cache.valid());
  const contiguous = (rows) => rows.every((row, i) => i === 0 || row.seq === rows[i - 1].seq + 1);
  function reset() { onReset?.(); historyEpoch++; verified = false; updateRev = 0; session = ""; messages.value = []; hasMore.value = false; running.value = false; if (moodWeather) moodWeather.value = ""; }
  function resetForDialog(nextSession) {
    reset(); generation++; pendingNewer = null; activeNewer = null;
    controller.abort(); controller = new AbortController();
    if (nextSession) void cache?.put(nextSession, [], true);
  }
  function invalidateAccess() {
    resetForDialog();
    void cache?.clear();
  }
  async function request(url, current) {
    try { return await api(url, "GET", undefined, { signal: controller.signal }); }
    catch (error) {
      if (valid(current) && [401, 403, 404].includes(error.status)) {
        if (onDenied) onDenied(error); else invalidateAccess();
      }
      throw error;
    }
  }
  function changed(result, cursor = lastSeq()) {
    return (result.session?.id && result.session.id !== session) || (Number.isSafeInteger(result.lastSeq) && result.lastSeq < cursor);
  }
  async function replaceHistory(result) {
    reset();
    void cache?.put(result.session?.id, [], true);
    return fetchLatest();
  }
  async function fetchLatest() {
    const version = stream, current = generation;
    if (!valid(current)) return [];
    const result = await request(`${path()}?limit=${pageSize}`, current);
    if (!valid(current)) return [];
    session = result.session?.id || "";
    verified = true;
    onVerifiedPage?.(result);
    updateRev = Number.isSafeInteger(result.updateRev) ? Math.max(0, result.updateRev) : 0;
    messages.value = result.messages;
    hasMore.value = !!result.hasMore;
    if (moodWeather && typeof result.moodWeather === "string") moodWeather.value = result.moodWeather;
    if (version === stream) running.value = !!result.running;
    void cache?.put(session, result.messages, true);
    return result.messages;
  }
  /** Fetch messages after the newest confirmed seq; apply merges replies and typing state in the same tick. */
  async function fetchNewer(apply, syncRunning = true) {
    if (!session) { const added = await fetchLatest(); apply?.(added); return added; }
    const version = stream, current = generation;
    if (!valid(current)) return [];
    const cursor = lastSeq();
    const updatedQuery = updateRev > 0 ? `&updatedAfter=${updateRev}` : "";
    const result = await request(`${path()}?after=${cursor}${updatedQuery}`, current);
    if (!valid(current)) return [];
    if (changed(result, cursor)) { const added = await replaceHistory(result); apply?.(added); return added; }
    verified = true;
    onVerifiedPage?.(result);
    if (Number.isSafeInteger(result.updateRev)) updateRev = Math.max(updateRev, result.updateRev);
    const tail = lastSeq();
    const added = result.messages.filter((message) => message.seq > tail);
    messages.value = mergeMessages(messages.value, result.messages);
    if (moodWeather && typeof result.moodWeather === "string") moodWeather.value = result.moodWeather;
    if (version === stream && !apply && syncRunning) running.value = !!result.running;
    void cache?.put(session, result.messages);
    apply?.(added);
    return added;
  }
  /** Coalesce concurrent and queued `newer()` calls so bursts (send + SSE user + revision) issue a single GET. */
  function scheduleNewer(apply, syncRunning = true, fresh = false) {
    const wantSync = syncRunning !== false;
    const hasApply = typeof apply === "function";
    if (!fresh && !pendingNewer && activeNewer && activeNewer.generation === generation && !hasApply && activeNewer.stream === stream) {
      return activeNewer.promise;
    }
    if (pendingNewer && pendingNewer.generation === generation) {
      if (hasApply) pendingNewer.applies.push(apply);
      pendingNewer.syncRunning = pendingNewer.syncRunning && wantSync;
      return pendingNewer.promise;
    }
    const batch = {
      generation,
      applies: hasApply ? [apply] : [],
      syncRunning: wantSync,
      promise: null,
    };
    const runBatch = async () => {
      if (pendingNewer === batch) pendingNewer = null;
      if (!valid(batch.generation)) return [];
      const run = { generation: batch.generation, stream, promise: null };
      const combinedApply = batch.applies.length
        ? (added) => { for (const fn of batch.applies) fn(added); }
        : undefined;
      const work = fetchNewer(combinedApply, batch.syncRunning);
      run.promise = work;
      activeNewer = run;
      try {
        return await work;
      } finally {
        if (activeNewer === run) activeNewer = null;
      }
    };
    batch.promise = enqueue(runBatch);
    pendingNewer = batch;
    return batch.promise;
  }
  async function fetchOlder(applyWrap) {
    const first = messages.value[0]?.seq, cursor = lastSeq(), current = generation, epoch = historyEpoch;
    if (!hasMore.value || !first || !valid(current)) return [];
    const runApply = (fn) => (typeof applyWrap === "function" ? applyWrap(fn) : fn());
    const saved = await cache?.read(first, pageSize);
    if (!valid(current) || epoch !== historyEpoch) return [];
    if (saved?.session === session && saved.messages.at(-1)?.seq === first - 1 && contiguous(saved.messages) && !needsTaskMeta?.(saved.messages)) {
      await runApply(() => {
        messages.value = mergeMessages(saved.messages, messages.value);
        hasMore.value = saved.messages[0].seq > 1;
      });
      return saved.messages;
    }
    const result = await request(`${path()}?before=${first}&limit=${pageSize}`, current);
    if (!valid(current) || epoch !== historyEpoch || messages.value[0]?.seq !== first) return [];
    if (changed(result, cursor)) return enqueue(() => valid(current) && epoch === historyEpoch ? replaceHistory(result) : []);
    onVerifiedPage?.(result);
    await runApply(() => {
      messages.value = mergeMessages(result.messages, messages.value);
      hasMore.value = !!result.hasMore;
    });
    void cache?.put(session, result.messages);
    return result.messages;
  }
  return {
    lastSeq,
    get verified() { return verified; },
    get session() { return session; },
    get updateRev() { return updateRev; },
    get historyEpoch() { return historyEpoch; },
    touch() { stream++; return stream; },
    invalidateAccess, resetForDialog,
    get stream() { return stream; },
    load(onCached) {
      const current = ++generation;
      verified = false;
      updateRev = 0;
      session = "";
      pendingNewer = null;
      activeNewer = null;
      return enqueue(async () => {
        if (!valid(current)) return [];
        const saved = await cache?.read(undefined, pageSize);
        if (!valid(current)) return [];
        if (saved?.messages.length && contiguous(saved.messages)) {
          session = saved.session;
          messages.value = saved.messages;
          hasMore.value = saved.messages[0].seq > 1;
          await onCached?.();
          if (!valid(current)) return [];
          // The IDB stores messages, not the server's task map. A delta
          // without new messages cannot validate those old references.
          return needsTaskMeta?.(saved.messages) ? fetchLatest() : fetchNewer();
        }
        return fetchLatest();
      });
    },
    /** syncRunning: false for stream-driven fetches: only done (via apply) may end typing. */
    newer: (apply, syncRunning, fresh) => scheduleNewer(apply, syncRunning, fresh),
    // A slow scrollback must never hold the live tail behind its HTTP response.
    older(applyWrap) {
      if (olderRequest) return olderRequest;
      const pending = fetchOlder(applyWrap).finally(() => { if (olderRequest === pending) olderRequest = undefined; });
      olderRequest = pending;
      return pending;
    },
    append(sessionId, row) {
      if (!verified || !session || sessionId !== session || !valid(generation) || !Number.isSafeInteger(row?.seq)) return false;
      if (row.seq <= lastSeq()) return true;
      if (row.seq !== lastSeq() + 1) return false;
      messages.value = [...messages.value, row];
      void cache?.put(session, [row]);
      return true;
    },
    dispose() { controller.abort(); disposed = true; generation++; pendingNewer = null; activeNewer = null; },
  };
}
