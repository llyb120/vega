import { refName } from "./history";
import { REPETITIVE_OUTPUT_ERROR, type RepetitionStream } from "./provider";
import type { Message } from "./store";

export type DmRepetition = { stream: RepetitionStream; modelKey: string; repeated?: true };
const channel = { text: "正文", thinking: "推理流", tool_args: "工具参数" };
const legacy = "本轮未完成：" + REPETITIVE_OUTPUT_ERROR + "\n已执行的操作仍保留，可补充消息继续。";
const retryOnly = /^(?:继续|接着做|继续处理|继续做|重试|再试一次|resume|continue|retry)[。！!.\s]*$/iu;
export class DmRetryBlocked extends Error {
  constructor() { super("本次未请求模型。请改用其他模型，或补充具体的第一步，例如「先只列出需要核对的三项信息」。"); }
}
export function repetitionNotice(failure: DmRepetition) {
  const action = failure.repeated
    ? "同一模型已连续中止。原样重发或只说「继续」不会再请求该模型。请换模型，或缩小范围，例如「先只列出需要核对的三项信息」。"
    : "可发送「继续」尝试分步处理，或直接指定先做哪一步。";
  return "本轮未完成：检测到模型输出长段机械重复（" + channel[failure.stream] + "），已停止本轮。已有操作不会撤销。\n" + action;
}

// Work only on the already authorized, projected DM suffix. Never load an
// original message from behind a retirement, compression or session boundary.
function body(m: Message) {
  const prefix = "[" + refName(m.seq!) + "] ";
  const text = m.text || "";
  return (text.startsWith(prefix) ? text.slice(prefix.length) : text).trim();
}
function plain(m: Message, actor: string) {
  return m.role === "user" && m.seq && m.actorId === actor && !m.runtime && !m.group &&
    !m.newTask && !m.newSession && !m.taskInput && !m.taskControlEcho && !m.notice &&
    !m.backgroundReceipt && !m.taskNoticeId && !m.matterReply && !m.quote &&
    !m.images?.length && !m.files?.length && !m.videos?.length && !m.taskRefs?.length &&
    !m.taskRefUnavailable && !m.assistChoice && !m.intentAnnotation && !m.decisionSeq && !!body(m);
}

function failedTurn(rows: Message[], end: number, actor: string) {
  const abort = rows[end], error = rows[end-1];
  if (abort?.runtime !== "turn_aborted" || !abort.seq || !error?.seq || error.role !== "assistant" ||
      !error.error || error.calls?.length || (!error.dmRepetition && body(error) !== legacy)) return;
  let start = end - 2;
  // Keep every call and receipt. A turn that made progress never counts as a stall.
  while (start >= 0 && (rows[start].role === "tool" ||
    (rows[start].role === "assistant" && rows[start].calls?.length))) start--;
  const input = rows[start];
  if (!input?.seq || input.role !== "user" || input.actorId !== actor || input.runtime || input.group ||
      input.newSession || input.taskRefUnavailable || input.taskInput || input.taskControlEcho ||
      (error.replyToSeq && error.replyToSeq !== input.seq)) return;
  return { start, input, progress: start !== end - 2, marker: abort.seq, failure: error.seq, meta: error.dmRepetition };
}

export function dmRecovery(rows: Message[], actor: string, seq: number, modelKey: string) {
  const current = rows.at(-1);
  if (!current || current.seq !== seq || !plain(current, actor)) return;
  let i = rows.length - 2;
  // Local refusals preserve the user's bubbles without stacking more errors.
  // Check *all* such bubbles against the failed task before excluding any.
  while (i >= 0 && plain(rows[i], actor)) i--;
  const last = failedTurn(rows, i, actor);
  if (!last || (i < rows.length - 2 && !last.meta?.repeated)) return;
  const chain = [last];
  let goal = last.input;
  // Collapse a bounded suffix of adjacent retries, never an earlier incident
  // separated by a result, another task, a different instruction, or a tool.
  while (!chain.at(-1)!.progress && chain.length < 10 && plain(goal, actor)) {
    const older = failedTurn(rows, chain.at(-1)!.start - 1, actor);
    if (!older || older.progress || older.input.taskTag !== goal.taskTag ||
        older.input.chatClientId !== goal.chatClientId || older.input.senderClientId !== goal.senderClientId ||
        (goal.topicTaskId && older.input.topicTaskId !== goal.topicTaskId) ||
        (!retryOnly.test(body(goal)) && body(older.input) !== body(goal))) break;
    chain.push(older);
    goal = older.input;
  }
  const skip = new Set<number>();
  for (let n = i + 1; n < rows.length; n++) {
    const m = rows[n];
    if (m.taskTag !== goal.taskTag || (m.topicTaskId && m.topicTaskId !== goal.topicTaskId) ||
        m.chatClientId !== goal.chatClientId || m.senderClientId !== goal.senderClientId ||
        (!retryOnly.test(body(m)) && body(m) !== body(goal))) return;
    if (m !== current) skip.add(m.seq!);
  }
  const stalled = !last.progress && last.meta?.modelKey === modelKey;
  if (stalled && last.meta?.repeated) throw new DmRetryBlocked();
  // Keep the newest safety warning and the latest plain copy of the task,
  // unless a richer original with references/attachments already carries it.
  let haveGoal = body(current) === body(goal) ||
    chain.some(({input}) => !plain(input,actor) && body(input) === body(goal));
  for (const turn of chain) {
    skip.add(turn.failure);
    if (turn !== last) skip.add(turn.marker);
    if (turn.progress || !plain(turn.input,actor)) continue;
    if (haveGoal || retryOnly.test(body(turn.input))) skip.add(turn.input.seq!);
    else haveGoal = true;
  }
  const hint = "[本轮中断恢复] 上次生成发生机械重复。按最新用户要求分步处理，先推进一个最小可验证步骤，" +
    "不复述长需求，不续写异常片段，简短说明结果或具体阻碍。先核对已有回执和现场，不得重放已执行或结果不明的操作，不新增授权。";
  return { skip, hint, stalled, previous: last.meta };
}
