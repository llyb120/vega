<script setup vapor>
import {computed,onBeforeUnmount,ref} from "vue";
import {originalRasterMime,readOriginalRaster} from "./original-raster.js";
const props=defineProps({name:String,url:String,zip:Boolean});
const raster=computed(()=>originalRasterMime(props.name,props.url)),dialog=ref(null),src=ref(""),error=ref(""),busy=ref(false);
let controller,dead=false;
function clear(){controller?.abort();if(src.value)URL.revokeObjectURL(src.value);src.value="";busy.value=false;}
function close(){clear();dialog.value?.close();}
onBeforeUnmount(()=>{dead=true;clear();});
async function preview(){
 clear();controller=new AbortController();const signal=controller.signal;error.value="";busy.value=true;
 dialog.value.showModal();
 try{const result=await readOriginalRaster(props.name,props.url,signal);if(dead||signal.aborted)URL.revokeObjectURL(result);else src.value=result;}
 catch(e){if(!dead&&!signal.aborted)error.value=e.message;}
 finally{if(!dead&&!signal.aborted)busy.value=false;}
}
</script>
<template>
 <div class="original-file">
  <a :href="url" target="_blank" rel="noopener noreferrer">{{zip?"下载原版网页（ZIP） · ":url.startsWith("/preview/")?"打开原网页预览 · ":""}}{{name}}</a>
  <button v-if="raster" type="button" class="ghost" @click="preview">预览图片</button>
  <dialog v-if="raster" ref="dialog" aria-label="原版图片预览" @cancel.prevent="close">
   <header><strong>{{name}}</strong><button type="button" class="ghost" @click="close">关闭预览</button></header>
   <p v-if="busy">正在读取原图…</p><p v-if="error" role="alert">{{error}}</p>
   <img v-if="src&&!error" :src="src" :alt="name" @error="error='此原件无法解码，请下载原附件。'"/>
  </dialog>
 </div>
</template>
<style scoped>
.original-file{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}.original-file a{max-width:100%;overflow-wrap:anywhere}.original-file button{min-height:44px}dialog{padding:14px;width:min(900px,94vw);max-height:90dvh;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:var(--r-lg)}dialog::backdrop{background:#101a2a70}header{display:flex;justify-content:space-between;gap:8px;align-items:center}header strong{overflow-wrap:anywhere;min-width:0}img{display:block;max-width:100%;max-height:72dvh;object-fit:contain;margin:auto}
</style>
