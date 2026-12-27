<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import {frozenImageUrl,readOriginalRaster} from "./original-raster.js";

const props = defineProps({
  image: Object, index: Number, notes: Array, selected: Number, draft: Object,
  readonly: Boolean, busy: Boolean, locked: Boolean,
});
const emit = defineEmits(["back", "select", "locate"]);
const viewport = ref(null), frame = ref(null), natural = ref(null), area = ref(null);
const zoom = ref(1), pan = ref(false), drag = ref(null), failed = ref(false);
const panning = computed(() => pan.value || props.readonly || props.locked);
const size = computed(() => {
  if (!natural.value || !area.value) return {};
  const { width, height } = natural.value;
  const fit = Math.min(area.value.width / width, area.value.height / height);
  return { width: width * fit * zoom.value + "px", height: height * fit * zoom.value + "px" };
});
const marks = computed(() => props.notes.map((note, i) => ({ region: note.region, i }))
  .filter(({ region }) => region?.image === props.index && region.key === props.image.key));
const mismatch = computed(() => natural.value && marks.value.some(({ region }) =>
  region.imageWidth !== natural.value.width || region.imageHeight !== natural.value.height));
const pending = computed(() => drag.value?.box || props.draft?.region);
function position(r) {
  return {
    "--pin-x": r.x / r.imageWidth > 0.1 ? "-75%" : "0%",
    "--pin-y": r.y / r.imageHeight > 0.1 ? "-75%" : "0%",
    left: r.x / r.imageWidth * 100 + "%", top: r.y / r.imageHeight * 100 + "%",
    width: r.width / r.imageWidth * 100 + "%", height: r.height / r.imageHeight * 100 + "%",
  };
}
function loaded(event) {
  const img = event.target;
  natural.value = { width: img.naturalWidth, height: img.naturalHeight };
}
let observer;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => { area.value = entry.contentRect; });
  observer.observe(viewport.value);
});
const originalSrc=ref("");
watch(()=>props.image,(image,_,cleanup)=>{
  failed.value=false;natural.value=null;originalSrc.value="";
  if(!frozenImageUrl(image?.url)){originalSrc.value=image?.url||"";return;}
  const controller=new AbortController();let objectURL;
  cleanup(()=>{controller.abort();if(objectURL)URL.revokeObjectURL(objectURL);});
  readOriginalRaster(image.label,image.url,controller.signal).then(url=>{
   if(controller.signal.aborted){URL.revokeObjectURL(url);return;}
   objectURL=url;originalSrc.value=url;
  },()=>{if(!controller.signal.aborted)failed.value=true;});
},{immediate:true});
onBeforeUnmount(() => observer?.disconnect());

