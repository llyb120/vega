import { createHash } from "node:crypto";
import { check, type User } from "./auth";
import { BOT_SHARE, dialogRow, getShare, historyPublicationGrant, type BotShare } from "./bot-sharing";
import { chatHistory } from "./chat-page";
import type { EmployeeProfile } from "./employee";
import type { Store, Session, Message } from "./store";

// This address is a selector, never a capability or the underlying private DM id.
// Revoking/reissuing a grant or replacing the member session invalidates old links.
export const SHARED_VIEW = "shared-";
const grantKey = (bot: string, uid: string) => bot + ":" + uid;
function viewId(bot: string, owner: string, uid: string, source: string, epoch?: string) {
  const digest = createHash("sha256").update(JSON.stringify([bot,owner,uid,source,epoch])).digest("hex");
  return SHARED_VIEW + digest + "-" + Buffer.from(bot).toString("base64url");
}

type Bot = Pick<EmployeeProfile, "name" | "ownerId">;
type Speaker = Pick<User, "id" | "username" | "disabled" | "role">;

function preview(viewer: User, s: Session, bot?: Bot, share?: BotShare, speaker?: Speaker, epoch?: string) {
  const employeeId = s.employeeId, uid = s.botUserId;
  if (!employeeId || !uid || !bot?.ownerId || !speaker || !share ||
      viewer.role !== "admin" || viewer.disabled || (viewer.id !== bot.ownerId && viewer.id !== uid) ||
      speaker.id !== uid || speaker.disabled || speaker.role === "viewer" ||
      share.employeeId !== employeeId || share.ownerId !== bot.ownerId || s.ownerId !== bot.ownerId ||
      uid === s.ownerId || s.groupId || s.taskId || s.taskGroupId || s.phaseParent || s.phaseRole || s.stageSource) return;
  const member = share.members.find(m => m.userId === uid);
  if (member?.access !== "use" || member.session !== s.id) return;
  return {
    id: viewId(employeeId,bot.ownerId,uid,s.id,epoch), kind:"chat", sharedDialog:true,
    employeeId, employeeName:bot.name, ownerId:bot.ownerId, speakerName:speaker.username,
    title:bot.name + " · 共享沟通 · " + speaker.username, createdAt:s.createdAt,
    ...(viewer.id === bot.ownerId && {model:s.model, scene:s.scene}),
  };
}

export async function sharedDebugCards(store: Store, viewer: User, sessions: Session[], bots: Map<string,Bot>, users: User[]) {
  const speakers = new Map(users.map(u => [u.id,u]));
  const candidates = sessions.filter(s => s.employeeId && s.botUserId && !s.taskId && !s.groupId &&
    (viewer.id === s.botUserId || viewer.id === s.ownerId));
  const cards = new Map<string,NonNullable<ReturnType<typeof preview>>>();
  if (!candidates.length) return cards;
  const [shares, epochs] = await Promise.all([
    store.objectsByIds<BotShare>(BOT_SHARE, [...new Set(candidates.map(s => s.employeeId!))]),
    store.objectsByIds<string>("bot-history-grant", candidates.map(s => grantKey(s.employeeId!,s.botUserId!))),
  ]);
  for (const s of candidates) {
    const bot = s.employeeId!, uid = s.botUserId!;
    const card = preview(viewer,s,bots.get(bot),shares.get(bot),speakers.get(uid),epochs.get(grantKey(bot,uid)));
    if (card) cards.set(s.id,card);
  }
  return cards;
}

async function resolve(store: Store, viewer: User, key: string) {
  const encoded = /^shared-[a-f0-9]{64}-([a-zA-Z0-9_-]{1,256})$/.exec(key)?.[1];
  if (!encoded || viewer.role !== "admin" || viewer.disabled) return;
  const id = Buffer.from(encoded,"base64url").toString("utf8");
  const bot = id === "default" ? await store.get<EmployeeProfile|undefined>("employee",undefined)
    : await store.object<EmployeeProfile>("employee",id);
  if (!bot?.ownerId) return;
  const share = await getShare(store,{id,ownerId:bot.ownerId});
  if (share?.employeeId !== id) return;
  const candidates = share.members.filter(m => m.access === "use" && m.session &&
    (viewer.id === bot.ownerId || m.userId === viewer.id));
  const epochs = await store.objectsByIds<string>("bot-history-grant",candidates.map(m => grantKey(id,m.userId)));
  const member = candidates.find(m => viewId(id,bot.ownerId,m.userId,m.session!,epochs.get(grantKey(id,m.userId))) === key);
  if (!member?.session) return;
  const source = member.session;
  const [session,speaker] = await Promise.all([
    store.session(source).catch(()=>undefined),
    store.one("SELECT id,username,role,disabled FROM web_users WHERE id=?",member.userId),
  ]);
  if (!session || session.id !== source) return;
  const card = preview(viewer,session,bot,share,speaker as Speaker,epochs.get(grantKey(id,member.userId)));
  if (card?.id === key) return {card,source,uid:member.userId};
}

// Same human-facing text as the experience view. Never forward tool arguments,
// reasoning, provider diagnostics, action tokens, paths or raw attachment grants.
function visible(rows: Message[]) {
  return rows.flatMap(m => {
    if (m.runtime || m.privateResultRef || (m.calls?.length && !m.displayText)) return [];
    const [item] = dialogRow(m);
    if (!item) return [];
    const text = item.text || item.stepText || (item.files.length || item.images?.length ? "（附件）" : "");
    return text ? [{seq:item.seq, at:item.at, role:item.role, text, ...(item.error && {error:true})}] : [];
  });
}

export async function sharedDebugPage(store: Store, viewer: User, key: string, query: URLSearchParams) {
  const missing = "Debug session not found";
  check([...query.keys()].every(k => ["limit","before","after"].includes(k)),404,missing);
  const scope = await resolve(store,viewer,key);
  check(scope,404,missing);
  const {card,source,uid} = scope;
  const checkGrant = () => historyPublicationGrant(store,card.employeeId,card.ownerId,uid,source);
  const grant = await checkGrant();
  check(grant,404,missing);
  const params = new URLSearchParams(query);
  if (!params.has("limit") && !params.has("after")) params.set("limit","60");
  let page = await chatHistory(store,source,params);
  let messages = visible(page.messages);
  // Skip hidden-only windows so a long sequence of tool receipts cannot mask older errors.
  while (!messages.length && !params.has("after") && page.hasMore && page.messages[0]?.seq) {
    params.set("before",String(page.messages[0].seq));
    page = await chatHistory(store,source,params);
    messages = visible(page.messages);
  }
  check(await checkGrant() === grant && (await resolve(store,viewer,key))?.source === source,404,missing);
  return {session:card, messages, hasMore:page.hasMore, lastSeq:page.lastSeq, canWrite:false};
}
