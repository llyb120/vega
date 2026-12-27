<script setup vapor>
import { computed, onMounted, onBeforeUnmount, ref, watch, nextTick } from "vue";
import { LESSONS } from "../../shared/onboarding";
import TutorialMatter from "./TutorialMatter.vue";
import TutorialPrinciples from "./TutorialPrinciples.vue";
import { CHAPTERS, LABS, demoOutcome } from "./tutorial-demo";
const props = defineProps({state:{type:Object,required:true},busy:Boolean,canOpen:{type:Function,default:()=>true}});
const emit = defineEmits(["action","presentation"]);
const coreRoute = ["hello","intent","citation","browser","sharing","vault","stop"];
const quick = ref(false);
const dialog = ref(null), heading = ref(null), map = ref(false), selection = ref(-1);
const zone = computed(() => Math.max(0,LESSONS.findIndex(row => row.includes(props.state.lessonId))));
const local = computed(() => LESSONS[zone.value].indexOf(props.state.lessonId));
const scene = computed(() => LABS[props.state.lessonId] || LABS.hello);
const outcome = computed(() => demoOutcome(props.state.lessonId,selection.value));
const lastLesson = computed(() => zone.value === LESSONS.length-1 && local.value === LESSONS[zone.value].length-1);
watch(() => props.state.lessonId, async () => {
  selection.value=-1; map.value=false; await nextTick();
  heading.value?.focus({preventScroll:true}); if (dialog.value) dialog.value.scrollTop=0;
});
const trigger = typeof document !== "undefined" ? document.activeElement : null;
let paintFrame=0;
onMounted(() => {
  if(!props.canOpen() || !dialog.value) {emit("presentation",false);return;}
  try {dialog.value.showModal();heading.value?.focus({preventScroll:true});}
  catch {emit("presentation",false);return;}
  // First paint opportunity, then confirm the modal is still visible. Hidden
  // tabs, removed dialogs and failed showModal calls never consume the offer.
  paintFrame=requestAnimationFrame(()=>{paintFrame=requestAnimationFrame(()=>{
    emit("presentation",!!dialog.value?.open && document.visibilityState==="visible");
  });});
});
onBeforeUnmount(() => { cancelAnimationFrame(paintFrame);dialog.value?.close(); if(trigger?.isConnected) trigger.focus?.({preventScroll:true}); });
function move(direction) {
  const next=zone.value+(direction==="next"?1:-1);
  if(quick.value && coreRoute[next]) emit("action","go",coreRoute[next]); else emit("action", direction);
}
function toggleRoute() {
  quick.value=!quick.value;
  if(quick.value) destination(coreRoute[zone.value]);
}
function destination(id) {
  map.value=false;
  if (props.state.lessonId!==id) emit("action","go",id);
}
</script>
<template>
  <dialog ref="dialog" class="onboarding-guide" aria-labelledby="lab-head" @cancel.prevent="emit('action','pause')" @keydown.stop>
    <header class="lab-top">
      <span class="lab-brand">✦ 星舟练习室</span>
      <div class="guide-dismiss">
        <button type="button" class="ghost" @click="emit('action','pause')">稍后继续</button>
        <button type="button" class="ghost" @click="emit('action','skip')">跳过教学</button>
      </div>
    </header>
    <div class="lab-body">
      <div class="lab-eyebrow"><span>演练模式</span> 不调用模型 · 不改真实数据</div>
      <div class="lab-heading"><span class="lab-chapter">第 {{ zone+1 }} / {{ LESSONS.length }} 章 · {{ CHAPTERS[zone][0] }}</span>
        <button type="button" class="ghost sm" :aria-expanded="map" @click="map=!map">课程目录</button></div>
      <nav v-if="map" class="lab-map" aria-label="选择示例">
        <button class="route-mode" type="button" :aria-pressed="quick" :disabled="busy" @click="toggleRoute">{{ quick?'切换完整练习（26 个示例）':'快速上手（每章 1 个示例）' }}</button>
        <details v-for="(row,c) in LESSONS" :key="row[0]" :open="zone===c">
          <summary>{{ c+1 }}. {{ CHAPTERS[c][0] }} <small>{{ row.length }} 个示例</small></summary>
          <button v-for="id in row" :key="id" type="button" :disabled="busy" :aria-current="id===state.lessonId?'step':undefined" @click="quick=false;destination(id)">{{ LABS[id].title }}</button>
        </details>
      </nav>
      <h2 id="lab-head" ref="heading" tabindex="-1">{{ scene.title }}</h2>
      <p class="lab-story">{{ scene.scene }}</p>
      <section class="lab-world" aria-label="练习场景">
        <div class="lab-scene-head"><span>◈ 场景卡</span><small>读书会 · 虚构示例</small></div>
        <p>{{ scene.before }}</p>
        <TutorialMatter v-if="state.lessonId==='intent'" @solved="selection=0" />
        <TutorialPrinciples v-else-if="state.lessonId==='principles'" @solved="selection=0" />
        <div v-else class="lab-choices"><button v-for="(option,i) in scene.choices" :key="state.lessonId+':'+i" :aria-pressed="selection===i" type="button" @click="selection=i">{{ option[0] }}</button></div>
        <div class="lab-response" aria-live="polite"><template v-if="outcome"><strong>示例结果</strong><p>{{ outcome }}</p></template><span v-else>{{ state.lessonId==='intent' || state.lessonId==='principles' ? '完成上面的练习即可继续。' : '点一个操作，看结果怎么变。' }}</span></div>
      </section>
      <p v-if="state.step===1" class="lab-tip">可按顺序练习，或从课程目录选「快速上手」。设置里随时可以重看。</p>
    </div>
    <footer class="lab-foot">
      <span class="lab-counter">{{ quick ? "快速 " + (zone+1) + " / 7" : "本章 " + (local+1) + " / " + LESSONS[zone].length }}</span>
      <button v-if="state.step>1" type="button" class="ghost sm" :disabled="busy" @click="move('back')">上一步</button>
      <button type="button" class="primary sm" :disabled="busy || !outcome" @click="move('next')">{{ lastLesson?'完成教学':quick || local===LESSONS[zone].length-1?'进入下一章':'下一步' }}</button>
    </footer>
  </dialog>
</template>
<style scoped>
.onboarding-guide{color:var(--text);background:var(--surface);padding:0;box-sizing:border-box;width:min(36rem,calc(100vw - 24px));max-width:100%;max-height:calc(100dvh - 24px);border:1px solid var(--border);border-radius:18px;margin:auto;overflow:auto;overscroll-behavior:contain;box-shadow:0 12px 56px #12203b35}
.onboarding-guide::backdrop{background:#121c2e66}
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
</style>
