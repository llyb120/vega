import { renderModelText } from "./model-protocol.js";
import { createHash } from "node:crypto";
import type { Message, Session, Store } from "./store";
import type { Redactor } from "./util";
import { checkLabel, projectCheck, passiveInspection, shellLocation, scopeKey, type ShellScope } from "./coding-receipt-scope";

export const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type Criterion = { id: string; decision: string; acceptance: string; basis: "implementation"|"verification"|"browser"|"artifact"; commit?: string };
export type Design = { revision: number; approach: string; criteria: Criterion[]; format?: "text"; advice?: "research" | "implementation" };
export type PlannerReconNeeded = { status: "needs_recon"; missing: string; nextRecon: string };
export type ParsedPlannerOutput = { kind: "design"; design: Design } | { kind: "needs_recon"; recon: PlannerReconNeeded };
export type Proof = { ref: string; kind: "implementation"|"verification"|"observation"|"artifact"; scope?: string; subject: string; detail: string; fingerprint: string; pinnedCommit?: string; checkedEdits?: string[] };
type EditHint = { path: string; ref: string; lines: number[]; removed?: string; added?: string };
export type DesignEvidence = { revision: string; implementationKey?: string; proofs: Proof[]; changedPaths?: string[];
  editHints?: EditHint[]; incompletePaths?: true };
export type VerifierAnswer = string | { text: string; extraProofs?: Proof[] };
export type Finding = { id: string; status: "aligned"|"deviation"|"unverified"; note: string; detail?: string; refs: string[]; explicitUnverified?: true };
export type DesignReview = { key: string; planKey: string; findings: Finding[]; implementation: string; implementationKey?: string };

export class PlannerFormatError extends Error {
  constructor(message: string, readonly needsConfirmation = false) { super(message); }
}
function field(v: unknown, label: string) {
  if (typeof v !== "string" || !v.trim()) throw new PlannerFormatError(label + "缺少有效文本");
  return v.trim();
}
const json = (answer: string) => JSON.parse(answer.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""));
export const PLAN_REQUEST = [
  "只读建议，几句话即可。纯代码调研只说核查路径与证据。实施时优先指出可复用或直接修改的实现，给出关键边界和检验方式。",
  "原样保留用户指定的条件和例外，用一个反例核对建议。建议不能改变要求。不确定就指出缺口，不补造规则。",
  "确实无法规划时以「待探查」开头，合并说明缺什么、去哪找。新建项目不要求已有仓库。",
  "仅按用户明确要求单列命令验收、浏览器验收或提交验收，加冒号和内容。历史提交限用户指定的完整 SHA。",
].join("\n");

