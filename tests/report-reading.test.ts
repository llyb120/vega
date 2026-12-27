import test from 'node:test';
import {buildResultHtmlDocument} from '../web/src/html-preview.js';
import assert from 'node:assert/strict';
import {reportReadingModel,publishedSummaryItem,readingView,exactSourceExcerpt,staticReading} from '../web/src/report-reading.js';
import {renderMarkdown} from '../web/src/markdown.js';
import {body,detail,version,lines,sampleProof} from './report-reading-fixture.js';
const view=(v:any)=>readingView(reportReadingModel(v,v.id),v.text);
test('bibliography binds whole unique statements/cells and a recorded two-premise inference, not tool order',()=>{
 const v=view(detail);assert.ok(v);assert.equal(v.items.length,5);const path=v.items.find((i:any)=>i.text===lines[2]);assert.deepEqual(path.bases.map((p:any)=>p.text),lines.slice(0,2));assert.equal(path.note,undefined);
 const html=renderMarkdown(body,{report:true,readingMarks:v.marks}).html;
 assert.match(html,/<td>基础版月付 8 元。<button[^>]+>/);assert.match(html,/省 16 元。<button[^>]+>[^<]*(?:推断|依据)/);assert.ok(!html.includes('browser_eval'));
 const negative=v.items.find((i:any)=>i.text===lines[4]);assert.equal(negative.note.kind,'条件不符');
 assert.ok(v.items.find((i:any)=>i.text===lines[3]).gap);assert.ok(!renderMarkdown(body,{report:true}).html.includes('data-report-note'));
 assert.equal(exactSourceExcerpt(sampleProof,negative.note),lines[4]);assert.equal(exactSourceExcerpt({result:'raw'},negative.note),'');
});
test('stale/duplicate/hidden/linked/cross-version/grant-missing evidence never gains a link',()=>{
 assert.equal(reportReadingModel(detail,'new'),undefined);assert.equal(reportReadingModel({...detail,hostAcceptance:{...version.hostAcceptance,digest:undefined}},detail.id),undefined);
 for(const suffix of ['\n\n'+lines[0],'\n\n`'+lines[0]+'`','\n\n['+lines[0]+'](https://example.org)']){
 const v=view({...detail,text:body+suffix});assert.ok(v);assert.ok(!v.items.some((x:any)=>x.text===lines[0]&&x.note));assert.ok(!v.items.some((x:any)=>x.text===lines[2]&&x.bases.length));}
 const v=view({...detail,hostRequirementSources:[]});assert.ok(!v?.items.some((i:any)=>i.note||i.bases.length));assert.equal(readingView(reportReadingModel(detail,detail.id),'一个字不同'),undefined);
});
test('same raw ref: exact separate assertion/report excerpt, never the first quote of the receipt',()=>{
 const a={factId:'f1',claimId:'a1'},b={factId:'f1',claimId:'a2'};const p={result:'secret',assertionExcerpts:[{...a,text:'甲'},{...b,text:'乙'}],reportCitationExcerpts:[{claimId:'r1',text:'丙'}]};
 assert.equal(exactSourceExcerpt(p,b),'乙');assert.equal(exactSourceExcerpt(p,{...b,factId:'f2'}),'');assert.equal(exactSourceExcerpt(p,{claimId:'r1',reportCitation:true}),'丙');
 assert.equal(exactSourceExcerpt({...p,assertionExcerpts:[...p.assertionExcerpts,{...b,text:'other'}]},b),'');assert.equal(exactSourceExcerpt({...p,result:undefined},b),'');
});

