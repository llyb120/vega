// A phase is a view of existing, permission-filtered transcript rows, not another session.
const scenes = new Map([["code_agent", "coding"], ["browser_agent", "computer"], ["ui_polish_agent", "ui_polish"]]);
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

export const UNMET_CHECK_LABELS = Object.freeze({
  no_browser_or_ui_tool_used: "未视觉验证",
  ui_patches_active: "临时样式未清除",
  ui_spec_unresolved: "设计断言待复核",
  ui_visual_recheck: "真实页面待复测",
  no_browser_evidence: "未浏览器取证",
  no_check_command_after_edit: "未运行校验",
  phase_checkpointed: "检查点未跑完",
  phase_incomplete: "阶段未完成",
});

export function phaseStatusLabel(phase) {
  const status = phase?.status;
  if (status === "paused_for_lock" || status === "queued") {
    return phase?.resumedBySeq ? "已暂停→已续做" : "锁暂停";
  }
  const map = {
    returned: "已交回",
    blocked: "受阻交回",
    interrupted: "插话中断",
    error: "调用失败",
    unconfirmed: "尚无返回记录",
  };
  return map[status] || status || "";
}

const EMPTY_KIND_LABELS = Object.freeze({
  silent_thinking: "静默思考无输出",
  zero_output: "零输出",
});

export function unmetCheckLabel(code) {
  if (typeof code !== "string") return "";
  const trimmed = code.trim();
  return trimmed ? (UNMET_CHECK_LABELS[trimmed] || trimmed) : "";
}

