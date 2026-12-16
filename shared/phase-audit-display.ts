const PHASE_AUDIT_TAG_RE = /^\[阶段审计\s*[·・•]\s*([a-z0-9_]+)(?:\s+[^\]]+)?\]\s*/i;
const PHASE_AUDIT_INLINE_RE = /\[阶段审计\s*[·・•]\s*([a-z0-9_]+)(?:\s+[^\]]+)?\]\s*/gi;
const MACHINE_REASONS_RE =
  /^((?:status=[a-z_]+|checkpointed|unverified(?:\([^)]*\))?)(?:\s*\/\s*(?:status=[a-z_]+|checkpointed|unverified(?:\([^)]*\))?))*)(?:\s*(?:[—–]|-\s+)(.*))?$/i;

const ROLE_LABELS: Record<string, string> = {
  browser_agent: "网页核查",
  code_agent: "代码处理",
  ui_polish_agent: "界面精调",
};

const STATUS_LABELS: Record<string, string> = {
  paused_for_lock: "等待工作区释放、尚未续做",
  queued: "排队中、尚未执行",
  blocked: "执行受阻",
  error: "执行失败",
};

const CHECK_LABELS: Record<string, string> = {
  no_browser_or_ui_tool_used: "未视觉验证",
  ui_patches_active: "临时样式未清除",
  ui_spec_unresolved: "设计断言待复核",
  ui_visual_recheck: "真实页面待复测",
  no_browser_evidence: "未浏览器取证",
  no_check_command_after_edit: "未运行校验",
  phase_checkpointed: "未执行完",
  phase_incomplete: "未完成",
  coverage_empty: "未建立核查清单",
  coverage_pending: "存在待核查项",
  coverage_blocked: "存在受阻项",
  coverage_review: "尚未完成查漏复核",
};

function describeAuditReasons(rawReasons: string): string {
  const parts = rawReasons.split(/\s*\/\s*/).filter(Boolean);
  const labels: string[] = [];
  const push = (label: string) => {
    const clean = label.trim();
    if (clean && !labels.includes(clean)) labels.push(clean);
  };
  for (const part of parts) {
    const statusMatch = /^status=([a-z_]+)$/i.exec(part);
    if (statusMatch) {
      const code = statusMatch[1].toLowerCase();
      push(STATUS_LABELS[code] || code);
      continue;
    }
    if (/^checkpointed$/i.test(part)) {
      push("未执行完");
      continue;
    }
    const unverifiedMatch = /^unverified(?:\(([^)]*)\))?$/i.exec(part);
    if (unverifiedMatch) {
      const checks = (unverifiedMatch[1] || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      if (checks.length) {
        for (const code of checks) push(CHECK_LABELS[code] || code);
      } else {
        push("尚未验证");
      }
      continue;
    }
    push(part);
  }
  return labels.join("、");
}

/**
 * Convert an internal host phase-audit descriptor (e.g. `[阶段审计 · browser_agent <sessionId>] ...`)
 * into clean user-facing Chinese text while leaving ordinary plan steps untouched.
 */
export function formatUserFacingPhaseAuditStep(step: string): string {
  const raw = String(step ?? "");
  const trimmed = raw.trim();
  const tagMatch = PHASE_AUDIT_TAG_RE.exec(trimmed);
  if (!tagMatch) return raw;

  const role = tagMatch[1].toLowerCase();
  const roleLabel = ROLE_LABELS[role] || "执行阶段";
  const rest = trimmed.slice(tagMatch[0].length).trim();
  if (!rest) return `${roleLabel}子步骤（未完成验证）`;

  const machineMatch = MACHINE_REASONS_RE.exec(rest);
  if (machineMatch) {
    const reasonText = describeAuditReasons(machineMatch[1]);
    const taskSummary = (machineMatch[2] || "").trim();
    if (taskSummary) {
      return `${taskSummary}（${roleLabel}${reasonText ? `：${reasonText}` : ""}）`;
    }
    return `${roleLabel}子步骤（${reasonText || "未完成验证"}）`;
  }

  // Model-authored text carrying the internal host prefix: strip the internal tag cleanly.
  return rest.replace(PHASE_AUDIT_INLINE_RE, "").trim() || `${roleLabel}子步骤（未完成验证）`;
}

/**
 * Sanitize user-facing multi-line prose (approval prompts, waiting cards, etc.) so internal
 * `[阶段审计 · <role> <phaseSession>]` audit tags never leak to end users.
 * Skips fenced code blocks and acts as a fast no-op when no audit tag is present.
 */
export function sanitizeUserFacingPhaseAuditText(text: string): string {
  const raw = String(text ?? "");
  if (!raw || !raw.includes("[阶段审计")) return raw;

  const lines = raw.split("\n");
  let inFence = false;
  const out = lines.map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence || !line.includes("[阶段审计")) return line;

    const listMatch = /^(\s*(?:[-*+]|\d+[.)])\s+)(.*)$/.exec(line);
    if (listMatch && PHASE_AUDIT_TAG_RE.test(listMatch[2].trimStart())) {
      return listMatch[1] + formatUserFacingPhaseAuditStep(listMatch[2]);
    }
    const leadingMatch = /^(\s*)(.*)$/.exec(line);
    if (leadingMatch && PHASE_AUDIT_TAG_RE.test(leadingMatch[2])) {
      return leadingMatch[1] + formatUserFacingPhaseAuditStep(leadingMatch[2]);
    }
    const inlineTail = /^(.*?)(\[阶段审计\s*[·・•]\s*[a-z0-9_]+(?:\s+[^\]]+)?\].*)$/i.exec(line);
    if (inlineTail) {
      return inlineTail[1] + formatUserFacingPhaseAuditStep(inlineTail[2]);
    }
    return line.replace(PHASE_AUDIT_INLINE_RE, "");
  });
  return out.join("\n");
}

/**
 * Return a display-safe copy of a task payload (without mutating the stored object)
 * with internal `[阶段审计 · ...]` tags humanized in user-visible fields.
 */
export function sanitizeTaskForDisplay<T extends Record<string, any>>(task: T): T {
  if (!task || typeof task !== "object") return task;
  const rawApproval = typeof task.approval === "string" ? task.approval : "";
  const rawWaiting = typeof task.waiting === "string" ? task.waiting : "";
  const rawCaveats = Array.isArray(task.caveats) ? task.caveats : undefined;
  const nextApproval = rawApproval.includes("[阶段审计") ? sanitizeUserFacingPhaseAuditText(rawApproval) : rawApproval;
  const nextWaiting = rawWaiting.includes("[阶段审计") ? sanitizeUserFacingPhaseAuditText(rawWaiting) : rawWaiting;
  const caveatsChanged = Boolean(rawCaveats?.some((item) => typeof item === "string" && item.includes("[阶段审计")));
  if (nextApproval === rawApproval && nextWaiting === rawWaiting && !caveatsChanged) return task;
  return {
    ...task,
    ...(nextApproval !== rawApproval ? { approval: nextApproval } : {}),
    ...(nextWaiting !== rawWaiting ? { waiting: nextWaiting } : {}),
    ...(caveatsChanged
      ? { caveats: rawCaveats!.map((item) => (typeof item === "string" ? formatUserFacingPhaseAuditStep(item) : item)) }
      : {}),
  };
}
