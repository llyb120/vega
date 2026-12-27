import {detail,version} from "./report-reading-fixture.js";
export const sqliteClaims=[
  "BEGIN IMMEDIATE 会立即开始写事务（若已有写事务，可能返回 SQLITE_BUSY）。",
  "ROLLBACK TO 不会取消整个事务，而是回退到对应保存点。",
  "WAL 的跨主机共享条件尚未确认。"
];
const [a,b,c]=sqliteClaims;
const lines=[
 "SQLite 事务对比。","","## 事务与并发","",
 "1. "+a,'   - 原文短引：“Immediate write transaction.”','   - 来源：[sqlite.org](https://www.sqlite.org/lang_transaction.html)',
 "2. "+b,'   - 原文短引：“Does not cancel the transaction.”','   - 来源：https://www.sqlite.org/lang_savepoint.html',
 "", "## 仍有限制","",c,"", "附件","schema.txt · 26 B · synthetic"
];
export const sqliteText=lines.join("\n");
export const sqliteVersion={...version,id:"sqlite-version-1",number:1,revisionFamily:"same",chars:sqliteText.length,bodyChars:0,status:"host_partial",
  hostAcceptance:{...version.hostAcceptance,kind:"host_partial",requiredCount:3,facts:version.hostAcceptance.facts.slice(0,3),
    counts:{pending:0,condition_met:0,observed:2,failed:0,unknown:1,waived:0,not_disclosed:0},coverage:{...version.hostAcceptance.coverage,denominator:3,evidenceCount:2,investigatedCount:3}}};
export const sqliteDetail={...sqliteVersion,text:sqliteText,body:"",files:[{name:"schema.txt",size:26}],
  hostRequirementSources:[{...detail.hostRequirementSources[0],evidenceText:"Immediate write transaction."},{...detail.hostRequirementSources[1],citationState:"tool_output",evidenceText:"Does not cancel the transaction."}],
  hostRequirementClaims:[{factId:"fact0",text:a,citationState:"native_observation"},{factId:"fact1",text:b,citationState:"tool_output"},{factId:"fact2",text:c,citationState:"unlinked"}]};
