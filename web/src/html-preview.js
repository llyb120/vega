import { renderMarkdown,plainReportStatementUnits,exactReportStatementUnit,richReportStatementUnits,findRichReportStatement } from "./markdown.js";
import { validReportCitationGap,isRichReportStatementSurface,reportCitationGapLabels } from "../../shared/host-delivery-proof";
import { visibleShortQuoteReader } from "./report-reading.js";
import { canPreviewHtml, getPreviewCsrf } from "./export-meta.js";

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeXml = (value) => String(value ?? "").replace(/[&<>"]/g, (c) => ESC[c]);

export const ARCHIVED_IMG = /<img\b[^>]*\bsrc="(\/api\/(?:blobs|files)\/[^"]+)"[^>]*>/gi;

const PREVIEW_FETCH_TIMEOUT_MS = 90_000;

function absoluteBlobSrc(html, origin = typeof location !== "undefined" ? location.origin : "") {
  return String(html || "").replace(
    /(<img\b[^>]*\bsrc=")(\/api\/(?:blobs|files)\/[^"]+)(")/gi,
    (_, a, path, b) => a + origin + path + b,
  );
}

// Mirrors the app's .markdown-body styles (style.css) so exports read like the result did on screen.
const PRINT_CSS = `
body{font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1b1f2a;margin:24px auto;padding:0 24px;max-width:960px;overflow-wrap:break-word}
.doc-title{font-size:20px;line-height:1.4;margin:0 0 12px}
.markdown-body>:first-child{margin-top:0}
.markdown-body>:last-child{margin-bottom:0}
p{margin:0 0 8px}
h1,h2,h3,h4,h5,h6{line-height:1.35;margin:14px 0 6px}
.markdown-body h1{font-size:18px}
.markdown-body h2{font-size:16px}
.markdown-body h3,.markdown-body h4{font-size:14px}
.markdown-body h5{font-size:13px}
.markdown-body h6{font-size:12.5px;color:#4b5568}
ul,ol{margin:0 0 8px;padding-left:20px}
li{margin:2px 0}
li>ul,li>ol{margin:4px 0 2px}
li.task-list-item{list-style:none;margin-left:-18px}
.task-checkbox{width:14px;height:14px;margin:0 6px 0 0;vertical-align:-2px;pointer-events:none}
del{color:#7a8090;text-decoration:line-through}
hr{margin:14px 0;border:0;border-top:1px solid #e3e6ee}
a{color:#2860e1;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border:1px solid #d0d5e0;padding:6px 10px;text-align:left;vertical-align:top}
th{background:#f3f5fa;font-weight:600}
img{max-width:100%;height:auto;display:block;margin:8px 0;border-radius:8px}
.markdown-body img{cursor:zoom-in;transition:opacity .15s,box-shadow .15s}
.markdown-body img:hover{box-shadow:0 0 0 2px rgba(40,96,225,.28)}
.markdown-body a img{cursor:pointer}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.88em;overflow-wrap:anywhere}
:is(p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote) code{background:#eef0f7;color:#3a3f8f;padding:1px 5px;border-radius:4px}
pre{background:#1b1f2a;color:#e3e7f2;padding:10px 12px;margin:0;overflow:auto;border-radius:0 0 8px 8px;white-space:pre-wrap}
.code-block{margin:8px 0;break-inside:avoid}
.code-head{background:#2a2f3d;color:#aab1c4;font-size:12px;padding:4px 12px;border-radius:8px 8px 0 0}
.code-copy{display:none}
.code-fold>summary{display:none}
blockquote{margin:0 0 8px;padding-left:12px;border-left:3px solid #c5cad8;color:#4b5568}
.markdown-table{overflow-x:auto;margin:8px 0 10px}
.report-table table{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.report-source{display:inline-block;box-sizing:border-box;max-width:100%;padding:1px 6px;margin-block:2px;font-size:12px;border-radius:5px;background:#ebf1ff;text-decoration:none}
.report-source::after{content:" ↗"}
.report-source:hover{text-decoration:underline}
@media screen{.report-table{container-type:inline-size}}
@container (max-width:540px){
  .can-stack table,.can-stack tbody{display:block}
  .can-stack thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  .can-stack tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:4px;border-bottom:1px solid #d0d5e0}
  .can-stack td{border:0;padding:4px 6px}
  .can-stack td[rowspan]{grid-column:1/-1;order:-1}
  .can-stack td::before{content:attr(data-label);display:block;color:#4b5568;font-size:12px;font-weight:600}
  .can-stack td[rowspan]::before{display:inline;margin-right:8px}
}
@container (315px < width <= 540px){.can-stack .series-continuation:not(:has(td:nth-child(3))) td::before{display:none}}
@container (max-width:315px){
  .can-stack tr{grid-template-columns:minmax(0,1fr)}
  .can-stack tr td[data-label]::before{display:inline;margin-right:8px}
}
/* Keep the inline-block box so Chromium preserves the clickable link in PDFs. */
@media print{.report-source{padding:0;background:none;font-size:0}.report-source::after{content:attr(href);font-size:11px}.report-inline-source::after{content:"报告所列来源（未核实）： " attr(href)}}
.request{margin:0 0 20px;padding:10px 14px;border-left:3px solid #c5cad8;background:#f6f7fb;border-radius:0 8px 8px 0;color:#3b4354}
.request-label{font-size:12px;font-weight:600;color:#6b7385;margin-bottom:4px}
.missing-image{display:block;margin:8px 0;padding:8px 10px;border:1px dashed #c5cad8;color:#8a4b00;background:#fff8ec}
.img-lightbox{position:fixed;inset:0;z-index:1200;display:grid;grid-template-rows:auto minmax(0,1fr);background:rgba(15,20,30,.84);backdrop-filter:blur(4px);color:#f3f5fa}
.img-lightbox[hidden],.img-lightbox [hidden]{display:none!important}
.img-lightbox-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:linear-gradient(180deg,rgba(10,14,22,.72),rgba(10,14,22,0))}
.img-lightbox-meta{display:flex;align-items:center;gap:10px;min-width:0;font-size:13px;color:#d8deec}
.img-lightbox-count{flex:none;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.14);font-size:12px;font-variant-numeric:tabular-nums}
.img-lightbox-caption{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.img-lightbox-actions{display:flex;align-items:center;gap:8px;flex:none}
.img-lightbox-btn{min-height:30px;padding:0 11px;border:1px solid rgba(255,255,255,.22);border-radius:8px;background:rgba(255,255,255,.1);color:#fff;font:500 12px/1 inherit;cursor:pointer}
.img-lightbox-btn:hover{border-color:rgba(255,255,255,.45);background:rgba(255,255,255,.2)}
.img-lightbox-close{width:32px;padding:0;font-size:20px;line-height:1}
.img-lightbox-stage{display:flex;align-items:center;justify-content:center;overflow:auto;padding:12px 56px 24px}
.img-lightbox-stage.zoomed{align-items:flex-start;justify-content:flex-start;padding:20px}
.img-lightbox-img{display:block;max-width:min(94vw,1800px);max-height:calc(100vh - 96px);width:auto;height:auto;margin:auto;border-radius:8px;background:#fff;box-shadow:0 16px 48px rgba(0,0,0,.45);object-fit:contain;cursor:zoom-in}
.img-lightbox-img.zoomed{max-width:none;max-height:none;cursor:zoom-out}
.img-lightbox-nav{position:fixed;top:50%;transform:translateY(-50%);display:grid;place-items:center;width:40px;height:48px;padding:0;border:1px solid rgba(255,255,255,.2);border-radius:10px;background:rgba(15,20,30,.62);color:#fff;font-size:26px;line-height:1;cursor:pointer}
.img-lightbox-nav:hover{border-color:rgba(255,255,255,.45);background:rgba(15,20,30,.85)}
.img-lightbox-nav.prev{left:12px}
.img-lightbox-nav.next{right:12px}
@media (max-width:640px){body{margin:14px auto;padding:0 14px}.img-lightbox-stage{padding:12px 16px 20px}.img-lightbox-nav{width:34px;height:42px}}
@media print{body{margin:0;padding:0}.img-lightbox{display:none!important}}
`;