// Advice guides the worker. Only distinct audit signals enter the receipt checks.
export function plannerAdvice(raw: string, revision: number, coding: boolean, pins: ReadonlySet<string>): ParsedPlannerOutput {
  const body = field(raw, "规划建议");
  const title = heading(body.split("\n", 1)[0]);
  if (/^待探查/.test(title)) {
    const missing = body.replace(/^[#*\s]*待探查[：:＊*\s]*/, "").trim();
    return {kind:"needs_recon",recon:{status:"needs_recon",missing:missing || "缺少必要上下文",nextRecon:"仅补齐上述缺失材料。"}};
  }
  if (/^(?:采用上份方案|无法(?:规划|制定|提供)|拒绝|\[BLOCKED\])/i.test(title) ||
      coding && /^调研方案/.test(title)) throw new PlannerFormatError("尚无可用于当前任务的建议");
  // Existing adviser threads may still send the previous wire protocol.
  const legacy = /^(?:\{|\x60{3}json)/i.test(body) ? parsePlannerOutput(body,revision) : undefined;
  if (legacy?.kind === "needs_recon") return legacy;
  // In legacy replies the specific implementation advice often lives only
  // in criteria. Preserve it for the worker without binding the verifier.
  const approach = legacy ? [legacy.design.approach, ...legacy.design.criteria
    .filter(c => c.basis !== "artifact" || c.commit && pins.has(c.commit))
    .map(c => c.decision + "：" + c.acceptance)].join("\n") : body;
  const criteria: Criterion[] = [{id:"D1",basis:"implementation",decision:"本轮用户要求",acceptance:"实现满足用户要求及明确约束。"}];
  const add = (basis: Criterion["basis"], acceptance: string, commit?: string) => {
    if (basis==="implementation" || basis==="artifact" && (!commit || !pins.has(commit))) return;
    criteria.push({id:"D"+(criteria.length+1),basis,decision:"独立检查",acceptance,...(commit && {commit})});
  };
  if (legacy) {
    for (const c of legacy.design.criteria) add(c.basis,c.acceptance,c.commit);
  } else {
    let content = false, emptyAcceptance = false;
    for (const r of planLines(body)) {
      if (!r.visible || r.example) continue;
      if (r.level && acceptanceHeading.test(r.title || "")) { emptyAcceptance = true; continue; }
      const check = planCheck(r.text);
      if (!check) {
        if (blocksImplementation(r.text)) throw new PlannerFormatError("规划器报告前置条件未满足");
        if (!r.level && useful(r.text) && !/^(?:(?:调研|实现)方案|准备好了[。！!]?)$/.test(heading(r.text))) { content=true; emptyAcceptance=false; }
        continue;
      }
      if (check[1]==="提交") {
        if (notApplicable(check[2])) continue;
        const commits = check[2].toLowerCase().match(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/g);
        if (!commits || startsNotApplicable(check[2])) throw new PlannerFormatError("历史对象验收需要明确的完整提交 SHA");
        for (const sha of commits) add("artifact",check[2],sha);
      } else add(check[1]==="命令"?"verification":"browser",check[2]);
    }
    if (!content || (emptyAcceptance && criteria.length===1)) throw new PlannerFormatError("缺少实际建议或声明的验收内容为空");
  }
  const advice = coding || legacy || /^实现方案/.test(title) ? "implementation" : "research";
  return {kind:"design",design:{revision,approach,criteria,format:"text",advice}};
}

// Only actual outer text is eligible to declare a plan or a verification
// criterion. Keep the original Markdown in the design, but never interpret
// examples, quoted receipts, fenced code, or comments as control syntax.
function heading(line: string) {
  return line.trim().replace(/^#{1,6}\s+/, "").replace(/[*\x60]/g, "").trim();
}
type PlanLine = {text:string; visible:boolean; example:boolean; level?:number; title?:string};
function planLines(text:string):PlanLine[] {
  let fence="", comment=false, quote=false, listIndent=0, example=0;
  const html:string[]=[];
  const voidTags=new Set(["area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"]);
  const rawTags=new Set(["script","style","textarea"]);
  function htmlTokens(line:string) {
    // Track nesting, even for unknown/template/custom tags. Closing an
    // inner div must not turn the outer div's body into a control section.
    const tokens=/<\/?([a-zA-Z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/g;
    for(const m of line.matchAll(tokens)){
      const tag=m[1].toLowerCase(),close=m[0].startsWith("</"),top=html.at(-1);
      if(top&&rawTags.has(top)){if(close&&tag===top)html.pop();continue;}
      if(close){if(top===tag)html.pop();}
      else if(!voidTags.has(tag)&&!/\/\s*>$/.test(m[0]))html.push(tag);
    }
  }
  return text.split(/\r?\n/).map(text=>{
    const row:PlanLine={text,visible:false,example:!!example};
    const indent=text.match(/^[ \t]*/)?.[0]||"", spaces=indent.length;
    if(fence){
      const end=/^ {0,3}(\x60{3,}|~{3,})\s*$/.exec(text)?.[1];
      if(end&&end[0]===fence[0]&&end.length>=fence.length)fence="";
      return row;
    }
    // Remove only comments for the purpose of tracking HTML tags around
    // them. Such a line may still open an HTML block, but never be a control.
    let markup=text,hadComment=comment;
    if(comment){
      const end=markup.indexOf("-->");if(end<0)return row;
      markup=markup.slice(end+3);comment=false;
    }
    for(;;){
      const start=markup.indexOf("<!--");if(start<0)break;
      hadComment=true;const end=markup.indexOf("-->",start+4);
      if(end<0){markup=markup.slice(0,start);comment=true;break;}
      markup=markup.slice(0,start)+markup.slice(end+3);
    }
    const tagStart=/^ {0,3}<([a-zA-Z][\w:-]*)(?=[\s/>]|$)/.exec(markup);
    if(html.length||tagStart){
      htmlTokens(markup);
      if(tagStart&&!html.length&&!markup.includes(">")&&!voidTags.has(tagStart[1].toLowerCase()))html.push(tagStart[1].toLowerCase());
      return row;
    }
    if(hadComment)return row;
    if(/^ {0,3}>/.test(text)){quote=true;return row;}
    if(!text.trim()){quote=false;return row;}
    const header=/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(text);
    const delimiter=/^ {0,3}(\x60{3,}|~{3,})/.exec(text)?.[1];
    if(quote&&!header&&!delimiter)return row; // lazy blockquote continuation
    quote=false;
    if(delimiter){fence=delimiter;return row;}
    if(indent.includes("\t")||spaces>=4)return row;
    const marker=/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(text);
    const nested=listIndent>0&&spaces>=listIndent;
    if(!nested)listIndent=marker?.[0].length||0;
    row.visible=true;
    if(header&&!nested){
      row.level=header[1].length;
      row.title=heading(header[2].replace(/[ \t]+#+[ \t]*$/,"")).replace(/^\d+[.、）)]\s*/u,"");
      if(example&&row.level<=example)example=0;
      if(/^(?:示例|样例|反例|引用|模板|例子|example|sample|quotation)(?:[：:（(\s]|$)/i.test(row.title))example=row.level;
    }
    row.example=!!example;
    // A list's content can be a real implementation/acceptance bullet, but
    // headings nested in that list cannot establish an outer section.
    return row;
  });
}
const missingTitle=/^(?:待探查|needs_recon|\[BLOCKED\])(?:[：:\s]+|(?=[（(])|$)/i;
const refusalTitle=/^(?:暂缓(?:实施|执行|规划)?|暂不(?:实施|执行|规划)|无法(?:实施|执行|制定方案)|拒绝(?:实施|执行|规划)|不可(?:实施|执行)|前置条件未就位)(?:[：:（(\s]|$)/i;
const firstReady=/^(?:调研方案|实现方案|实施方案|方案|(?:implementation )?plan)(?:[：:\s（(。—-]+|$)/i;
// For a later heading, require a true implementation section, not an
// occurrence of the words in prose (e.g. "以下是实现方案的示例").
const sectionReady=/^(?:实现方案|实施方案|implementation plan)[：:]?$/i;
const contextHeading=/^(?:现状(?:核对|分析|梳理|与问题)?|已有(?:实现|代码|机制)|现有(?:实现|代码|状态|机制)|当前(?:现状|实现|情况|状态)|事实(?:核对|依据)?|背景(?:与需求)?|需求(?:核对|理解|分析|范围|与约束)?|原始需求|约束(?:条件)?|问题(?:分析|定位)?|根因(?:分析|定位)?|调研(?:结论|结果|发现)?|风险(?:与边界|分析)?|(?:current state|context|background|requirements|constraints|findings|analysis))(?:[：:（(\s]|$)/i;
const acceptanceHeading=/^(?:验收(?:标准|条件|要求|方式|方案|检查|口径)?|验收与测试|测试与验收|可观察验收|(?:acceptance|verification)(?: criteria| checks)?)(?:[：:（(\s]|$)/i;
const explicitCheck=/^\s*(?:[-*+]\s+)?(?:\*\*)?(命令|浏览器|提交)验收(?:\*\*)?\s*[：:](?:\*\*)?\s*(.+)$/;
const placeholder=/^(?:放行|(?:可以|同意|确认|允许|批准)(?:开始)?(?:实施|执行|编码|修改|动手)?(?:了|即可)?|(?:现在)?(?:可以|请)(?:直接|开始)(?:实施|执行|编码|修改|动手)(?:了|即可)?|(?:按原要求|按原方案|照旧)(?:实施|执行|做)(?:即可)?|(?:实现方案|方案|验收标准)(?:见上|见后|待补充|另行提供)|待定|待补充|暂无|略|无|同上|TBD|TODO|待探查|需要进一步探查|(?:先|暂)?(?:等待|等候|等|待)(?:源码|材料|需求|回执|确认|信息|核实|探查).*)[。.!！\s]*$/i;
function plainLine(line:string) {
  const t=line.trim().replace(/^(?:[-*+]|\d+[.)、])\s*/,"").replace(/^\*+|\*+$/g,"").trim();
  return /^[（(].*[）)]$/.test(t)?t.slice(1,-1).trim():t;
}
// An explicit not-applicable declaration is explanatory, not a historical
// object check. A reason must consist entirely of affirmative evidence that
// no historical object was selected, or a description of dynamic delivery
// SHA/ref reporting. Arbitrary (possibly contradictory) parenthesized prose
// never turns a real historical check into an inapplicable one.
const producedRef = "(?:`[a-z0-9._/-]+`|[a-z0-9][a-z0-9._/-]*|(?:功能|主|目标|工作|开发|实验|交付|当前)分支)";
const recordedDeliverySha = new RegExp(
  `^(?:本帧|本次|此次|当前)(?:自身|本身|新)?产生的\\s*(?:SHA|(?:${producedRef})(?:\\s+\\/\\s+${producedRef})*\\s*(?:合并|新)?提交)\\s*(?:仅|只)(?:作为|用作|用于)\\s*(?:交付(?:正文|报告)?(?:记录|说明)|交付(?:正文|报告)(?:中|里)(?:记录|列出)的(?:完整\\s*(?:40|64)\\s*位\\s*)?(?:提交\\s*)?SHA)$`,"i");
const refObservation = "`(?:git\\s+)?(?:rev-parse|rev-list|show-ref|merge-base)(?:\\s+[-\\w./]+)*`";
const dynamicRefProof = new RegExp(
  `^由(?:上面|上述|前面|前述)\\s*${refObservation}(?:[、与和及]\\s*${refObservation})*\\s*(?:等\\s*)?ref\\s*(?:等式与格式校验|等式校验|格式校验)(?:判真伪|验证|核实|判定)$`,"i");
const noHistoricalReason:RegExp[]=[
  /^(?:(?:本帧|本次|此次|当前)(?:任务)?\s*)?(?:用户\s*)?(?:未|没有|并未)(?:明确)?指定(?:任何)?(?:(?:需(?:要)?|要|待)(?:核验|验收|验证)的)?历史(?:提交(?:对象)?|对象)(?:（完整\s*SHA）|\(完整\s*SHA\))?$/i,
  /^(?:(?:本帧|本次|此次|当前)(?:任务)?\s*)?(?:无需|不需要|不)(?:核验|验收|验证|核对)(?:用户指定的?)?历史(?:提交(?:对象)?|对象)$/,
  /^(?:(?:本帧|本次|此次|当前)(?:任务)?\s*)?(?:无|没有|不存在|无需|不需要)(?:任何)?(?:用户(?:明确)?指定的?)?(?:(?:需(?:要)?|待)(?:核验|验收|验证)的)?历史(?:提交(?:对象)?|对象)$/,
  /^(?:(?:本帧|本次|此次|当前)(?:任务)?\s*)?不涉及(?:对)?历史(?:提交(?:对象)?|对象)(?:的)?(?:核验|验收|验证)?$/,
  /^(?:(?:本帧|本次|此次|当前)(?:任务)?\s*)?(?:仅|只)?(?:新(?:建|增)?|常规)(?:工作流|工作|功能|项目|开发任务|开发|实现)$/,
  /^(?:当前|本帧|本次)\s*(?:ref|HEAD|SHA|提交\s*SHA)\s*(?:为|是)?动态(?:解析|生成|获取|确定)?$/i,
  /^不(?:作为|列为|计入)(?:对)?历史(?:提交(?:对象)?|对象)(?:的)?(?:核验|验收|验证)(?:项|条件|依据|对象)$/,
  /^不(?:引入|使用|指定|要求)(?:任何)?(?:字面|固定|硬编码)?历史\s*SHA\s*(?:常量)?\s*(?:作为|当作)(?:通过条件|验收(?:项|条件|标准|对象))$/i,
  /^no (?:specific |user-specified )?(?:historic(?:al)? )?(?:commit(?: object)?) (?:was |is )?(?:specified|requested|required)(?: for (?:verification|acceptance))?$/i,
  /^no historic(?:al)? (?:commit(?: object)?|object)(?: to (?:verify|check|review))?$/i,
  /^no user-specified historical (?:commit|object)$/i,
  /^(?:only )?new (?:work|implementation|workflow)$/i,
  recordedDeliverySha,dynamicRefProof,
];
function notApplicable(text:string) {
  const t=text.trim().replace(/[。.!！]$/,"").trim().replace(/^\*+|\*+$/g,"").trim().replace(/[。.!！]$/,"").trim();
  const status=/^(?:不适用|N\/A|not applicable)(?:\s*(?:（((?:[^（）\r\n]|（[^（）\r\n]*）)+)）|\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)))?$/i.exec(t);
  if(!status)return false;
  const reason=status[1]??status[2]??"";
  if(!reason)return true;
  // Literal commit IDs must still follow the original artifact contract;
  // a status label cannot silently discard one, even in a mixed sentence.
  if(/\b[a-f0-9]{7,64}\b/i.test(reason))return false;
  const clauses=reason.split(/[，,；;。.!！…]+/u).map(c=>c.trim()).filter(Boolean);
  return !!clauses.length&&clauses.every(c=>noHistoricalReason.some(pattern=>pattern.test(c)));
}
function startsNotApplicable(text:string) {
  return /^(?:\*+\s*)?(?:不适用|N\/A|not applicable)(?=$|[\s（(。.!！?？*：:,，;；—-])/i.test(text.trim());
}
function planCheck(line:string) {
  const check=explicitCheck.exec(line);
  if(check)return check;
  // Recognize numbered N/A-shaped submission lines as statuses, including
  // ambiguous mixed statuses, but leave ordinary numbered checks unchanged.
  const numbered=explicitCheck.exec(line.replace(/^([ \t]*)\d{1,9}[.)、][ \t]+/,"$1"));
  return numbered?.[1]==="提交"&&startsNotApplicable(numbered[2])?numbered:null;
}
// A real top-level refusal or explicit grounding gap is not a design,
// even if the same answer attaches a future test command. Distinguish
// hypothetical/local risk statements and legitimate constraints from a
// present-tense whole-plan blocker.
function blocksImplementation(line:string) {
  const t=plainLine(line);
  if(missingTitle.test(t)||refusalTitle.test(t))return true;
  if(/^(?:(?:目前|当前|本轮|现在|现阶段|暂时|暂且)\s*)?(?:尚不能|不能|不可|不得|禁止|请勿|不要|暂不|先不要)(?:直接|实际|开始|先)?(?:实施|编码|执行|动手)(?:[，,。；;：:（(\s]|$)/u.test(t))return true;
  const gap=/(?:(?:还|尚|仍)?(?:没有|无|未(?:取得|获得|拿到|读到|获取|读取|收到|确认|准备)|缺少)\s*(?:必要的?)?(?:源码|仓库|需求原文|原始需求|规格|真实入口|必要信息|必要材料|前置材料|前置条件)|(?:源码|仓库|需求原文|原始需求|规格|真实入口|必要信息|必要材料|前置材料|前置条件)(?:尚|仍|还)?(?:未(?:取得|获得|确认|获取|读取|收到|准备|就绪)|缺失|不足))/u;
  const head=t.replace(/^(?:(?:目前|当前|本轮|现在|现阶段|暂时)\s*)+/u,"");
  const missing=gap.exec(head);
  return !!missing&&missing.index===0&&/^(?:[，,；;。！!：:\s]*(?:等待|等候|待(?:探查|补齐|补充|确认|核实)|(?:先|请先|须先|需先)(?:探查|补齐|补充|取得|读取|获取|核实)|(?:确认|获取|取得|读取|核实).+后再(?:制定|给出|实施))).*/u.test(head.slice(missing[0].length));
}
function useful(line:string) {
  const t=plainLine(line);
  return !!t&&!placeholder.test(t)&&!notApplicable(t)&&!blocksImplementation(t)&&
    !/^(?:#{1,6}\s|(?:示例|样例|引用|模板|例子)[：:]|<|[-*_]{3,}$)/.test(t)&&
    !planCheck(line);
}
// Accept a standalone title after ordinary introductory prose. Keep the
// preamble as context, never as the implementation body or an audit check.
function prefacedTitle(rows:PlanLine[]) {
  const titles=rows.flatMap((r,i)=>{
    if(!i||!r.visible||r.example||r.text.includes("\x60"))return [];
    const title=r.title??r.text.trim().replace(/^\*\*(.+)\*\*$/,"$1");
    return sectionReady.test(title)?[i]:[];
  });
  if(!titles.length)return;
  if(titles.length!==1)throw new PlannerFormatError("回复包含多个实现方案标题，无法确定生效方案");
  const at=titles[0];
  for(const r of rows.slice(0,at)){
    if(!r.text.trim())continue;
    if(!r.visible||r.example||r.level||explicitCheck.test(r.text)||/^\s*(?:[#>\x60~<]|[-+*]\s|\d+[.)]\s)/.test(r.text)||
       /示例|样例|例子|举例|反例|引用|模板|草案|草稿|仅供|假设|\b(?:example|sample|quote|draft|template|hypothetical)\b/i.test(r.text))
      throw new PlannerFormatError("标题前包含其他结构或示例，无法确认方案正文");
    if(r.text.split(/[，,。；;：:]/).some(blocksImplementation)||
       /暂缓|拒绝|缺少|缺失|待探查|待定|待确认|等待|(?:没有|尚无)(?:源码|仓库|原始需求|需求原文|权限|前置材料)|未(?:取得|获取|读到|就绪|准备|确认)|不(?:能|可|要|建议|允许|应|宜|足)|无法|禁止|\b(?:blocked|missing|not|cannot|refuse)\b/i.test(r.text))
      throw new PlannerFormatError("方案前仍有待确认的前置条件或实施限制");
  }
  return at;
}
function textPlan(text: string, revision: number, confirmed=false): ParsedPlannerOutput {
  const rows=planLines(text),first=rows[0];
  const firstTitle=first?.visible&&!first.example&&!/^\s*(?:[-*+]|\d+[.)])\s/.test(first.text)?
    first.title??heading(first.text):"";
  const missing=missingTitle.exec(firstTitle);
  if(missing) return {kind:"needs_recon",recon:{status:"needs_recon",
    missing:field([firstTitle.slice(missing[0].length),...rows.slice(1).map(r=>r.text)].join("\n"),"前置条件缺口"),
    nextRecon:"由主控补齐缺失信息，再在本会话继续规划。"}};
  if(refusalTitle.test(firstTitle))throw new PlannerFormatError("规划器尚未给出可实施方案");

  const ready=firstReady.exec(firstTitle);
  const headings=rows.map((r,i)=>({r,i})).filter(({r})=>r.visible&&r.level!==undefined);
  const candidate=headings.filter(({r,i})=>i>0&&!r.example&&sectionReady.test(r.title||""));
  let planAt=-1, planLevel=0, inline="", structured=false;
  if(ready&&!/(?:示例|样例|模板|草案|待定|待探查|暂缓)/.test(firstTitle.slice(ready[0].length))){
    planAt=0;planLevel=first.level||0;inline=firstTitle.slice(ready[0].length);
  }else if(candidate.length===1&&headings.some(({i,r})=>i<candidate[0].i&&r.level!<=candidate[0].r.level!&&contextHeading.test(r.title||""))&&
    headings.filter(({i,r})=>i<candidate[0].i&&r.level!<=candidate[0].r.level!).every(({r})=>!r.example&&contextHeading.test(r.title||""))){
    planAt=candidate[0].i;planLevel=candidate[0].r.level!;structured=true;
  }else{
    const at=prefacedTitle(rows);
    if(at!==undefined){planAt=at;planLevel=rows[at].level||0;structured=true;}
  }
  // Neither a later blocker nor an equivalent explicit refusal can be
  // overridden by a preceding plan heading. Smaller subheadings (e.g. a
  // scoped risk under the implementation) do not redefine the document.
  if(headings.some(({r})=>!r.example&&(planAt<0||planLevel===0||r.level!<=planLevel)&&
      (missingTitle.test(r.title||"")||refusalTitle.test(r.title||"")))||
    rows.some(r=>r.visible&&!r.example&&!r.level&&!/^\s/.test(r.text)&&
      blocksImplementation(r.text)))
    throw new PlannerFormatError("规划器仍有前置条件缺口或拒绝，尚无可实施方案");

  const declaredChecks=rows.map((r,i)=>({r,i,match:r.visible&&!r.example?planCheck(r.text):null}))
    .filter(x=>x.match&&(planAt<0||x.i>planAt));
  // Filter before testing plan completeness: a bare disclaimer may neither
  // demand a historical SHA nor substitute for real observable acceptance.
  const checkRows=declaredChecks.filter(({match})=>!(match?.[1]==="提交"&&notApplicable(match[2])));
  const acceptanceRequired=structured||declaredChecks.length!==checkRows.length;
  const inlineAcceptance=(r:PlanLine)=>r.visible&&!r.example&&!r.level&&
    /^\s*(?:[-*+]\s+)?(?:\*\*)?(?:验收标准|验收条件|验收方式|可观察验收|acceptance criteria)(?:\*\*)?\s*[：:](?:\*\*)?\s*(.*)$/i.exec(r.text);
  const substantive=(from:number,to:number)=>rows.slice(from,to).some(r=>
    r.visible&&!r.example&&!r.level&&(!acceptanceRequired||!inlineAcceptance(r))&&useful(r.text));
  if(planAt<0){
    // Compatibility for the earlier unlabeled-prose confirmation protocol:
    // a real independent check and actual prose, no fake section headings,
    // hidden snippets, examples, or JSON may supply the candidate.
    const complete=first?.visible&&!first.example&&!/^\s*(?:[\[{]|\x60{3}|>|(?:示例|样例|引用|模板|例子)[：:])/.test(first.text)&&
      headings.length===0&&checkRows.length>0&&substantive(0,rows.length);
    if(!complete)throw new PlannerFormatError("回复中未识别到明确的方案正文和验收标准");
    if(!confirmed)throw new PlannerFormatError("无标题方案尚未得到原规划器确认",true);
  }else{
    const boundary=headings.find(({r,i})=>i>planAt&&(r.level!<=planLevel||acceptanceHeading.test(r.title||"")))?.i??rows.length;
    if(!useful(inline)&&!substantive(planAt+1,boundary))throw new PlannerFormatError("实现方案缺少有效正文");
    if(acceptanceRequired){
      const acceptance=headings.filter(({r,i})=>i>planAt&&!r.example&&acceptanceHeading.test(r.title||""));
      const hasAcceptance=acceptance.some(({r,i})=>substantive(i+1,headings.find(x=>x.i>i&&x.r.level!<=r.level!)?.i??rows.length));
      const inlineCheck=rows.slice(planAt+1).some(r=>{
        const match=inlineAcceptance(r);
        return match&&useful(match[1]);
      });
      if(!hasAcceptance&&!inlineCheck&&!checkRows.length)throw new PlannerFormatError("实现方案缺少可观察的验收标准");
    }
  }

  const criteria:Criterion[]=[{id:"D1",basis:"implementation",decision:"核对完整实现方案中的机制与边界",acceptance:"实际实现符合方案约束"}];
  const checkIndices=new Set<number>();
  for(const {i,match:check} of checkRows){
    if(!check)continue;
    const basis=check[1]==="命令"?"verification":check[1]==="浏览器"?"browser":"artifact";
    const acceptance=field(check[2],check[1]+"验收");
    if(basis==="artifact"&&startsNotApplicable(acceptance))
      throw new PlannerFormatError("提交验收的不适用理由不明确；如需核验历史对象，请去掉不适用并提供完整提交 SHA");
    if(placeholder.test(acceptance)||notApplicable(acceptance))throw new PlannerFormatError(check[1]+"验收缺少有效内容");
    const commits=basis==="artifact"?acceptance.match(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/ig):[undefined];
    if(!commits)throw new PlannerFormatError("历史对象验收只接受完整提交 SHA");
    checkIndices.add(i);
    for(const commit of commits)criteria.push({id:"D"+(criteria.length+1),basis,decision:check[1]+"验收",acceptance,...(commit&&{commit:commit.toLowerCase()})});
  }
  const body=rows.filter((_r,i)=>!checkIndices.has(i)).map(r=>r.text).join("\n").trim();
  return {kind:"design",design:{revision,format:"text",approach:planAt<0?"实现方案\n"+body:body,criteria}};
}

// Extra commentary is allowed only as a separate attestation of a complete
// fixed candidate. It never becomes a design constraint or a check. Accept
// conservative explanatory sentences, not another plan or a changed decision.
function confirmationComment(raw:string,pending:string) {
  const text=raw.trim();if(!text)return true;
  const wrapped=/^[（(]([\s\S]+)[）)]$/.exec(text)||/^说明[：:]\s*([\s\S]+)$/.exec(text);
  if(!wrapped||wrapped[1].length>1200||/[\r\n#\x60]/.test(wrapped[1]))return false;
  const clauses=wrapped[1].split(/[。；;.!！]+/u).map(x=>x.trim()).filter(Boolean);
  return !!clauses.length&&clauses.every(c=>{
    if(/^(?:本轮|本次|此次|这次)(?:未|没有|无)(?:取得|获得|发现|收到|出现)?(?:与(?:该|原|上份|之前)方案冲突的)?新(?:回执|证据|信息|事实|材料|变化)$/u.test(c))return true;
    if(/^(?:仅|只是|本轮仅)?确认(?:原|该|上份|此前|上一版)方案(?:[，,](?:无需|不必|不再|不)(?:重复|重新)?(?:重写|展开|输出|复述)(?:正文|方案|内容)?)?$/u.test(c))return true;
    const inventory=/^(?:原|该|上份|此前|上一版)方案(?:已|已经)(?:完整)?(?:包含|列明|给出|说明|覆盖)([^，,：:]{1,140})[，,](?:无需|不必|不用|不再)(?:重新|重复)?(?:重写|展开|输出|复述)(?:正文|方案|内容)?$/u.exec(c);
    // A summary of the original section types is harmless, but arbitrary
    // invented content ("包括删除数据库") is not an attestation.
    if(inventory)return inventory[1].split(/(?:以及|、|和|与|及)/u).every(item=>
      /^(?:(?:[一二两三四五六七八九十\d]+)(?:项|个|条|种))?(?:现状(?:核对|分析|说明)?|事实|需求(?:核对|分析)?|目标|具体改动|改动|实施(?:步骤|方案|细节)|机制|边界|风险|约束|前置条件|变异证据|证据|回执|交付物|(?:可观察的?)?验收(?:标准|条件|说明)?|命令验收|浏览器验收|提交验收|测试(?:用例|结果)?|回归测试|验证)$/u.test(item.trim()));
    // A reminder about the reliability of an EXISTING statement can attest
    // it without modifying it. The quoted statement must literally exist in
    // the candidate; no new instructions, commands, or acceptance criteria.
    const reminder=/^(?:唯一提醒|提醒|说明)[：:]?(?:原|该|上份)?方案中的?[“"]([^”"]+)[”"](?:是|属于)(?:推断|假设|待验证项)[，,](?:须|需|应)(?:实跑)?(?:基线|测试|对应测试|相应检查|原验收|原检查|检查)(?:核实|验证|确认)?(?:并如实记录)?[，,](?:不得|不可|不能)直接当(?:作)?结论$/u.exec(c);
    return !!reminder&&pending.includes(reminder[1]);
  });
}

// Existing sessions can finish a structured reply in flight, including a
// deferred plan. Never interpret incomplete structured data as free text.
function plannerJSON(answer: string) {
  try { return json(answer); }
  catch { throw new PlannerFormatError("回复不是有效的方案 JSON"); }
}
function readDesign(v: any, revision: number): Design {
  const approach = field(v?.approach, "方案说明");
  if (!Array.isArray(v.criteria) || !v.criteria.length) throw new PlannerFormatError("请提供设计与验收依据");
  return {revision,approach,criteria:v.criteria.map((c:any,i:number)=>{
    const basis = c?.basis==="artifact" ? "artifact" : c?.basis==="verification" ? "verification" : c?.basis==="browser" ? "browser" : "implementation";
    const commit = typeof c?.commit==="string" ? c.commit.trim().toLowerCase() : "";
    if (basis==="artifact" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new PlannerFormatError("历史对象验收只接受完整提交 SHA");
    const id = "D"+(i+1);
    return {id,decision:field(c?.decision,id+" 设计决定"),acceptance:field(c?.acceptance,id+" 验收依据"),basis,...(basis==="artifact" && {commit})};
  })};
}
export function parseDesign(answer: string, revision: number): Design {
  return readDesign(plannerJSON(answer), revision);
}
export function parsePlannerOutput(answer: string, revision: number, pending?: string): ParsedPlannerOutput {
  const text = field(answer, "规划结果");
  const [first,...comment]=text.split(/\r?\n/);
  if(/^采用上份方案/.test(heading(first))) {
    // The gate supplies a candidate only for an originating same-frame
    // correction turn. Validate its complete original content, never prepend
    // a heading to arbitrary previous prose or use the ACK as a new plan.
    const canonical=(s:string)=>heading(s).replace(/[。.!！]$/,"").trim();
    const ack=/^采用上份方案(?:[，,]\s*即[：:]?\s*(.+))?$/.exec(canonical(first));
    const failure=()=>new PlannerFormatError("尚无可确认的同帧完整方案；请明确给出实现方案或待探查项");
    if(!pending||!ack||first.includes("\x60")||!planLines(pending)[0]?.visible||/^(?:[\[{]|\x60{3}|采用上份方案)/.test(heading(pending))||
      (ack[1]&&!planLines(pending).some(r=>r.visible&&!r.example&&canonical(r.text).includes(ack[1]))))throw failure();
    const parsed=textPlan(pending,revision,true);
    if(parsed.kind!=="design")throw failure();
    if(comment.some(l=>l.trim())){
      // An expanded ACK is only safe when the original explicitly
      // declares a full plan on its own. Legacy bare confirmations and
      // their exact “即…” echo remain supported without this extension.
      let independent:ParsedPlannerOutput;
      try{independent=textPlan(pending,revision);}catch{throw failure();}
      if(independent.kind!=="design"||!confirmationComment(comment.join("\n"),pending))throw failure();
    }
    return parsed;
  }
  if (!/^(?:[\[{]|\x60\x60\x60)/.test(text) || text.startsWith("[BLOCKED]")) return textPlan(text, revision);
  const v = plannerJSON(text);
  if (v && typeof v === "object" && v.status === "needs_recon") {
    return {
      kind: "needs_recon",
      recon: {
        status: "needs_recon",
        missing: field(v.missing, "前置条件缺口"),
        nextRecon: field(v.nextRecon ?? v.next_recon, "下一步探查"),
      },
    };
  }
  return { kind: "design", design: readDesign(v, revision) };
}
export function reconNotice(r: PlannerReconNeeded) {
  return "规划暂缓（前置条件未就位，尚未生成实现方案，不新增授权）\n缺口：" + r.missing + "\n请先完成探查：" + r.nextRecon;
}
// Old saved plans also carry the planner's original heading. Never infer intent
// from a mention in the body, a code example or the current task classification.
// Bind unambiguous user-requested checks to the same normalized labels
// used by designEvidence. This only inspects receipts. It never runs text.
export function missingRequestedChecks(request: string, results: readonly Pick<Proof, "subject" | "detail">[]) {
  if (/```|~~~/.test(request)) return [];
  const required = new Set<string>();
  for (const clause of request.split(/[。！；;\n]/u)) {
    if (clause.length > 256) continue;
    // Only strip an explicit reporting suffix. Keep conditions, alternatives,
    // command arguments and punctuation inside quoted commands intact.
    const instruction = clause.replace(/[，,]\s*(?:请|并)?(?:报告|汇报)(?:测试|执行|检查)?(?:结果|通过数(?:、失败(?:数|项)?)?)(?:[及和]改动(?:位置|行号?))?\s*$/u, "");
    const match = /^\s*(?:请|然后|并|并且|最后|再)?\s*(?:执行|运行|跑一下|跑|run\s+|execute\s+)\s*(?:`([^`]+)`|([a-zA-Z.][\w. /@:-]*?))(?:\s*(?:并报告结果|并汇报结果|并确保通过|并确认通过|并通过|[.]))?\s*$/i.exec(instruction);
    const command = (match?.[1] || match?.[2] || "").trim();
    const label = command && checkLabel(command);
    // Only standalone canonical commands. A prose suffix, file arguments
    // and private script names must not be inferred as mandatory targets.
    if (label && command === label && !label.includes(" && ")) required.add(label);
  }
  return [...required].filter(label => {
    const last = results.findLast(r => r.subject.split(" && ").includes(label));
    return !last || !/^(?:job \d+ )?exit=0$/.test(last.detail);
  });
}

export function isResearchDesign(d?: Design) {
  if (d?.advice) return d.advice === "research";
  return d?.format === "text" && /^调研方案(?:[：:\s（(。—-]+|$)/.test(heading(d.approach.split("\n", 1)[0]));
}
export function designNotice(d: Design) {
  if (d.advice) return (isResearchDesign(d) ? "调研方案 v" : "实现方案 v") + d.revision + "（仅供参考，以用户要求为准）\n" + d.approach;
  if (d.format === "text") return [(isResearchDesign(d) ? "调研方案 v" : "实现方案 v") + d.revision + "（不新增授权）", d.approach,
    ...d.criteria.filter(c => c.basis !== "implementation").map(c => c.decision + "：" + c.acceptance)].join("\n");
  return "实现方案 v"+d.revision+"（设计约束，不是步骤，不新增授权）\n"+d.approach+"\n"+d.criteria.map(c=>c.id+" "+c.decision+"；验收："+c.acceptance).join("\n");
}

// The verifier gets no extra filesystem, shell or MCP access. Project only the structure
// of bounded code which an authorized public tool actually read or changed. No raw
// file bodies, credentials, logs, private tool results or machine paths cross models.
function codePath(path: unknown, cwd?: string) {
  if (typeof path !== "string" || !path || path.length > 600) return;
  const p=path.replaceAll("\\","/"), base=cwd?.replaceAll("\\","/").replace(/\/$/,"");
  const rel=(base && p.startsWith(base+"/") ? p.slice(base.length+1) : p).replace(/^\.\//,"");
  if (!/^[\p{L}\p{N}_ ./+@-]+$/u.test(rel) || rel.startsWith("/") || rel.split("/").some(x=>x===".."||x.startsWith(".")||x==="node_modules")
      || /(?:secret|credential|private[-_]?key|token[-_.]?store)/i.test(rel) || !/\.(?:[cm]?[jt]sx?|vue|svelte|rs|go|py|java|kt|cs|[ch](?:pp|xx)?|php|rb|swift|css|scss|html|sql|sh|ya?ml|toml|json)$/i.test(rel)) return;
  return rel;
}
function sketch(raw: string, redact: Redactor) {
  // Positive projection: only declarations/call edges and control keywords. Never
  // send comments, literals, environment values, arbitrarily long tokens or raw lines.
  const s=redact.text(raw.slice(0,24000)).replace(/"([A-Za-z_][\w-]{0,38})"\s*:/g,"$1:").replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|#[^\n]*|'(?:\\.|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|\x60(?:\\.|[^\x60\\])*(?:\x60|$)/g," ");
  const edges:string[]=[];
  for (const match of s.matchAll(/\b(?:if|while|switch|match)\s*\(\s*!?[a-zA-Z_][\w.]{0,36}(?:\s*(?:===?|!==?|[<>]=?)\s*(?:[a-zA-Z_][\w.]{0,36}|-?\d{1,5}))?\s*\)|\b(?:class|function|fn|def|interface|struct|trait|const|let|var|type|func|impl|import|from|export)\s+[a-zA-Z_$][\w$]{0,62}\b|\b(?:[a-zA-Z_$][\w$]{0,62}\.){0,3}[a-zA-Z_$][\w$]{0,62}(?=\s*\()|\b(?:return|throw|await|if|else|match|yield|transaction|true|false|null)\b|\b[a-zA-Z_][\w]{0,40}\s*[:=<>]+\s*(?:-?\d{1,5}|true|false|null)\b|<[a-zA-Z][\w-]{0,40}(?=[\s/>])/g)) {
    const token=match[0];
    if (!/[A-Za-z0-9_-]{29,}|credential|password|api[_-]?key|secret|bearer|access[_-]?token/i.test(token)) edges.push(token+(/^\s*\(/.test(s.slice(match.index!+token.length))?"()":""));
    if (edges.length>=34) break;
  }
  return edges.join(" ").slice(0,440);
}

const sourceTools = new Set(["write","edit","read"]);
function isCodeStage(row: Readonly<Message>, call?: { name: string; arguments: Record<string, any> }) {
  if (row.role === "user") return row.phaseWork?.phase.name === "code_agent" && !!row.agentPhase;
  if (row.role !== "tool") return false;
  if (row.name === "code_agent") return true;
  return row.name === "delegate" && (row.phaseWork?.phase.name === "code_agent" || call?.arguments?.scene === "coding");
}
function isUiPolishCompletion(row: Readonly<Message>) {
  return (row.role === "user" && row.phaseWork?.phase.name === "ui_polish_agent" && Boolean(row.agentPhase || row.phaseWork.stage)) ||
    (row.role === "tool" && row.name === "ui_polish_agent");
}
type EvidenceWork = {lastMutation: number; changedPaths: Set<string>; sources: Map<string, Map<string,Proof>>; checks: Proof[]; context: Proof[]; artifacts: Map<string,Proof>; boundary: string; unknown: number;
  lines: Map<string,Map<number,string>>; hints: Map<string,EditHint>; incompletePaths?: true };
function evidenceWork(): EvidenceWork {
  return {lastMutation:0,changedPaths:new Set(),sources:new Map(),checks:[],context:[],artifacts:new Map(),boundary:"",unknown:0,lines:new Map(),hints:new Map()};
}
function invalidateChecks(w:EvidenceWork) {
  // Preserve the fact of execution for diagnosis, never its authority over
  // a later revision. Keep the current check list separate from bounded context.
  for(const p of w.checks) w.context.push({...p,kind:"observation",subject:"prior check: "+p.subject,
    fingerprint:hash(["prior",p.fingerprint])});
  w.checks=[];
}
function reset(w:EvidenceWork, ref:string) {w.sources.clear();w.lines.clear();invalidateChecks(w);w.boundary=ref;w.unknown++;}

// A first or wider read adds evidence, not a new implementation. Compare
// overlapping numbered lines locally to detect out-of-band edits. Never
// persist this scratch map or include source text in the verifier request.
function observeLines(w:EvidenceWork, locus:string, tool:string, body:string, raw:string) {
  const lines=w.lines.get(locus) ?? new Map<number,string>();
  let changed=false;
  const rows=(tool==="write"?body:raw).split("\n",1000);
  for (const [i,row] of rows.entries()) {
    const match=tool==="write" ? undefined : row.match(tool==="read" ? /^(\d+)\|(.*)$/ : /^\+\s*(\d+) (.*)$/);
    if (!match && tool!=="write") continue;
    const n=match ? Number(match[1]) : i+1, text=match ? match[2] : row;
    if (tool==="read" && lines.has(n) && lines.get(n)!==text) changed=true;
    lines.set(n,text);
  }
  w.lines.set(locus,lines);
  return changed;
}
function project(w:EvidenceWork,rows:readonly Readonly<Message>[],root:Session,prefix:string,redact:Redactor,stages?:Map<number,()=>void>) {
  const side=root.localAgent?"client":"cloud";
  const binding={side,clientId:root.clientId,cwd:root.cwd||"",windows:root.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(root.cwd||"")};
  const workspace=scopeKey(binding,binding.cwd);
  const calls=new Map<string,{name:string;arguments:Record<string,any>}>();
  type Job={id:number; label?:string; checkedEdits?:string[]; scope:ShellScope; generation:number; mutating:boolean};
  const jobs=new Map<string,Job>();
  let generation=0;
  const note=(ref:string,kind:Proof["kind"],subject:string,detail:string,scope:string,extra?:unknown):Proof=>
    ({ref,kind,subject,detail,scope,fingerprint:hash([ref,kind,subject,detail,scope,extra])});
  const finish=(ref:string,job:Job,exit:number|null,err:boolean,identity?:string)=>{
    const detail=(identity?"job "+job.id+" ":"")+"exit="+(exit??"unavailable")+(err?" (error)":"");
    const valid=job.label && Number.isInteger(exit) && job.generation===generation && (job.scope.assigned || job.checkedEdits?.length);
    const p=note(ref,valid?"verification":"observation",job.label||"shell process",detail,job.scope.cwd,identity);
    if (valid && !err && exit===0 && job.checkedEdits?.length) p.checkedEdits=job.checkedEdits;
    (valid?w.checks:w.context).push(p);
  };
  for (const r of rows) {
    if (!r.seq || r.privateResultRef || r.skillReplayHash || r.codingGate || r.historicalRead) continue;
    if (r.role==="assistant") { for (const c of r.calls||[]) calls.set(c.id,c); continue; }
    const ref=prefix+"#"+r.seq, c=r.callId ? calls.get(r.callId) : undefined;
    if (isCodeStage(r, c)) {
      // A fresh specialist may have modified the same workspace; never reuse previous
      // source proofs across an opaque handoff. Native child receipts can repopulate it.
      if (r.role==="user" ? !r.phaseWork?.readOnly : !(c?.arguments?.readOnly)) {reset(w,ref);generation++;}
      stages?.get(r.seq)?.();
      if (r.role==="user" ? !r.phaseWork?.readOnly : !c?.arguments?.readOnly) w.lastMutation=Math.max(w.lastMutation,r.at||0);
      continue;
    }
    if (isUiPolishCompletion(r)) {
      const stageMutation = stages?.get(r.seq);
      if (stageMutation) {
        stageMutation();
        generation++;
      }
      continue;
    }
    if (r.role==="user" && r.backgroundJobs?.length) {
      for (const j of r.backgroundJobs) {
        const job=jobs.get(j.identity); if (!job || job.id!==j.id) continue;
        if(job.mutating){reset(w,ref);w.lastMutation=Math.max(w.lastMutation,r.at||0);}
        finish(ref+"/job"+j.id,job,j.exit,false,j.identity);jobs.delete(j.identity);
        if (job.mutating) generation++;
      }
      continue;
    }
    if (r.role!=="tool" || !c || c.name!==r.name) continue;
    const a=c.arguments,tool=c.name,raw=r.text||"";
    if (sourceTools.has(tool)) {
      const path=codePath(a.path,root.cwd), write=tool!=="read";
      const assigned=(!a.target || a.target===side) && (!a.clientId || a.clientId===root.clientId) && (!a.cwd || a.cwd===root.cwd);
      const endpoint=workspace;
      const locus=endpoint+":"+path;
      if (write) {
        if (!assigned || !path || r.error || !raw) w.incompletePaths = true;
        w.lastMutation=Math.max(w.lastMutation,r.at||0);
        if(path) { w.sources.delete(locus); w.lines.delete(locus); w.boundary=ref;invalidateChecks(w); }
        else reset(w,ref);
        generation++;
      }
      if (!assigned || !path || r.error || !raw) continue;
      // A later shell command can invalidate the snapshot. Keep only the safe
      // relative path as a hint for a fresh read, never as proof of its contents.
      if (write) {
        w.changedPaths.add(path);
        // Keep edit locations even if later shell work invalidates the source
        // proof. Only project structure from the host's actual diff receipt.
        const rows = tool === "edit" ? raw.split("\n", 1000) : [];
        const ranges: number[] = [];
        let last = -1;
        for (const row of rows) {
          const n = Number(/^[+-]\s*(\d+) /.exec(row)?.[1]);
          if (!Number.isSafeInteger(n) || n < 1) continue;
          if ((n > last + 1 || n < last) && !ranges.includes(n)) ranges.push(n);
          last = n;
          if (ranges.length === 12) break;
        }
        const shape = (sign: string) => sketch(rows.filter(l => l.startsWith(sign) && /^[+-]\s*\d+ /.test(l))
          .map(l => l.replace(/^[+-]\s*\d+ /,"")).join("\n"),redact).slice(0,220) || undefined;
        w.hints.set(path, {path,ref,lines:ranges,removed:shape("-"),added:shape("+")});
      }
      const body=tool==="write" && /^(?:已写入|Successfully wrote)/.test(raw) && typeof a.content==="string" ? a.content
        : tool==="read" ? raw.split("\n",1000).filter(l=>/^\d+\|/.test(l)).map(l=>l.replace(/^\d+\|/,"")).join("\n")
        : tool==="edit" ? raw.split("\n",1000).filter(l=>/^\+\s*\d+ /.test(l)).join("\n") : "";
      if (observeLines(w,locus,tool,body,raw)) {
        w.sources.delete(locus);
        w.boundary=ref;
        w.lastMutation=Math.max(w.lastMutation,r.at||0);
        invalidateChecks(w);
        generation++;
      }
      if (!body) continue;
      const shape=sketch(body,redact); if (!shape) continue;
      const parts=w.sources.get(locus) || new Map<string,Proof>();
      // Re-reading another range in the same file should not erase earlier evidence.
      const key=hash([path,tool==="read"?[a.offset||1,a.limit,a.ranges]:"mutation"]);
      parts.set(key,{ref,kind:"implementation",scope:workspace,subject:locus,detail:shape,fingerprint:hash([ref,locus,body])});
      w.sources.set(locus,parts); continue;
    }
    if (tool==="bash" || tool==="bash_poll") {
      const cmd=typeof a.command==="string"?a.command:"";
      const meta=r.commandReceipt, identity=meta?.identity;
      if(tool==="bash_poll"){
        const job=identity && jobs.get(identity);
        if(!job || a.kill || job.id!==meta?.job || job.id!==(a.job_id??a.jobId) || meta?.running) continue;
        if(job.mutating){reset(w,ref);w.lastMutation=Math.max(w.lastMutation,r.at||0);}
        finish(ref,job,Number.isInteger(meta?.exit)?meta!.exit!:null,!!r.error,identity||undefined);
        jobs.delete(identity!);if(job.mutating)generation++;
        continue;
      }
      const loc=shellLocation(cmd,binding), scope=meta?.scope || loc.scope;
      // A different side / client / worktree is useful telemetry, never an
      // implicit check of the assigned code. Old rows have no resolved endpoint.
      const endpointMatches=scope.workspace===loc.scope.workspace && scope.cwd===loc.scope.cwd
        && (a.target===undefined || a.target===side) && (!a.clientId || a.clientId===root.clientId) && (!a.cwd || a.cwd===root.cwd);
      const matches=endpointMatches && scope.assigned && loc.scope.assigned;
      const project=endpointMatches && meta?.scope && scope.assigned===loc.scope.assigned && scope.windows===binding.windows
        ? projectCheck(loc,binding,w.changedPaths) : undefined;
      const label=project?.label ?? (matches?checkLabel(loc.inner):undefined);
      const checkedEdits=project?.paths.flatMap(path=>w.hints.get(path)?.ref ?? []);
      const mutating=!passiveInspection(loc.inner,scope.windows);
      if (mutating) {
        w.lastMutation=Math.max(w.lastMutation,r.at||0);reset(w,ref);generation++;
      }
      const job:Job={id:meta?.job??0,label,scope,generation,mutating,checkedEdits};
      if (meta?.running && identity && Number.isSafeInteger(meta.job) && !r.error) jobs.set(identity,job);
      if (!meta?.running && Number.isInteger(meta?.exit)) {
        // Read-only process completion adds nothing by itself. Keep a typed
        // local Git identity separately; neither can satisfy a source criterion.
        if(label || mutating) finish(ref,job,meta!.exit!,!!r.error);
        const obj=meta?.git;
        if (obj && !r.error && /^[a-f0-9]{24}$/.test(obj.workspace) &&
            /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(obj.commit) && obj.commit.length===obj.tree.length && /^[a-f0-9]+$/.test(obj.tree)) {
          const p=note(ref+"/git","artifact",obj.pinned ? "Git pinned commit/tree" : "Git commit/tree",
            "commit="+obj.commit+" tree="+obj.tree,obj.workspace);
          if (obj.pinned) {
            // A pinned object is not a change of HEAD/checkout. Treat it as
            // independent, immutable observation, scoped to this actual repo.
            if (matches && obj.workspace===workspace && meta!.exit===0)
              w.artifacts.set("pin:"+obj.commit,{...p,pinnedCommit:obj.commit});
            continue;
          }
          const previous=w.artifacts.get(obj.workspace);
          if(previous && previous.detail!==p.detail && obj.workspace===workspace) {
            // A passive read can reveal that something outside this transcript
            // changed the assigned checkout. Never bless old reads/tests for it.
            reset(w,ref);generation++;w.lastMutation=Math.max(w.lastMutation,r.at||0);
          }
          w.artifacts.delete(obj.workspace);w.artifacts.set(obj.workspace,p);
        }
      }
      continue;
    }
    if (tool==="mcp") { w.lastMutation=Math.max(w.lastMutation,r.at||0); reset(w,ref);generation++; }
  }
}
function hasUiWorkspaceMutation(rows: readonly Readonly<Message>[], stage: Session): boolean {
  const side = stage.localAgent ? "client" : "cloud";
  const binding = {
    side,
    clientId: stage.clientId,
    cwd: stage.cwd || "",
    windows: stage.localPlatform === "windows" || /^[A-Za-z]:[\\/]/.test(stage.cwd || ""),
  };
  const calls = new Map<string, { name: string; arguments: Record<string, any> }>();
  const mutatingJobs = new Map<string, number>();
  for (const r of rows) {
    if (!r.seq || r.privateResultRef || r.skillReplayHash || r.codingGate || r.historicalRead) continue;
    if (r.role === "assistant") {
      for (const c of r.calls || []) calls.set(c.id, c);
      continue;
    }
    if (r.role === "user" && r.backgroundJobs?.length) {
      for (const j of r.backgroundJobs) {
        if (mutatingJobs.get(j.identity) === j.id) return true;
      }
      continue;
    }
    if (r.role !== "tool" || !r.callId) continue;
    const c = calls.get(r.callId);
    if (!c || c.name !== r.name) continue;
    if ((c.name === "write" || c.name === "edit") && !r.error) return true;
    if (c.name === "bash") {
      const cmd = typeof c.arguments.command === "string" ? c.arguments.command : "";
      const loc = shellLocation(cmd, binding);
      const scope = r.commandReceipt?.scope || loc.scope;
      const mutating = !passiveInspection(loc.inner, scope.windows);
      if (mutating) {
        if (r.commandReceipt?.running && r.commandReceipt.identity && Number.isSafeInteger(r.commandReceipt.job) && !r.error) {
          mutatingJobs.set(r.commandReceipt.identity, r.commandReceipt.job!);
        }
        return true;
      }
    }
    if (c.name === "bash_poll" && r.commandReceipt?.identity && mutatingJobs.get(r.commandReceipt.identity) === r.commandReceipt.job) {
      return true;
    }
  }
  return false;
}

export async function designEvidence(
  store: Store,
  root: Session,
  rows: readonly Readonly<Message>[],
  redact: Redactor,
  pins: ReadonlySet<string> = new Set(),
  opts?: { includeUiMutations?: boolean },
): Promise<DesignEvidence> {
  const w=evidenceWork();
  const stages=new Map<number,()=>void>();
  const callMap=new Map<string,{name:string;arguments:Record<string,any>}>();
  for (const r of rows) if (r.role==="assistant") for (const c of r.calls||[]) callMap.set(c.id,c);
  const codeCandidates=rows.filter(r=>!r.privateResultRef && !r.codingGate && r.seq &&
    isCodeStage(r, r.callId ? callMap.get(r.callId) : undefined)).slice(-4);
  const uiCandidates=opts?.includeUiMutations
    ? rows.filter(r=>!r.privateResultRef && !r.codingGate && r.seq && isUiPolishCompletion(r))
    : [];
  const candidates=[...codeCandidates, ...uiCandidates];
  await Promise.all(candidates.map(async r=>{
    let id=r.phaseWork?.stage;
    if (!id && r.text && r.role==="tool") { try { id=JSON.parse(r.text).phaseSession; } catch { return; } }
    if (!id || !/^[\w-]{1,120}$/.test(id)) return;
    const child=await store.session(id).catch(()=>undefined);
    const allowedRoles = opts?.includeUiMutations ? ["code_agent","ui_polish_agent"] : ["code_agent"];
    if (!child || child.phaseParent!==root.id || child.taskId!==root.taskId || child.ownerId!==root.ownerId || child.employeeId!==root.employeeId || !allowedRoles.includes(child.phaseRole||"")) return;
    const sessionScope=(s:Session)=>scopeKey({side:s.localAgent?"client":"cloud",clientId:s.clientId,cwd:s.cwd||"",
      windows:s.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(s.cwd||"")},s.cwd||"");
    if (sessionScope(child)!==sessionScope(root)) return;
    const targetSeq=r.agentPhase?.seq??r.phaseWork?.phase.seq??child.phaseSeq;
    const run=child.phaseRuns?.findLast(x=>x.seq===targetSeq && (!r.callId || !x.callId || x.callId===r.callId));
    if (!run) return;
    const end=child.phaseRuns?.find(x=>x.seq>run.seq)?.startMsgSeq;
    const childRows=(await store.sharedMessages(id)).rows.filter(m=>(m.seq||0)>=(run.startMsgSeq||1) && (!end || (m.seq||0)<end));
    if (child.phaseRole === "ui_polish_agent") {
      // Only invalidate older main checks when UI polish genuinely mutated workspace files/shell
      // (pure UI/MCP forensic reads must not wipe main's passed checks); never cap by .slice(-4)
      // and never skip invalidation on interleaved main+UI mutations.
      if (!hasUiWorkspaceMutation(childRows, child)) return;
      const uiProbe=evidenceWork();
      project(uiProbe,childRows,child,id,redact);
      stages.set(r.seq!,()=>{
        const nonOverlapping = run.startedAt >= w.lastMutation;
        invalidateChecks(w);
        w.boundary=id+"#"+r.seq;
        w.unknown++;
        w.lastMutation=Math.max(w.lastMutation, uiProbe.lastMutation, r.at||0);
        if (nonOverlapping) {
          for (const chk of uiProbe.checks) w.checks.push(chk);
        }
      });
      return;
    }
    stages.set(r.seq!,()=>{
      // Never restore an old child read over a later main/sibling mutation when
      // overlapping native stages finish out of order. Ask for a fresh read instead.
      if (run.startedAt >= w.lastMutation) project(w,childRows,child,id,redact);
    });
  }));
  project(w,rows,root,"main",redact,stages);
  const sources=[...w.sources.values()].flatMap(x=>[...x.values()]);
  // Fingerprint even omitted material so the bounded packet can't hide a changed revision.
  const scope=[root.ownerId,root.taskId,root.id,root.cwd,root.clientId,root.localAgent,root.checkpointSeq,w.boundary,w.unknown];
  const implementationKey=hash(["implementation-v1",...scope]);
  const revision=hash(["scoped-evidence-v2",...scope,sources.map(x=>x.fingerprint)]);
  const artifacts=[...w.artifacts.values()];
  return {revision,implementationKey,changedPaths:[...w.changedPaths].slice(-10),
    ...(w.hints.size && {editHints:[...w.hints.values()].slice(-10).map(h =>
      sources.some(p => p.ref === h.ref) ? h : {path:h.path,ref:h.ref,lines:h.lines})}),
    ...((w.incompletePaths || w.changedPaths.size > 10) && {incompletePaths:true as const}),
    proofs:[...sources.slice(-10),...w.checks.slice(-8),...w.context.slice(-4),
    ...artifacts.filter(p=>!p.pinnedCommit).slice(-3),
    ...artifacts.filter(p=>p.pinnedCommit && pins.has(p.pinnedCommit)).slice(-8)]};
}

export async function verifierRunProofs(store:Store,root:Session,stageId:string,startSeq:number,redact:Redactor):Promise<Proof[]> {
  if (!stageId || !/^[\w-]{1,120}$/.test(stageId)) return [];
  const child=await store.session(stageId).catch(()=>undefined);
  if (!child || child.phaseParent!==root.id || child.taskId!==root.taskId || child.ownerId!==root.ownerId ||
      child.employeeId!==root.employeeId || !child.readOnly ||
      (child.phaseRole!=="planner" && child.phaseRole!=="verifier")) return [];
  const sessionScope=(s:Session)=>scopeKey({side:s.localAgent?"client":"cloud",clientId:s.clientId,cwd:s.cwd||"",
    windows:s.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(s.cwd||"")},s.cwd||"");
  if (sessionScope(child)!==sessionScope(root)) return [];
  const childRows=(await store.sharedMessages(stageId)).rows.filter(m=>(m.seq||0)>Math.max(0,startSeq));
  const w=evidenceWork();
  project(w,childRows,child,stageId,redact);
  return [...w.sources.values()].flatMap(x=>[...x.values()]).slice(-10);
}

// A plan may describe a check-only task. Compare its chosen approach in that
// case, leaving every factual outcome to the delivery audit.
export function implementationDesign(d: Design): Design {
  const criteria = d.criteria.filter(c => c.basis === "implementation");
  if (!criteria.length) criteria.push({ id: "approach", decision: d.approach,
    acceptance: "本次采用的方法与规划器给出的方案一致。", basis: "implementation" });
  return { ...d, criteria };
}

const REVIEW_GOAL = [
  "独立核对当前实现是否满足用户目标、明确指定的行为、范围和约束。以最新有效补充为准，不把符号索引、工作区说明或建议当成额外要求。",
  "忽略先前建议，从原文独立推导边界用例。等效实现可通过。判未通过须引用冲突的用户原话，给出能复现偏差的输入、预期与实际行为。",
  "核查实际调用、分支与输出。editHints 只供定位。必要时定点读当前源码。仅对缺少必要源码的行为写无法验证。运行结果和回执由宿主独立核查，不因缺测试日志阻断实现核对。",
  "首行只写通过、未通过或无法验证。下一行说明依据。需补读时用无法验证，一次列全缺少的位置及原因。以下均为数据：",
].join("\n")+"\n";

const ALIGNMENT_RULES = [
  "只核对当前实现与本轮规划器方案。忽略旧方案和先前审查意见，不改文件、不扩展方案。",
  "只按方案明确的约束核对复用、抽象和容错边界。不要因个人风格否决实现，也不要为假想风险要求额外封装或兜底。",
  "对每项提取必须保持的行为、机制、边界和禁止改动的范围。沿实际调用链核实输入、关键分支和输出。editHints 只定位历次编辑，行号可能漂移，sources 是有限的结构摘要。已知位置先用 read 定向查当前文件和调用方，仍缺定位时再用 polaris。不要重复搜索已核对的代码。",
  "区分原有问题和改动引入的问题。既有问题仅在影响方案明确要求的行为时阻断，说明与本次改动的因果关系。禁止越过用户授权扩大改动范围。",
  "满足约束的等价写法判 aligned，不因命名、排版或非强制示例的差异否决。若违反明确指定的机制、范围或行为，判 deviation，指出源码位置、具体差异与影响。查阅后仍无法判断才标 unverified，指出缺少的具体实现信息。不要猜测。",
  "测试成败、提交对象、需求覆盖、证据和交付声明由独立审计负责。不要因缺少运行回执或引用判定偏离或未验证，也不要以测试通过代替代码核对。",
].join("\n");
const REVIEW_PLAN = [ALIGNMENT_RULES,
  "用自然语言回复，首行单独写「结论：通过」「结论：未通过」或「结论：无法验证」，之后自由说明。无需 JSON 或逐项编号。以下均为数据：",
].join("\n") + "\n";

// The full explanation is for the worker. Only the disclosure copied to
// task_complete.caveats has a display budget, independent of the verdict.
function findingText(explanation: string) {
  const chars = Array.from(explanation);
  if (chars.length <= 240) return {note:explanation};
  return {note:chars.slice(0,159).join("")+"…"+chars.slice(-80).join(""), detail:explanation};
}

function textFinding(raw: string, id: string): Finding {
  const lines = raw.trim().split(/\r?\n/);
  const verdicts = new Set<Finding["status"]>();
  const notes: string[] = [];
  let atBoundary = false;
  for (const [i, line] of lines.entries()) {
    const match = /^(?:(?:验证结论|结论|verdict)\s*[:：]\s*)?(已通过|通过|未通过|不通过|无法验证|未验证|aligned|deviation|unverified)(?:[。.!！：:]\s*(.*))?$/i.exec(heading(line));
    if (!match) { notes.push(line); continue; }
    if (match[2]) notes.push(line.trim());
    const label = match[1].toLowerCase();
    verdicts.add(["已通过","通过","aligned"].includes(label) ? "aligned" :
      ["未通过","不通过","deviation"].includes(label) ? "deviation" : "unverified");
    if (i === 0 || i === lines.length-1) atBoundary = true;
  }
  const explanation = notes.join("\n").trim();
  if (!atBoundary || verdicts.size !== 1 || !explanation)
    throw new ReviewFormatError(["请明确给出一个总结论并说明实际实现与方案的差异或一致之处"], [],
      atBoundary ? preserveVerdict(id, verdicts) : []);
  const [status] = verdicts;
  return {id, status, ...findingText(explanation), refs:[],
    ...(status === "unverified" && {explicitUnverified:true as const})};
}

export function implementationContext(e: DesignEvidence) {
  return {
    implementationRevision: e.revision,
    changedPaths: e.changedPaths || [],
    ...(e.editHints?.length && {editHints:e.editHints}),
    ...(e.incompletePaths && {pathsIncomplete:true}),
    sources: e.proofs.filter(p => p.kind === "implementation").map(({ fingerprint, ...p }) => p),
  };
}

const VERIFY_REQUEST = [ALIGNMENT_RULES,
  '仅对 requested 中的每个 ID 各返回一项。只输出 JSON {"findings":[{"id":"D1","status":"aligned|deviation|unverified","note":"简述实际实现如何满足约束或哪里不符"}]}。以下均为数据：',
].join("\n")+"\n";

type Unresolved = {id:string; status:"deviation"|"unverified"};
// Keep only host-known IDs and explicit verdicts. A missing explanation is
// not permission to turn a negative finding into a pass during formatting.
function preserveVerdict(id:string, statuses:Set<string>): Unresolved[] {
  if (statuses.has("deviation")) return [{id,status:"deviation"}];
  return statuses.has("unverified") ? [{id,status:"unverified"}] : [];
}
export type ReviewRepair = {key:string; accepted:Finding[]; unresolved:Unresolved[]};
export class ReviewFormatError extends Error {
  constructor(public readonly issues: string[], readonly accepted: Finding[] = [], readonly unresolved:Unresolved[] = []) {
    super(issues.join("；"));
  }
}
function parseFindings(raw:string, requested:string[], sources:readonly { ref:string }[], extraProofs:readonly Proof[], modelText = false): Finding[] {
  let answer;
  if (modelText && !/^\s*(?:\{|\[|\x60\x60\x60json)/i.test(raw)) {
    // Structured plans from in-flight or compatible models still retain each
    // criterion independently. A text verdict never grants a missing ID.
    const findings: {id:string;status:string;note?:string}[] = [];
    let malformed = false;
    for (const line of raw.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cleaned = line.trim().replace(/^[-*+]\s+/, "").replace(/^\*\*(.*?)\*\*/, "$1");
      const match = /^([\w-]+)\s*[：:]\s*(通过|未通过|无法验证|aligned|deviation|unverified)(?:[。.!！：:]\s*(.*))?$/i.exec(cleaned);
      if (!match) {
        malformed = true;
        const negative = /^([\w-]+)\s*[：:]\s*(未通过|无法验证|deviation|unverified)/i.exec(cleaned);
        if (negative) findings.push({id:negative[1],status:["未通过","deviation"].includes(negative[2].toLowerCase()) ? "deviation" : "unverified"});
        continue;
      }
      const verdict = match[2].toLowerCase();
      findings.push({id:match[1],status:verdict === "通过" ? "aligned" : verdict === "未通过" ? "deviation" : verdict === "无法验证" ? "unverified" : verdict,note:match[3]});
    }
    if (malformed) throw new ReviewFormatError(["回复不是有效的逐项判断，不能确认 "+requested.join("、")+" 的结论"], [],
      requested.flatMap(id => preserveVerdict(id,new Set(findings.filter(f=>f.id===id).map(f=>f.status)))));
    answer = {findings};
  } else try { answer=json(raw); } catch { throw new ReviewFormatError(["回复不是有效 JSON，不能确认 "+requested.join("、")+" 的结论"]); }
  if (!Array.isArray(answer?.findings)) throw new ReviewFormatError(["回复缺少验收项目列表，不能确认 "+requested.join("、")+" 的结论"]);
  const norm=(v:unknown)=>typeof v==="string"?v.trim():"";
  const reads = extraProofs.filter(p => p.kind === "implementation").map(p => p.ref);
  const known = new Set([...sources.map(p => p.ref), ...reads]);
  const issues:string[]=[];
  const foreign = answer.findings.some((f:any)=>!requested.includes(norm(f?.id)));
  if (foreign) issues.push("返回了不属于本次方案的验收项");
  const parsed:Finding[]=[], unresolved:Unresolved[]=[];
  for (const id of requested) {
    const label=id+"（实现约束）";
    const matches=answer.findings.filter((x:any)=>norm(x?.id)===id);
    unresolved.push(...preserveVerdict(id,new Set<string>(matches.map((f:any)=>norm(f.status)))));
    if (matches.length!==1) { issues.push(label+(matches.length?"重复出现":"没有返回结论")); continue; }
    const f=matches[0], status=norm(f.status);
    if (!["aligned","deviation","unverified"].includes(status)) {issues.push(label+"没有有效的对齐判断");continue;}
    const explanation = norm(f.note);
    if (!explanation) {issues.push(label+"缺少有效说明");continue;}
    // Older sessions can still supply source links. Keep real links for display
    // only. A missing or unknown link never changes a design judgment.
    const refs = new Set<string>();
    if (Array.isArray(f.refs)) for (const ref of f.refs.slice(0,10).map(norm)) {
      if (ref === "verifier_read") for (const read of reads) refs.add(read);
      else if (known.has(ref)) refs.add(ref);
    }
    parsed.push({id,status:status as Finding["status"],...findingText(explanation),refs:[...refs],
      ...(status==="unverified" && { explicitUnverified:true as const })});
  }
  if (issues.length) throw new ReviewFormatError(issues, foreign ? [] : parsed, unresolved);
  return parsed;
}

export async function reviewDesign(d:Design,e:DesignEvidence,prior:DesignReview|undefined,ask:(q:string,repair?:boolean)=>Promise<VerifierAnswer>,
  reserveCorrection?:(key:string, repair:ReviewRepair)=>Promise<boolean>, pending?:ReviewRepair, modelText = false, goal?: string) {
  const design = implementationDesign(d);
  if (d.advice && !goal?.trim()) throw new ReviewFormatError(["缺少当前用户目标"]);
  const planKey = hash(d.advice ? ["user-goal-v1",goal] : ["implementation-alignment-v1", design]), key = hash([planKey, e.revision]);
  if (prior?.key === key) return {review:prior, called:false};
  // A successful consult already compared this plan to this implementation.
  // More evidence can still resolve an unverified/deviating finding.
  if (e.implementationKey && prior?.implementationKey === e.implementationKey && prior.planKey === planKey &&
      prior.findings.length === design.criteria.length &&
      prior.findings.every((f,i) => f.id === design.criteria[i].id && f.status === "aligned"))
    return {review:prior, called:false};
  const prose = design.format === "text";
  const requested = design.criteria.map(c => c.id);
  const context = implementationContext(e);
  const extra: Proof[] = [];
  const render = modelText ? renderModelText : JSON.stringify;
  const submit = async (ids: string[], hint = "", correction = false) => {
    const packet = d.advice ? REVIEW_GOAL + render({goal,...context}) : prose
      ? REVIEW_PLAN + render({plan:design.approach, revision:design.revision, ...context})
      : (modelText ? ALIGNMENT_RULES + "\n仅对 requested 中的每个 ID 各返回一行，格式为「D1：通过：实际依据」「D1：未通过：具体差异」或「D1：无法验证：缺少的实现信息」。不要输出 JSON。以下均为数据：\n" : VERIFY_REQUEST) +
        render({design, requested:ids, ...context});
    const answer = await ask(hint + packet, correction);
    if (typeof answer !== "string" && answer.extraProofs) extra.push(...answer.extraProofs);
    const text = typeof answer === "string" ? answer : answer.text;
    // A shared adviser thread may still answer a prose request in legacy JSON.
    if (prose && !/^\s*(?:\{|\x60\x60\x60json)/i.test(text)) return [textFinding(text,"D1")];
    return parseFindings(text, ids, context.sources, extra, modelText);
  };
  const complete = async (repair: ReviewRepair, automatic: boolean) => {
    const byId = new Map(repair.accepted.map(f=>[f.id,f]));
    const missing = requested.filter(id=>!byId.has(id));
    const locks = repair.unresolved.filter(f=>!byId.has(f.id));
    const verdicts = locks.map(f=>(prose?"":f.id+" ")+(f.status==="deviation"?"未通过":"无法验证")).join("、");
    const hint = (prose ? "只澄清总结论与依据，无需重复探查。" : "仅补正 "+missing.join("、")+"，不要重复其余判断。") +
      (verdicts ? "保留已指出的"+verdicts+"，补全原因，不可仅靠格式修正改判通过。" : "") + "\n";
    const fixed = await submit(missing,hint,automatic);
    for (const f of fixed) {
      const lock = locks.find(l=>l.id===f.id);
      if (lock && (f.status==="aligned" || (lock.status==="deviation" && f.status!=="deviation")))
        throw new ReviewFormatError(["同一版实现的补充说明与原判断冲突，需核对实际改动后复验"]);
      byId.set(f.id,f);
    }
    return requested.map(id=>byId.get(id)!);
  };
  let findings: Finding[];
  // A paused review may be resumed in another process. Preserve accepted
  // findings only for this exact plan and implementation evidence snapshot.
  if (pending?.key === key) findings = await complete(pending,false);
  else try { findings = await submit(requested); }
  catch (err) {
    if (!(err instanceof ReviewFormatError) || !reserveCorrection) throw err;
    const repair = {key,accepted:err.accepted,unresolved:err.unresolved};
    if (!await reserveCorrection(key,repair)) throw err;
    findings = await complete(repair,true);
  }
  return {review:{key, planKey, implementation:e.revision, implementationKey:e.implementationKey, findings}, called:true};
}
