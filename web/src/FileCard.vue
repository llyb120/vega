<script setup vapor>
import Icon from "./Icon.vue";
import { fileUrl, formatSize, isVideo, videoUrl } from "./attachments.js";
// A message's attached file: name and size, downloadable once stored (an unsent outbox copy has no blobId yet).
// Stored video files also render an inline HTML5 player alongside the download link.
defineProps({ file: Object, debug: Boolean });
</script>
<template>
  <div v-if="(file.url || file.blobId) && isVideo(file)" class="file-video-wrap">
    <video class="file-video" controls preload="metadata" :src="videoUrl(file, debug)"></video>
    <a class="file-card" :href="fileUrl(file, debug)" :download="file.name" :title="'下载 ' + file.name"><Icon name="file" :size="18" /><span class="file-name">{{ file.name }}</span><small>{{ formatSize(file.size) }}</small><Icon name="download" :size="14" /></a>
  </div>
  <a v-else-if="file.url || file.blobId" class="file-card" :href="fileUrl(file, debug)" :download="file.name" :title="'下载 ' + file.name"><Icon name="file" :size="18" /><span class="file-name">{{ file.name }}</span><small>{{ formatSize(file.size) }}</small><Icon name="download" :size="14" /></a>
  <span v-else class="file-card"><Icon name="file" :size="18" /><span class="file-name">{{ file.name }}</span><small>{{ formatSize(file.size) }}</small></span>
</template>
<style scoped>
.file-video-wrap { display: flex; flex-direction: column; gap: 4px; max-width: 360px; margin-top: 6px; }
.file-video { width: 100%; max-height: 260px; border-radius: var(--r-md); border: 1px solid var(--border); background: #000; }
.file-video-wrap .file-card { margin-top: 0; max-width: 100%; }
.file-card { display: flex; align-items: center; gap: 8px; max-width: 320px; margin-top: 6px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); color: inherit; text-decoration: none; }
a.file-card:hover { border-color: var(--accent); }
.file-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
small { flex: none; color: var(--muted); }
</style>