const LIGHTBOX_SCRIPT = `(function(){
var root,countEl,captionEl,zoomBtn,openBtn,closeBtn,stage,imgEl,prevBtn,nextBtn;
var items=[],current=0,zoomed=false,prevOverflow="",trigger=null,blobUrls=[];
function dataToBlobUrl(src){
  var m=/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(src||""));
  if(!m)return "";
  try{
    var raw=atob(m[2]),bytes=new Uint8Array(raw.length);
    for(var i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
    var u=URL.createObjectURL(new Blob([bytes],{type:m[1]}));
    blobUrls.push(u);
    if(blobUrls.length>16){try{URL.revokeObjectURL(blobUrls.shift());}catch(e){}}
    return u;
  }catch(e){return "";}
}
function ensure(){
  if(root)return;
  root=document.createElement("div");
  root.className="img-lightbox";
  root.setAttribute("role","dialog");
  root.setAttribute("aria-modal","true");
  root.setAttribute("aria-label","查看大图");
  root.hidden=true;
  var bar=document.createElement("div");bar.className="img-lightbox-bar";
  var meta=document.createElement("div");meta.className="img-lightbox-meta";
  countEl=document.createElement("span");countEl.className="img-lightbox-count";
  captionEl=document.createElement("span");captionEl.className="img-lightbox-caption";
  meta.appendChild(countEl);meta.appendChild(captionEl);
  var actions=document.createElement("div");actions.className="img-lightbox-actions";
  zoomBtn=document.createElement("button");zoomBtn.type="button";zoomBtn.className="img-lightbox-btn";zoomBtn.textContent="原始尺寸";
  openBtn=document.createElement("button");openBtn.type="button";openBtn.className="img-lightbox-btn";openBtn.textContent="新窗口打开";
  closeBtn=document.createElement("button");closeBtn.type="button";closeBtn.className="img-lightbox-btn img-lightbox-close";closeBtn.setAttribute("aria-label","关闭大图预览");closeBtn.title="关闭 (Esc)";closeBtn.textContent="×";
  actions.appendChild(zoomBtn);actions.appendChild(openBtn);actions.appendChild(closeBtn);
  bar.appendChild(meta);bar.appendChild(actions);
  stage=document.createElement("div");stage.className="img-lightbox-stage";
  imgEl=document.createElement("img");imgEl.className="img-lightbox-img";imgEl.alt="";
  stage.appendChild(imgEl);
  prevBtn=document.createElement("button");prevBtn.type="button";prevBtn.className="img-lightbox-nav prev";prevBtn.setAttribute("aria-label","上一张图片");prevBtn.textContent="‹";
  nextBtn=document.createElement("button");nextBtn.type="button";nextBtn.className="img-lightbox-nav next";nextBtn.setAttribute("aria-label","下一张图片");nextBtn.textContent="›";
  root.appendChild(bar);root.appendChild(stage);root.appendChild(prevBtn);root.appendChild(nextBtn);
  closeBtn.addEventListener("click",close);
  zoomBtn.addEventListener("click",function(){setZoom(!zoomed);});
  openBtn.addEventListener("click",function(){
    var item=items[current];if(!item||!item.src)return;
    var target=/^data:/i.test(item.src)?(dataToBlobUrl(item.src)||item.src):item.src;
    var w=window.open(target,"_blank","noopener,noreferrer");
    if(w){try{w.opener=null;}catch(e){}}
  });
  prevBtn.addEventListener("click",function(){step(-1);});
  nextBtn.addEventListener("click",function(){step(1);});
  imgEl.addEventListener("click",function(){setZoom(!zoomed);});
  stage.addEventListener("click",function(e){if(e.target===stage)close();});
  root.addEventListener("click",function(e){if(e.target===root)close();});
  document.body.appendChild(root);
}
function setZoom(next){
  zoomed=Boolean(next);
  stage.classList.toggle("zoomed",zoomed);
  imgEl.classList.toggle("zoomed",zoomed);
  zoomBtn.textContent=zoomed?"适应屏幕":"原始尺寸";
  zoomBtn.setAttribute("aria-pressed",String(zoomed));
}
function render(){
  var item=items[current];if(!item)return;
  imgEl.src=item.src;
  imgEl.alt=item.alt||"查看大图";
  captionEl.textContent=item.alt||"";
  captionEl.hidden=!item.alt;
  var multi=items.length>1;
  countEl.textContent=multi?(current+1)+" / "+items.length:"";
  countEl.hidden=!multi;
  prevBtn.hidden=!multi;
  nextBtn.hidden=!multi;
  setZoom(false);
  stage.scrollTop=0;stage.scrollLeft=0;
}
function step(delta){
  if(items.length<=1)return;
  current=(current+delta+items.length)%items.length;
  render();
}
function close(){
  if(!root||root.hidden)return;
  root.hidden=true;
  document.body.style.overflow=prevOverflow;
  if(trigger&&typeof trigger.focus==="function"&&trigger.isConnected){try{trigger.focus();}catch(e){}}
  trigger=null;
}
document.addEventListener("click",function(e){
  if(e.ctrlKey||e.metaKey||e.shiftKey)return;
  var img=e.target&&e.target.closest?e.target.closest(".markdown-body img"):null;
  if(!img||img.closest("a")||img.closest(".img-lightbox"))return;
  var src=img.currentSrc||img.getAttribute("src");
  if(!src)return;
  var nodes=Array.prototype.slice.call(document.querySelectorAll(".markdown-body img")).filter(function(n){return !n.closest("a")&&(n.currentSrc||n.getAttribute("src"));});
  items=nodes.map(function(n){return {src:n.currentSrc||n.getAttribute("src"),alt:n.getAttribute("alt")||""};});
  current=Math.max(0,nodes.indexOf(img));
  trigger=img;
  ensure();
  prevOverflow=document.body.style.overflow;
  document.body.style.overflow="hidden";
  root.hidden=false;
  render();
  try{closeBtn.focus();}catch(err){}
});
document.addEventListener("keydown",function(e){
  if(!root||root.hidden)return;
  if(e.key==="Escape"){e.preventDefault();close();}
  else if(e.key==="ArrowLeft"&&items.length>1){e.preventDefault();step(-1);}
  else if(e.key==="ArrowRight"&&items.length>1){e.preventDefault();step(1);}
});
})();`;