test('open-scope sidecar grants do not grant requirement verification or raw access to another version',()=>{
 const r='pr-'+'1'.repeat(64),sid='r-'+'1'.repeat(64);
 const d={id:'two',text:lines[0],hostAcceptance:{...version.hostAcceptance,scope:'unknown',requiredCount:0,coverage:{denominator:null},facts:[{id:'e',label:'private-tool',state:'observed',proofRef:r}]},hostReportCitations:[{claimId:sid,proofRef:r,text:lines[0],surface:'line',citationState:'tool_output'}]};
 const good=view(d);assert.ok(good);assert.equal(good.items.length,1);assert.equal(good.items[0].note.kind,'采集返回');assert.deepEqual(good.items[0].bases,[]);
 assert.equal(view({...d,hostReportCitations:[{...d.hostReportCitations[0],proofRef:'pr-'+'2'.repeat(64)}]}),undefined);
 assert.equal(view({...d,hostReportCitations:[...d.hostReportCitations,...d.hostReportCitations]}),undefined);
});
test('complete frozen report in composed static preview has working reference anchors, no proof identifiers or API links',()=>{
 const model=reportReadingModel(detail,detail.id), text='版本说明\n\n'+body+'\n\n本版结束。',projection=staticReading(model,text);
 assert.ok(projection?.sources?.length);const doc=buildResultHtmlDocument({markdown:text,reading:projection});
 assert.match(doc,/href="#vega-ref-1"/);assert.match(doc,/id="vega-ref-2"/);assert.match(doc,/报告中的原句，不是来源引文/);assert.match(doc,/报告原句：<\/b>/);assert.match(doc,/推断未经独立验证/);assert.match(doc,/指定条件不符，不代表整份报告被否定/);
 assert.ok(!doc.includes('RAW_TRANSPORT')&&!doc.includes('data-report-note')&&!doc.includes('/proof?')&&!doc.includes('pr-'+'1'.repeat(64)));
 assert.equal(staticReading(model,body+'\n\n'+body),undefined);assert.equal(staticReading(model,'改变过结论。'),undefined);
});
test('stale observation cannot serve as a current premise, invalidated direct evidence cannot be presented as support',()=>{
 const aged={...detail,hostRequirementSources:detail.hostRequirementSources.map((r:any)=>r.factId==='fact1'?{...r,freshness:'current_state_unconfirmed'}:r)};
 const v=view(aged);assert.ok(v);assert.ok(v.items.find((i:any)=>i.text===lines[1]).note.limit.includes('当时'));
 assert.ok(!v.items.find((i:any)=>i.text===lines[2]).bases.length);
});

test('one underlying receipt, distinct locators and grades have separate numbers, premise links, and offline limits',()=>{
 const d={...detail,hostAcceptance:{...version.hostAcceptance,facts:version.hostAcceptance.facts.map((f:any)=>f.id==='fact1'?{...f,proofRef:version.hostAcceptance.facts[0].proofRef}:f)},
   hostRequirementSources:detail.hostRequirementSources.map((s:any)=>s.factId==='fact1'?{...s,citationState:'tool_output'}:s),
   hostRequirementClaims:detail.hostRequirementClaims.map((s:any)=>s.factId==='fact1'?{...s,citationState:'tool_output'}:s)};
 const frozen=reportReadingModel(d,d.id);const v=readingView(frozen,d.text);assert.ok(v);const map=(x:any)=>v.items.find((i:any)=>i.text===x);
 const m=map(lines[0]).note,y=map(lines[1]).note;
 assert.equal(m.ref,y.ref);assert.notEqual(m.n,y.n);assert.equal(m.kind,'原始记录');assert.equal(y.kind,'采集返回');
 assert.deepEqual(map(lines[2]).bases.map((p:any)=>p.note.n),[m.n,y.n]);
 assert.equal(exactSourceExcerpt(sampleProof,y),lines[1]);
 const staticView=staticReading(frozen,d.text);assert.ok(staticView);
 assert.ok(staticView.sources.find((s:any)=>s.n===y.n&&s.kind==='采集返回'&&s.text===lines[1]&&s.limit.includes('未经独立核实')));
 const html=buildResultHtmlDocument({markdown:d.text,reading:staticView});
 assert.match(html,new RegExp('id="vega-ref-'+y.n+'"[^>]*><b>报告原句：</b>'+lines[1]+'<br>出处类型：采集返回'));
});

