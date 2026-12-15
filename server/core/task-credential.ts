import {
  CREDENTIAL_VAULT_TYPES,
  serializeCredentialFields,
  type CredentialVaultType,
  type TaskAssistCredential,
} from "../../shared/task-assist";
import { check } from "./auth";
import type { Employee, Task } from "./employee";
import type { Engine } from "./engine";
import { assert, type Obj } from "./util";
import { VAULT_TYPES, vaultType } from "./vault";

export type TaskCredentialActor = {
  id: string;
  username?: string;
  name?: string;
  role: string;
};

export type SubmitTaskCredentialOptions = {
  engine: Engine;
  employee: Employee;
  taskId: string;
  actor: TaskCredentialActor;
  input: Obj;
  echoChatReply: boolean;
  groupMode?: boolean;
};

export type SubmitTaskCredentialResult = {
  ok: true;
  mode: "create" | "existing";
  taskId: string;
  entryId: string;
  name: string;
  type: CredentialVaultType;
  condition: string;
  scope: "all" | "current";
  grantedCurrent: boolean;
};

function cleanNote(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  assert(trimmed.length <= 500, "补充说明不能超过 500 字");
  return trimmed;
}

function buildVaultResumeText(opts: {
  mode: "create" | "existing";
  entryId: string;
  name: string;
  type: CredentialVaultType;
  condition: string;
  filledLabels?: string[];
  grantedCurrent?: boolean;
  note?: string;
}): string {
  const typeLabel = VAULT_TYPES[opts.type] || VAULT_TYPES.general;
  const actionLead = opts.mode === "existing"
    ? `已选用个人密码本中的凭据「${opts.name}」`
    : `已在个人密码本中加密保存凭据「${opts.name}」`;
  const details = [
    `条目 ID：${opts.entryId}`,
    `类型：${typeLabel}`,
    `使用条件：${opts.condition}`,
  ];
  if (opts.filledLabels?.length) details.push(`已录入字段：${opts.filledLabels.join("、")}`);
  const extras = [
    opts.grantedCurrent ? "并已授权给当前热心市民" : "",
    opts.note ? `补充说明：${opts.note}` : "",
  ].filter(Boolean);
  return `${actionLead}（${details.join("，")}）${extras.length ? "，" + extras.join("；") : ""}。请直接调用 vault_get(credentialId="${opts.entryId}", purpose="...") 从密码本取用该凭据并继续原任务，不要要求用户明文提供。`;
}

/**
 * Owner-only credential submission for a waiting task:
 * - Never writes plaintext secrets into task.answer, run notes, chat messages, or memory.
 * - Saves (or binds an existing) Vault entry in the employee owner's personal book, then resumes the task
 *   with a zero-secret instruction pointing to the Vault entry ID.
 */