function inlineArchivedImages(html, images, origin) {
  return html.replace(ARCHIVED_IMG, (tag, src) => {
    const path = src.replace(/&amp;/g, "&"), data = images.get(path);
    if (data) return tag.replace(`src="${src}"`, `src="${data}"`).replace(/\sloading="lazy"/, "");
    const alt = /\balt="([^"]*)"/.exec(tag)?.[1] || "图片";
    // Never drop an image silently: say what is missing and where it was.
    return `<span class="missing-image">[图片无法导出：${alt}；原地址 ${escapeXml(origin + path)}]</span>`;
  });
}

// Exports are static: collapsed code folds open (print would hide them) and archived images are inlined or absolute.
function exportBody(markdown, images, base, archiveBase, relativeArchives = false, report = false, reading) {
  const html = renderMarkdown(markdown || "", { archiveBase, report, readingMarks:reading?.marks, staticReferences:true }).html.replace(/<details class="code-fold">/g, '<details class="code-fold" open>');
  if (images) return inlineArchivedImages(html, images, base);
  return relativeArchives ? html : absoluteBlobSrc(html, base);
}

/**
 * title: a short heading; request: the task's original request (Markdown), shown as a quoted block under it;
 * images: from fetchArchivedImages, to embed archived images; without it they stay absolute links to this server
 * (or relative /api/... paths when relativeArchives is true for server-hosted HTML previews).
 */
