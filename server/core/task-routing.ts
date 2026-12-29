import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { canUseHistoryDialog } from "./bot-sharing";
import { attachMatter, detachTaskMatter, taskMatterScope } from "./matters";
import { isSuccessfulObservation } from "./agent-phase";
import { id } from "./util";
import { modelHistoryMessage, modelHistoryRows } from "./retired-task-history";
import type { Employee, EmployeeState, Task } from "./employee";
import { isTaskControlEcho, type Message, type Session, type Store } from "./store";
import { declinesNewTask, discussionOnly, independentIntent, requestText } from "./dm-request-intent";
export { dmDestination, independentIntent, separateDmTasks } from "./dm-request-intent";

// The model and its tools must agree on the request even if a control echo
// was appended while the provider was running. Keep the common indexed read.
export async function latestUserInput(store: Store, key: string, retired: boolean) {
  if (!retired) {
    const last = await store.lastMessage(key, "user");
    if (!last || (!last.backgroundReceipt && !isTaskControlEcho(last))) return last;
  }
  const { rows } = await (retired ? modelHistoryRows(store, key) : store.sharedMessages(key));
  const input = rows.findLast(m => m.newSession || (m.role === "user" && !m.backgroundReceipt && !isTaskControlEcho(m)));
  return input?.newSession ? undefined : input;
}

function taskLinks(text: string) {
  const links = new Set<string>();
  for (const raw of text.match(/https?:\/\/[^\s<>"'`]+/gi) || []) {
    try {
      const url = new URL(raw.replace(/[),.;，。；）》\]}]+$/u, ""));
      const path = url.pathname.replace(/\/+$/, "") || "/";
      links.add(url.origin + path + url.search);
      // Entity IDs in a path stay the same when a site adds tracking/navigation query parameters.
      if (/\/(?:\d{6,}|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24,})$/i.test(path)) links.add(url.origin + path);
    } catch { /* Invalid links are not task identifiers. */ }
  }
  return links;
}

export function relatedTasks(tasks: Task[], text: string, separateItems = false) {
  const tokens = new Set(text.match(/[A-Za-z0-9_:-]+/g) || []), links = taskLinks(text);
  // A different item can be a bare ticket number alongside a link. Never
  // match numbers taken from a URL against unrelated tickets.
  const ids = links.size ? (separateItems ? requestText(text).match(/\b\d{6,}\b/g) || [] : [])
    : [...tokens].filter((token) => /^\d{6,}$/.test(token));
  return tasks.filter((task) => {
    const key = typeof task.key === "string" ? task.key : "", suffix = key.includes(":") ? key.split(":").at(-1)! : "";
    if (tokens.has(task.id) || (key && tokens.has(key)) || (!links.size && suffix.length >= 6 && tokens.has(suffix))) return true;
    if (ids.length) {
      const taskTokens = new Set(task.text.match(/[A-Za-z0-9_:-]+/g) || []);
      if (ids.some((id) => taskTokens.has(id))) return true;
    }
    return links.size > 0 && [...taskLinks(task.text)].some((link) => links.has(link));
  });
}

export function dmDispatchReceipt(text: string, split?: boolean, itemKey?: string): NonNullable<Task["dmDispatch"]> {
  const digest = (s: string) => createHash("sha256").update(s.trim().replace(/\s+/g, " ")).digest("hex");
  return { body: digest(text), ...(split && { split: true, itemKey: itemKey?.trim() ? digest(itemKey) : undefined }) };
}

export function dmSourceSeq(task: Task) {
  return task.chatSourceSeqs?.[0] ?? task.chatSource?.seq;
}

// Natural continuation + an actual human-selected predecessor + the same
// resource can resume. A bare "之前", a matching URL or a new objective can't.
export function specificallyContinues(text:string) {
  const intent=requestText(text);
  return /^(?:请|麻烦)?(?:继续|接着|沿用)(?:刚才的?|上次的?|原来?的?|之前的?|这个|该)(?:任务|事项|工作|排查|调查|修改|实现|方案|报告)/.test(intent) &&
    !/(?:另[一外开]|换[个项]|新(?:的)?(?:目标|任务|事项)|这次(?:改|换|只|要))/u.test(intent);
}
// Conversation fillers separated from an actual instruction are not the
// instruction. This also exposes a following hold, not just a positive edit.
function turnDirection(text:string) {
  return text.trim().replace(/^(?:(?:好的?|嗯+|收到|明白了|谢谢|行|可以)[，,。！!\s]+)+/u,"")
    .replace(/^(?:(?:please|thanks|thank you|okay|ok|sure|yes)[,!.\s]+)+/iu,"").trim();
}

// A second topic is not an addition to a selected task. In particular, an
// additional requirement/constraint is different from an additional matter.
function startsAnotherMatter(text:string) {
  return /(?:^|[，,。.;；！!：:\n\s])(?:我)?(?:还(?:有|要|想问)|另(?:外)?有|顺便(?:还)?有)(?:一|另一个)?[个件项]?(?:事(?:情|项)?|任务|问题|需求|目标|委托)(?=$|[，,。.;；！!：:\n\s])/u.test(text)||
    /\b(?:another|separate|new) (?:request|task|question|topic|goal|matter|thing)\b/iu.test(text);
}

