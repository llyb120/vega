import test from 'node:test';
import {buildResultHtmlDocument} from '../web/src/html-preview.js';
import assert from 'node:assert/strict';
import {reportReadingModel,readingView,exactSourceExcerpt,staticReading} from '../web/src/report-reading.js';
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