export function buildResultHtmlDocument({ title, request, markdown, origin, images, archiveBase, relativeArchives, reading, appendix, referenceNotice } = {}) {
  const base = origin || (typeof location !== "undefined" ? location.origin : "");
  const heading = escapeXml(title || "任务结果");
  const asked = String(request || "").trim()
    ? `<section class="request markdown-body"><div class="request-label">原始要求</div>${exportBody(request, images, base, archiveBase, Boolean(relativeArchives))}</section>`
    : "";
  const quoteFromReport=visibleShortQuoteReader(markdown);
  // This is the Markdown result/report document builder, not arbitrary
  // uploaded HTML. A legacy/non-versioned result has no implied evidence.
  const notice=referenceNotice||(String(markdown||"").trim()?"本预览未留存可显示的结论级依据，报告所列来源未核实。":"");
  const refs = reading?.sources?.length ? '<section aria-label="参考依据"><h2>参考依据</h2>'+(referenceNotice?'<p>'+escapeXml(referenceNotice)+'</p>':'')+'<p>“报告原句”是报告中的原句，不是来源引文。“本版原文短引”仅节录本版正文已显示的对应内容，不新增原始记录。编号标明对应记录；据此作出的推断未经独立验证。导出文件不含受限原始记录。</p><ol>'+reading.sources.map(s=>{const quote=quoteFromReport(s.quote);return '<li id="vega-ref-'+Number(s.n)+'" value="'+Number(s.n)+'">'+(s.text?'<b>'+(s.surface==='table_row'?'表格整行（含表头）：':'报告原句：')+'</b>'+escapeXml(s.text)+'<br>':'')+'出处类型：'+escapeXml(s.kind)+'。<br>'+(quote?'<b>本版原文短引：</b><blockquote>'+escapeXml(quote)+'</blockquote>':'本版未显示可核对的短引（未独立核实）。<br>')+'<b>核验限制：</b>'+escapeXml(s.limit)+'</li>'}).join("")+'</ol></section>' : notice?'<section aria-label="参考依据"><p>'+escapeXml(notice)+'</p></section>':'';
  const gapList=[];
  let gapUnits,richGapUnits;
  for(const g of (Array.isArray(reading?.unverified)?reading.unverified:[]).slice(0,64)){
    if(!validReportCitationGap(g))continue;
    const text=String(markdown||""),at=text.indexOf(g.text);
    const visible=isRichReportStatementSurface(g.surface)?findRichReportStatement(richGapUnits??=richReportStatementUnits(text),g.text,g.raw,g.surface):
      at>=0&&text.indexOf(g.text,at+1)<0&&exactReportStatementUnit(gapUnits??=plainReportStatementUnits(text),at,g.text)?.surface===g.surface;
    if(visible)gapList.push(g);
  }
  const unresolved=gapList.length?'<details class="report-source-gaps" aria-label="未找到可追溯依据"><summary>未找到可追溯依据 · '+gapList.length+' 条</summary><p>仅列报告已明确提交但本版未找到依据的结论，不代表结论错误，也不计入需求覆盖率。</p><ol>'+gapList.map(g=>'<li>'+escapeXml(g.text)+'<br><small>'+escapeXml(reportCitationGapLabels[g.reason])+'</small></li>').join("")+'</ol></details>':"";
  const supplement=appendix?'<section class="delivery-appendix" aria-label="交付补充说明">'+exportBody(appendix,images,base,archiveBase,Boolean(relativeArchives),true)+'</section>':"";
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><style>${PRINT_CSS}</style></head>` +
    `<body><h1 class="doc-title">${heading}</h1>${asked}<main class="markdown-body">${exportBody(markdown, images, base, archiveBase, Boolean(relativeArchives), true, reading)}${supplement}${refs}${unresolved}</main><script>${LIGHTBOX_SCRIPT}</script></body></html>`;
}

export function submitHtmlPreviewForm(fields, { action = "/api/previews/html", target = "_blank", ownerDocument = document } = {}) {
  const form = ownerDocument.createElement("form");
  form.method = "POST";
  form.action = action;
  form.target = target;
  form.setAttribute("rel", "noopener");
  form.acceptCharset = "UTF-8";
  form.style.display = "none";
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    const input = ownerDocument.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  }
  ownerDocument.body.appendChild(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

function previewPlaceholderHtml(heading, message, { isError = false } = {}) {
  const color = isError ? "#b42318" : "#5a6275";
  const hint = isError
    ? `<p style="margin-top:12px;font-size:13px;color:#667085">请返回原页面刷新后重试。</p>`
    : "";
  return (
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title>` +
    `<style>body{font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:${color};margin:48px auto;padding:0 20px;max-width:520px;text-align:center}</style>` +
    `</head><body><p>${escapeXml(message)}</p>${hint}</body></html>`
  );
}