import {plainReportStatementUnits} from '../web/src/markdown.js';
import {captureFrozenAppendix,captureFreshFrozenAppendix,frozenVersionDocument,readFrozenVersion,matchesAcceptedPublication} from '../web/src/version-export.js';
import {sqliteText,sqliteDetail,sqliteVersion,sqliteClaims} from './chat-export-reading-fixture.js';
test('frozen legacy top-level numbered conclusions and labeled nested source notes get their own precise marks',()=>{
 const v=view(sqliteDetail);assert.ok(v);assert.equal(v.items.length,3);
 const [a,b,c]=sqliteClaims;
 assert.equal(v.items[0].surface,'legacy_list_item');assert.equal(v.items[0].note.kind,'原始记录');
 assert.equal(v.items[1].note.kind,'采集返回');assert.ok(v.items[2].gap);
 assert.ok(!plainReportStatementUnits(sqliteText).has(sqliteText.indexOf(a)),'server default indexing expanded');
 const html=renderMarkdown(sqliteText,{report:true,readingMarks:v.marks}).html;
 assert.match(html,/SQLITE_BUSY）。<button[^>]+>\[1\]<\/button><ul>/);
 assert.match(html,/保存点。<button[^>]+>\[2\]<\/button><ul>/);
 assert.ok(!/原文短引[^<]+<button/.test(html));
 const exported=buildResultHtmlDocument(frozenVersionDocument(sqliteDetail,sqliteVersion));
 assert.match(exported,/SQLITE_BUSY）。<sup><a href="#vega-ref-1">\[1\]/);
 assert.match(exported,/id="vega-ref-2"[^>]*><b>报告原句：<\/b>[^<]*<br>出处类型：采集返回/);
 assert.ok(!exported.includes('/proof?')&&!exported.includes(sqliteVersion.hostAcceptance.facts[0].proofRef!));
});
test('only complete visible unique legacy items; refuse mixed, partial, repeated, nested, continuation or ambiguous claims',()=>{
 const a=sqliteClaims[0];
 for(const text of [
  '1. `'+a+'`',
  '1. **'+a+'**',
  '1. '+a+' [不同来源](https://example.org)',
  '1. 不支持：'+a,
  '- [x] '+a,
  '1. 父项\n  - '+a,
  '1. '+a+'\n   然而，以上不成立。',
  '1. '+a+'\n  - 反例：以上不成立。',
  '1. '+a+'\n  - 原文短引：“某句”\n      换行延续',
  '1. '+a+'\n\n  延续内容',
  '1. '+a+'\n\n'+a,
  '```md\n1. '+a+'\n```',
  '<!--\n1. '+a+'\n-->',
  '> 1. '+a
 ]) {
  const report={...sqliteDetail,text};
  assert.ok(!view(report)?.items.some((i:any)=>i.note),text);
 }
 for(const text of ['- '+a,'1) '+a+'\r\n\r\n## 下节']){
  assert.ok(view({...sqliteDetail,text})?.items.find((x:any)=>x.text===a&&x.note));
 }
 assert.equal(view({...sqliteDetail,hostRequirementClaims:[],hostRequirementSources:[],text:'1. '+a+'\n  - 来源：https://example.org'}),undefined);
 const sidecar={...sqliteDetail,hostRequirementClaims:[],hostRequirementAssertions:{items:[{factId:'fact0',claimId:'a-'+'4'.repeat(64),text:a,surface:'line',citationState:'native_observation',proofRef:sqliteVersion.hostAcceptance.facts[0].proofRef}],omitted:0}};
 assert.equal(view(sidecar),undefined,'structured surface was reinterpreted');
});
test('static model uses immutable snapshot, preserves separately visible validation/limits without re-indexing, and refuses mismatched identity',async()=>{
 const task={id:'sqlite-task',status:'done',summary:'概述',deliverable:'报告正文本来如此。',completion:'单独留存的检查结果。',result:'报告正文本来如此。\n\n---\n\n**验证证据**\n\n单独留存的检查结果。',deliveryQuality:'partial',deliveryCaveats:['当前环境不能复测。'],hostAcceptance:sqliteVersion.hostAcceptance,deliveryVersions:[sqliteVersion]};
 assert.equal(matchesAcceptedPublication(task,sqliteVersion),true);
 assert.equal(matchesAcceptedPublication({...task,deliveryVersions:[{...sqliteVersion,id:'wrong'}]},sqliteVersion),false);
 assert.equal(matchesAcceptedPublication({...task,deliveryVersions:[sqliteVersion,{...sqliteVersion,id:'other'}]},sqliteVersion),false);
 const appendix=captureFrozenAppendix(task,sqliteVersion);
 assert.ok(appendix);assert.equal(appendix.validation,task.completion);
 const doc=frozenVersionDocument(sqliteDetail,sqliteVersion,appendix);
 assert.equal(doc.markdown,sqliteText);assert.ok(doc.appendix.includes(task.completion));assert.ok(doc.reading?.sources.length);
 const html=buildResultHtmlDocument(doc);assert.match(html,/aria-label="交付补充说明"/);assert.match(html,/schema.txt/);assert.match(html,/单独留存的检查结果/);
 assert.equal(captureFrozenAppendix({...task,hostAcceptance:{digest:'changed'}},sqliteVersion),undefined);
 const unlinked=frozenVersionDocument({...sqliteDetail,hostRequirementClaims:[],hostRequirementSources:[]},sqliteVersion);
 assert.equal(unlinked.reading,undefined);assert.ok(unlinked.referenceNotice?.includes('未留存'));
 const stale={...sqliteVersion,hostAcceptance:{digest:'wrong'}};
 await assert.rejects(readFrozenVersion(async()=>sqliteDetail,'/fixture',stale,new AbortController().signal),/已变化/);
 await assert.rejects(readFrozenVersion(async()=>({...sqliteDetail,id:'wrong'}),'/fixture',sqliteVersion,new AbortController().signal),/已变化/);
});

