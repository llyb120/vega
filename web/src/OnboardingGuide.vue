<script setup vapor>
import {computed,onMounted,onBeforeUnmount,ref,nextTick} from "vue";
import {LESSONS} from "../../shared/onboarding";
import TutorialMatter from "./TutorialMatter.vue";
import TutorialPrinciples from "./TutorialPrinciples.vue";
import {CHAPTERS,LABS,demoOutcome} from "./tutorial-demo";
const emit=defineEmits(["close"]);
const dialog=ref(null),heading=ref(null),id=ref(""),selection=ref(-1);
const scene=computed(()=>id.value?LABS[id.value]:null);
const outcome=computed(()=>demoOutcome(id.value,selection.value));
const trigger=typeof document!=="undefined"?document.activeElement:null;
onMounted(()=>{try{dialog.value.showModal();heading.value?.focus({preventScroll:true});}catch{emit("close");}});
onBeforeUnmount(()=>{dialog.value?.close();if(trigger?.isConnected)trigger.focus?.({preventScroll:true});});
function choose(value){id.value=value;selection.value=-1;void nextTick().then(()=>{heading.value?.focus({preventScroll:true});if(dialog.value)dialog.value.scrollTop=0;});}
</script>
<template>
 <dialog ref="dialog" class="tutorial-examples" aria-labelledby="lab-head" @cancel.prevent="emit('close')" @keydown.stop>
  <header class="lab-top"><span class="lab-brand">功能示例</span><button type="button" class="ghost" @click="emit('close')">关闭示例</button></header>
  <div class="lab-body">
   <div class="lab-eyebrow"><span>模拟练习</span> 不调用模型 · 不改真实数据</div>
   <template v-if="!scene">
    <h2 id="lab-head" ref="heading" tabindex="-1">需要什么，就试什么</h2>
    <p class="lab-story">不必按顺序学。选一个想了解的功能，随时退出。</p>
    <div class="example-grid" aria-label="独立功能示例">
      <section v-for="(row,i) in LESSONS" :key="row[0]" class="example-group">
        <h3>{{CHAPTERS[i][0]}}</h3>
        <button v-for="key in row" :key="key" type="button" :aria-label="LABS[key].title" @click="choose(key)">{{LABS[key].title}} <span aria-hidden="true">›</span></button>
      </section>
    </div>
   </template>
   <template v-else>
    <button type="button" class="ghost example-back" @click="choose('')">‹ 更多示例</button>
    <h2 id="lab-head" ref="heading" tabindex="-1">{{scene.title}}</h2>
    <p class="lab-story">{{scene.scene}}</p>
    <section class="lab-world" aria-label="练习场景">
      <p>{{scene.before}}</p>
      <TutorialMatter v-if="id==='intent'" @solved="selection=0"/>
      <TutorialPrinciples v-else-if="id==='principles'" @solved="selection=0"/>
      <div v-else class="lab-choices"><button v-for="(option,i) in scene.choices" :key="id+':'+i" :aria-pressed="selection===i" type="button" @click="selection=i">{{option[0]}}</button></div>
      <div class="lab-response" aria-live="polite"><template v-if="outcome"><strong>示例结果</strong><p>{{outcome}}</p></template><span v-else>点上面的示例，看结果怎么变。</span></div>
    </section>
   </template>
  </div>
 </dialog>
