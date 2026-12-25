import { avatarBubble, resolvePixelAvatar } from "../../shared/employee-avatars";

// 我发出的消息跟随对方的头像色，让每位热心市民的对话各有辨识度。
export function dialogTint(avatar, employeeId) {
  const pixel = resolvePixelAvatar(avatar, employeeId);
  const color = avatarBubble(avatar, employeeId);
  return {
    "--bubble-tint-bg": color.fill,
    "--bubble-tint-ink": color.ink,
    "--bubble-tint-hex": pixel.color === "black" ? "#ffffff" : pixel.hex,
    "--bubble-tint-mix": pixel.color === "black" ? "10%" : "24%",
    "--bubble-tint-ring": pixel.color === "black" ? "18%" : "42%",
  };
}

// Only authenticated attachments or embedded raster images can be passed to
// ChatMessage. No file paths, session IDs, interactive cards or live cursors.
function media(items, images = false) {
  const result = [];
  for (const item of items || []) {
    if (/^\/api\/(files|blobs)\//.test(item?.url)) result.push(item);
    else if (item?.blobId) result.push({ ...item, url: "/api/blobs/" + encodeURIComponent(item.blobId) });
    else if (images && /^image\/(?:png|jpeg|gif|webp|avif)$/i.test(item?.mime) && item.data) {
      result.push({ mime: item.mime, data: item.data });
    }
  }
  return result;
}

export function dialogMessage(row) {
  const stepOutput = row.legacyStep || (row.step || row.stepText || row.stepPreview ? {
    step: row.stepNumber, label: row.step, text: row.stepText, preview: row.stepPreview,
  } : undefined);
  return {
    archiveRow: row, role: row.role, text: row.text, at: row.at, error: row.error,
    ...(row.versionPeer && row.versionScope ? {
      versionScope:row.versionScope, topicTaskId:row.versionPeer.topicTaskId,
      deliveryVersion:row.versionPeer.deliveryVersion, deliveryVersionHistory:row.versionPeer.deliveryVersionHistory,
      requirementNoticeVersion:row.versionPeer.requirementNoticeVersion,
      deliveryVersionSettled:row.versionPeer.deliveryVersionSettled, taskNoticeId:row.versionPeer.taskNoticeId,
      chatVersionPeers:row.versionPeers, chatVersionAlias:row.versionPeer.chatVersionAlias,
    } : {}),
    stepOutput, preview: row.preview, sticker: row.sticker,
    ...(Array.isArray(row.bubbleParts) && row.bubbleParts.length >= 2 ? { bubbleParts: row.bubbleParts } : {}),
    files: media(row.files), images: media(row.images, true),
  };
}

// Group sequences belong to their own room. Keep them off the live message
// object so read receipts, quote jumps, pending sends and task actions only
// ever refer to the current DM. An archive's offset from the end is stable.
export function archivePage(page, offset) {
  return page.map((row, i) => ({
    ...dialogMessage(row), archiveKey: "archive:" + (offset + page.length - i),
  }));
}

// Existing owner DMs can predate a group. Merge by time without sorting
// the live stream (it also contains local sends and folded deliveries).
/** @returns {any[]} */
export function dialogTimeline(live, archive, liveStart, archiveMore, references = []) {
  if (!archive.length) return live;
  const rows = [];
  let i = 0;
  while (i < archive.length && (archive[i].at || 0) < liveStart) i++;
  const archiveStart = archiveMore ? archive[0].at || 0 : 0;
  for (const message of live) {
    // Only show the contiguous portion covered by both loaded windows.
    // Directly fetched quote targets outside the window must stay visible.
    if (message.at && message.at < archiveStart && message.at >= liveStart && message.seq &&
        !references.some(ref => ref.seq === message.seq || message.foldedSeqs?.includes(ref.seq))) continue;
    while (i < archive.length && (archive[i].at || 0) <= (message.at || Infinity)) rows.push(archive[i++]);
    rows.push(message);
  }
  while (i < archive.length) rows.push(archive[i++]);
  return rows;
}