function resolvePreviewUrl(url) {
  if (typeof location !== "undefined" && /^https?:$/i.test(location.protocol) && location.href) {
    try { return new URL(url, location.href).href; } catch {}
  }
  return url;
}

/**
 * Publish the rendered HTML preview to a shareable server URL (/preview/html/hp-...) and open it in a new tab.
 * In real browser sessions, submits a synchronous same-origin HTML form directly to target="_blank" so the new
 * foreground tab itself executes POST /api/previews/html -> 303 /preview/html/hp-..., avoiding mobile browsers
 * freezing the backgrounded opener tab on a static "正在生成 HTML 预览…" placeholder.
 * When custom open/fetcher hooks are supplied (or no DOM is present), uses the fetch + popup navigation path.
 *
 * @param {object} [params]
 * @param {string} [params.title]
 * @param {string} [params.request]
 * @param {string} [params.markdown]
 * @param {string} [params.archiveBase]
 * @param {string} [params.origin]
 * @param {string} [params.employeeId]
 * @param {string} [params.taskId]
 * @param {string} [params.groupId]
 * @param {string} [params.csrf]
 * @param {object} [hooks]
 * @param {(...args: any[]) => any} [hooks.open]
 * @param {(url: string, init?: any) => Promise<any>} [hooks.fetcher]
 * @param {(fields: Record<string, string>, opts: { action: string; target: string }) => void} [hooks.submitForm]
 * @param {number} [hooks.timeoutMs]
 */
