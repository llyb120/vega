import sharp from "sharp";
import { credentialOrigins, type CredentialBinding } from "./credentials";
import type { Clip, TimedFrame } from "./browser-video";

export type ClipCaption = {
  /** Operations completed/attempted by the real driver, not authored claims. */
  action: string;
  intent?: string;
  expectation?: string;
};
export type CaptionObservation = "changed"|"unchanged"|"unconfirmed";
export type CaptionCue = { clipId:string; phase:"action"|"result"|"both"; rows:{text:string;tone?:"accent"|"warn"}[]; startFrame:number; endFrame:number };
export type CaptionFrame = TimedFrame & { cue?: Omit<CaptionCue,"startFrame"|"endFrame"> };

const maxCaptionChars = 80;
const privatePattern = /(?:(?:[a-z0-9](?:[a-z0-9-]{0,62})\.)+[a-z][a-z0-9-]{1,62}(?![a-z0-9-])|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:^|[\s（("'])(?:\.{1,2}\/|~?\/)[\w.-]|\b[\w.-]+[/\\][\w.-]+|https?:\/\/|www\.|file:\/\/|(?:^|[\s"'（])(?:[A-Za-z]:[\\/]|\/(?:home|users|workspace|data|api)\/)|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d(?:[\s+().-]*\d){6,}|[a-f\d]{16,}|[\w+/=-]{30,}|\b\d{4,}\b|密码|验证码|口令|私钥|密钥|身份证|银行卡|手机号|电话号码|账号|账户号|电子邮件|邮箱|住址|联系人|姓名|客户名|收货人|证件号|订单号|\b(?:pass(?:word|code)|(?:access[_ -]?)?token|api[_ -]?key|authorization|bearer|secret|private[_ -]?key|credential|otp)\b|BEGIN [A-Z ]+KEY)/iu;

// A note is optional and irreversible once burned into an MP4. Do not try
// to anonymize arbitrary names/business values using guesses. Only permit
// generic action/condition vocabulary; an unknown word omits the whole note.
const commonChinese = ("正在 准备 尝试 进行 用于 为了 确认 核实 实际 预期 应该 应当 需要 是否 能够 可以 无法 已经 尚未 没有 成功 失败 错误 提示 提示框 警告 空白 为空 重复 正确 符合 匹配 仅 只 全部 部分 当前 对应 指定 目标 选中 已完成 待处理 未完成 可见 自动 手动 有效 无效 变化 新增 删除 增加 减少 一致 保持 原样 切换 点击 选择 填写 输入 按键 打开 关闭 展开 折叠 收起 查看 预览 修正 重新 修订 后续 运行 启用 禁用 设置 检测 确定 开始 结束 读取 核对 检查 筛选 过滤 搜索 刷新 加载 导航 进入 退出 返回 跳转 保存 提交 触发 验证 操作 展示 状态 页面 网页 列表 表格 行 列 项目 示例 按钮 菜单 下拉菜单 下拉 面板 弹窗 弹出窗口 弹出 对话框 标签 页签 表单 链接 文件 报告 产物 图片 视频 附件 图表 字段 数据 结果 记录 内容 详情 订单 任务 阶段 版本 业务 流程 排序 分页 总数 数量 范围 日期 时间 数字 数值 条件 选项 入口 窗口 控件 确认框 输入框 文本框 搜索框 筛选项 筛选结果 显示 出现 更新 生成 渲染 更改 复查 等待 滚动 拖动 下载 上传 修复 统计 对比 另一个 测试 验收 样例 中文 英文 网络 请求 响应 加载中 加载完成 已选 已 可选 在线 离线 原始 不变 消失 存在 取消 下一步 上一步 重试 通过 未通过 继续 完成 生效 没有 空 无 为空 变更 发生 打包 导出 访问 适用 可用 不可用 被 禁止 到 从 再 后 前 时 和 与 或 且 并 的 了 中 项 值 处 个 条 此 其 每 该 在 为 将 让 使 应 新 旧 较 均").split(" ").sort((a,b)=>b.length-a.length);
const commonEnglish = new Set(("click select type input open close expand collapse switch inspect view check read verify filter search refresh load navigate return save submit action status page list result show display update count appear finish fail visible wait scroll fix compare test example form orders order record records panel menu dropdown tab popup button label field table row rows column data value values selected complete completed pending failed success error warning loading expected actual evidence report artifact version file document image video attachment preview download upload sort results matching match empty none all only current item items condition conditions unchanged changed before after then and or the a an to from by on for of in with without is are should will can may be not yes no ok next back retry chinese english ui api").split(" "));
const commonPunctuation = /^[\s,.;:、!?()（）·，。；：！？—…-]$/u;
function genericCaptionText(value:string){
  for(let i=0;i<value.length;){
    const rest=value.slice(i),word=/^[A-Za-z]+/.exec(rest)?.[0];
    if(word){if(!commonEnglish.has(word.toLowerCase()))return false;i+=word.length;continue;}
    if(commonPunctuation.test(value[i])){i++;continue;}
    if(/[「」『』“"]/.test(value[i])){i++;continue;} // arbitrary quoted values were rejected above
    // Allow a spaced bilingual separator, not a raw file path.
    if(value[i]==="/"&&i>0&&/\s/.test(value[i-1])&&/\s/.test(value[i+1]||"")){i++;continue;}
    const token=commonChinese.find(part=>value.startsWith(part,i));
    if(!token)return false;
    i+=token.length;
  }
  return true;
}

/** Never copy raw worker.action strings, URL, DOM, error or typed text. Prefer omission to claiming a secret was safely scrubbed. */
export function safeCaptionText(value: unknown, bindings: CredentialBinding[] = [], redact?: (text:string)=>string): string | undefined {
  if(typeof value!=="string"||!value.trim()||value.length>4000)return;
  // Validate before truncation: a secret after a long otherwise-safe prefix must not be retained.
  const text=value.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]+/gu," ").replace(/\s+/g," ").trim();
  if(!text||privatePattern.test(text))return;
  // Do not treat a standalone arbitrary value or a person's name as a useful
  // narrative. Free text is optional; keep only short action/observation prose.
  if(!/点击|选择|填写|输入|按键|打开|关闭|展开|收起|切换|查看|核对|检查|筛选|搜索|刷新|加载|导航|进入|返回|保存|提交|验证|操作|状态|页面|列表|结果|提示|出现|显示|更新|数量|变更|消失|清空|完成|失败|通过|不变|可见|等待|滚动|修复|统计|对比|\b(?:click|select|type|input|open|close|switch|inspect|check|filter|search|refresh|load|navigate|return|save|submit|verify|action|status|page|list|result|show|display|update|count|appear|finish|fail|visible|wait|scroll|fix|compare)\b/i.test(text))return;
  // A quoted arbitrary name/value is usually not needed in a narrative caption.
  // The few common UI labels here are public controls, not copied record values.
  const genericLabels=/^(?:保存|筛选|提交|取消|关闭|查询|确定|下一步|上一步|返回|全部|已完成|重试|搜索|打开|Save|Filter|Submit|Cancel|Close|Search|OK|Next|Back)$/i;
  for(const quoted of text.matchAll(/[「『“"]([^」』”"]{1,120})[」』”"]/gu))if(!genericLabels.test(quoted[1].trim()))return;
  try {
    if(credentialOrigins(value,bindings).length||credentialOrigins(text,bindings).length||redact&&(redact(value)!==value||redact(text)!==text))return;
  } catch { return; }
  if(!genericCaptionText(text))return;
  const chars=Array.from(text);
  return chars.length>maxCaptionChars?chars.slice(0,maxCaptionChars-1).join("")+"…":text;
}

/** The caller supplies its current, task-root and prior vault guards; a failed vault read must not permit free text. */
export function guardedCaptionRedactor(guards:()=>readonly ({text(value:string):string}|undefined)[],available=true){
  return (value:string)=>{
    if(!available)return "";
    try {for(const guard of guards())if(guard&&guard.text(value)!==value)return "";}catch{return "";}
    return value;
  };
}

const actionNames:Record<string,string> = {click:"点击",type:"填写",press:"按键",hover:"查看",drag:"拖动",scroll:"滚动",dismiss:"收起弹层",wait:"等待"};
/** Caption intent/expectation is prospective only; actual counts are attached by BrowserClips after execution. */
export function captureClipCaption(steps: readonly {op?:unknown;text?:unknown}[],notes:unknown,expectation:unknown,bindings:CredentialBinding[],redact?: (text:string)=>string,completed=steps.length):ClipCaption {
  // Fixed vocabulary, no DOM/control names, key values, arguments or user data.
  const actions=[...new Set(steps.slice(0,Math.max(0,completed)).flatMap(s=>typeof s.op==="string"&&actionNames[s.op]&&s.op!=="wait"?[actionNames[s.op]]:[]))];
  const values=steps.flatMap(step=>step.op==="type"&&typeof step.text==="string"&&step.text.trim()?[step.text.normalize("NFKC").trim()]:[]);
  const safe=(value:unknown)=>{
    if(typeof value==="string"){
      const normalized=value.normalize("NFKC");
      if(values.some(v=>v.length>=2?normalized.includes(v):normalized.trim()===v))return;
    }
    return safeCaptionText(value,bindings,redact);
  };
  const intent=safe(notes), expected=safe(expectation);
  return {action:actions.slice(0,4).join("、")||"页面操作",...(intent&&{intent}),...(expected&&{expectation:expected})};
}
function captionRows(clip:Clip,phase:CaptionCue["phase"],observation:CaptionObservation):CaptionCue["rows"] {
  const caption=clip.caption!;
  const rows:CaptionCue["rows"]=[];
  if(phase!=="result")rows.push({text:(phase==="both"?"操作：":"正在操作：")+caption.action,tone:"accent"});
  if(phase!=="action"){
    const {completed=0,totalSteps=0}=clip;
    rows.push({text:clip.partial?("执行结果：完成 "+completed+"/"+totalSteps+" 步，后续未完成"):
      ("执行结果：已执行 "+completed+"/"+totalSteps+" 步"),tone:clip.partial?"warn":"accent"});
    // Only a host observation of the real before/after pixels may populate this
    // field. A cursor movement or repaint is not a business assertion.
    rows.push({text:observation==="changed"?"实际观察：首尾画面有明显变化":observation==="unchanged"?"实际观察：首尾画面无明显变化":"实际观察：未确认"});
    rows.push({text:"业务结果未由本片段独立核验"});
  }
  if(phase!=="result"){
    if(caption.intent)rows.push({text:"意图："+caption.intent});
    if(caption.expectation)rows.push({text:"预期："+caption.expectation});
  }
  return rows;
}
/** Bind to the actual *trimmed* frame IDs. Never distribute tool wall-clock time over a shortened video. */
export function captionTimeline(timeline:readonly TimedFrame[],clips:readonly Clip[],fps:number,observations:ReadonlyMap<string,CaptionObservation>=new Map()) {
  const frames:CaptionFrame[]=timeline.map(f=>({...f}));
  const byId=new Map(clips.map(c=>[c.id,c]));
  const cues:CaptionCue[]=[]; let cursor=0;
  for(let at=0;at<frames.length;){
    const start=at,clipId=frames[start].clipId;
    while(at<frames.length&&frames[at].clipId===clipId)at++;
    const clip=clipId&&byId.get(clipId);
    const end=at;
    if(!clip||!clip.caption||!clip.totalSteps){
      for(let i=start;i<end;i++)cursor+=frames[i].count;
      continue;
    }
    const add=(from:number,to:number,phase:CaptionCue["phase"],minMs:number)=>{
      const rows=captionRows(clip,phase,observations.get(clip.id)??"unconfirmed"),cue={clipId:clip.id,phase,rows};
      let n=0;for(let i=from;i<to;i++)n+=frames[i].count;
      const min=Math.ceil(fps*minMs/1000);
      if(n<min){frames[from].count+=min-n;n=min;}
      for(let i=from;i<to;i++)frames[i].cue=cue;
      cues.push({...cue,startFrame:cursor,endFrame:cursor+n});
      cursor+=n;
    };
    if(end-start===1){
      // A retained one-frame partial failure has its own cue, not a subtitle on the prior screen.
      add(start,end,"both",1600);
    }else{
      const actionText=clip.caption.intent||clip.caption.expectation;
      const actionReadMs=Math.min(2000,Math.max(1050,(actionText?.length||0)*26));
      add(start,end-1,"action",actionReadMs);
      add(end-1,end,"result",1400);
    }
  }
  return {frames,cues,totalFrames:cursor};
}

const esc = (s:string) => s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]!));
const glyphs=(s:string)=>Array.from(new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(s),v=>v.segment);
const units=(g:string)=>/[\x00-\x7f]/.test(g)&&g.length===1 ? (/\s/.test(g)?0.45:/[MW@#%&]/.test(g)?1.1:0.78):1.13;
/** Wrap CJK by grapheme and Latin by word (fall back to grapheme for long words). Never render outside the subtitle band. */
export function wrapCaption(s:string,maxUnits:number,maxLines:number):string[]{
  const parts=glyphs(s), lines:string[]=[];
  let i=0;
  while(i<parts.length&&lines.length<maxLines){
    let j=i,w=0,lastSpace=-1;
    while(j<parts.length&&w+units(parts[j])<=maxUnits){
      w+=units(parts[j]);if(/^\s$/.test(parts[j]))lastSpace=j;j++;
    }
    if(j===i)j++;
    const last=lines.length===maxLines-1;
    if(j<parts.length&&!last&&lastSpace>i&&lastSpace>=i+Math.floor((j-i)/2))j=lastSpace+1;
    let line=parts.slice(i,j).join("").trim();
    if(last&&j<parts.length){
      const chars=glyphs(line);
      while(chars.length&&chars.reduce((n,g)=>n+units(g),units("…"))>maxUnits)chars.pop();
      line=chars.join("").trimEnd()+"…";
    }
    lines.push(line);i=j;while(i<parts.length&&/^\s$/.test(parts[i]))i++;
  }
  return lines.filter(Boolean);
}
const fontStack="Noto Sans CJK SC, Noto Sans, Microsoft YaHei, PingFang SC, DejaVu Sans, sans-serif";
let cjkGlyphProbe:Promise<boolean>|undefined;
function supportsCjkGlyphs() {
  // If the selected platform cannot distinguish two ordinary CJK characters
  // (typically both render the same missing-glyph box), keep the plain video.
  return cjkGlyphProbe??=(async()=>{
    try {
      const render=(text:string)=>sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><text x="2" y="43" font-family="${fontStack}" font-size="43">${text}</text></svg>`)).raw().toBuffer();
      const [a,b]=await Promise.all([render("汉"),render("字")]);
      return !a.equals(b);
    } catch {return false;}
  })();
}
export type CaptionBand = {width:number;height:number;images:Map<string,Buffer>};
export const captionKey=(cue:CaptionFrame["cue"])=>cue?JSON.stringify(cue.rows):"[]";
/** Pre-render unique caption bands before launching FFmpeg, so a rendering failure can fall back to the existing plain encoder. */
export async function renderCaptionBands(width:number,frames:readonly CaptionFrame[],signal?:AbortSignal):Promise<CaptionBand|undefined>{
  if(!frames.some(f=>f.cue))return;
  if(!await supportsCjkGlyphs())throw Error("字幕中文字体不可用");
  signal?.throwIfAborted();
  const font=Math.max(12,Math.min(38,Math.round(width*.039)));
  const padding=Math.max(8,Math.round(width*.026)), lineHeight=Math.ceil(font*1.28), capacity=Math.max(6,(width-2*padding)/font);
  const rowsByKey=new Map<string,{text:string;tone?:string}[]>();
  rowsByKey.set("[]",[]);
  for(const frame of frames){
    if(!frame.cue||rowsByKey.has(captionKey(frame.cue)))continue;
    const rows=frame.cue.rows.flatMap(r=>wrapCaption(r.text,capacity,2).map(text=>({text,tone:r.tone})));
    // A pathological long caption cannot make the file or every frame huge.
    rowsByKey.set(captionKey(frame.cue),rows.slice(0,8));
  }
  const lines=Math.max(1,...[...rowsByKey.values()].map(r=>r.length));
  const height=2*Math.ceil((lines*lineHeight + padding*2)/2);
  const images=new Map<string,Buffer>();
  for(const [key,rows] of rowsByKey){
    signal?.throwIfAborted();
    const text=rows.map((row,i)=>`<text x="${padding}" y="${padding+font+i*lineHeight}" fill="${row.tone==="warn"?"#ffd08a":row.tone==="accent"?"#b9e1ff":"#f1f5fa"}" font-weight="${row.tone?600:400}">${esc(row.text)}</text>`).join("");
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#172033"/><rect width="100%" height="2" fill="#526580"/><g font-family="${fontStack}" font-size="${font}">${text}</g></svg>`;
    images.set(key,await sharp(Buffer.from(svg)).png().toBuffer());
  }
  return {width,height,images};
}
