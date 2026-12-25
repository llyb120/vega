<script setup vapor>
import {computed,ref,watch} from "vue";
import FileCard from "./FileCard.vue";
import { verificationAnchored } from "./verification-media.js";
import PreviewCard from "./PreviewCard.vue";
const props=defineProps({files:Array,preview:Object,historical:Boolean,focused:Boolean,annotateImage:Function,body:String});
const opened=ref(Boolean(props.focused));
watch(()=>props.focused,value=>{if(value)opened.value=true});
const hasAssets=computed(()=>Boolean(props.preview||props.files?.length));
</script>
<template>
  <details v-if="historical && hasAssets" :open="opened" @toggle="opened=$event.target.open" class="historical-assets">
    <summary>旧版附件<template v-if="files?.length"> · {{ files.length }} 个文件</template><template v-if="preview"> · 网页预览</template></summary>
    <template v-if="opened">
      <PreviewCard v-if="preview" :preview="preview" />
      <div v-if="files?.length" class="step-output-files"><FileCard v-for="(file,index) in files" :key="file.blobId||file.url||index" :file="file" :download-only="verificationAnchored(file,body)" :annotate-image="annotateImage" /></div>
    </template>
  </details>
  <template v-else>
    <PreviewCard v-if="preview" :preview="preview" />
    <div v-if="files?.length" class="step-output-files"><FileCard v-for="(file,index) in files" :key="file.blobId||file.url||index" :file="file" :download-only="verificationAnchored(file,body)" :annotate-image="annotateImage" /></div>
  </template>
</template>
<style scoped>
.historical-assets{min-width:0;color:var(--text-2);font-size:12px;padding:3px 0;}.historical-assets summary{cursor:pointer;color:var(--text-2);font-weight:500;}.step-output-files{min-width:0;}
</style>