</template>
<style scoped>
.tutorial-examples{color:var(--text);background:var(--surface);padding:0;box-sizing:border-box;width:min(36rem,calc(100vw - 24px));max-width:100%;max-height:calc(100dvh - 24px);border:1px solid var(--border);border-radius:18px;margin:auto;overflow:auto;overscroll-behavior:contain;box-shadow:0 12px 56px #12203b35}
.tutorial-examples::backdrop{background:#121c2e66}
.lab-top,.lab-heading,.lab-scene-head,.lab-foot,.guide-dismiss{display:flex;align-items:center;gap:8px;justify-content:space-between}
.lab-top,.lab-foot{padding:9px 18px;border-bottom:1px solid var(--border)}.lab-brand{font-weight:700;white-space:nowrap}.guide-dismiss{gap:0}.guide-dismiss button{padding:4px 8px;min-height:40px;font-size:12px}
.lab-body{padding:17px 20px 12px}.lab-eyebrow,.lab-tip,.lab-counter,.lab-scene-head small,.lab-map small{font-size:12px;color:var(--text-2)}.lab-eyebrow span,.lab-chapter{color:var(--accent-text,var(--accent));font-weight:650}.lab-eyebrow span{padding:3px 6px;background:var(--accent-soft,var(--hover));border-radius:5px}.lab-heading{margin-top:14px}.lab-chapter{font-size:13px}.lab-body h2{font-size:22px;line-height:1.3;margin:12px 0 4px;overflow-wrap:anywhere}.lab-story,.lab-world p{line-height:1.55;font-size:14px;margin:4px 0 12px}
.lab-world{border:1px solid var(--border);border-radius:12px;padding:14px;background:var(--bg);margin-top:14px}.lab-scene-head{font-size:12px;color:var(--text-2);margin-bottom:10px}.lab-choices{display:flex;flex-wrap:wrap;gap:6px}.lab-choices button,.lab-map button{min-height:40px;height:auto;text-align:left;white-space:normal;line-height:1.4;overflow-wrap:anywhere}.lab-choices button[aria-pressed=true]{border-color:var(--accent);color:var(--accent-text,var(--accent))}.lab-response{border-top:1px solid var(--border);margin-top:14px;padding-top:12px;color:var(--text-2);font-size:13px}.lab-response strong{color:var(--text)}.lab-response p{margin:4px 0 0}.lab-map{max-height:32dvh;overflow:auto;padding:9px;border:1px solid var(--border);border-radius:8px}.lab-map summary{cursor:pointer;padding:8px 3px}.lab-map button{display:block;width:100%;margin:2px 0}.lab-foot{border-top:1px solid var(--border);border-bottom:0;justify-content:flex-end;position:sticky;bottom:0;background:var(--surface)}.lab-counter{margin-right:auto}.lab-foot button{min-height:40px}
@media(max-width:400px){.lab-body{padding:12px}.lab-top,.lab-foot{padding:7px 10px}.lab-brand{font-size:14px}.lab-body h2{font-size:19px}.lab-world{padding:10px}.lab-choices button{width:100%}}

/* The two multi-step labs share the original dialog and navigation. */
.lab-world :deep(.lab-flow){display:grid;gap:8px}
.lab-world :deep(.lab-flow button){min-height:40px;white-space:normal;overflow-wrap:anywhere}
.lab-world :deep(.lab-switches){display:flex;gap:6px;flex-wrap:wrap}
.lab-world :deep(.lab-switches button[aria-pressed=true]){color:var(--accent-text,var(--accent));border-color:var(--accent);background:var(--accent-soft,var(--hover))}
.lab-world :deep(.lab-inset),.lab-world :deep(.lab-rule){background:var(--surface);padding:8px 10px;border:1px solid var(--border);border-radius:8px;font-size:14px}
.lab-world :deep(.lab-flow p),.lab-world :deep(.lab-flow ul){margin:4px 0;line-height:1.5;font-size:14px}
.lab-world :deep(.lab-flow ul){padding-inline-start:1.25em}
.lab-world :deep(.lab-rule){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
.lab-world :deep(.lab-rule p){grid-column:1/-1}
.lab-world :deep(.lab-timeline){border-left:2px solid var(--border);list-style:none;padding:0 0 0 12px;margin:8px 0 2px 5px}
.lab-world :deep(.lab-timeline li){position:relative;margin:8px 0;line-height:1.45}
.lab-world :deep(.lab-timeline li::before){content:"";position:absolute;left:-17px;top:.48em;border-radius:50%;width:8px;height:8px;background:var(--accent);box-shadow:0 0 0 2px var(--surface)}
.lab-world :deep(.lab-timeline time),.lab-world :deep(.lab-example small){color:var(--text-2)}

.lab-body h2[tabindex="-1"]:focus{outline:none}
.example-grid{display:grid;gap:12px}
.example-group{display:grid;gap:5px;min-width:0}
.example-group h3{font-size:13px;color:var(--muted);margin:8px 0 2px}
.example-group button{width:100%;min-height:42px;text-align:left;justify-content:space-between;white-space:normal;overflow-wrap:anywhere;padding:9px 12px;background:var(--surface-2);border-color:var(--border)}
.example-back{min-height:40px;white-space:normal}
</style>
