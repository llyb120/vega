<script setup vapor>
import Icon from "./Icon.vue";
const props=defineProps({older:String,newer:String,busy:Boolean,caption:String,label:{type:String,default:"切换版本"}});
const emit=defineEmits(["select"]);
</script>
<template>
 <nav v-if="older||newer" class="revision-buttons" :aria-label="label" @keydown.left.prevent="older&&!busy&&emit('select',older)" @keydown.right.prevent="newer&&!busy&&emit('select',newer)">
  <button type="button" :disabled="busy||!older" aria-label="上一版" title="上一版" @click="emit('select',older)"><Icon name="back" :size="16"/><span class="visually-hidden">上一版</span></button>
  <span v-if="caption" aria-live="polite" class="caption">{{caption}}</span>
  <button type="button" :disabled="busy||!newer" aria-label="下一版" title="下一版" @click="emit('select',newer)"><Icon name="right" :size="16"/><span class="visually-hidden">下一版</span></button>
 </nav>
</template>
<style scoped>
.revision-buttons{display:inline-flex;align-items:center;gap:2px;min-width:0;max-width:100%;color:var(--muted);font-size:12px}.revision-buttons button{display:grid;place-items:center;flex:none;width:44px;min-height:44px;border:0;background:transparent;color:var(--accent-text);padding:0}.revision-buttons button .icon-svg{background:var(--surface-2);border-radius:7px;box-sizing:content-box;padding:4px}.revision-buttons button:disabled{color:var(--muted);opacity:.45}.caption{min-width:0;max-width:135px;overflow-wrap:anywhere;text-align:center}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
</style>
