import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";

// Exercise both production click paths; the SQLite test separately verifies the control endpoint.
test("task details and work panel post readable choices with stable keys on narrow and wide screens", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: process.env.VEGA_RECOVERY_SCREENSHOTS ? 180000 : 90000,
}, async () => {
  const temp=await mkdtemp(join(tmpdir(),"vega-option-")),entry=resolve("tests/__assist_option_fixture__.js");
  try {
    await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":JSON.stringify("production"),__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},plugins:[vue(),{
      name:"assist-option",resolveId(id){if(id===entry)return entry;},load(id){if(id!==entry)return;return `
        import {createApp,h,nextTick,vaporInteropPlugin} from "vue";
        import TaskDetail from "../web/src/TaskDetail.vue";
        import MatterDecisionActions from "../web/src/MatterDecisionActions.vue";
        import {RECOVERY_WAIT_SUFFIX} from "../shared/task-assist.ts";
        import ChatMessage from "../web/src/ChatMessage.vue";
        import TaskAssistCard from "../web/src/TaskAssistCard.vue";
        import WorkPanel from "../web/src/WorkPanel.vue";
        import UserMessage from "../web/src/UserMessage.vue";
        import "../web/src/style.css";
        const out=document.getElementById("result");
        (async()=>{
          const key="continue_on_f2cf3a2", label="以新基线继续原任务";
          const task={id:"task-7",text:"修复预览",status:"waiting",waiting:"是否切换基线？",attentionSeq:3,waitingNoticeId:"n",createdAt:100,waitingAssist:{
            kind:"choice",capturedAt:123,options:[{label,value:key},{label:"保持原基线",value:"hold"}]}};
          const calls=[],errors=[];let app;
          async function mount(component,props){app?.unmount();app=createApp({render:()=>h(component,props)});
            app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");await nextTick();}
          const check=(ok,m)=>{if(!ok)throw Error(m+" "+errors.join(";"));};
          const getButton=label=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
          async function tap(label){const b=getButton(label);check(b,"missing "+label);b.click();await nextTick();}
          await mount(TaskAssistCard,{task,onSubmit:payload=>calls.push(payload)});
          await tap(label);await tap("确认选择并继续");
          await mount(WorkPanel,{attention:[task],act:(target,action,payload)=>{check(target.id===task.id&&action==="answer","wrong control");calls.push(payload);return true;}});
          await tap(label);await tap("确认选择并继续");
          check(calls.length===2,"missing submits: "+calls.length);
          for(const c of calls){check(c.text===label && c.assistChoice.taskId===task.id && c.assistChoice.refs[0].key===key,"raw or unbound reply");}
          const decisionCalls=[];
          const decision={...task,employeeId:"e",canApprove:true,waitingAssist:{...task.waitingAssist,reviewDraft:true},
            partialReport:{kind:"draft",text:"未复核的正文".repeat(100),refs:[12]}};
          const props={message:{role:"assistant",seq:13,delivery:true,taskNoticeId:"n",decisionSeq:3,text:task.waiting,
            tasks:[{id:task.id,status:"waiting",title:"修复预览"}]},tasks:[decision],taskStatus:{[task.id]:"waiting"},
            name:"审查员",employeeId:"e",canAnswer:true,reportApi:async(...args)=>{decisionCalls.push(args);}};
          const longQuestion="**需要你处理**\\n\\n"+task.waiting+"构建记录与接口证据。".repeat(40);
          await mount(ChatMessage,{...props,message:{...props.message,text:longQuestion},tasks:[{...decision,waiting:longQuestion}]});
          check(document.body.innerText.includes(task.waiting)&&!document.body.innerText.includes("需要你处理")&&!document.body.innerText.includes("构建记录")&&getButton("展开详情"),"decision must stay visible above folded evidence");
          check(document.querySelectorAll(".assist-option").length===2,"pending decision absent from chat");
          await tap(label);await tap("确认选择并继续");
          check(decisionCalls.length===1 && decisionCalls[0][0]==="/employees/e/control" && decisionCalls[0][1]==="POST" &&
            decisionCalls[0][2].action==="answer" && decisionCalls[0][2].assistChoice.prompt==="attention:3:123" &&
            decisionCalls[0][2].assistChoice.refs[0].key===key && !getButton(label),"missing, duplicate or unbound chat decision");
          const recommended={...decision,waitingAssist:{...decision.waitingAssist,options:[
            {label:label+"（推荐）",value:key,recommended:true},{label:"保持原基线",value:"hold"}]}};
          await mount(ChatMessage,{...props,tasks:[recommended]});
          const firstOption=document.querySelector(".assist-option");
          check(firstOption?.querySelector("strong").textContent===label&&firstOption.querySelector(".badge.ok")?.textContent==="推荐"&&
            document.querySelector(".assist-card.chat-choice"),"the chat recommendation should appear once, apart from the option label");
          const danger={...decision,waitingAssist:{...decision.waitingAssist,options:[{label,value:key,tone:"danger"},{label:"取消"}]}};
          await mount(ChatMessage,{...props,tasks:[danger]});
          check(document.querySelector(".assist-card:not(.chat-choice) .assist-head .icon-svg"),"dangerous choices must keep their warning");
          for(const change of [{canAnswer:false},{tasks:[{...decision,attentionSeq:4,waitingNoticeId:"next-question"}]},{tasks:[{...decision,status:"done"}]},
            {groupId:"g",tasks:[{...decision,canApprove:false}]},{groupId:"g",tasks:[{...decision,employeeId:"other"}]}]){
            await mount(ChatMessage,{...props,...change});
            check(!document.querySelector(".assist-option"),"unauthorized or stale chat decision");
          }
          await mount(ChatMessage,{...props,groupId:"g"});
          await tap("保持原基线");await tap("确认选择并继续");
          check(decisionCalls[1][0]==="/groups/g/tasks/e/task-7" && decisionCalls[1][2].text==="保持原基线","wrong group decision");
          const mixed={...task,waiting:"请选择前端构建口径，已核对分支与版本。",waitingAssist:{kind:"choice",capturedAt:123,options:[
            {label:"前端只看 develop",value:"develop"},
            {label:"构建消费别的仓库/分支",value:"other",needsDetail:true},
            {label:"需要我新建前端 dev 分支",value:"dev",needsDetail:true}
          ]}};
          const mixedCalls=[];
          const mixProps={...props,message:{...props.message,text:mixed.waiting,decisionSeq:undefined},tasks:[mixed],reportApi:async(path,method,payload)=>mixedCalls.push(payload)};
          const note=async value=>{const area=document.querySelector(".assist-submit-form textarea");check(area,"missing explanation");area.value=value;area.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();};
          for(const [view,input] of [
            [TaskDetail,{task:mixed,act:(a,p)=>{mixedCalls.push(p);return true;}}],
            [WorkPanel,{attention:[mixed],act:(t,a,p)=>{mixedCalls.push(p);return true;}}],
            [ChatMessage,mixProps]
          ]){
            await mount(view,input);
            check(document.querySelectorAll(".assist-option").length===3,"mixed choices hidden");
            check([...document.querySelectorAll(".assist-option")].every(b=>b.getBoundingClientRect().right<=innerWidth+1),"options overflow");
            const prior=mixedCalls.length;
            await tap("构建消费别的仓库/分支需补充说明");
            await tap("确认选择并继续");
            check(mixedCalls.length===prior && document.querySelector(".assist-submit-form .error"),"required note bypass");
            await note("另一个仓库的 release 分支");await tap("确认选择并继续");
            const reply=mixedCalls.at(-1);
            check(mixedCalls.length===prior+1 && reply.text.includes("另一个仓库的 release 分支") && reply.assistChoice.refs[0].key==="other" &&
              reply.expectedPrompt==="attention:3:123","structured reply lost");
          }
          await mount(ChatMessage,{...mixProps,message:{...mixProps.message,taskNoticeId:"old"}});
          check(!document.querySelector(".assist-option"),"older message gained next question");
          await mount(ChatMessage,{...mixProps,tasks:[{...mixed,canControl:false}]});
          check(!document.querySelector(".assist-option"),"readonly shared task can answer");
          const formTask={...task,waiting:"不要接受当前已有结论作为最终交付，请填写排期",waitingAssist:{kind:"form",capturedAt:123,fields:[{key:"branch",label:"分支",required:true,type:"select",options:["master","release"]},
            {key:"scope",label:"范围",required:true,type:"select",options:["列表","详情"]},
            {key:"review",label:"确认范围",type:"checkbox",required:true}]}};
          const formCalls=[];
          for(const [view,input] of [
            [TaskDetail,{task:formTask,act:(a,p)=>{formCalls.push(p);return true;}}],
            [WorkPanel,{attention:[formTask],act:(t,a,p)=>{formCalls.push(p);return true;}}],
            [ChatMessage,{...props,tasks:[formTask],reportApi:async(path,method,payload)=>formCalls.push(payload)}]
          ]){
            await mount(view,input);
            const selects=[...document.querySelectorAll(".assist-fields select")],checkbox=document.querySelector(".assist-fields input[type=checkbox]");
            check(selects.length===2&&checkbox&&selects.every(s=>[...s.options].some(o=>o.textContent==="自定义答案")),"custom dropdown absent");
            const prior=formCalls.length;
            await tap("提交并继续");check(formCalls.length===prior,"required field bypass");
            for(const select of selects){select.value="custom";select.dispatchEvent(new Event("change",{bubbles:true}));}checkbox.click();await nextTick();
            const fields=[...document.querySelectorAll(".assist-custom-field")];
            check(fields.length===2,"custom answers not independent");
            await tap("提交并继续");check(formCalls.length===prior&&document.querySelector(".assist-submit-form .error").textContent.includes("自定义答案"),"blank custom answer bypass");
            for(const [idx, value] of ["develop","全站"].entries()){fields[idx].value=value;fields[idx].dispatchEvent(new Event("input",{bubbles:true}));}
            await nextTick();await tap("提交并继续");
            const ans=formCalls.at(-1);
            check(formCalls.length===prior+1&&ans.text.includes("分支：develop")&&ans.text.includes("范围：全站")&&ans.text.includes("确认范围：是")&&ans.expectedPrompt==="attention:3:123"&&ans.assistChoice.refs.length===0&&ans.assistChoice.fieldValues.scope==="全站","field-only reply lost");
          }
          const multi={...task,waitingAssist:{kind:"choice",multiSelect:true,capturedAt:123,options:[{label:"A 版本",value:"a"},{label:"B 版本",value:"b"}]}};
          const multCalls=[];
          await mount(ChatMessage,{...props,tasks:[multi],reportApi:async(path,method,payload)=>multCalls.push(payload)});
          await tap("A 版本");await tap("B 版本");await tap("确认选择并继续");
          check(multCalls.length===1&&multCalls[0].assistChoice.refs.map(x=>x.key).join(",")==="a,b","multi-select lost");
          const oldSettle={...task,waiting:"请选择：1) 接受当前已有结论作为最终交付；2) 说明仍需继续的具体步骤。回复前不会自动恢复执行。",
            waitingAssist:{kind:"choice",capturedAt:123,options:[{label:"接受当前已有结论作为最终交付",value:"1"},
            {label:"继续完成剩余步骤（需补充说明）",value:"2",needsDetail:true}]}};
          await mount(ChatMessage,{...props,tasks:[oldSettle]});
          check(!document.querySelector(".assist-option"),"legacy unaudited settle rendered as normal chat choice");
          await mount(WorkPanel,{attention:[oldSettle],act:()=>{throw Error("unsafe inline settle");}});
          check(!document.querySelector(".assist-option")&&!document.querySelector(".attention-card .answer")&&getButton("查看详情并决定部分交付"),
            "legacy settle must use dedicated task detail");
          // A current exact recovery notice may have a decorated/trimmed
          // archived message. Its live host projection is still authoritative.
          const recoveryKey="recovery-continue:"+"a".repeat(64), reviewKey="recovery-review:"+"b".repeat(64);
          const reason="自动恢复已达上限（恢复次数用尽）：ENOSPC: no space left on device, mkdir '/device/workspace/synthetic/chains/recovery/repeated-interruption'\\n未完成步骤：\\n2. 继续剩余步骤";
          const originalQuestion=reason+"\\n"+oldSettle.waiting;
          const legacyRecoveryText="**需要你处理**\\n\\n"+originalQuestion+"\\n\\n原始通知记录（历史格式）";
          const recoveryTask={...task,waiting:"暂无可核对的报告，不能直接交付。请说明仍需继续的具体步骤；收到回复前不会自动恢复执行。\\n\\n"+reason,
            recoveryOriginalQuestion:originalQuestion,waitingAssist:{kind:"choice",capturedAt:123,allowCustom:true,recoveryDisplay:"continue_only",
            title:"恢复原任务",options:[{label:"说明仍需继续的具体步骤",needsDetail:true,id:recoveryKey}]}};
          const reviewTask={...recoveryTask,
            waiting:"已有可核对的报告。可选择核对现有结果并交付（通过校验后才交付），或说明仍需继续的具体步骤。回复前不会自动恢复执行。\\n\\n"+reason,
            waitingAssist:{...recoveryTask.waitingAssist,recoveryDisplay:"review_available",options:[
            {label:"核对现有结果并交付",id:reviewKey,value:"核对现有结果并交付",recommended:true,description:"复用原会话中的已有正文，先核查证据。"},...recoveryTask.waitingAssist.options]}};
          const recCalls=[],notice={...props.message,text:legacyRecoveryText};
          const recChat={...props,message:notice,reportApi:async(path,method,payload)=>recCalls.push({path,method,payload})};
          // Even a stale card.text must not override the live exact offer.
          const recCard={key:"card",text:legacyRecoveryText,task:task.id,decision:{binding:"proof",mode:"answer",task:recoveryTask}};
          const recMatter=c=>({card:c,showQuestion:true,onDecide:(card,mode,payload)=>recCalls.push({card,mode,payload})});
          const recoveryPreviewMode=new URL(location.href).searchParams.get("recoveryPreview");
          if(recoveryPreviewMode){
            const current=recoveryPreviewMode.includes("review")?reviewTask:recoveryTask;
            const root=document.querySelector("#app");root.style.cssText="max-width:720px;margin:0 auto;padding:16px;box-sizing:border-box;";
            out.style.display="none";
            if(recoveryPreviewMode.startsWith("matter"))await mount(MatterDecisionActions,recMatter({...recCard,decision:{...recCard.decision,task:current}}));
            else await mount(ChatMessage,{...recChat,tasks:[current]});
            out.textContent="PREVIEW";return;
          }
          const selectOption=async label=>{const b=[...document.querySelectorAll(".assist-option")].find(b=>b.querySelector("strong")?.textContent===label);
            check(b,"missing recovery option "+label);check(b.getBoundingClientRect().right<=innerWidth+1,"recovery option overflow");b.click();await nextTick();};
          const recoveryVisible=()=>document.querySelector("#app").innerText;
          for(const [view,input] of [[ChatMessage,{...recChat,tasks:[recoveryTask]}],[MatterDecisionActions,recMatter(recCard)]]){
            await mount(view,input);
            check(document.querySelectorAll(".assist-option").length===0&&!document.querySelector(".assist-options")&&!recoveryVisible().includes("单选"),
              "a single recovery action must not ask the user to choose a radio option");
            check(recoveryVisible().includes("暂无可核对的报告")&&recoveryVisible().includes("ENOSPC")&&recoveryVisible().includes("继续剩余步骤")&&!recoveryVisible().includes("接受当前已有结论作为最终交付"),
              "the current recovery question must be derived from the actual no-report offer");
            const original=document.querySelector(".assist-original-question");
            check(original&&!original.open,"original question is available but initially collapsed");
            original.open=true;await nextTick();check(recoveryVisible().includes("接受当前已有结论作为最终交付"),"original question was discarded");original.open=false;await nextTick();
            const area=document.querySelector(".assist-submit-form textarea"),button=getButton("继续原任务"),prior=recCalls.length;
            check(area?.getAttribute("aria-required")==="true"&&document.querySelector(".assist-recovery-label").innerText.includes("必填")&&button?.disabled,
              "the single continuation form is not clearly required or allows an empty confirmation");
            check(area.getBoundingClientRect().right<=innerWidth+1&&button.getBoundingClientRect().right<=innerWidth+1,"recovery form overflow");
            await note("   ");check(button.disabled,"whitespace cannot continue");
            area.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));await nextTick();check(recCalls.length===prior,"keyboard bypassed required detail");
            await note("空间恢复后继续原步骤");check(!button.disabled,"valid detail cannot continue");await tap("继续原任务");
            const reply=recCalls.at(-1)?.payload;
            check(recCalls.length===prior+1&&reply?.expectedPrompt==="attention:3:123"&&reply.assistChoice.refs[0].key===recoveryKey&&reply.text.includes("空间恢复后继续原步骤"),"lost recovery binding");
          }
          await mount(ChatMessage,{...recChat,tasks:[reviewTask]});
          check(document.querySelectorAll(".assist-option").length===2&&recoveryVisible().includes("通过校验后才交付")&&recoveryVisible().includes("ENOSPC")&&!recoveryVisible().includes("接受当前已有结论作为最终交付"),"review choice or accurate review caveat absent");
          check(getButton("确认选择并继续").disabled,"empty review decision can submit");
          await selectOption("说明仍需继续的具体步骤");
          check(getButton("确认选择并继续").disabled&&document.querySelector(".assist-recovery-label").innerText.includes("必填"),"continued work needs detail");
          await selectOption("核对现有结果并交付");
          check(!getButton("确认选择并继续").disabled&&document.querySelector(".assist-recovery-label").innerText.includes("选填"),"review has optional detail");
          await tap("确认选择并继续");
          await mount(MatterDecisionActions,recMatter({...recCard,decision:{...recCard.decision,task:reviewTask}}));
          check(recoveryVisible().includes("通过校验后才交付"),"matter review wording differs");
          await selectOption("核对现有结果并交付");
          check(recCalls.length===4&&recCalls.slice(-2).every(c=>c.payload.assistChoice.refs[0].key===reviewKey),"wrong recovery review key");
          await mount(ChatMessage,{...recChat,tasks:[recoveryTask],canAnswer:false});
          check(!document.querySelector(".assist-option")&&!getButton("继续原任务"),"unauthorized recovery controls");
          await mount(ChatMessage,{...recChat,tasks:[recoveryTask],message:{...notice,taskNoticeId:"old"}});
          check(!getButton("继续原任务")&&recoveryVisible().includes("接受当前已有结论作为最终交付"),"older archived recovery changed");
          const picks=[];
          const beforeTask={groupId:"g",viewerId:"user",quotable:true,pendingGroupChoice:true,name:"成员",
            message:{role:"assistant",author:{kind:"employee",id:"e",name:"成员"},seq:23,groupEvent:"reply",historicalRead:true,
              text:"请选择范围？A、汇总；B、明细",groupChoice:{bodyEnd:6,requesterId:"user",options:[{key:"A",label:"汇总"},{key:"B",label:"明细"}]}},
            onQuickAction:v=>picks.push(v)};
          await mount(ChatMessage,beforeTask);
          check(document.querySelectorAll(".chat-decision").length===2,"group scope choices need no task");
          check(document.body.innerText.includes("本轮未重新实测"),"inspection lacks historical label");
          await tap("A. 汇总");
          check(picks.length===1 && picks[0].command==="A" && picks[0].quote.seq===23,"selection missing source");
          check(getButton("B. 明细").disabled,"a second selection is possible");
          for (const change of [{viewerId:"other"},{quotable:false},{pendingGroupChoice:false}]) {
            await mount(ChatMessage,{...beforeTask,...change});
            check(!document.querySelector(".chat-decision"),"group choice stale or wrong viewer");
          }
          await mount(TaskDetail,{task:decision,act:()=>true});
          check(!document.querySelector(".draft-report details")?.open && document.querySelectorAll(".assist-option").length===2,
            "draft pushes choice out of view");
          const rechecks=[];
          const paused={id:"held",text:"核查",createdAt:100,status:"review_paused",waiting:"缺少实时数据，尚未交付，无需回复。",
            waitingAssist:{reviewDraft:true},partialReport:{kind:"draft",refs:[23],text:"已保存的报告正文"}};
          await mount(TaskDetail,{task:paused,act:(a,value)=>rechecks.push([a,value])});
          check(document.querySelector(".draft-report")?.textContent.includes("已保存的报告正文"),"paused draft missing");
          check(document.querySelector("#app").textContent.includes("缺少实时数据") && !document.querySelector(".assist-card") &&
            !getButton("继续补证") && !getButton("继续任务") && !getButton("接受这版部分交付"),"internal gap became a user decision");
          await tap("重新校验原稿");
          check(rechecks.length===1 && rechecks[0][0]==="answer" && rechecks[0][1]==="重新校验原稿","wrong host-only retry");
          const verifierHeld={...paused,reviewHold:{session:"s",revision:0,refs:[23],verifier:true}};
          await mount(TaskDetail,{task:verifierHeld,act:(a,value)=>rechecks.push([a,value])});
          await tap("重新核查");
          check(rechecks.length===2 && rechecks[1][0]==="answer" && rechecks[1][1]==="重新核查","coding verifier retry must remain distinct");
          for(const readonlyTask of [paused,verifierHeld]){
            await mount(TaskDetail,{task:readonlyTask,readonly:true,act:()=>{throw Error("read-only");}});
            check(!getButton("重新校验原稿") && !getButton("重新核查"),"read-only retry");
          }
          const answers=[];
          await mount(TaskAssistCard,{task:{...task,waiting:"有 2 项待你确认。报告仍需核查。",waitingAssist:{
            kind:"form",title:"有 2 项待你确认",reviewDraft:true,
            fields:[{key:"question-A",label:"A · 先做哪项？",type:"text"},{key:"question-B",label:"B · 范围多大？",type:"text"}],
            quickActions:[{label:"先继续补证",reply:"继续补证"}]}},onSubmit:payload=>answers.push(payload)});
          const fields=document.querySelectorAll(".assist-card input[type=text]");
          check(fields.length===2 && getButton("先继续补证"),"clarification fields hidden by evidence hold");
          fields[0].value="先做列表";fields[0].dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
          await tap("提交并继续");
          check(answers.length===1 && answers[0].includes("先做哪项") && answers[0].includes("先做列表") &&
            !answers[0].includes("范围多大"),"partial answer not preserved");
          await mount(UserMessage,{text:calls[1].text});check(document.querySelector("#app").textContent.trim()===label,"wrong user bubble");
          const preview={id:"p1",text:"核实两个样本",status:"approval",createdAt:100,
            partialDelivery:"waive",partialOfferVersion:"partial-reviewed-1",approval:"保留的成果已独立复核",
            partialReport:{version:"partial-reviewed-1",refs:[124],text:"只核实第一份样本。",caveats:["只有离线样本，未对比线上"],files:[{name:"retained.txt",url:"/fixture"}]}};
          const controls=[];
          await mount(TaskDetail,{task:preview,act:(action,text)=>{controls.push([action,text]);return true;}});
          check(document.querySelector("#app").textContent.includes("部分交付版本"),"missing exact partial-offer status");
          check(document.querySelector("#app").textContent.includes("retained.txt"),"missing frozen attachment");
          check(document.querySelector("#app").textContent.includes("只有离线样本，未对比线上"),"missing frozen caveat");
          await tap("接受这版部分交付");
          await tap("继续原任务");
          check(JSON.stringify(controls)===JSON.stringify([["accept_partial","partial-reviewed-1"],["reject","partial-reviewed-1"]]),"unbound decision");
          await mount(TaskDetail,{task:{...preview,canControl:false},act:()=>{throw Error("unauthorized choice");}});
          check(!getButton("接受这版部分交付"),"accept visible to unauthorized group observer");
          await mount(TaskDetail,{task:{...preview,partialOfferVersion:undefined,partialReviewRequired:true},act:()=>true});
          check(!getButton("接受部分交付")&&!getButton("接受这版部分交付"),"old unreviewed card can accept");
          await mount(TaskDetail,{task:{id:"unavailable",text:"核实两个样本",status:"waiting",createdAt:100,
            waiting:"复核模型未返回可读取的 JSON 判定", waitingAssist:{title:"交付复核已暂停",reviewDraft:true},
            partialReport:{kind:"draft",refs:[124],text:"原本的报告正文仍可读"},
            interimDelivery:{version:"held",facts:[{text:"第一份已复核"}],limits:["第二份未核实"],previewOnly:true,retainedAfterFailure:true}},act:()=>true});
          const visible=document.querySelector("#app").textContent;
          for(const text of ["未验收草稿","原本的报告正文仍可读","上一次已复核的阶段结论","第一份已复核","未返回可读取的 JSON 判定"])
            check(visible.includes(text),"missing failure context "+text);
          check(!getButton("接受这版并停止补证"),"informational excerpt allows completion");
          check(!getButton("接受本版为部分交付"),"direct draft button visible without offer version");
          const unverifiedCalls=[];
          const unverifiedTask={id:"unavailable-draft",text:"核实两个样本",status:"waiting",createdAt:100,
            unverifiedDraftVersion:"draft-unverified-1",
            deliveryReviewStatus:"host_partial",
            hostAcceptance:{kind:"host_partial",semantic:"not_performed",factsVersion:1,scope:"closed",requiredCount:2,
              counts:{pending:1,observed:1,condition_met:0,failed:0,unknown:0,waived:0},facts:[],omittedCount:0,digest:"host-facts-1"},
            waiting:"宿主核验尚有缺口，尚未交付。",
            waitingAssist:{title:"交付复核已暂停",reviewDraft:true,quickActions:[{label:"重试复核",reply:"重试复核",tone:"primary"}]},
            partialReport:{kind:"draft",unverifiedVersion:"draft-unverified-1",refs:[124],text:"原本的报告正文仍可读",caveats:["本版本未经独立复核，由用户确认按草稿直接交付。"]}};
          await mount(TaskDetail,{task:unverifiedTask,act:(action,text)=>{unverifiedCalls.push([action,text]);return true;}});
          check(!!getButton("接受本版为部分交付"),"missing direct draft button");
          let form;
          const submit=HTMLFormElement.prototype.submit;
          HTMLFormElement.prototype.submit=function(){form=new FormData(this);};
          await tap("HTML 预览");
          HTMLFormElement.prototype.submit=submit;
          check(form.get("taskId")==="unavailable-draft" && form.get("html").includes("原本的报告正文仍可读") &&
            form.get("html").includes("未经独立复核") && form.get("title").includes("未验收"), "missing draft text or caveats in HTML");
          await tap("导出");
          check(["HTML","PDF","DOCX","XLSX"].every(name=>getButton(name)),"draft formats missing");
          await tap("导出");
          check(unverifiedCalls.length===0,"viewing draft must not accept it");
          await tap("接受本版为部分交付");
          check(unverifiedCalls.length===0,"direct draft delivered without confirmation");
          check(document.querySelector("#app").textContent.includes("不是语义复核通过"),"missing confirmation warning");
          await tap("确认接受部分交付");
          check(JSON.stringify(unverifiedCalls)===JSON.stringify([["accept_unverified_draft","draft-unverified-1"]]),"wrong direct draft payload");
          await mount(TaskDetail,{task:{...unverifiedTask,status:"review_paused"},act:()=>true});
          const pausedReport=document.querySelector(".draft-report details");
          check(!!getButton("接受本版为部分交付") && pausedReport?.open &&
            pausedReport.textContent.includes("原本的报告正文仍可读"),"paused exact partial offer must open its original report");
          await tap("接受本版为部分交付");await tap("取消");
          check(!getButton("确认接受部分交付"),"cancel left confirmation active");
          await mount(TaskDetail,{task:{...unverifiedTask,canControl:false},act:()=>{throw Error("unauthorized direct draft");}});
          check(!getButton("接受本版为部分交付"),"direct draft visible to unauthorized observer");
          await mount(TaskDetail,{task:{...unverifiedTask,partialReport:{kind:"draft",refs:[124],text:"草稿已过期"}},act:()=>true});
          check(getButton("接受本版为部分交付")?.disabled===true,"stale draft button not disabled");
          await mount(TaskDetail,{task:{...unverifiedTask,hostAcceptance:undefined,deliveryReviewStatus:"review_unavailable",
            deliveryReviewReason:["retired_independent_review"],waitingAssist:{title:"历史独立复核已退役",reviewDraft:true}},act:()=>{throw Error("retired draft acceptance");}});
          check(!getButton("接受本版为部分交付") && !!getButton("重新校验原稿"),"retired provisional draft must not be accepted");
          const wpCalls=[];
          let resolveWpAct;
          await mount(WorkPanel,{attention:[unverifiedTask],act:(target,action,payload)=>{
            wpCalls.push([target.id,action,payload]);
            return new Promise(r=>{resolveWpAct=r;});
          }});
          const retryBtn=getButton("重新校验原稿"), reviewBtn=getButton("查看原稿并重新校验");
          check(retryBtn && reviewBtn,"missing work panel review buttons");
          check(!reviewBtn.classList.contains("link") && reviewBtn.classList.contains("sm") && retryBtn.classList.contains("sm") && retryBtn.classList.contains("primary"),"manual review must be a secondary sm button matching retry");
          check(retryBtn.parentElement===reviewBtn.parentElement && retryBtn.parentElement.classList.contains("assist-panel-choices"),"manual review and retry must share .assist-panel-choices");
          check(!document.querySelector(".attention-card .link.detail"),"redundant detail link must not sit above button group");
          const cardEl=document.querySelector(".attention-card"), answerTa=document.querySelector(".attention-card .answer textarea");
          const cardBox=cardEl.getBoundingClientRect(), retryBox=retryBtn.getBoundingClientRect(), reviewBox=reviewBtn.getBoundingClientRect(), taBox=answerTa.getBoundingClientRect();
          check(Math.abs(retryBox.height-reviewBox.height)<=1 && retryBox.height>=24,"manual review and retry button heights mismatch: "+retryBox.height+" vs "+reviewBox.height);
          check(Math.abs(retryBox.top-reviewBox.top)<=1 && reviewBox.left>=retryBox.right+4,"buttons must sit side-by-side on standard panel widths");
          check(reviewBox.right<=cardBox.right+1 && Math.max(retryBox.bottom,reviewBox.bottom)<=taBox.top+1,"buttons must stay inside card and above answer textarea");
          const panelRoot=document.querySelector(".work-panel");
          panelRoot.style.width="160px";
          const narrowCard=cardEl.getBoundingClientRect(), narrowRetry=retryBtn.getBoundingClientRect(), narrowReview=reviewBtn.getBoundingClientRect();
          check(narrowReview.top>=narrowRetry.bottom+3 && narrowReview.right<=narrowCard.right+1,"buttons must wrap cleanly without overlap on ultra-narrow widths");
          panelRoot.style.width="";
          retryBtn.click();await nextTick();
          check(wpCalls.length===1 && wpCalls[0][1]==="answer" && wpCalls[0][2]==="重新校验原稿","retry button must trigger answer control");
          check(retryBtn.disabled && reviewBtn.disabled,"both buttons must disable while busy");
          resolveWpAct(true);await new Promise(r=>setTimeout(r,0));await nextTick();
          check(!retryBtn.disabled && !reviewBtn.disabled,"buttons must re-enable after busy");
          reviewBtn.click();await nextTick();
          check(!!document.querySelector(".task-detail") && document.querySelector("#app").textContent.includes("未验收草稿"),"clicking manual review in work panel must open task detail draft");
          for(const blocked of [{readonly:true,attention:[unverifiedTask]},{attention:[{...unverifiedTask,canControl:false}]},{attention:[{...unverifiedTask,canDecideFinalOffer:false}]}]){
            await mount(WorkPanel,{act:()=>true,...blocked});
            check(!getButton("查看原稿并重新校验") && !getButton("接受本版为部分交付") && !!getButton("查看详情"),"unauthorized or readonly panel must hide actionable draft review and show 查看详情");
          }
          check(!errors.length,"vue errors");out.textContent="PASS";
        })().catch(e=>out.textContent="FAIL: "+e);
      `;}
    }],build:{lib:{entry,name:"OptionFixture",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},outDir:temp,minify:false,
      rollupOptions:{output:{inlineDynamicImports:true}}}});
    const page=join(temp,"page.html");
    await writeFile(page,'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="fixture.css"><main id="app"></main><output id="result">pending</output><script>window.onerror=(message)=>document.getElementById("result").textContent="BOOT: "+message</script><script src="fixture.js"></script>');
    for(const size of ["390,844","1280,900"]){
      const {stdout}=await promisify(execFile)(process.env.VEGA_CHROME_PATH||"chromium",["--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
        "--disable-background-networking","--window-size="+size,"--virtual-time-budget=5000","--user-data-dir="+join(temp,"chrome-"+size),
        "--dump-dom",pathToFileURL(page).href],{maxBuffer:4*1024*1024,timeout:40000});
      assert.match(stdout,/<output id="result">PASS<\/output>/,size+": "+stdout.match(/<output id="result">([^<]+)/)?.[1]);
    }
    const shots=process.env.VEGA_RECOVERY_SCREENSHOTS;
    if(shots){
      await mkdir(shots,{recursive:true});
      for(const size of ["390,844","1280,900"]){
        for(const view of ["chat","matter",...(size==="390,844"?["chat-review","matter-review"]:[])]){
          await promisify(execFile)(process.env.VEGA_CHROME_PATH||"chromium",["--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
            "--disable-background-networking","--window-size="+size,"--virtual-time-budget=5000",
            "--user-data-dir="+join(temp,"shot-"+view+size),"--screenshot="+join(shots,view+"-"+size.split(",")[0]+".png"),
            pathToFileURL(page).href+"?recoveryPreview="+view],{maxBuffer:1024*1024,timeout:40000});
        }
      }
    }
  }finally{await rm(temp,{recursive:true,force:true,maxRetries:3});}
});
