<script setup vapor>
import {onMounted,onBeforeUnmount,ref,nextTick} from "vue";
const props=defineProps({canOpen:{type:Function,default:()=>true}});
const emit=defineEmits(["action","presentation"]);
const dialog=ref(null),heading=ref(null),sent=ref(false),revised=ref(false);
const trigger=typeof document!=="undefined"?document.activeElement:null;
let paintFrame=0;
onMounted(()=>{
 if(!props.canOpen()||!dialog.value){emit("presentation",false);return;}
 try{dialog.value.showModal();heading.value?.focus({preventScroll:true});}
 catch{emit("presentation",false);return;}
 paintFrame=requestAnimationFrame(()=>{paintFrame=requestAnimationFrame(()=>{
   emit("presentation",!!dialog.value?.open&&document.visibilityState==="visible");
 });});
});
onBeforeUnmount(()=>{cancelAnimationFrame(paintFrame);dialog.value?.close();if(trigger?.isConnected)trigger.focus?.({preventScroll:true});});
function send(){sent.value=true;void nextTick().then(()=>heading.value?.focus({preventScroll:true}));}
function follow(){revised.value=true;}
</script>
<template>
 <dialog ref="dialog" class="onboarding-guide intro-guide" aria-labelledby="intro-title" @cancel.prevent="emit('action','pause')" @keydown.stop>
   <header class="intro-top"><span class="intro-brand"><span aria-hidden="true">✦</span> Vega 快速体验</span><button type="button" class="ghost intro-skip" @click="emit('action','skip')">跳过教学</button></header>
   <main class="intro-body">
    <div class="intro-content">
     <h2 id="intro-title" ref="heading" tabindex="-1">{{sent?'这就是一次交付':'先跟 Vega 聊一句话'}}</h2>
     <p class="intro-caption">{{sent?'需要改动时，直接继续说就好。':'不用配置，先试一下它能为你做什么。'}}</p>
     <div class="intro-simulation" aria-label="模拟对话">
       <div class="intro-message" :class="{'sent':sent}">
         <small>{{sent?'你':'示例消息'}}</small>
         <p>周五晚七点，二楼读书室开读书会，帮我写条群通知。</p>
       </div>
       <template v-if="sent">
         <div v-if="revised" class="intro-message sent"><small>你</small><p>把时间改成周六晚八点。</p></div>
         <article class="demo-answer" aria-live="polite">
           <div class="answer-label"><span class="answer-mark" aria-hidden="true">V</span><strong>Vega</strong><span class="answer-done">已整理</span></div>
           <strong class="notification-title">读书会通知</strong>
           <p class="notification-text">各位好！本周{{revised?'六':'五'}}晚{{revised?'八':'七'}}点，我们在二楼读书室举办读书会。欢迎带上最近喜欢的一本书，一起来分享交流。</p>
           <div v-if="revised" class="change-note"><strong>已调整时间</strong><span><s>周五 19:00</s><span aria-hidden="true"> → </span><b>周六 20:00</b></span><small>地点和活动内容不变。</small></div>
         </article>
         <div class="intro-matter" aria-label="示例事项"><div><small>事项 · 示例</small><strong>筹备读书会</strong></div><span>{{revised?'已更新通知':'已整理通知'}}</span></div>
       </template>
     </div>
     <button v-if="sent&&!revised" class="ghost intro-follow" type="button" @click="follow()">试着改时间：周六晚八点</button>
    </div>
     <footer class="intro-footer">
       <button v-if="!sent" type="button" class="primary intro-primary" @click="send()">试着发送</button>
       <button v-else type="button" class="primary intro-primary" @click="emit('action','finish-intro')">开始使用</button>
       <small>仅模拟，不调用模型、不创建真实事项。设置中可重看。</small>
     </footer>
   </main>
 </dialog>