test('fresh compact-task appendix is exact current accepted scope and explicit completion, never a live-body reconstruction',()=>{
 const scope={employeeId:'bot',taskId:'t',groupId:'group-a'};
 const t={id:'t',employeeId:'bot',group:{groupId:'group-a'},status:'done',hostAcceptance:sqliteVersion.hostAcceptance,deliveryVersions:[sqliteVersion],
   completion:'独立保存的复查。',result:'本版内容\n\n---\n\n**验证证据**\n\n另一个报告的内容',caveats:['未做真实复测。']};
 const appendix=captureFreshFrozenAppendix(t,sqliteVersion,scope);
 assert.deepEqual(appendix,{validation:'独立保存的复查。',partial:true,caveats:['未做真实复测。']});
 assert.equal(captureFreshFrozenAppendix({...t,completion:undefined},sqliteVersion,scope)?.validation,'');
 assert.equal(captureFreshFrozenAppendix({...t,id:'wrong'},sqliteVersion,scope),undefined);
 assert.equal(captureFreshFrozenAppendix({...t,employeeId:'other'},sqliteVersion,scope),undefined);
 assert.equal(captureFreshFrozenAppendix({...t,group:{groupId:'other'}},sqliteVersion,scope),undefined);
 assert.equal(captureFreshFrozenAppendix({...t,hostAcceptance:{digest:'changed'}},sqliteVersion,scope),undefined);
 assert.equal(captureFreshFrozenAppendix({...t,reportOmitted:true},sqliteVersion,scope),undefined);
 assert.equal(captureFreshFrozenAppendix({...t,deliveryVersions:[sqliteVersion,{...sqliteVersion,id:'second'}]},sqliteVersion,scope),undefined);
 assert.deepEqual(captureFreshFrozenAppendix({...t,employeeId:undefined,group:undefined},sqliteVersion,scope),appendix); // valid authorized shared projection
});

test('matter summary only resolves the whole exact statement from the selected immutable publication',()=>{
 const frozen=reportReadingModel(detail,detail.id);
 assert.equal(publishedSummaryItem(frozen,lines[0])?.note.kind,'原始记录');
 assert.deepEqual(publishedSummaryItem(frozen,lines[2])?.bases.map((b:any)=>b.text),lines.slice(0,2));
 assert.ok(publishedSummaryItem(frozen,lines[3])?.gap);
 for(const t of [lines[0].slice(1),lines[0]+' '+lines[1],lines[0]+'…',''])assert.equal(publishedSummaryItem(frozen,t),undefined);
 assert.equal(publishedSummaryItem(reportReadingModel(detail,'other-version'),lines[0]),undefined);
 assert.equal(publishedSummaryItem(reportReadingModel({...detail,hostAcceptance:undefined},detail.id),lines[0]),undefined);
});