export function unmetCheckLabels(checks) {
  if (!Array.isArray(checks) || !checks.length) return [];
  const out = [];
  for (const item of checks) {
    const label = unmetCheckLabel(item);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

export function phaseVerificationInfo(phase) {
  if (phase?.status === "paused_for_lock" || phase?.status === "queued") return null;
  const status = phase?.verificationStatus;
  if (status === "unverified") {
    const labels = unmetCheckLabels(phase?.unmetChecks);
    const label = labels.length ? labels.join(" · ") : "未验证";
    const codes = Array.isArray(phase?.unmetChecks) ? phase.unmetChecks.filter((c) => typeof c === "string" && c.trim()) : [];
    const title = codes.length ? `验证未满足：${labels.join("、")} (${codes.join(", ")})` : "该阶段未通过宿主验证检查";
    return { status, tone: "warn", label, labels, title };
  }
  if (status === "verified") {
    return { status, tone: "ok", label: "已验证", labels: [], title: "宿主核验已包含对应验证证据" };
  }
  return null;
}

function formatRetryMeta(emptyRetries, latencyMs, kinds, extra = []) {
  const details = [];
  const kindLabels = [];
  for (const k of kinds) {
    if (typeof k !== "string" || !k.trim()) continue;
    const label = EMPTY_KIND_LABELS[k.trim()] || k.trim();
    if (!kindLabels.includes(label)) kindLabels.push(label);
  }
  if (kindLabels.length) details.push(kindLabels.join(" / "));
  if (typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs > 0) {
    details.push(`耗时 ${(latencyMs / 1000).toFixed(1)}s`);
  }
  for (const item of extra) if (item) details.push(item);
  const label = `含 ${emptyRetries} 次空回复重试`;
  const title = details.length ? `${label}（${details.join("，")}）` : label;
  return { emptyRetries, label, title };
}

export function messageDiagnosticsLabel(diagnostics) {
  if (!diagnostics || typeof diagnostics !== "object") return null;
  const emptyRetries = Number(diagnostics.emptyRetries || 0);
  if (!Number.isFinite(emptyRetries) || emptyRetries <= 0) return null;
  const extra = [];
  if (typeof diagnostics.attempts === "number" && diagnostics.attempts > 1) extra.push(`共 ${diagnostics.attempts} 次尝试`);
  if (typeof diagnostics.finishReason === "string" && diagnostics.finishReason) extra.push(`finish=${diagnostics.finishReason}`);
  return formatRetryMeta(
    emptyRetries,
    diagnostics.retryLatencyMs,
    diagnostics.emptyKind ? [diagnostics.emptyKind] : [],
    extra,
  );
}

export function phaseDiagnosticsSummary(phase) {
  const diag = phase?.diagnostics;
  if (diag && typeof diag === "object" && !Array.isArray(diag)) {
    const emptyRetries = Number(diag.emptyRetries || 0);
    if (Number.isFinite(emptyRetries) && emptyRetries > 0) {
      const kinds = Array.isArray(diag.emptyKinds) ? diag.emptyKinds : [];
      return formatRetryMeta(emptyRetries, diag.totalRetryLatencyMs, kinds);
    }
  }
  if (Array.isArray(phase?.rows) && phase.rows.length) {
    let emptyRetries = 0;
    let totalRetryLatencyMs = 0;
    const kinds = [];
    for (const m of phase.rows) {
      if (m?.role !== "assistant" || !m.diagnostics || typeof m.diagnostics !== "object") continue;
      const retries = Number(m.diagnostics.emptyRetries || 0);
      if (Number.isFinite(retries) && retries > 0) {
        emptyRetries += retries;
        if (typeof m.diagnostics.retryLatencyMs === "number" && Number.isFinite(m.diagnostics.retryLatencyMs) && m.diagnostics.retryLatencyMs > 0) {
          totalRetryLatencyMs += m.diagnostics.retryLatencyMs;
        }
        if (typeof m.diagnostics.emptyKind === "string" && m.diagnostics.emptyKind) kinds.push(m.diagnostics.emptyKind);
      }
    }
    if (emptyRetries > 0) return formatRetryMeta(emptyRetries, totalRetryLatencyMs, kinds);
  }
  return null;
}

export function agentPhases(messages) {
  const phases = new Map(), pending = new Map(), resumeTargets = new WeakMap();
  let legacy;
  const keyFor = (seq, callId) => callId ? `${seq}:${callId}` : String(seq);
  const phaseFor = (seq, name, callId) => {
    const key = keyFor(seq, callId);
    if (!phases.has(key)) phases.set(key, { seq, name, ...(callId ? { callId } : {}), status: "unconfirmed", rows: [] });
    return phases.get(key);
  };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const phaseCalls = m.role === "assistant" && Array.isArray(m.calls) ? m.calls.filter(c => scenes.has(c.name)) : [];
    if (!m.agentPhase && phaseCalls.length && (!m.toolScene || m.toolScene === "lightweight")) {
      legacy = undefined;
      const multi = phaseCalls.length > 1;
      for (const call of phaseCalls) {
        const p = phaseFor(m.seq, call.name, multi ? call.id : undefined);
        p.callId = call.id;
        p.task = call.arguments?.task;
        if (typeof call.arguments?.resumePhase === "string" && call.arguments.resumePhase.trim()) {
          resumeTargets.set(p, call.arguments.resumePhase.trim());
        }
        p.rows.push(m);
        pending.set(call.id, p);
      }
      continue;
    }
    if (m.role === "tool" && m.phaseWork && !m.error) {
      const work = m.phaseWork;
      const p = phaseFor(work.phase.seq, work.phase.name, work.phase.callId);
      p.task = work.scope || work.id;
      p.rows.push(m);
      if (work.stage) resumeTargets.set(p, work.stage);
      continue;
    }
    let p = m.agentPhase
      ? (phases.get(keyFor(m.agentPhase.seq, m.agentPhase.callId))
        || (m.role === "tool" ? pending.get(m.callId) : undefined)
        || phaseFor(m.agentPhase.seq, m.agentPhase.name, m.agentPhase.callId))
      : undefined;
    if (!p && m.role === "tool") {
      p = pending.get(m.callId);
      pending.delete(m.callId);
    } else if (m.role === "tool") {
      pending.delete(m.callId);
    } else if (!p && legacy) {
      // Old records: only accept a matching tool scene, or a reply followed by the runtime return receipt.
      if (m.toolScene === scenes.get(legacy.name) || (m.role === "assistant" && messages[i + 1]?.role === "user" && messages[i + 1]?.text?.startsWith("[Runtime: scene result is completed data,"))) p = legacy;
      else if (m.role === "user" && m.text?.startsWith("[Runtime: scene result is completed data,")) {
        legacy.status = "returned";
        legacy = undefined;
      } else legacy = undefined;
    }
    if (!p) continue;
    p.rows.push(m);
    for (const c of m.calls || []) pending.set(c.id, p);
    if (m.phaseReturned) p.status = "returned";
    const asyncReceipt = m.role === "user" && m.phaseWork && m.agentPhase;
    if (asyncReceipt || (m.role === "tool" && m.name === p.name && (!p.callId || m.callId === p.callId))) {
      const receipt = parse(asyncReceipt ? m.text.slice(m.text.indexOf("\n") + 1) : m.text);
      p.executor = receipt?.executor;
      if (typeof receipt?.phaseSession === "string") p.phaseSession = receipt.phaseSession;
      if (receipt?.checkpointed === true) p.checkpointed = true;
      const checkpointTrigger =
        typeof receipt?.checkpointTrigger === "string" && receipt.checkpointTrigger
          ? receipt.checkpointTrigger
          : typeof receipt?.checkpoint?.trigger === "string" && receipt.checkpoint.trigger
            ? receipt.checkpoint.trigger
            : undefined;
      if (checkpointTrigger) p.checkpointTrigger = checkpointTrigger;
      if (receipt?.budgetStats && typeof receipt.budgetStats === "object" && !Array.isArray(receipt.budgetStats)) {
        p.budgetStats = receipt.budgetStats;
      }
      if (receipt?.evidence && typeof receipt.evidence === "object") p.evidence = receipt.evidence;
      if (typeof receipt?.result === 'string') p.resultSeq = m.seq;
      const isLockPaused = receipt?.status === "paused_for_lock" || receipt?.status === "queued";
      if (!isLockPaused && typeof receipt?.verificationStatus === "string") p.verificationStatus = receipt.verificationStatus;
      if (!isLockPaused && Array.isArray(receipt?.unmetChecks)) {
        const checks = receipt.unmetChecks.filter((c) => typeof c === "string" && c.trim());
        if (checks.length) p.unmetChecks = checks;
      }
      if (receipt?.diagnostics && typeof receipt.diagnostics === "object" && !Array.isArray(receipt.diagnostics)) {
        p.diagnostics = receipt.diagnostics;
      }
      if (receipt?.resultArchived === true) p.resultArchived = true;
      if (typeof receipt?.resultArchivePath === "string" && receipt.resultArchivePath) {
        p.resultArchivePath = receipt.resultArchivePath;
      }
      if (receipt?.status === "paused_for_lock") {
        p.status = "paused_for_lock";
        delete p.verificationStatus;
        delete p.unmetChecks;
      } else if (receipt?.status === "queued") {
        p.status = "queued";
        delete p.verificationStatus;
        delete p.unmetChecks;
      } else if (m.error || (asyncReceipt && receipt?.status === "error")) p.status = "error";
      else if (receipt?.status === "blocked") p.status = "blocked";
      else if (receipt?.status === "interrupted_by_steer" || (asyncReceipt && receipt?.status === "interrupted")) p.status = "interrupted";
      else if (asyncReceipt || receipt?.executor) p.status = "returned";
      else if (!m.agentPhase && receipt?.scene === scenes.get(p.name)) legacy = p;
    }
  }
  const ordered = [...phases.values()];
  const pendingPausedBySession = new Map();
  for (const entry of ordered) {
    const targetSession = entry.phaseSession || resumeTargets.get(entry);
    if (targetSession) {
      const pausedList = pendingPausedBySession.get(targetSession);
      if (pausedList?.length) {
        for (const paused of pausedList) {
          if (paused !== entry) paused.resumedBySeq = entry.seq;
        }
        pendingPausedBySession.delete(targetSession);
      }
    }
    if ((entry.status === "paused_for_lock" || entry.status === "queued") && entry.phaseSession) {
      const list = pendingPausedBySession.get(entry.phaseSession) || [];
      list.push(entry);
      pendingPausedBySession.set(entry.phaseSession, list);
    }
  }
  return ordered;
}

export function phaseIndex(messages) {
  return agentPhases(messages).map(({ rows, ...phase }) => ({ ...phase, messageSeqs: rows.map(m => m.seq) }));
}