export async function previewHtml(
  { title, request, markdown, archiveBase, origin, employeeId, taskId, groupId, csrf, reading, appendix, referenceNotice } = {},
  { open, fetcher, submitForm, timeoutMs = PREVIEW_FETCH_TIMEOUT_MS } = {},
) {
  if (!canPreviewHtml(markdown)) throw Error("当前产物不支持 HTML 预览");
  const doc = buildResultHtmlDocument({ title, request, markdown, origin, archiveBase, reading, appendix, referenceNotice, relativeArchives: true });
  const token = csrf ?? getPreviewCsrf();
  const fields = {
    title: title || "任务结果",
    html: doc,
    ...(employeeId ? { employeeId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(groupId ? { groupId } : {}),
  };

  const useNativeForm =
    typeof submitForm === "function" ||
    (!open && !fetcher && typeof document !== "undefined" && Boolean(document.body));
  if (useNativeForm) {
    const submit = typeof submitForm === "function" ? submitForm : submitHtmlPreviewForm;
    submit({ ...(token ? { _csrf: token } : {}), ...fields }, { action: "/api/previews/html", target: "_blank" });
    return "/api/previews/html";
  }

  const openWin = open || ((...args) => window.open(...args));
  const doFetch = fetcher || fetch;
  const win = openWin("", "_blank");
  if (!win) throw Error("浏览器拦截了预览窗口，请允许弹出窗口后重试");
  const heading = escapeXml(title || "任务结果");
  const writeToWin = (html) => {
    try {
      win.document.open();
      win.document.write(html);
      win.document.close();
    } catch {}
  };
  writeToWin(previewPlaceholderHtml(heading, "正在生成 HTML 预览…"));
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller && timeoutMs > 0
    ? setTimeout(() => controller.abort(Error("生成 HTML 预览超时，请重试")), timeoutMs)
    : null;
  try {
    const response = await doFetch("/api/previews/html", {
      method: "POST",
      credentials: "same-origin",
      ...(controller ? { signal: controller.signal } : {}),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "X-CSRF-Token": token } : {}),
      },
      body: JSON.stringify(fields),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.url) {
      throw Error(data?.statusMessage || data?.message || `生成 HTML 预览失败（${response.status}）`);
    }
    const url = String(data.url);
    const targetUrl = resolvePreviewUrl(url);
    if (win.closed) return url;
    if (win.location?.replace) win.location.replace(targetUrl);
    else if (win.location) win.location.href = targetUrl;
    try { win.opener = null; } catch {}
    try { win.focus(); } catch {}
    return url;
  } catch (error) {
    const message = error?.name === "AbortError" ? "生成 HTML 预览超时，请重试" : (error?.message || String(error));
    if (!win.closed) {
      writeToWin(previewPlaceholderHtml(heading, message, { isError: true }));
      try { win.close(); } catch {}
    }
    throw error?.name === "AbortError" ? Error(message) : error;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
