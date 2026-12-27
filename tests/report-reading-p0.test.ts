import {test} from "node:test";
import assert from "node:assert/strict";
import {renderInline,renderMarkdown} from "../web/src/markdown.js";
import {reportReadingModel,readingView,staticReading} from "../web/src/report-reading.js";
import {buildResultHtmlDocument} from "../web/src/html-preview.js";
import {frozenVersionDocument} from "../web/src/version-export.js";
import {detail,body,lines} from "./report-reading-fixture.js";

const publicUrl="https://www.sqlite.org/lang_transaction.html";
const source="原始出处：`"+publicUrl+"`";
test("a complete safe HTTPS URL in report inline code is a labelled, unverified authored source; ordinary Markdown remains code",()=>{
 const report=renderInline(source,{report:true});
 assert.match(report,/href="https:\/\/www\.sqlite\.org\/lang_transaction\.html"/);
 assert.match(report,/报告所列来源/);assert.match(report,/未核实|未验证/);
 assert.match(report,/rel="noopener noreferrer"/);
 assert.match(renderInline(source),/<code>https:\/\/www\.sqlite\.org\/lang_transaction\.html<\/code>/);
 assert(!renderInline(source).includes("<a "));
 const html=buildResultHtmlDocument({markdown:source});
 assert.match(html,/href="https:\/\/www\.sqlite\.org\/lang_transaction\.html"/);assert.match(html,/报告所列来源/);
 assert.match(html,/本预览未留存可显示的结论级依据，报告所列来源未核实/);
 assert.match(renderMarkdown("```text\n"+publicUrl+"\n```",{report:true}).html,/<code[^>]*>[^<]*https:\/\/www\.sqlite\.org/);
});
test("unsafe, private, incomplete, credential-bearing, or ordinary inline code never becomes a new report link",()=>{
 for(const code of [
  "http://www.sqlite.org/lang_transaction.html","https://127.0.0.1/private","https://127.1/private","https://10.3.4.5/private","https://[::1]/private","https://intranet/private","https://service.local/private","https://db.internal/private","https://localhost/private",
  "https://user:secret@www.sqlite.org/path","https://www.sqlite.org/path?token=synthetic-token","https://www.sqlite.org/path#synthetic-secret","https://www.sqlite.org/auth/token/synthetic","https://www.sqlite.org:8443/private",
  "https://www.sqlite.org/path and code","curl https://www.sqlite.org/path","/api/blobs/private-file","/workspace/test/secret.txt","#record-123","SELECT x FROM t","https://www.sqlite.org/a\\b",
  "https://docs.example.org/preview/pv-"+"a".repeat(32)+"/data","https://docs.example.org/preview/html/hp-"+"b".repeat(32),
  "https://docs.example.org/reset-password/syntheticResetToken","https://docs.example.org/secrets/syntheticPrivateSecret","https://docs.example.org/credentials/syntheticCredential",
  "https://internal.example.com/report","https://files.private.example.org/report","https://docs.example.org/share/syntheticPrivateShare",
 ]) { const html=renderInline("`"+code+"`",{report:true});assert(!html.includes("<a "),code+" => "+html); }
 const nested=renderInline("[`"+publicUrl+"`](https://example.org/outer)",{report:true});
 assert.equal((nested.match(/<a /g)||[]).length,1,"authored outer link must not nest source links");
 assert.match(renderInline("[官方文档]("+publicUrl+")",{report:true}),/href="https:\/\/www\.sqlite\.org/);
 assert.match(renderInline("`https://docs.example.org/api/reference`",{report:true}),/href="https:\/\/docs\.example\.org\/api\/reference"/);
 assert(!renderInline("`https://gateway.home.arpa/admin`",{report:true}).includes("<a "));
});
const quote="The fixture's original public statement gives the price as eight units.";
const bodyWithQuote=body+"\n\n原文短引："+quote;
const withQuote={...detail,text:bodyWithQuote,hostRequirementSources:detail.hostRequirementSources.map(s=>s.factId==="fact0"?{...s,evidenceText:quote}:s)};
function sourceFor(d:any,q=lines[0]){
 const model=reportReadingModel(d,d.id);assert(model);
 const v=readingView(model,d.text);assert(v);return {model,v,source:v.sources.find(s=>s.text===q)};
}
test("exact current version visible short quote survives reading and static HTML, distinguished from claim, source kind, and limitation",()=>{
 const {model,source}=sourceFor(withQuote);assert(source);
 assert.equal(source.quote,quote);assert.equal(source.text,lines[0]);assert(source.limit.includes("不代表"));
 const frozen=staticReading(model,bodyWithQuote);assert(frozen);assert.equal(frozen.sources.find(s=>s.text===lines[0])?.quote,quote);
 const html=buildResultHtmlDocument({markdown:bodyWithQuote,reading:frozen});
 const bib=html.slice(html.indexOf('<section aria-label="参考依据">'));
 assert.match(bib,/报告原句/);assert.match(bib,/出处类型/);assert.match(bib,/短引/);assert.match(bib,/The fixture's original public statement gives the price as eight units\./);
 assert.match(bib,/不代表/);assert(!bib.includes("/proof?")&&!bib.includes("pr-"+"1".repeat(64)));
});
test("unavailable, secret-like, another-version or not-visible quotations never get backfilled into static references",()=>{
 const secret="api_key=syntheticSecretNotForDuplication123";
 for(const q of ["PRIVATE_PROOF_ONLY_NOT_IN_REPORT",secret,"https://example.org/path?token=secret","https://docs.example.org/preview/pv-"+"a".repeat(32)+"/data","https://docs.example.org/reset-password/syntheticResetToken","https://internal.example.com/report"]){
  const d={...detail,text:q.startsWith("PRIVATE")?body:body+"\n\n"+q,
   hostRequirementSources:detail.hostRequirementSources.map(s=>s.factId==="fact0"?{...s,evidenceText:q}:s)};
  const {model,source}=sourceFor(d);assert(source);assert.equal(source.quote,undefined);
  const stat=staticReading(model,d.text);assert(stat);
  const html=buildResultHtmlDocument({markdown:d.text,reading:stat}),bib=html.slice(html.indexOf('<section aria-label="参考依据">'));
  assert(!bib.includes(q));assert.match(bib,/未核实|未经独立|不能证明|不代表/);
 }
 const hidden=publicUrl;
 const d={...detail,text:body+"\n\n[官方页面]("+hidden+")",hostRequirementSources:detail.hostRequirementSources.map(s=>s.factId==="fact0"?{...s,evidenceText:hidden}:s)};
 const {source}=sourceFor(d);assert.equal(source?.quote,undefined,"hidden href is not a visible short quote");
 const shared={...withQuote,hostRequirementSources:[],hostRequirementClaims:[]};
 const noShare=frozenVersionDocument(shared,detail);assert(!noShare.reading?.sources?.some(s=>s.quote===quote));assert.match(noShare.referenceNotice||"",/未留存/);
 const old=frozenVersionDocument({...detail,hostAcceptance:undefined},{id:"older",number:1});assert.equal(old.reading,undefined);assert.match(old.referenceNotice||"",/未核实/);
 assert.equal(reportReadingModel(withQuote,"newer"),undefined);
});
