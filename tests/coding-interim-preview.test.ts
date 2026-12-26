import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { codingInterimBound, interimProofCurrent, makeInterim } from "../server/core/interim-delivery";
import type { Task } from "../server/core/employee";

// Historical preview cards remain visible but cannot close after source /
// coding watermark changes. The retired independent model cannot create cards.
test("historical coding interim proof is frozen to current execution watermark",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const session=await store.newSession({taskId:"t",employeeId:"bot",ownerId:"owner",asyncCoordinator:true,codingDesignV2:true});
  const task:Task={id:"t",workSession:session.id,text:"synthetic coding criteria",profile:"coding",workKind:"coding",status:"running",createdAt:1,cwd:session.cwd,owner:{name:"owner",token:"owner"}};
  const read=await store.append(session.id,{role:"tool",name:"read",text:"existing synthetic source"});
  const proof=await codingInterimBound(store,task,session,await store.messages(session.id));
  assert.equal(typeof proof,"number");
  const excerpt={facts:[{text:"Existing route observed",refs:["main#"+read.seq]}],limits:["Worker constraints not verified"]};
  const legacy=makeInterim(task,excerpt,1);
  assert.equal(await interimProofCurrent(store,task,legacy,session),false);
  const bound=makeInterim(task,excerpt,1,true,proof);
  assert.equal(await interimProofCurrent(store,task,bound,session),true);
  await store.append(session.id,{role:"assistant",calls:[{id:"new-edit",name:"edit",arguments:{path:"route.ts"}}]});
  await store.append(session.id,{role:"tool",name:"edit",callId:"new-edit",text:"changed"});
  assert.equal(await interimProofCurrent(store,task,bound,session),false);
});