</template>
<style scoped>
.intro-guide{color:var(--text);background:var(--surface);width:min(31rem,calc(100vw - 24px));max-width:100%;max-height:calc(100dvh - 20px);padding:0;border:1px solid var(--border);border-radius:20px;margin:auto;box-shadow:0 14px 60px #14223a38;overflow:auto;overscroll-behavior:contain;box-sizing:border-box}
.intro-guide::backdrop{background:#121c2e66}
.intro-top{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 21px;border-bottom:1px solid var(--border);min-width:0}
.intro-brand{font-size:13px;font-weight:650;color:var(--text-2)}
.intro-brand span{color:var(--accent-text);margin-right:3px}
.intro-skip{font-size:12px;min-height:42px;color:var(--muted);white-space:nowrap}
.intro-body{padding:22px;min-width:0}
.intro-body h2{margin:0;font-size:24px;letter-spacing:-.02em;line-height:1.35}
.intro-body h2[tabindex="-1"]:focus{outline:none}
.intro-caption{color:var(--text-2);margin:7px 0 18px;font-size:14px;line-height:1.5}
.intro-simulation{display:grid;gap:10px;min-width:0}
.intro-message,.demo-answer,.intro-matter{border:1px solid var(--border);border-radius:13px;padding:12px 14px;min-width:0;overflow-wrap:anywhere}
.intro-message{background:var(--surface-2);color:var(--text);border-radius:14px}
.intro-message.sent{justify-self:end;max-width:92%;background:var(--accent-softer);border-color:var(--accent-soft)}
.intro-message small,.intro-matter small{display:block;color:var(--muted);font-size:11px;margin-bottom:5px}
.intro-message p,.notification-text{font-size:15px;line-height:1.65;margin:0}
.demo-answer{display:grid;gap:7px;background:var(--surface);box-shadow:var(--sh-xs)}
.answer-label{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--text-2)}
.answer-mark{display:grid;place-items:center;width:22px;height:22px;background:var(--accent);color:white;border-radius:6px;font-weight:700}
.answer-done{margin-left:auto;color:var(--ok);font-size:11px}
.notification-title{font-size:16px;line-height:1.4}
.intro-matter{display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--surface-2);padding:10px 12px}
.intro-matter strong{font-size:13px}.intro-matter>span{font-size:12px;color:var(--ok);text-align:right}
.change-note{display:grid;gap:4px;border-top:1px solid var(--border);padding-top:8px;font-size:12px;color:var(--text-2)}
.change-note b{color:var(--accent-text)}.change-note small{color:var(--muted)}
.intro-follow{min-height:40px;margin:6px 0 0;padding:7px 0;text-align:left;white-space:normal;color:var(--accent-text)}
.intro-footer{display:grid;gap:8px;margin-top:18px}
.intro-footer small{text-align:center;font-size:11px;color:var(--muted)}
.intro-primary{width:100%;min-height:46px;justify-content:center;gap:9px;font-weight:650;font-size:15px}
@media(max-width:400px){.intro-body{padding:16px 14px}.intro-top{padding:4px 14px}.intro-body h2{font-size:21px}.intro-body h2[tabindex="-1"]:focus{outline:none}
.intro-caption{margin-bottom:12px}.intro-message,.demo-answer{padding:10px 11px}.intro-message p,.notification-text{font-size:14px}.intro-footer{margin-top:12px}.intro-simulation{gap:7px}}
@media(max-height:630px){
 .intro-guide[open]{display:flex;flex-direction:column;overflow:hidden}
 .intro-top{flex:none}
 .intro-body{display:grid;grid-template-rows:minmax(0,1fr) auto;min-height:0;overflow:hidden;padding-bottom:10px}
 .intro-content{overflow:auto;overscroll-behavior:contain;min-height:0;min-width:0;scrollbar-gutter:stable}
 .intro-footer{border-top:1px solid var(--border);padding-top:10px;margin-top:8px;gap:4px;background:var(--surface)}
 .intro-primary{min-height:44px}
}
</style>