function centerOn(region) {
  const el = viewport.value, sheet = frame.value;
  if (!el || !sheet || !region) return;
  el.scrollLeft = sheet.offsetWidth * (region.x + region.width / 2) / region.imageWidth - el.clientWidth / 2;
  el.scrollTop = sheet.offsetHeight * (region.y + region.height / 2) / region.imageHeight - el.clientHeight / 2;
}
const active = computed(() => marks.value.find(m => m.i === props.selected)?.region);
watch(active, r => { if (zoom.value > 1) centerOn(r); }, { flush: "post" });
function magnify(value) {
  drag.value = null;
  zoom.value = Math.max(1, Math.min(value, 8));
  if (zoom.value === 1) pan.value = false;
  nextTick(() => centerOn(pending.value || active.value ||
    { x: 0, y: 0, width: 1, height: 1, imageWidth: 1, imageHeight: 1 }));
}
function start(e) {
  if (e.button !== 0 || e.isPrimary === false || !natural.value || props.busy || mismatch.value || drag.value) return;
  const el = viewport.value;
  frame.value.setPointerCapture(e.pointerId);
  drag.value = { id: e.pointerId, left: e.clientX, top: e.clientY,
    pan: panning.value, scrollX: el.scrollLeft, scrollY: el.scrollTop };
}
function move(e) {
  const d = drag.value;
  if (!d || d.id !== e.pointerId) return;
  if (d.pan) {
    viewport.value.scrollLeft = d.scrollX + d.left - e.clientX;
    viewport.value.scrollTop = d.scrollY + d.top - e.clientY;
    return;
  }
  const rect = frame.value.getBoundingClientRect();
  const { width: imageWidth, height: imageHeight } = natural.value;
  const px = (v, origin, length, pixels) => Math.max(0, Math.min(pixels, Math.round((v - origin) / length * pixels)));
  const x1 = px(d.left, rect.left, rect.width, imageWidth), x2 = px(e.clientX, rect.left, rect.width, imageWidth);
  const y1 = px(d.top, rect.top, rect.height, imageHeight), y2 = px(e.clientY, rect.top, rect.height, imageHeight);
  d.box = { image: props.index, key: props.image.key, imageWidth, imageHeight,
    x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}
function finish(e) {
  const d = drag.value;
  if (!d || d.id !== e.pointerId) return;
  move(e);
  drag.value = null;
  if (d.box?.width && d.box.height && Math.abs(e.clientX - d.left) >= 3 && Math.abs(e.clientY - d.top) >= 3) {
    emit("select", d.box);
  }
}
</script>
<template>
  <section class="image-editor" aria-label="图片区域批注">
    <div class="tools">
      <button type="button" class="ghost sm" :disabled="busy || locked" @click="emit('back')"><Icon name="back" :size="14" />返回原文</button>
      <span class="filename" :title="image.label">{{ image.label }}</span>
      <button v-if="zoom > 1 && !readonly" type="button" class="sm" :class="{ primary: pan }" :aria-pressed="pan" :disabled="locked" @click="pan = !pan">{{ pan ? "恢复框选" : "移动" }}</button>
      <button type="button" class="sm" aria-label="缩小图片" :disabled="zoom <= 1" @click="magnify(zoom / 2)">−</button>
      <button type="button" class="ghost sm fit" aria-label="适应窗口" @click="magnify(1)">{{ zoom === 1 ? '适应' : zoom + '×' }}</button>
      <button type="button" class="sm" aria-label="放大图片" :disabled="zoom >= 8" @click="magnify(zoom * 2)">+</button>
    </div>
    <div ref="viewport" class="viewport">
      <div v-if="!failed" class="canvas">
        <div ref="frame" class="sheet" :class="{ pan: panning }" :style="size"
          @pointerdown.prevent="start" @pointermove="move" @pointerup="finish" @pointercancel="drag = null" @lostpointercapture="drag = null">
          <img v-if="originalSrc" :src="originalSrc" :alt="image.label" draggable="false" referrerpolicy="no-referrer" @load="loaded" @error="failed = true">
          <template v-if="natural && !mismatch">
            <div v-for="mark in marks" :key="mark.i" class="region" :class="{ active: !pending && mark.i === selected }" :style="position(mark.region)">
              <button class="pin" type="button" :aria-label="'定位批注 ' + (mark.i + 1)" :disabled="busy || locked"
                @pointerdown.stop @click="emit('locate', mark.i)">{{ mark.i + 1 }}</button>
            </div>
            <div v-if="pending" class="region sketch" :style="position(pending)"></div>
          </template>
        </div>
      </div>
      <p v-if="failed" role="alert">图片加载失败，请返回原文检查图片链接或访问权限。</p>
    </div>
    <p class="hint" role="status">
      <template v-if="mismatch">图片尺寸已变化，旧框已隐藏，请核对原图。</template>
      <template v-else-if="!failed">{{ readonly ? '点击编号查看对应批注' : locked ? '请先添加批注或取消选区' : pan ? '拖动图片查看细节，点「恢复框选」继续' : '拖动框选，点击编号定位批注' }}</template>
      <span v-if="pending">{{ pending.width }} × {{ pending.height }} px</span>
    </p>
  </section>
</template>
<style scoped>
.image-editor { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-width: 0; min-height: 0; }
.tools, .hint { display: flex; align-items: center; gap: 5px; padding: 8px 12px; }
.tools button { flex: none; min-width: 30px; padding: 0 8px; }
.tools .fit { min-width: 44px; }
.filename { flex: 1; min-width: 0; font-size: 12px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; color: var(--text-2); }
.viewport { min-height: 0; min-width: 0; overflow: auto; overscroll-behavior: contain; background: var(--surface-2); }
.viewport p { padding: 18px; }
.canvas { display: flex; width: max-content; min-width: 100%; min-height: 100%; overflow: hidden; }
.sheet { position: relative; flex: none; margin: auto; cursor: crosshair; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.sheet.pan { cursor: grab; }
.sheet.pan:active { cursor: grabbing; }
.sheet img { display: block; width: 100%; height: 100%; max-width: none; max-height: none; pointer-events: none; }
.region { position: absolute; outline: 2px solid #ffb526; outline-offset: -2px; box-shadow: inset 0 0 0 3px #46270066; background: #ffb5261a; pointer-events: none; }
.region.active, .sketch { z-index: 1; outline-color: #3975ff; background: #3975ff26; box-shadow: inset 0 0 0 3px #ffffffcc; }
.sketch { outline-style: dashed; }
.pin { position: absolute; top: 0; left: 0; transform: translate(var(--pin-x), var(--pin-y)); min-height: 22px; min-width: 22px; padding: 0 4px; font-size: 12px; font-weight: 700; color: #281a00; background: #ffbd3d; border: 1px solid white; border-radius: 6px; box-shadow: 0 1px 3px #0004; pointer-events: auto; }
.active .pin { background: #245ce4; color: white; }
.hint { margin: 0; justify-content: space-between; color: var(--muted); font-size: 12px; }
.hint span { flex: none; font-variant-numeric: tabular-nums; }
@media (max-width: 480px) {
  .tools, .hint { padding: 5px 8px; gap: 3px; }
  .tools button { padding: 0 6px; min-height: 32px; }
  .hint { font-size: 11px; }
}
</style>