import {richReportStatementUnits,findRichReportStatement} from '../web/src/markdown.js';
test('V2 accepts only actual complete visible units and complete uniquely keyed table rows',()=>{
 const raw='条件为 **已关闭**，`a[0]` 不适用；2026~2027 年价格不含税。';
 const visible='条件为 已关闭，a[0] 不适用；2026~2027 年价格不含税。';
 const good=(body:string,claim=visible)=>findRichReportStatement(richReportStatementUnits(body),claim);
 assert.equal(good(raw)?.raw,raw);
 assert.equal(good('1. '+raw)?.surface,'rich_list_item');
 assert.equal(good('封面\r\n\r\n1. '+raw)?.start,'封面\r\n\r\n1. '.length);
 for(const [label,body] of [
  ['partial','**不适用** '+raw],
  ['duplicate',raw+'\n\n'+visible],
  ['wrapped',raw+'\n但以上不成立。'],
  ['child','- '+raw+'\n  - 实际不成立。'],
  ['fence','```md\n'+raw+'\n```'],
  ['tilde','~~~\n'+raw+'\n~~~'],
  ['comment','<!--\n'+raw+'\n-->'],
  ['strikethrough','~~'+raw+'~~'],
  ['link','[正文](https://example.test) '+raw],
  ['extra modifier','**除此以外不适用：**'+raw],
 ])assert.equal(good(body),undefined,label);
 assert.equal(good('`'+visible+'`'),undefined,'standalone code is not a report assertion');
 const header='| 方案 | 2026 金额（元） | 限制 |\n|---|---|---|',row='| A | **8** | 尚未确认、不含税 |';
 const table=(rows:string,claim=row)=>good(header+'\n'+rows,claim);
 assert.equal(table(row)?.text,'方案：A；2026 金额（元）：8；限制：尚未确认、不含税');
 assert.equal(table(row,'8'),undefined);
 assert.equal(table(row,'A | **8**'),undefined);
 assert.equal(table(row+'\n| A | 9 | 套餐二 |'),undefined,'duplicate key');
 assert.equal(table(row+'\n| [A](https://example.test) | 9 | 套餐二 |'),undefined,'visible link-label duplicate key');
 assert.equal(table(row+'\n| `A` | 9 | 套餐二 |'),undefined,'visible code-only duplicate key');
 assert.equal(table(row+'\n| [B](https://example.test) | 9 | 套餐二 |'),undefined,'unconfirmable key in sibling');
 assert.ok(table(row+'\n| B | [9](https://example.test) | 套餐二 |'),'ineligible non-key cell cannot invalidate a distinct known row');

 assert.equal(table(row+' | 隐藏字段 |'),undefined,'extra dropped column');
 assert.equal(table('| A | **8** |'),undefined,'missing cell');
 assert.equal(good('| 方案 | 金额 | 金额 |\n|---|---|---|\n'+row,row),undefined,'duplicate header');
 assert.equal(good('| 方案 | 金额 | 序列 |\n|---|---|---|\n| A | 8;9 | 10;11 |','| A | 8;9 | 10;11 |'),undefined,'expanded series');
 const r=table(row)!;
 const after='![截图](</api/files/employees/demo/fixture/abc.webp>)\r\n\r\n'+header+'\n'+row;
 const fixed=good(after,row)!;assert.equal(fixed.raw,r.raw);assert.equal(fixed.text,r.text);assert(fixed.start>r.start);
});
test('V2 frozen reader refuses changed whole-unit meaning, header, duplicate text, truncated excerpt and absent raw identity',()=>{
 const proofRef='pr-'+'7'.repeat(64),claimId='r-'+'7'.repeat(64),raw='| A | **8** | 不含税，2026 年 |',claim='方案：A；金额（元）：8；限制：不含税，2026 年';
 const original='| 方案 | 金额（元） | 限制 |\n|---|---|---|\n'+raw;
 const d={...detail,id:'rich-id',text:original,hostAcceptance:{...detail.hostAcceptance,scope:'unknown',requiredCount:0,coverage:{denominator:null},facts:[{id:'r',label:'record',state:'observed',proofRef}]},hostReportCitations:[{claimId,text:claim,raw,surface:'table_row',proofRef,citationState:'tool_output'}],hostReportCitationLocationMisses:1};
 const model=reportReadingModel(d,d.id);assert(model);assert.equal(readingView(model,original)?.items.length,1);
 assert.equal(readingView(model,raw),undefined,'header context must remain part of selected text');
 assert.equal(reportReadingModel({...d,text:original.replace('金额（元）','金额（美元）')},d.id),undefined);
 assert.equal(reportReadingModel({...d,text:original+'\n'+raw},d.id),undefined);
 assert.equal(reportReadingModel({...d,hostReportCitations:[{...d.hostReportCitations[0],raw:undefined}]},d.id),undefined);
 assert.equal(reportReadingModel({...d,text:original.replace('不含税','含税')},d.id),undefined);
 const stat=staticReading(model,original);assert.equal(stat?.sources[0].surface,'table_row');
 const html=buildResultHtmlDocument(frozenVersionDocument(d,{...d,id:d.id}));assert.match(html,/表格整行（含表头）/);assert.match(html,/另有 1 条已提交引用/);
 assert(!html.includes(proofRef));assert(!html.includes('/proof?'));
});