/** A whole-turn execution withdrawal/deferral or target denial outranks an
 * earlier suggested edit, including when the user explicitly selected a
 * matter. Do not treat every negative word as withdrawal: "不用千元" and
 * "不要采摘样本" are restrictions on content or method, not on the task.
 * Only match action-level/timing/target clauses, never quoted material. */
function withholdsResume(text:string) {
  const clauses=text.split(/[，,。！？!?；;：:\n]+|[.]+(?=\s|$)|…+/u).map(c=>turnDirection(c)
    .replace(/^(?:(?:但是|但|不过|然而|其实|那么|那就|请|麻烦|帮我)\s*)+/u,"")
    .replace(/^(?:(?:but|however|please|actually)\s+)+/iu,"").replace(/’/g,"'").trim()).filter(Boolean);
  return clauses.some((c,i)=>{
    // Bare withdrawal, or a prohibition of the work as a whole (including
    // deictic targets). A concrete remaining object is a scope instruction.
    const now=c.replace(/^(?:(?:现在|目前|暂时|暂且|先|这会儿|这回|今天|此刻|眼下|这次|本次)\s*)+/u,"");
    if(/^(?:(?:不用|不需要|不必|无需)(?:了)?|算了|不做了|不改了|不办了|不干了|不执行了)(?:吧|了)?$/u.test(now))return true;
    if(/^(?:暂不|不要|别|不用|不必|无需|不再|不需要|不)(?:(?:先|再|继续|立即|实际|真的|直接|去)\s*)*(?:动|动手|改|改动|更改|修改|碰|做|办理|办|干|处理|跟进|推进|执行|跑|运行|启动|开始|开工|派单|操作|继续)(?:(?:这|那)(?:个|件|项|次)?(?:事(?:情|项)?|任务|工作|项目|委托|操作)?|(?:本|原|当前|刚才的|原来的)(?:任务|事项|工作|项目|委托)|任何操作|任何修改)?(?:了|吧|哈|啦|一下|先)?$/u.test(now))return true;
    // A timing clause is not a new task, and a denial of the selected object
    // is not a correction addressed to that object.
    if(/^(?:(?:缓(?:一)?缓|等(?:一)?等|稍等|等等看|缓一会儿?|放一放|放着|搁一搁|搁着|不着急)(?:吧|了|哈)?|(?:以后|稍后|稍晚|晚(?:一)?点|回头|改天|过会儿?|等会儿?|等一下|一会儿?|等确认后)(?:再)?(?:说|做|改|执行|处理|继续|考虑|看看)(?:吧|了)?)$/u.test(now))return true;
    if(/^(?:(?:我)?(?:说的|指的|要的)?不是(?:说|指)?(?:这|那)(?:个|件|项)(?:任务|事项|项目|工作|请求|委托|东西)?(?:吧|啊|呀|啦)?|(?:这|那)(?:个|件|项)(?:任务|事项|项目|工作)?不对)$/u.test(now))return true;
    // A final unqualified "just look/wait" is informational; a prior
    // concrete step such as "先看样例" in an affirmative edit remains valid.
    if(i===clauses.length-1&&/^(?:(?:先|暂时|只|仅)(?:看看|看一下|看下|观望|等等|缓缓|不动)(?:吧|就行|好了)?)$/u.test(c))return true;
    if(/^(?:let(?:'s| us)\s+)?(?:put|set|leave)\s+(?:it|this|the task|the project)\s+(?:aside|for later)(?:\s+(?:for now|for a while|until later))?$/iu.test(c))return true;
    return /^(?:(?:no(?:t now| need| thanks)?|never mind|not this(?: task| matter| project)?|wrong (?:task|target|matter|project))|(?:(?:for now|now|first)\s+)?(?:(?:do not|don't|dont|not to|no need to)\s+(?:act|change|do|edit|modify|proceed|continue|run|execute|start|resume|touch|dispatch)(?:\s+(?:it|this|the task|the project|anything|yet|for now|right now)){0,3}|(?:hold off|wait|pause|leave it)(?:\s+(?:for now|until later|a bit|please|please wait|before acting))?))(?:\s+please)?$/iu.test(c);
  });
}

/** A selected matter supplies a referent, not a mandate to execute. A
 * native amendment needs an affirmative continuation/revision/constraint.
 * Direct ordinary tasks (buy X, investigate new X, a pasted fact or question)
 * are deliberately not retroactively converted into an edit merely because
 * the user is replying from a matter page. No extra model classifier. */
function selectedResumeInstruction(text:string) {
  const edit=turnDirection(text).replace(/^(?:(?:请|麻烦|帮我)\s*)+/u,"");
  if(!edit)return false;
  if(/^(?:继续|接着|续做|续办|沿用)(?:[。！!.\s]*$|(?:吧|就好|这|原|本|该|当前|刚才|之前|前面|上次|把|将|做|办|处理|执行|改|调|补|查|核|验|读|写|跟进|完善|优化|完成|推进|落实))/u.test(edit))return true;
  if(/^(?:(?:再|还(?:要|需要)?|也)?(?:补充|追加|增补|添加|增加|补齐|补全|删减|删除|去掉|移除|更正|纠正|修订|修正|修改|调整|优化|完善|更新|替换|收窄|扩大|缩小|改为|改成|改用|换成|换用|改一下|换一下|统一|保留)|再(?:查|核查|核对|检查|验证|统计|读|看|算)|(?:只|仅)(?:保留|输出|显示|交付|查|看|检查|核对|验证|统计|处理|改|使用|采用|执行)|(?:控制|限制|限定)在)(?:[^，,。;；\n]|[：:])+/u.test(edit))return true;
  if(/^[^，,。;；\n]{1,36}(?:改为|改成|换成|调整为|更新为|收窄到|扩大到|缩小到|一律(?:匿名|化名)|只保留)[^，,。;；\n]+/u.test(edit))return true;
  if(/^(?:按|按照|依照|根据|基于|用|使用|采用|以)[^，,。;；\n]{1,80}(?:继续|续做|补充|补齐|调整|修改|改为|改成|修订|替换|更新|重算|重新(?:核对|统计|计算)|为准)|^(?:按原样|按原方案|沿用原要求)[。！!.\s]*$/u.test(edit))return true;
  if(/^(?:[0-9一二两三四五六七八九十百]+(?:[.点][0-9]+)?\s*[^，,。;；\n]{1,12})(?:即可|就行|足够|就够了)[。！!.\s]*$/u.test(edit))return true;
  // A concrete method/content exclusion is an affirmative scope constraint,
  // unlike a prohibition against doing the selected work as a whole. The
  // whole-turn hold guard has already rejected the latter.
  if(/^(?:不要|别|不用|无需|不必|禁止)(?:再)?(?:使用|采用|引用|包含|采集|采摘|取样|公开|外传|上传|下载|保存|截图|拍照|发送|转发|登录|删除|覆盖|写入|读取|合并)[^，,。;；\n]{1,60}/u.test(edit))return true;
  const en=turnDirection(edit).replace(/^(?:(?:could you|can you|would you)\s+)+/iu,"");
  return /^(?:continue|resume|carry on|go on)(?:\b|[.!]?$)/iu.test(en)||
    /^(?:revise|adjust|change|replace|switch|update|modify|correct|amend|refine|add|append|remove|omit|keep|limit|restrict|narrow|expand|recheck|recalculate)\s+\S/iu.test(en)||
    /^(?:only|just)\s+(?:keep|show|check|verify|read|use|include|deliver|change)\s+\S/iu.test(en)||
    /^(?:use|follow|apply)\s+[^.,;\n]{1,80}(?:instead|attached|original|previous|existing|current)|^(?:do not|don't|avoid|never)\s+(?:include|quote|upload|download|publish|share|send|save|delete|collect|sample|disclose|use)\s+\S/iu.test(en);
}

const selectedStatusObject=/^(?:(?:这(?:个|项)?|该|原(?:来的?)?|当前|现在|目前|前面|之前|上次|刚才)(?:的)?\s*)*(?:(?:任务|事项|工作|项目|执行)(?:的)?\s*)?(?:进度|进展|状态|完成情况|执行情况|运行情况|处理情况|是否完成|结果)(?:\s*(?:如何|怎样|怎么样|呢|是什么|到了哪))?[。！!.\s]*$/u;

function selectedStatusInquiry(text:string) {
  const edit=turnDirection(text).replace(/^(?:(?:请|麻烦|帮我)\s*)+/u,"");
  const m=/^(?:(?:只|仅|先|就)(?:想|要)?\s*)?(?:看看|看|查查|查看|查询|查|了解|告诉我|说说|报一下)(?:一下|下|一遍)?[：:\s]*(.+)$/u.exec(edit);
  return !!m&&selectedStatusObject.test(m[1].trim());
}

/** A selected matter can receive a new, affirmative sub-work request
 * without editing an existing execution (for example, analyze the newly
 * attached data). The object must be actual work, not a request to read
 * the task's existing status. This is an additional positive grammar only
 * for child dispatch, never for native resume or unselected chat. */
function selectedChildInstruction(text:string) {
  const edit=turnDirection(text).replace(/^(?:(?:请|麻烦|帮我)\s*)+/u,"");

  const inspect=/^(?:查找|查询|查查|查看|查|检索|搜索|核对|核查|核实|验证|检查)(?:一下|下|一遍)?[：:\s]*([^，,。;；\n][^\n]*)/u.exec(edit);
  if(inspect)return !selectedStatusObject.test(inspect[1].trim())&&/[^\s。！!，,；;：:]/u.test(inspect[1]);
  if(/^(?:调查|调研|研究|比较|对比|分析|统计|计算|整理|汇总|撰写|编写|制作|编制|生成|绘制|输出|提供|给出|交付|测试|评估|设计|实现)(?:一下|下)?[：:\s]*[^，,。;；\n\s！!]/u.test(edit))return true;
  if(/^(?:继续|接着|续做|续办)\s*[^，,。;；\n]{1,48}(?:事项|任务|工作|调查|报告|分析|排查|检查|核查|研究)[。！!.\s]*$/u.test(edit))return true;
  const en=turnDirection(edit).replace(/^(?:(?:could you|can you|would you)\s+)+/iu,"");
  const englishInspect=/^(?:look up|look into|find|search for|check|inspect|verify|review)\s+(.+)/iu.exec(en);
  if(englishInspect)return !/^(?:(?:the|my|this|that|current|existing|latest|task)\s+)*(?:status|progress|completion|results?)(?: of .+)?[.!\s]*$/iu.test(englishInspect[1].trim());
  return /^(?:investigate|research|compare|analy[sz]e|calculate|summari[sz]e|prepare|produce|generate|write|draft|assemble|test|evaluate|design|implement|deliver)\s+\S/iu.test(en);
}

/** The explicit intent-correction UI supplies affirmative context rather
 * than requiring a routing keyword. However, a whole-turn withdrawal, new
 * target, status lookup or discussion must never wake the selected task. */
export function intentCorrectionText(text:string) {
 const raw=requestText(text);
 if(!raw||withholdsResume(raw)||startsAnotherMatter(raw)||discussionOnly(raw)||selectedStatusInquiry(raw))return false;
 const clauses=raw.split(/[，,。！？!?；;：:\n]+|[.]+(?=\s|$)/u).map(c=>turnDirection(c)
   .replace(/^(?:(?:但是|但|不过|然后|再者|请(?!问)|麻烦|帮我|我想|我要求)\s*)+/u,"").trim()).filter(Boolean);
 // The entire correction must remain about this intent. An explicit task
 // control/approval is never an amendment, even beside a real correction.
 if(clauses.some(c=>
   /^(?:我)?(?:并非|不是)(?:想|要|让你|要求你?)(?:继续|执行|修改|更改|处理|启动)(?:这(?:个|项)?任务|当前任务|了|吧)?$/u.test(c)||
   /^(?:我)?(?:另(?:外)?一(?:个|件|项)?|另(?:外)?的|还(?:有|要)(?:另)?一(?:个|件|项)?|新(?:的)?|第二(?:个|件|项))(?:任务|事项|委托|工作|项目)/u.test(c)||
   /^(?:我)?(?:停止|暂停|撤销|撤回|取消|终止|中止|关闭)(?:一下)?(?:(?:(?:这|那)(?:个|件|项|次)?|本(?:次|项)?|当前|原(?:来)?)的?)?(?:任务|事项|工作|委托|执行)(?:吧|了|即可)?$/u.test(c)||
   /^(?:把|将)(?:(?:(?:这|那)(?:个|件|项|次)?|本(?:次|项)?|当前|原(?:来)?)的?)?(?:任务|事项|工作|委托)(?:先|立即|直接)?(?:停止|暂停|撤销|撤回|取消|终止|中止|关闭)(?:掉|吧|了|即可)?$/u.test(c)||
   /^(?:我)?(?:同意|批准|通过|确认|接受|拒绝|驳回|否决)(?:(?:(?:这|那)(?:个|项|次)?|本(?:次|项)?|当前|此次|该)的?)?(?:(?:任务|事项|工作|委托)的?)?(?:审批|复核|审核|验收|部分交付|未验证交付)(?:操作)?(?:通过|执行|继续|吧|了|即可)?$/u.test(c)||
   /^(?:please\s+)?(?:(?:cancel|stop|pause|withdraw)\s+(?:(?:the|this|current|selected)\s+)*(?:task|matter|work)|(?:approve|accept|reject)\s+(?:(?:the|this|current)\s+)*(?:approval|review|partial delivery))(?:\s+please)?$/iu.test(c)||
   /^(?:给我|帮我|请帮我|请)?(?:购买|买|支付|下单|转账|付款|汇款)(?:一|[0-9]|个|台|件|张|只|笔|这|那|\s)/u.test(c)))return false;
 // Do not use the mere presence of a question mark as a classifier. A
 // question followed by a real clarification (e.g. a corrected currency)
 // is still an edit. Only turns made entirely of inquiries are refused.
 const inquiry=(c:string)=>
   /^(?:你好|您好|谢谢|感谢|收到|好的?|确认|同意|明白了|请问|问一下|问问|想问|知道|了解|(?:我)?(?:只(?:是)?|仅(?:仅)?)想(?:问|问一下|了解|知道))[。！!\s]*$/u.test(c)||
   /^(?:请问)?(?:你|您|模型|系统|它)?(?:为什么|为何|怎么回事|如何理解|怎么理解|如何得出|怎么得出)/u.test(c)||
   /^(?:(?:你|您)?(?:能否|能不能|可以|能)?(?:解释|说明)(?:一下|下)?(?:你|您|模型|系统)?(?:为什么|为何|原因|依据|理由|这样理解)|(?:我)?(?:只(?:是|想)?|仅(?:仅|是)?)(?:想|要)?(?:了解|知道|问问|问一下).*(?:为什么|为何|怎么|原因|依据|理解))/u.test(c)||
   /^(?:(?:你|您)?(?:能否|能不能|可以|能)?(?:解释|说明)(?:一下|下)?(?:吗|么|呢|吧|就行)?|(?:你|您)?(?:怎么看|怎么想|有何看法)(?:呢|吗)?)$/u.test(c)||
   /^(?:知道|了解|问问|问一下|告诉我|说说|讲讲).*(?:为什么|为何|怎么|原因|依据|理解)/u.test(c)||
   /^(?:请问)?(?:你|您|模型|系统)(?:对|是|把).{0,40}?(?:怎么|如何)理解/u.test(c)||
   /^(?:请问|你|您|我想知道|我想了解).*(?:依据|原因|理由)(?:是)?什么(?:呢|吗)?$/u.test(c)||
   /^(?:你|您)?(?:是不是|是否)(?:理解错了|理解有误|弄错了)(?:呢|吗)?$/u.test(c)||
   /^(?:why\b|how (?:did|do|could) (?:you|it)\b|what (?:is|was) (?:the|your) (?:basis|reason|rationale)\b|(?:could you|can you|please)\s+explain\b|I (?:only|just) want to (?:understand|know)\b)/iu.test(c)||
   selectedStatusInquiry(c);
 return !!clauses.length&&!clauses.every(inquiry);
}

/** The same authenticated source and whole-turn positive action gate
 * applies regardless of whether a selected-matter model proposes a resume
 * or a child task. A reference alone never authorizes an operation. */
export function selectedMatterBlocksDispatch(session:Session,m:Readonly<Message>) {
  return !(m.matterReply||m.taskRefs?.[0]?.intent==="follow_up")||!nativeResumeTurn(session,m,true,"child");
}

/** Resume is a model proposal, not evidence that a human has referred to
 * earlier work. A real selection can supply the omitted object; otherwise
 * the human text must express a dependency on the preceding request. */
export function nativeResumeTurn(session:Session,m:Readonly<Message>,includePlainContinuation=true,selectedWork:"resume"|"child"="resume") {
  const actor=dmActorId(session);
  if(!actor||!ownInput(m,actor)||!m.seq||m.newSession||m.newTask||m.taskRefUnavailable||
    m.progress||m.taskNoticeId||m.error||
    (m.taskRefs?.length||0)>1||m.taskRefs?.some(r=>r.intent&&r.intent!=="follow_up"))return false;
  const text=requestText(m.text||"").replace(/(?:不要|不用|不必|无需|别)(?:再)?(?:新开|新建|开|建)(?:一?个)?(?:新)?任务[，,。;；]?\s*/gu,"");
  if(!text||withholdsResume(text)||discussionOnly(text)||independentIntent(text)||declinesNewTask(text)||/[?？]/u.test(text)||
    /(?:另(?:外|起|开|一(?:个|件|项))|分别|独立(?:做|处理|任务|事项)|新开|新建|分叉|分支|重启|重做|停(?:止|掉)|暂停|取消(?:任务|委托|执行)|不要继续|不用再做|先不做|先别做|别再|只是(?:讨论|举例)|如果|假设|完成后再|等.+再做)/u.test(text)||
    /\b(?:new (?:task|project)|separately|stop working|just an example|hypothetically|once (?:it|this) is done)\b/iu.test(text))return false;
  const edit=text.replace(/^(?:(?:请|麻烦|帮我)\s*)+/u,"");
  // A standalone refusal, a greeting, or a read-only status question must
  // not wake work just because the model happens to have a focused ID.
  if(/^(?:先\s*)?(?:(?:暂不|不要|不用|不必|无需|别|不再)(?:再|去)?(?:动|改|碰|做|办|处理|跟进|执行|跑|启动|派|购买|修改|操作)|不需要(?:了|执行|操作|做|改|处理)|不用了)/u.test(edit)||
    /^(?:你好|您好|嗨|hello|hi|hey|谢谢|感谢|辛苦了|早上好|晚上好|晚安|早安|好的?|嗯+|哦+|收到|知道了|明白了|同意|确认)(?:[。！!\s，,]*(?:呀|啊|了|哈|呢|吧|谢谢|辛苦了|你好|您好))*[。！!.\s]*$/iu.test(edit)||
    /^(?:(?:请问|想知道)?(?:现在)?(?:为什么|为何|怎么回事|进度(?:如何|怎样|怎么样)|做到哪|完成了没有|好了吗|完成了吗|查到什么|状态如何)|(?:看|看看|查看|查询|告诉我)(?:一下)?(?:当前|现在|原来|之前|这[个项]|该)?(?:的)?(?:任务)?(?:进度|状态|结果|报告)(?:\s|[。！，,]|$))/u.test(edit)||
    /^(?:(?:no|do not|don't|please don't)\s+(?:resume|continue|do|act|touch|change|run|dispatch|start|proceed)|what is the status|how (?:is|are) .+ progressing)/iu.test(edit))return false;
  // A selected destination can supply an omitted object, but must not
  // supply the execution intent. Mixed/new matter clauses cannot be appended
  // wholesale to the former task even when a first clause looks affirmative.
  const selected=includePlainContinuation&&!!m.matterReply||m.taskRefs?.[0]?.intent==="follow_up";
  if(selected&&(startsAnotherMatter(text)||selectedStatusInquiry(edit)))return false;
  if(selected){
    // A contrast clause may withdraw the earlier requested work; require
    // its own affirmative direction instead of treating every earlier verb
    // as perpetual authorization. A clear scoped restriction still counts.
    const override=/(?:^|[，,。;；\n])\s*(?:但是|但|不过|然而|but\b|however\b)\s*[,，]?\s*(.+)$/iu.exec(edit)?.[1];
    if(override&&(selectedStatusInquiry(override)||!selectedResumeInstruction(override)&&!selectedChildInstruction(override)))return false;
  }
  if(selected&&(selectedResumeInstruction(edit)||selectedWork==="child"&&selectedChildInstruction(edit)))return true;
  if(specificallyContinues(text)||/^(?:继续|接着做|继续处理|继续做|照旧继续|resume|continue)(?:吧|就好)?[。！!.\s]*$/iu.test(edit))return includePlainContinuation;
  const objectEdit=/^(?:把|将)[^。;；\n]{1,48}?(?:改成|改为|换成|调整为|收窄到|扩大到|缩小到)/u.test(edit);
  if(objectEdit)return !!m.matterReply||selected||/^(?:把|将)(?:原(?:来)?的|刚才的|上述|这份|本次的|交付格式|输出格式|验收标准|统计口径)/u.test(edit);
  return /^(?:(?:再)?补充(?:一[条个点项])?(?:要求|限制|条件|说明|[：:])|[^，,。;；\n]{1,18}再(?:加|补)(?:一[条项个点])?\s*[:：]|(?:刚才|之前|上面)(?:我)?(?:说错|写错|漏说|漏写)(?:了)?[，,:：。]|(?:更正|纠正)(?:一下)?[，,:：]|其余(?:要求)?(?:不变|照旧)[，,:：])/u.test(edit)||
    // Elliptical constraints or revision to this/previous result. The
    // omitted object must still resolve to the unique actual human anchor.
    /^(?:(?:这次|本次|当前|原来|原本|上次|刚才|上述)(?:的)?(?:改为|改成|换成|调整为|更新为|只|仅|统一|不再|仍然)|(?:这份|这项|这个)(?:结果|报告|要求|限制|方案|标准)(?:改|换|增加|补充|调整)|[^，,。;；\n]{1,24}(?:统一|全部|一律)(?:用|按|采用|使用|改成|保留|包含|只|仅|要|需|必须)|每[^，,。;；\n]{1,18}(?:都|均)(?:要|需|应|必须|包含|保留))/u.test(edit)||
    /^(?:(?:please|also)\s+)*(?:one (?:more )?(?:constraint|requirement):|correction:|change the (?:format|scope|acceptance criteria|units?) (?:to|from) |keep the rest (?:unchanged|as is)[,:]|(?:this time|for this (?:report|result)) (?:only|use|keep|change)|(?:all|every) [^.,;\n]{1,32} (?:must|should|should use) )/iu.test(edit);
}

/** Recovery of a mistaken create/supplement must not reinterpret attachments,
 * execution placement or a quoted selection. The existing explicit routes
 * still handle those with their original permission checks. */
export function amendmentTurn(session:Session,m:Readonly<Message>,includePlainContinuation=false) {
  return !m.chatClientId&&!m.quote&&!m.files?.length&&!m.images?.length&&nativeResumeTurn(session,m,includePlainContinuation);
}
export function resourceContinuation(text:string, anchor:Task|undefined) {
  return !!anchor?.continuousDelivery && specificallyContinues(text) && relatedTasks([anchor],text).length===1;
}

export function ambiguousRequest(m: Readonly<Message>) {
  if (m.newTask || m.quote || m.taskRefs?.length || m.topicTaskId || m.group) return false;
  const text = requestText(m.text || "");
  return !!(taskLinks(m.text || "").size || m.files?.length || m.images?.length || /\b\d{6,}\b/.test(text));
}

// Execution belongs to the BOT owner. Only the participant in this DM can
// supply a new request, correct it or replace a pending dispatch.
export function dmActorId(session: Session) {
  if (!session.employeeId || session.taskId || session.groupId || session.phaseRole) return;
  return session.botUserId || session.ownerId;
}

function ownInput(row: Readonly<Message>, actor: string) {
  return row.role === "user" && row.actorId === actor && !row.group && !row.backgroundReceipt &&
    !row.notice && !row.taskInput && !row.phaseWork && !row.privateResultRef && !row.delivery && !row.tasks?.length &&
    (!row.runtime || row.runtime === "steer");
}

/** A bounded adjacent owner's turn for implicit RSI continuity. The same
 * hard dividers as prepareDmInput sever implicit adjacency even if legacy
 * history remains readable. Never jump over a newer human turn to find an
 * older grant; only genuine host receipts/control echoes are skipped. */
export async function previousRsiOwnerInput(store:Store,session:string,before:number,actor:string){
  const {messages}=await store.messagePage(session,{before,limit:32});
  for(const prior of messages.reverse()){
    if(prior.newSession||prior.newTask||prior.group)break;
    if(prior.role!=="user"||prior.backgroundReceipt||isTaskControlEcho(prior))continue;
    if(!ownInput(prior,actor)||prior.quote||prior.runtime||prior.error||!prior.seq)break;
    return prior;
  }
}
/** A current user-authored task-panel request is a binding only when the
 * user explicitly continues that task; a sticky panel alone is not consent. */
export function continuesSelectedTopic(session:Session,message:Readonly<Message>) {
  const actor=dmActorId(session);
  return !!actor&&ownInput(message,actor)&&!!message.topicTaskId&&!!message.seq&&
    !message.progress&&!message.taskNoticeId&&specificallyContinues(message.text||"");
}

/** Only an authenticated human's affirmative continuation without a new
 * explicit target may bind to their actual previous human-selected frame. */
export function continuesPreviousConversation(session:Session,message:Readonly<Message>) {
  const actor=dmActorId(session);
  return !!actor&&ownInput(message,actor)&&!!message.seq&&!message.newTask&&!message.topicTaskId&&!message.quote&&
    !message.taskRefs?.length&&!message.taskRefUnavailable&&!message.chatClientId&&!message.progress&&!message.taskNoticeId&&
    specificallyContinues(message.text||"");
}

// A correction reuses only the user's own previous request. Never re-inject
// a retired task's instructions, its reply, an approval or quoted content.
export async function originalDmRequest(store: Store, session: Session, message: Readonly<Message>) {
  const seq = message.independentRequestSeq;
  const actor = dmActorId(session);
  if (!actor || !seq || !message.newTask || message.actorId !== actor || !message.seq || seq >= message.seq) return;
  const row = await store.message(session.id, seq);
  return row && ownInput(row, actor) && !row.quote && !row.taskRefs?.length ? row : undefined;
}

export async function prepareDmInput(store: Store, session: Session, message: Message): Promise<Message> {
  const actor = dmActorId(session);
  if (!actor || !ownInput(message, actor)) return message;
  const intent = independentIntent(message.text || "");
  if (!intent && !message.newTask) return message;
  const clean = {...message, newTask:true, topicTaskId:undefined, independentRequestSeq:undefined};
  if (intent !== "correction" || message.quote || message.taskRefs?.length || message.files?.length || message.images?.length) return clean;
  const {messages} = await store.messagePage(session.id, {limit: 48});
  for (const prior of messages.reverse()) {
    if (prior.newSession || prior.notice && prior.newTask || prior.group) break;
    if (prior.role !== "user" || prior.backgroundReceipt || isTaskControlEcho(prior)) continue;
    if (!ownInput(prior, actor) || prior.quote || prior.taskRefs?.length || !prior.seq || prior.error) break;
    if (independentIntent(prior.text || "") === "correction") continue;
    const request = requestText(prior.text || "", true);
    if ((!request && !prior.files?.length && !prior.images?.length) || discussionOnly(request) || declinesNewTask(request) ||
        /^(?:已批准执行|同意|批准|拒绝|停止|取消|重试复核|继续|确认|好的?|谢谢|你好)\s*[。！!]*$/.test(request) ||
        /^(?:为什么|怎么回事|是否|请问)|[?？]$/.test(request)) break;
    return {...clean, independentRequestSeq:prior.seq, chatClientId:message.chatClientId || prior.chatClientId,
      senderClientId:message.senderClientId || prior.senderClientId};
  }
  return clean;
}

export const deletedTasks = (employee: string) => "deleted-task:" + employee;

// The live indexes never return archived records. Preserve the record and its
// runs atomically; retiring the model view does not erase human chat messages.
export async function archiveTasks(store: Store, employee: string, state: EmployeeState, tasks: Task[]) {
  const deletedAt = Date.now();
  const runs = new Map<string, EmployeeState["runs"]>();
  for (const task of tasks) runs.set(task.id, []);
  state.runs = state.runs.filter(run => {
    const list = runs.get(run.taskId);
    if (!list) return true;
    list.push(run);
    return false;
  });
  for (const task of tasks) await store.save(deletedTasks(employee), task.id, {deletedAt, task, runs:runs.get(task.id)});
}

export function privateFrame(task: Task) {
  return !task.group && !task.schedule && !task.scheduleTemplateId && !task.spawnedFromScheduleTemplateId &&
    !task.fromDuty && !task.dutyId && !task.novaTaken && !task.novaVerify && !task.owner?.token;
}

export function inPrivateDialog(task: Task, session: Session) {
  return privateFrame(task) && task.chatSource?.session === session.id &&
    (!task.creatorId || task.creatorId === dmActorId(session));
}

function unlink(tasks: Task[], task: Task) {
  if (!task.businessParentId) return;
  assert(!tasks.some(t => [t.parentId, t.retryOf, t.businessParentId].includes(task.id)), "已有后续帧，不能移动历史分支");
  delete task.businessParentId;
  delete task.chainId;
  delete task.chainSeq;
  delete task.chainTitle;
}

export function keepIndependent(tasks: Task[], task: Task) {
  assert(task.routing && !task.parentId && !task.retryOf && privateFrame(task), "不能改写执行帧");
  unlink(tasks, task);
  task.routing = {locked:true};
}

// Apply the correction even if the chat model replies without a tool call.
// Only a unique, host-recorded request can change a live task in place.
export async function correctAssignment(employee: Employee, session: Session, message: Message) {
  if (!message.newTask || !message.independentRequestSeq || !message.actorId || message.actorId !== dmActorId(session)) return;
  const running = await employee.update(async state => {
    // This path can modify a task without going through the model tool guard.
    if (session.botUserId) assert(await canUseHistoryDialog(employee.store, employee.employeeId, session.botUserId, session.id), "共享权限已变更");
    const matches = state.tasks.filter(t => inPrivateDialog(t, session) &&
      dmSourceSeq(t) === message.independentRequestSeq);
    const task = matches.length === 1 ? matches[0] : undefined;
    if (!task?.routing || task.routing.locked || task.parentId || task.retryOf ||
        state.tasks.some(t => [t.parentId, t.retryOf, t.businessParentId].includes(task.id))) return;
    const linked = task.businessParentId;
    await detachLinkedMatter(employee.store,employee.employeeId,state.ownerId,state.tasks,task);
    keepIndependent(state.tasks,task);
    if (linked && task.status === "running") return task.id;
  });
  if (running) {
    // Reuse the ordinary steer/revision machinery so a pending plan cannot
    // commit against the old scope. A correction never resumes a held task.
    await employee.control({action:"resume", id:running, runningOnly:true,
      text:"用户已明确这是独立任务。仅按本帧原始请求处理，重新核对目标和已有变更，不带入前序假设或重复外部操作。"},
      undefined, false, session.id + ":" + message.seq, {source:"model_chat", actorId:message.actorId});
  }
}

/** A display-only business link is not itself a shared matter; only detach
 * the real common registration, not an already independent task. */
export async function detachLinkedMatter(store:Store,employee:string,owner:string,tasks:Task[],task:Task) {
  const parent=task.businessParentId&&tasks.find(t=>t.id===task.businessParentId);
  if(task.matterId&&task.businessParentId&&(!parent||parent.matterId===task.matterId))
    await detachTaskMatter(store,employee,owner,task);
}

// A projection in the task list only. No execution parent, cwd, cache key,
// work session, approval, plan or evidence crosses this edge.
export async function updateBusinessLink(store: Store, tasks: Task[], task: Task,
  link: { taskId?: string; detach?: boolean; observation: number; reason: string }, sessionId?: string) {
  assert(task.routing && !task.routing.locked && !task.parentId && !task.retryOf && privateFrame(task) &&
    sessionId && task.workSession === sessionId && task.status === "running", "本帧不允许自动调整归属");
  const session = await store.session(sessionId);
  assert(session.asyncCoordinator && session.taskId === task.id && !session.phaseRole && !session.taskGroupId &&
    session.employeeId === task.employeeId && session.ownerId === task.execution?.ownerId, "只能在自己的主控会话中调整归属");
  const base = tasks.find(t => t.id === link.taskId);
  assert(link.reason?.trim() && Number.isSafeInteger(link.observation) &&
    link.observation > Math.max(task.cycleBoundarySeq || 0, session.checkpointSeq || 0), "请指出本帧确认同一需求的依据");
  const row = await modelHistoryMessage(store, sessionId, link.observation);
  let completed = false;
  if (row?.role === "user" && row.phaseWork?.stage && row.phaseObservation && row.text) {
    try {
      const event = JSON.parse(row.text.slice(row.text.indexOf("{")));
      completed = event.status === "completed" && !!event.result && event.phaseSession === row.phaseWork.stage;
    } catch { /* A malformed receipt cannot qualify. */ }
  }
  assert(row && !row.error && !row.historicalRead && !row.codingGate && !row.privateResultRef && !row.retiredContextReceipt &&
    ((row.role === "tool" && ["read","mcp","polaris","bash","bash_poll"].includes(row.name || "") &&
      !row.commandReceipt?.running && !row.commandReceipt?.exit && row.text?.trim() && isSuccessfulObservation(row, true)) ||
     completed), "不能依据历史记录或无效回执确认归属");
  if (link.detach) {
    assert(!link.taskId && task.businessParentId, "解除关联时应省略 taskId，且本帧应已关联");
    await detachLinkedMatter(store,session.employeeId!,session.ownerId!,tasks,task);
    unlink(tasks,task);
    task.routing = {...task.routing, confirmedBy:row.seq, reason:link.reason};
    return;
  }
  assert(base && base !== task && base.createdAt < task.createdAt && privateFrame(base) &&
    base.employeeId === task.employeeId && base.execution?.ownerId === session.ownerId &&
    base.chatSource?.session && base.chatSource.session === task.chatSource?.session, "只能关联本对话可访问的前序任务");
  assert(!task.dmDispatch?.split || dmSourceSeq(base) !== dmSourceSeq(task), "同一消息中分别派发的独立任务不能互挂为前序");
  const bindConfirmedMatter=async()=>{
    const scope=await taskMatterScope(store,session.employeeId!,session.ownerId!,task);
    if(scope?.kind!=="dm"||!scope.dialogId)return;
    if(scope.actorId!==scope.ownerId&&!await canUseHistoryDialog(store,scope.employeeId,scope.actorId,scope.dialogId))return;
    await attachMatter(store,scope.employeeId,scope.ownerId,task,base,scope);
  };
  if (task.businessParentId === base.id) {await bindConfirmedMatter();return;}
  assert(!task.chainId || task.businessParentId, "已有执行链的任务不能迁移");
  if(!task.matterId||task.matterId!==base.matterId)await detachLinkedMatter(store,session.employeeId!,session.ownerId!,tasks,task);
  unlink(tasks, task);
  base.chainId ||= id("ch");
  base.chainSeq ||= 1;
  task.chainId = base.chainId;
  task.chainSeq = 1 + tasks.reduce((max, t) => t.chainId === base.chainId ? Math.max(max, t.chainSeq || 0) : max, 0);
  task.businessParentId = base.id;
  task.chainTitle = base.chainTitle || base.title;
  task.routing = {...task.routing, confirmedBy:row.seq, reason:link.reason};
  await bindConfirmedMatter();
}