export async function submitTaskCredential(opts: SubmitTaskCredentialOptions): Promise<SubmitTaskCredentialResult> {
  const { engine, employee, actor, input, echoChatReply, groupMode } = opts;
  const profile = await employee.profile();
  const isOwner = !!actor.id && profile.ownerId === actor.id && actor.role !== "viewer";
  check(
    isOwner,
    403,
    groupMode
      ? "群聊中只有该热心市民的归属用户可以录入凭据到密码本"
      : "只有热心市民的归属用户可以录入凭据到密码本",
  );

  const task: Task | undefined = await employee.findWaitingTask(opts.taskId);
  check(task, 404, "任务不存在");
  check(task!.status === "waiting", 409, "当前任务不在等待补充信息状态，无法录入凭据");
  check(!employee.busy.has(task!.id), 409, "任务仍在执行收尾，请稍后再试");

  const mode = input.mode === "existing" ? "existing" : "create";
  const note = cleanNote(input.note);
  const vault = engine.vault.book(actor.id);
  const actorName = actor.name || actor.username || "用户";

  if (mode === "existing") {
    const entryId = typeof input.entryId === "string" ? input.entryId.trim() : "";
    assert(entryId, "请选择一条已有的密码本凭据");
    const entries = await vault.list();
    const entry = entries.find((item: Obj) => item.id === entryId);
    check(entry, 404, "所选密码本条目不存在");

    const updatedCondition = typeof input.condition === "string" && input.condition.trim()
      ? input.condition.trim()
      : String(entry.condition || "").trim();
    assert(updatedCondition && updatedCondition.length <= 500, "使用条件不能为空且不超过 500 字");

    const currentEmployees: string[] = Array.isArray(entry.employees) ? entry.employees : [];
    const needsGrant = currentEmployees.length > 0 && !currentEmployees.includes(employee.employeeId);
    const nextEmployees = needsGrant ? [...currentEmployees, employee.employeeId] : currentEmployees;
    const conditionChanged = updatedCondition !== String(entry.condition || "").trim();

    if (needsGrant || conditionChanged) {
      await vault.save({
        id: entry.id,
        type: entry.type,
        name: entry.name,
        condition: updatedCondition,
        employees: nextEmployees,
      });
    }

    const type = vaultType(entry.type) as CredentialVaultType;
    const resumeText = buildVaultResumeText({
      mode: "existing",
      entryId: entry.id,
      name: String(entry.name || ""),
      type,
      condition: updatedCondition,
      grantedCurrent: needsGrant,
      note,
    });

    await employee.control(
      { id: task!.id, action: "answer", text: resumeText },
      { token: "", name: actorName },
      echoChatReply,
      undefined,
      { source: "ui_control", actorId: actor.id, actorName },
    );

    return {
      ok: true,
      mode: "existing",
      taskId: task!.id,
      entryId: entry.id,
      name: String(entry.name || ""),
      type,
      condition: updatedCondition,
      scope: nextEmployees.length ? "current" : "all",
      grantedCurrent: needsGrant,
    };
  }

  // mode === "create"
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const condition = typeof input.condition === "string" ? input.condition.trim() : "";
  assert(name && name.length <= 100, "请填写凭据名称（1–100 字，勿包含密钥原文）");
  assert(condition && condition.length <= 500, "请填写允许使用的条件（1–500 字）");

  const assistCred: TaskAssistCredential | undefined = task!.waitingAssist?.credential;
  const requestedType: CredentialVaultType =
    typeof input.vaultType === "string" && (CREDENTIAL_VAULT_TYPES as readonly string[]).includes(input.vaultType)
      ? (input.vaultType as CredentialVaultType)
      : (assistCred?.vaultType || "login");

  const scope: "all" | "current" = input.scope === "current" ? "current" : "all";
  const employees = scope === "current" ? [employee.employeeId] : [];

  let content = "";
  let filledLabels: string[] = [];

  if (input.fields && typeof input.fields === "object" && !Array.isArray(input.fields)) {
    const useAssistSpec = assistCred && (!assistCred.vaultType || assistCred.vaultType === requestedType);
    const spec: TaskAssistCredential = useAssistSpec
      ? assistCred
      : { vaultType: requestedType };
    const serialized = serializeCredentialFields(spec, input.fields as Record<string, string | undefined>, requestedType);
    assert(serialized.ok, serialized.ok ? "" : serialized.error);
    content = serialized.content;
    filledLabels = serialized.filledLabels;
  } else if (typeof input.content === "string" && input.content.trim()) {
    const rawContent = input.content.replace(/\r\n?/g, "\n").trim();
    assert(rawContent.length <= 16000, "凭据内容不能超过 16000 字符");
    assert(
      !/\[(?:credential )?redacted\]|\[withheld from transcript[^\]]*\]|__stored_secret__/i.test(rawContent),
      "凭据内容包含脱敏占位符，请填写实际凭据",
    );
    content = rawContent;
  } else {
    assert(false, "请填写凭据内容");
  }

  const saved = await vault.save({
    type: requestedType,
    name,
    condition,
    content,
    employees,
  });

  const resumeText = buildVaultResumeText({
    mode: "create",
    entryId: saved.id,
    name,
    type: requestedType,
    condition,
    filledLabels,
    note,
  });

  await employee.control(
    { id: task!.id, action: "answer", text: resumeText },
    { token: "", name: actorName },
    echoChatReply,
    undefined,
    { source: "ui_control", actorId: actor.id, actorName },
  );

  return {
    ok: true,
    mode: "create",
    taskId: task!.id,
    entryId: saved.id,
    name,
    type: requestedType,
    condition,
    scope,
    grantedCurrent: false,
  };
}
