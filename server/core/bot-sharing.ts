import { createHash,randomUUID } from "node:crypto";
import { chatVersionIndex } from "./chat-version-index";
import { chatVersionPeer, chatVersionKind } from "../../shared/chat-version-cards";
import { stepRevisionDisplay } from "./step-revision-display";
import { projectChatSticker } from "../../shared/employee-stickers";
import { check } from "./auth";
import { BOT_ARCHIVE, BOT_SHARE, botMigration, migrationForGroup, type Archive, type MigratedGrant } from "./bot-group-migration";
export { BOT_ARCHIVE, BOT_SHARE } from "./bot-group-migration";
import type { FileRef } from "./attachments";
import type { Employee, Task } from "./employee";
import type { Group } from "./groups";
import { parseMentions } from "./names";
import type { Message, Session, Store } from "./store";

export type BotMember = {
  userId: string;
  access: "use" | "read" | "revoked";
  settings?: boolean;
  principles?: boolean;
  skills?: boolean;
  mcp?: boolean;
  browser?: boolean;
  session?: string;
  migration?: { id: string; access: "use" | "read"; groups: string[] };
};
export type BotShare = {
  ownerId: string;
  employeeId: string;
  migrationId?: string;
  members: BotMember[];
  sources: string[];
  /** Stable display labels for this BOT's archives, keyed by original group ID. */
  sourceLabels?: Record<string, string>;
};
type Viewer = { id: string; role: string };
type Profile = { id: string; ownerId: string; name: string; cwd: string; chatSession?: string };
type ArchivedMedia = { employeeId: string; ownerId: string; userId: string }[];
type MarkedMedia = { migrationId: string; urls: Record<string, ArchivedMedia> };
type MediaIndex = MarkedMedia | Record<string, ArchivedMedia>;
type DialogIndex = { migrationId: string; seqs: number[] } | number[];
export async function canReadArchiveMedia(store: Store, groupId: string, url: string, user: Viewer) {
  const archive = await store.object<Archive>(BOT_ARCHIVE, groupId);
  if (!archive) return false;
  const data = await store.object<MediaIndex>("bot-group-media", groupId);
  if (!data || (archive.migration && data.migrationId !== archive.migration.id)) return false;
  const media = archive.migration ? (data as MarkedMedia).urls : data as Record<string, ArchivedMedia>;
  for (const ref of media?.[url] || []) {
    if (user.id === ref.ownerId) return true;
    if (user.id !== ref.userId || user.role === "viewer") continue;
    const share = await store.object<BotShare>(BOT_SHARE, ref.employeeId);
    if (share?.ownerId === ref.ownerId && share.sources.includes(groupId) && share.members.some(m => m.userId === user.id && m.access === "use")) return true;
  }
  return false;
}

const archiveKey = (groupId: string, bot: string, user: string) => [groupId, bot, user].join(":");

export function memberPermissions(member?: Pick<BotMember, "access" | "settings" | "principles" | "skills" | "mcp" | "browser">) {
  const canUse = member?.access === "use";
  return {
    settings: canUse && !!member?.settings,
    principles: canUse && (member?.principles !== undefined ? !!member.principles : !!member?.settings),
    skills: canUse && !!member?.skills,
    mcp: canUse && !!member?.mcp,
    browser: canUse && !!member?.browser,
  };
}

export function botAccess(profile: Pick<Profile, "id" | "ownerId">, share: BotShare | undefined, viewer: Viewer) {
  const mine = !!viewer.id && profile.ownerId === viewer.id;
  const member = !mine && share?.ownerId === profile.ownerId && share.employeeId === profile.id
    ? share.members.find(m => m.userId === viewer.id && m.access !== "revoked") : undefined;
  const writable = viewer.role !== "viewer" && (mine || member?.access === "use");
  const perms = memberPermissions(member);
  return {
    mine, member, writable, visible: mine || !!member,
    readOnly: !mine && !!member && !writable,
    settings: writable && (mine || perms.settings),
    principles: writable && (mine || perms.principles),
    skills: writable && (mine || perms.skills),
    mcp: writable && (mine || perms.mcp),
    browser: writable && (mine || perms.browser),
  };
}

export async function getShare(store: Store, profile: Pick<Profile, "id" | "ownerId">) {
  const share = await store.object<BotShare>(BOT_SHARE, profile.id);
  return share?.ownerId === profile.ownerId ? share : undefined;
}

export async function activeBotMember(store: Store, employeeId: string, userId: string, sessionId?: string) {
  const profile = employeeId === "default" ? await store.get<Profile | undefined>("employee", undefined)
    : await store.object<Profile>("employee", employeeId);
  if (!profile?.ownerId) return false;
  const share = await getShare(store, profile);
  const member = share?.members.find(m => m.userId === userId);
  return !!member && member.access !== "revoked" &&
    (!sessionId || (member.access === "use" && member.session === sessionId));
}

/** Execution runs as the BOT owner. Resolve the participant's current human
 * grant and exact private conversation before sharing historical results. */
export async function canUseHistoryDialog(store:Store,employee:string,actor:string|undefined,dialog:string|undefined) {
  if(!actor || !dialog) return false;
  const [member,user]=await Promise.all([activeBotMember(store,employee,actor,dialog),
    store.one("SELECT role,disabled FROM web_users WHERE id=?",actor)]);
  return !!(member && user && !user.disabled && user.role!=="viewer");
}

/** Current authenticated history-reader incarnation, not a bearer grant. It
 * is checked again after retrieving a page; the token never leaves the host. */
export async function historyPublicationGrant(store:Store,employee:string,owner:string,actor:string,dialog?:string) {
  const profile=employee==="default"?await store.get<Profile|undefined>("employee",undefined):await store.object<Profile>("employee",employee);
  if(!profile||profile.ownerId!==owner)return;
  const user=await store.one("SELECT role,disabled FROM web_users WHERE id=?",actor);
  if(!user||user.disabled||user.role==="viewer")return;
  if(actor===owner)return "owner:"+owner+":"+user.role;
  if(!dialog)return;
  const share=await getShare(store,profile),member=share?.members.find(m=>m.userId===actor);
  if(member?.access!=="use"||member.session!==dialog)return;
  const session=await store.session(dialog).catch(()=>undefined);
  if(!session||session.employeeId!==employee||session.ownerId!==owner||session.botUserId!==actor||session.taskId||session.groupId||session.phaseRole)return;
  const epoch=await store.object<string>("bot-history-grant",employee+":"+actor);
  return JSON.stringify([actor,dialog,user.role,epoch||"legacy",member.migration?.id||null]);
}

export async function changeShare(employee: Employee, viewer: Viewer, input: Record<string, unknown>) {
  const store = employee.store;
  return store.transaction(async () => {
    const p = await employee.profile();
    const { userId, access, settings, principles, skills, mcp, browser } = input;
    const owner = viewer.role !== "viewer" && viewer.id === p.ownerId;
    const leaving = !!viewer.id && viewer.id !== p.ownerId && userId === viewer.id && access === "revoked";
    check(owner || leaving, 403, "只有原主人可以管理共享");
    check(typeof userId === "string" && !!userId && userId !== p.ownerId &&
      (access === "use" || access === "read" || access === "revoked"), 400, "共享对象或权限无效");
    for (const flag of [settings, principles, skills, mcp, browser]) {
      check(flag === undefined || typeof flag === "boolean", 400, "共享权限配置无效");
    }
    const user = await store.one("SELECT id,username,role,disabled FROM web_users WHERE id=?", userId);
    check(access === "revoked" || (user && !user.disabled), 404, "用户不可用");
    check(access !== "use" || user?.role !== "viewer", 403, "只读账号仅可查看任务");
    const share: BotShare = await getShare(store, p) ?? { employeeId: p.id, ownerId: p.ownerId, members: [], sources: [] };
    let member = share.members.find(m => m.userId === userId);
    if (leaving) {
      check(share.employeeId === p.id && !!member && member.access !== "revoked", 404, "没有此共享成员");
    }
    const prev = memberPermissions(member);
    if (!member) {
      check(access !== "revoked", 404, "没有此共享成员");
      share.members.push(member = { userId, access });
    }
    // Explicit choices supersede an automatic grant, even at the same level.
    delete member.migration;
    member.access = access;
    if (access === "use") {
      const legacySettingsOnly = settings !== undefined && principles === undefined && skills === undefined && mcp === undefined && browser === undefined;
      member.settings = settings !== undefined ? settings === true : prev.settings;
      member.principles = principles !== undefined ? principles === true : legacySettingsOnly ? settings === true : prev.principles;
      member.skills = skills !== undefined ? skills === true : prev.skills;
      member.mcp = mcp !== undefined ? mcp === true : prev.mcp;
      member.browser = browser !== undefined ? browser === true : prev.browser;
    } else {
      member.settings = false;
      member.principles = false;
      member.skills = false;
      member.mcp = false;
      member.browser = false;
    }
    await store.save(BOT_SHARE, p.id, share);
    // Continuations of a published-history read must never survive a
    // revocation/regrant (even if the same DM session is reused).
    await store.save("bot-history-grant",p.id+":"+userId,randomUUID());
    if (access === "revoked") await store.remove("bot-alerts", p.id + ":" + userId);
    return member;
  });
}

/** Member DMs never replace the owner's chatSession. The model runs as this BOT,
 * while the authenticated speaker, read cursor, attachments and thread are separate. */
export async function botDialog(employee: Employee, viewer: Viewer) {
  const profile = await employee.profile();
  if (profile.ownerId === viewer.id) return employee.chat(viewer.id);
  const store = employee.store;
  const current = botAccess(profile, await getShare(store, profile), viewer);
  check(current.writable, 403, "没有私聊权限");
  if (current.member?.session && await store.hasSession(current.member.session)) return store.session(current.member.session);
  // Existing task notification paths use presence of an owner chat to decide if a BOT has a chat surface.
  if (!profile.chatSession) await employee.chat(profile.ownerId);
  return store.transaction(async () => {
    const share = await getShare(store, profile);
    const { writable, member } = botAccess(profile, share, viewer);
    check(share && member && writable, 403, "没有私聊权限");
    if (member.session && await store.hasSession(member.session)) return store.session(member.session);
    const session = await store.newSession({
      employeeId: profile.id, ownerId: profile.ownerId, botUserId: viewer.id, cwd: profile.cwd, title: profile.name,
    });
    member.session = session.id;
    await store.save(BOT_SHARE, profile.id, share);
    return session;
  });
}

export async function taskDialogSource(store: Store, profile: Pick<Profile, "ownerId" | "chatSession" | "id">, task: Task) {
  const session = task.chatSource?.session;
  if (!session || task.group) return;
  if (session === profile.chatSession) return { session, userId: profile.ownerId };
  const member = (await getShare(store, profile))?.members.find(m => m.session === session && m.access === "use");
  if (member) return { session, userId: member.userId };
}

export function taskCreator(task: Pick<Task, "creatorId" | "group">, ownerId: string) {
  return task.creatorId || (task.group?.requester.kind === "user" ? task.group.requester.id : ownerId);
}

/** A task runs as the owner, but the relationship belongs to the person who asked. */
export function taskConversationUser(task: Pick<Task, "creatorId" | "group">, ownerId: string) {
  if (task.group) return task.group.requester.kind === "user" ? task.group.requester.id : undefined;
  return taskCreator(task, ownerId) || undefined;
}

export function taskTag(task: Pick<Task, "tag" | "group">, share?: BotShare) {
  // An explicit empty tag is an intentional removal of the default group tag.
  if (task.tag !== undefined) return task.tag;
  const group = task.group;
  return group && share?.sources.includes(group.groupId) ? share.sourceLabels?.[group.groupId] ?? group.name : "";
}
/** Store-backed display tag only. A current workspace tag or title is never
 * substituted for a missing original task tag. The legacy group mapping is
 * the existing authorized task-tag rule, not a new association. */
export function visibleTaskTag(task: Pick<Task,"tag"|"group">,share?:BotShare):string|undefined{
 const value=taskTag({...task,tag:typeof task.tag==="string"?task.tag:undefined},share);
 if(typeof value!=="string"||!value.trim()||/[\r\n\0-\x1f\x7f]/.test(value)||Array.from(value.trim()).length>40)return;
 return value.trim();
}
export function taskTagFields(task:Pick<Task,"tag"|"group">,share?:BotShare):{tag?:string}{
 const tag=visibleTaskTag(task,share);return tag?{tag}:{};
}
export function cleanTag(input: unknown) {
  check(typeof input === "string" && !/[\r\n\0-\x1f\x7f]/.test(input) && [...input.trim()].length <= 40, 400, "标签须为单行，最多 40 字");
  return input.trim();
}
// The active tag is BOT-wide routing metadata, not part of a member's DM.
const BOT_ACTIVE_TAG = "bot-active-tag";
const botTagKey = (profile: Pick<Profile, "id" | "ownerId">) => JSON.stringify([profile.ownerId, profile.id]);

/** Undefined means never configured; an empty string is an explicit clear.
 * Read the legacy owner DM only, never a shared member DM. The fallback is
 * read-only, so a migration cannot overwrite a more recent owner setting. */
export async function configuredBotTag(store: Store, profile: Pick<Profile, "id" | "ownerId" | "chatSession">): Promise<string | undefined> {
  if (!profile.ownerId) return undefined;
  const current = await store.object<{ tag: string }>(BOT_ACTIVE_TAG, botTagKey(profile));
  if (typeof current?.tag === "string") return current.tag;
  if (!profile.chatSession) return undefined;
  const legacy = await store.object<{ tag: string }>("bot-tag", profile.chatSession);
  if (typeof legacy?.tag !== "string") return undefined;
  const dialog = await store.session(profile.chatSession).catch(() => undefined);
  return dialog?.ownerId === profile.ownerId && dialog.employeeId === profile.id &&
    !dialog.botUserId && !dialog.taskId && !dialog.groupId ? legacy.tag : undefined;
}
export async function currentTag(store: Store, profile: Pick<Profile, "id" | "ownerId" | "chatSession">) {
  return (await configuredBotTag(store, profile)) ?? "";
}
const BOT_TAG_CATALOG = "bot-tag-catalog";
type BotTagEntry = { tag: string; order: number; createdAt?: number };
type BotTagProfile = Pick<Profile, "id" | "ownerId" | "chatSession">;
type BotTagCatalog = { entries: BotTagEntry[] };

/** Label identity belongs to owner+BOT, not to each tagged task. Keep its
 * first actual owner creation time. Legacy labels have unknown creation time;
 * record their stable earliest-known task order once, without fabricating it. */
export async function botTagCatalog(store: Store, profile: BotTagProfile, share?: BotShare, visibleTags: readonly string[] = [], create?: string) {
  if (!profile.ownerId) return new Map<string, BotTagEntry>();
  const key = botTagKey(profile);
  const known = await store.object<BotTagCatalog>(BOT_TAG_CATALOG, key);
  const knownEntries = new Map((known?.entries || []).map(entry => [entry.tag, entry]));
  if (known && !visibleTags.some(tag => tag && !knownEntries.has(tag)) && (!create || knownEntries.has(create))) return knownEntries;
  return store.transaction(async () => {
    const saved = await store.object<BotTagCatalog>(BOT_TAG_CATALOG, key);
    const entries = new Map((saved?.entries || []).map(entry => [entry.tag, entry]));
    let lastOrder = (saved?.entries || []).reduce((n, e) => Math.max(n, e.order), 0), changed = !saved;
    const add = (tag: string, createdAt?: number) => {
      if (!tag || entries.has(tag)) return;
      entries.set(tag, { tag, order: ++lastOrder, ...(createdAt !== undefined && { createdAt }) });
      changed = true;
    };
    // Only first access or discovery of a missing name needs historical rows.
    // Subsequent task creation, activity, settings and read-only projections
    // do not touch its ordering. A previously unknown legacy name is not new.
    if (!saved || visibleTags.some(tag => tag && !entries.has(tag)) || create && !entries.has(create)) {
      const seeds = await store.employeeTaskTagSeeds(profile.id);
      for (const seed of seeds) {
        const tag = seed.tag !== null && seed.tag !== undefined ? seed.tag :
          seed.groupId && share?.sources.includes(seed.groupId) ? share.sourceLabels?.[seed.groupId] ?? seed.groupName : "";
        if (typeof tag === "string") add(tag);
      }
      const active = await configuredBotTag(store, profile);
      if (active) add(active);
      for (const tag of visibleTags) add(tag);
    }
    if (create) add(create, Date.now());
    if (changed) await store.save(BOT_TAG_CATALOG, key, { entries: [...entries.values()] });
    return entries;
  });
}
export async function registerBotTag(store: Store, profile: BotTagProfile, tag: string, share?: BotShare, previousTags: readonly string[] = []) {
  // Clearing an active tag or removing all its task assignments is not a
  // label deletion. Seed any preexisting identity before changing it.
  await botTagCatalog(store, profile, share, previousTags, tag || undefined);
}
export async function dropBotTag(store: Store, profile: Pick<Profile, "id" | "ownerId">) {
  await store.remove(BOT_ACTIVE_TAG, botTagKey(profile));
  await store.remove(BOT_TAG_CATALOG, botTagKey(profile));
}
export async function tagCommand(employee: Employee, session: Session, viewer: Viewer, input: Record<string, any>) {
  const match = typeof input.text === "string" && /^\/tag(?:\s+([\s\S]*))?$/i.exec(input.text.trim());
  if (!match) return;
  const store = employee.store;
  check(!input.images?.length && !input.files?.length && !input.taskRefs?.length && input.quoteSeq == null, 400, "请单独发送标签命令");
  const tag = cleanTag(match[1] || "");
  const next = tag.toLowerCase() === "clear" ? "" : tag;
  return store.transaction(async () => {
    const profile = await employee.profile();
    const access = botAccess(profile, await getShare(store, profile), viewer);
    const expected = access.mine ? profile.chatSession : access.member?.session;
    check(access.writable && expected === session.id && session.employeeId === profile.id &&
      session.ownerId === profile.ownerId && !session.taskId && !session.groupId, 403, "没有私聊权限");
    check(!tag || access.mine, 403, "只有 Bot 原主人可以设置或清除标签；发送 /tag 可查看当前标签");
    if (input.clientMessageId) {
      const previous = await store.clientMessage(session.id, viewer.id, input.clientMessageId);
      if (previous) {
        check(previous.notice && previous.tagCommand === tag, 409, "消息 ID 已用于其他内容");
        return { id: session.id, seq: previous.seq, tag: await currentTag(store, profile), changed: false };
      }
    }
    if (tag) {
      await registerBotTag(store, profile, next, await getShare(store, profile), [await currentTag(store, profile)]);
      await store.save(BOT_ACTIVE_TAG, botTagKey(profile), { tag: next });
    }
    const value = tag ? next : await currentTag(store, profile);
    const saved = await store.append(session.id, {
      role: "assistant", notice: true, actorId: viewer.id, tagCommand: tag, clientMessageId: input.clientMessageId,
      ...(input.topicTaskId && { topicTaskId: input.topicTaskId }),
      text: value ? "新任务共享标签 · " + value : "新任务不加标签",
    });
    return { id: session.id, seq: saved.seq, tag: value, changed: !!tag };
  });
}

/** Explicit mentions, replies and task references can identify multiple recipients.
 * Only infer a missing recipient when the room itself has a single possible one. */
export function indexGroupDialogs(rows: readonly Readonly<Message>[], tasks: { employee: string; task: Task }[],
  bots: Pick<Profile, "id" | "ownerId" | "name">[], group: Pick<Group, "users" | "employees">) {
  const { users } = group;
  const botIds = new Set(bots.map(b => b.id)), members = new Set(users);
  // An old multi-user room can now list just its owner after people have left.
  // Evidence of other speakers must disable implicit assignment of unlinked turns.
  const foreign = (author?: Message["author"]) => author &&
    !(author.kind === "user" ? members : botIds).has(author.id);
  const personal = users.length === 1 && bots.length === group.employees.length &&
    bots.every(b => b.ownerId === users[0]) &&
    !tasks.some(({ employee, task }) => !botIds.has(employee) || foreign(task.group?.requester)) &&
    !rows.some(row => foreign(row.author) || foreign(row.quote?.author) || (row.actorId && !members.has(row.actorId)));
  const soleBot = personal && bots.length === 1 ? bots[0].id : undefined;
  const bySeq = new Map(rows.map(m => [m.seq, m]));
  const index = new Map<string, Map<string, Set<number>>>();
  const taskById = new Map(tasks.map(t => [t.task.id, t]));
  function add(bot: string, user: string | undefined, seq?: number) {
    if (!seq || !user || !botIds.has(bot) || !members.has(user)) return;
    if (!index.has(bot)) index.set(bot, new Map());
    const map = index.get(bot)!;
    if (!map.has(user)) map.set(user, new Set());
    map.get(user)!.add(seq);
  }
  const sender = (row?: Readonly<Message>) => {
    if (row?.role !== "user") return;
    if (personal && !row.author && row.actorId === users[0]) return row.actorId;
    if (row.author?.kind === "user" && (!row.actorId || row.actorId === row.author.id)) return row.author.id;
  };
  for (const { employee, task } of tasks) {
    for (const seq of task.group?.sourceSeqs || []) add(employee, sender(bySeq.get(seq)), seq);
  }
  for (const row of rows) {
    if (!row.seq || row.notice) continue;
    const source = bySeq.get(row.replyToSeq ?? row.quote?.seq);
    const user = sender(row);
    const taskId = row.topicTaskId || (row.tasks?.length === 1 ? row.tasks[0].id : undefined) || row.quote?.taskId;
    const linked = taskId ? taskById.get(taskId) : undefined;
    if (user) {
      if (soleBot) add(soleBot, user, row.seq);
      if (source?.author?.kind === "employee") add(source.author.id, user, row.seq);
      if (linked) add(linked.employee, user, row.seq);
      for (const ref of row.taskRefs || []) add(taskById.get(ref.id)?.employee || "", user, row.seq);
      for (const hit of parseMentions(row.text || "", bots)) add(hit.id, user, row.seq);
    } else if (row.role === "assistant" && row.author?.kind === "employee") {
      const bot = row.author.id;
      if (personal) add(bot, users[0], row.seq);
      const who = sender(source);
      if (who && source) {
        add(bot, who, source.seq);
        add(bot, who, row.seq);
      } else if (linked?.employee === bot && (row.groupEvent === "receipt" || row.delivery || row.progress || row.stepOutput || !row.replyToSeq)) {
        const requester = linked.task.group?.requester;
        if (requester?.kind === "user") add(bot, requester.id, row.seq);
      }
    }
  }
  return index;
}

// A BOT previously used only in groups may have no owner DM. Establish it before
// jobs resume: a nested chat creation during a task update can lose its session
// pointer when the outer update writes back the old employee profile.
async function ensureOwnerDialog(store: Store, bot: Profile, botMigrationId?: string) {
  if (bot.chatSession) return;
  const current = bot.id === "default" ? await store.get<Profile | undefined>("employee", undefined)
    : await store.object<Profile>("employee", bot.id);
  if (!current || current.ownerId !== bot.ownerId || current.chatSession) return;
  const session = await store.newSession({
    title: current.name, cwd: current.cwd, ownerId: current.ownerId, employeeId: bot.id, botMigrationId,
  });
  current.chatSession = session.id;
  if (bot.id === "default") await store.put("employee", current);
  else await store.save("employee", bot.id, current);
  return session.id;
}

/** One BOT can belong to several rooms with identical names and people. Keep
 * stable names for history and the task panel without editing the original rows. */
async function indexSourceLabels(store: Store, groups: Group[]) {
  if (groups.length < 2) return;
  const byId = new Map(groups.map(g => [g.id, g]));
  const shares = await store.objectsByIds<BotShare>(BOT_SHARE, groups.flatMap(g => g.employees.map(e => e.id)));
  for (const bot of shares.values()) {
    if (bot.sources.length < 2 || bot.sources.every(id => bot.sourceLabels?.[id])) continue;
    await store.transaction(async () => {
      const share = await store.object<BotShare>(BOT_SHARE, bot.employeeId);
      if (!share || share.ownerId !== bot.ownerId) return;
      const labels = share.sourceLabels ??= {};
      const sources = share.sources.map(id => byId.get(id)).filter((g): g is Group => !!g)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      // Never assign an automatic suffix that is another group's real name.
      const reserved = new Set(sources.map(g => g.name));
      const used = new Set(Object.values(labels));
      for (const source of sources) {
        if (labels[source.id]) continue;
        let label = source.name;
        if (used.has(label)) {
          let n = 2;
          do {
            const suffix = "（" + n++ + "）";
            label = [...source.name].slice(0, 40 - suffix.length).join("") + suffix;
          } while (used.has(label) || reserved.has(label));
        }
        labels[source.id] = label;
        used.add(label);
      }
      await store.save(BOT_SHARE, share.employeeId, share);
    });
  }
}

/** Keep old groups, messages, work sessions and task IDs unmodified.
 * A committed archive marker prevents re-grants. */
export async function migrateBotGroups(store: Store) {
  if ((await botMigration(store))?.rolledBackAt) return;
  const groups = await store.objects<Group>("group");
  const archives = await store.objectsByIds<Archive>(BOT_ARCHIVE, groups.map(g => g.id));
  let roles: Map<string, string> | undefined;
  for (const group of groups) {
    // Early upgrades already archived some personal groups without indexing
    // unaddressed turns. Repair those indexes once, without replaying any grants.
    const personal = group.users.length === 1 && group.employees.length > 0 &&
      group.employees.every(e => e.ownerId === group.users[0]);
    const archive = archives.get(group.id);
    if (archive && (!personal || archive.ownerDialogsIndexed)) continue;
    const profiles = await store.objectsByIds<Profile>("employee", group.employees.map(e => e.id));
    if (group.employees.some(e => e.id === "default")) {
      const p = await store.get<Profile | undefined>("employee", undefined);
      if (p) profiles.set("default", p);
    }
    const bots = group.employees.flatMap(entry => {
      const p = profiles.get(entry.id);
      return p?.ownerId && p.ownerId === entry.ownerId && group.users.includes(p.ownerId) ? [p] : [];
    });
    const tasks = (await store.employeeGroupTasks(group.id)).flatMap(row => {
      const task = JSON.parse(row.data) as Task;
      return task.group?.groupId === group.id ? [{ employee: row.employee, task }] : [];
    });
    const rows = (await store.sharedMessages(group.session)).rows;
    const index = indexGroupDialogs(rows, tasks, bots, group);
    const media: Record<string, ArchivedMedia> = {};
    const bySeq = new Map(rows.map(row => [row.seq, row]));
    for (const bot of bots) for (const [userId, seqs] of index.get(bot.id) || []) {
      for (const seq of seqs) {
        const row = bySeq.get(seq);
        if (!row) continue;
        const output = typeof row.stepOutput === "object" ? row.stepOutput : undefined;
        for (const file of [...(row.files || []), ...(row.images || []), ...(output?.files || [])]) {
          const url = file.url || (file.blobId && "/api/blobs/" + file.blobId);
          if (url?.startsWith("/api/")) (media[url] ||= []).push({ employeeId: bot.id, ownerId: bot.ownerId, userId });
        }
      }
    }
    if (!personal && !roles) roles = new Map((await store.all("SELECT id,role FROM web_users")).map(row => [row.id, row.role]));
    await store.transaction(async () => {
      const marker = await store.object<Archive>(BOT_ARCHIVE, group.id);
      if (marker && (!personal || marker.ownerDialogsIndexed)) return;
      // Never guess ownership for archives from a build without provenance.
      const batch = marker ? undefined : await migrationForGroup(store);
      if (batch?.rolledBackAt) return;
      const record: Archive = marker ?? { session: group.session, name: group.name, through: rows.at(-1)?.seq || 0 };
      if (batch) record.migration = {
        id: batch.id, at: Date.now(), groupId: group.id, taskIds: tasks.map(t => t.task.id), bots: [],
      };
      const migrationId = record.migration?.id;
      for (const bot of bots) {
        const ownerSession = await ensureOwnerDialog(store, bot, migrationId);
        const share: BotShare = await getShare(store, bot) ?? {
          ownerId: bot.ownerId, employeeId: bot.id, members: [], sources: [], migrationId,
        };
        const linked = !share.sources.includes(group.id);
        if (linked) share.sources.push(group.id);
        const dialogUsers: string[] = [];
        const grants: MigratedGrant[] = [];
        for (const userId of group.users) {
          if (userId !== bot.ownerId && roles?.has(userId)) {
            const member = share.members.find(m => m.userId === userId);
            if (!member) {
              const access = roles.get(userId) === "viewer" ? "read" : "use";
              grants.push({ userId, access });
              share.members.push({ userId, access, migration: migrationId ? { id: migrationId, access, groups: [group.id] } : undefined });
            } else if (migrationId && member.migration?.id === migrationId && !member.migration.groups.includes(group.id)) {
              grants.push({ userId, access: member.migration.access });
              member.migration.groups.push(group.id);
            }
          }
          const seqs = index.get(bot.id)?.get(userId);
          if (!seqs?.size) continue;
          const sorted = [...seqs].sort((a,b) => a-b);
          await store.save("bot-dialog-source", archiveKey(group.id, bot.id, userId), migrationId ? { migrationId, seqs: sorted } : sorted);
          dialogUsers.push(userId);
        }
        record.migration?.bots.push({ employeeId: bot.id, ownerId: bot.ownerId, linked, ownerSession, dialogUsers, grants });
        await store.save(BOT_SHARE, bot.id, share);
      }
      if (Object.keys(media).length) await store.save("bot-group-media", group.id, migrationId ? { migrationId, urls: media } : media);
      if (personal) record.ownerDialogsIndexed = true;
      await store.save(BOT_ARCHIVE, group.id, record);
    });
  }
  await indexSourceLabels(store, groups);
}

function dialogPreview(preview: Message["preview"]) {
  if (!preview?.url?.startsWith("/preview/")) return;
  const { url, title, fileCount, totalBytes } = preview;
  return { url, title, fileCount, totalBytes };
}

// Whitelist user-visible content only. Never return model messages, reasoning,
// mutable choice cards, grants, private paths or the underlying session.
export function dialogRow(row: Readonly<Message>, origin = "", versionScope = "") {
  if (row.notice || row.backgroundReceipt || (row.role !== "user" && row.role !== "assistant")) return [];
  const text = row.displayText || row.text || "";
  const sticker = row.role === "assistant" && !row.error && !row.group ? projectChatSticker(row.sticker) : undefined;
  if (!text && !sticker && !row.files?.length && !row.images?.length && !row.tasks?.length && !row.stepOutput && !row.preview) return [];
  const output = typeof row.stepOutput === "object" ? row.stepOutput : undefined;
  const bubbleParts = row.role === "assistant" && Array.isArray(row.bubbleParts) &&
    row.bubbleParts.length >= 2 && row.bubbleParts.length <= 3 &&
    row.bubbleParts.every((part) => typeof part === "string" && part.trim().length > 0)
      ? row.bubbleParts
      : undefined;
  // Archive readers only see the same published messages; no live question
  // or acceptance tokens. The opaque room scope prevents matching two rooms
  // sharing their name or sequence numbers.
  const safePeer=(value:any)=>{
    const {decisionSeq:_decision,interimVersion:_interim,chatVersionManifest:_manifest,author:_author,...peer}=value;
    return {...peer,
      chatVersionAlias:peer.chatVersionAlias?createHash("sha256").update(versionScope+":"+peer.chatVersionAlias).digest("hex"):undefined,
      taskNoticeId:peer.taskNoticeId?createHash("sha256").update(versionScope+":"+peer.taskNoticeId).digest("hex"):undefined,
      deliveryVersionHistory:peer.deliveryVersionHistory?.map(({interimVersion:_i,...v}:any)=>v)};
  };
  const version=versionScope&&chatVersionKind(row)&&chatVersionPeer(row);
  return [{
    role: row.role, at: row.at, seq: row.seq, origin, text,
    ...(version?{versionScope,versionPeer:safePeer(version),versionPeers:row.chatVersionPeers?.map(safePeer)}:{}),
    delivery: row.delivery, error: row.error, preview: dialogPreview(row.preview),
    sticker,
    ...(bubbleParts ? { bubbleParts } : {}),
    legacyStep: row.stepOutput === true || undefined, stepNumber: output?.step, stepPreview: dialogPreview(output?.preview),
    archiveTaskId: row.tasks?.[0]?.id || row.topicTaskId || (row.taskRefs?.length === 1 ? row.taskRefs[0].id : undefined),
    files: [...(row.files || []), ...(output?.files || [])].map(({name, url, blobId, mime, size, verificationMedia}) => ({name, url, blobId, mime, size, ...(verificationMedia&&{verificationMedia})})),
    images: row.images?.map(({url, blobId, mime, data}) => ({url, blobId, mime, data: url || blobId ? undefined : data})),
    tasks: row.tasks?.map(({id,title}) => ({id,title})), step: output?.label, stepText: output?.text,
  }];
}

export async function dialogHistory(store: Store, share: Pick<BotShare, "employeeId" | "ownerId" | "sources" | "sourceLabels">,
  userId: string, live?: string, recentPerGroup = Infinity) {
  const result: ReturnType<typeof dialogRow> = [];
  // The sequence number is local to the original room. Never merge rows by
  // sequence, text or timestamp across rooms, even for the very same speakers.
  const sources = [...new Set(share.sources)];
  const keys = sources.map(id => archiveKey(id, share.employeeId, userId));
  const indexes = await store.objectsByIds<DialogIndex>("bot-dialog-source", keys);
  const archives = await store.objectsByIds<Archive>(BOT_ARCHIVE, sources.filter((_, i) => indexes.has(keys[i])));
  for (const [i, groupId] of sources.entries()) {
    const index = indexes.get(keys[i]);
    const archive = archives.get(groupId);
    if (!archive || !index) continue;
    const seqs = Array.isArray(index)
      ? (archive.migration ? [] : index)
      : (index.migrationId === archive.migration?.id ? index.seqs : []);
    if (!seqs.length) continue;
    // The inline chat opens automatically. Read only the tail needed from each
    // room for this page, continuing past invisible entries. Restore ascending
    // sequence order before the stable time sort (timestamps can tie).
    const origin = share.sourceLabels?.[groupId] ?? archive.name;
    const room: ReturnType<typeof dialogRow> = [];
    const scope=createHash("sha256").update(JSON.stringify([share.employeeId,userId,groupId,"archive"])).digest("hex");
    const authorizedSeqs=new Set(seqs);
    let end = seqs.length;
    while (end > 0 && room.length < recentPerGroup) {
      const start = Math.max(0, end - Math.min(500, recentPerGroup - room.length));
      const raw = await store.messagesBySeqs(archive.session, seqs.slice(start, end));
      const rows = await chatVersionIndex(store,archive.session,raw,undefined,authorizedSeqs);
      for (let j = rows.length - 1; j >= 0; j--) room.push(...dialogRow(rows[j], origin,scope));
      end = start;
    }
    for (let j = room.length - 1; j >= 0; j--) result.push(room[j]);
  }
  if (live && await store.hasSession(live)) {
    const session = await store.session(live);
    const speaker = session.botUserId || session.ownerId;
    check(session.employeeId === share.employeeId && session.ownerId === share.ownerId &&
      speaker === userId && !session.taskId && !session.groupId, 404, "对话不存在");
    const raw=(await store.sharedMessages(live)).rows;
    const rows=await chatVersionIndex(store,live,raw,raw);
    const scope=createHash("sha256").update(JSON.stringify([share.employeeId,userId,live,"experience"])).digest("hex");
    for (const row of rows) result.push(...dialogRow(row,"",scope));
  }
  return result.sort((a,b) => (a.at || 0) - (b.at || 0));
}

export type BotAlert = { id: string; taskId: string; at: number; title: string; text: string; status: string; read?: boolean };
export async function botAlerts(store: Store, bot: string, userId: string) {
  return await store.object<BotAlert[]>("bot-alerts", bot + ":" + userId) || [];
}

/** Route inside the same serialized transaction as the notice claims. Membership is
 * rechecked at delivery (including role changes), never snapshotted on the task. */
export async function routeSharedNotice(employee: Employee, task: Task, message: Message, broadcast: boolean,
  deliver: (session: string, ownQuote: boolean) => Promise<void>) {
  const { store, employeeId } = employee;
  const initial = await store.object<BotShare>(BOT_SHARE, employeeId);
  if (!initial || (task.group && !initial.sources.includes(task.group.groupId))) return false;
  const profile = await employee.profile();
  if (initial.ownerId !== profile.ownerId) return false;
  if (!profile.chatSession) await employee.chat(profile.ownerId);
  return store.transaction(async () => {
    const share = await getShare(store, profile);
    if (!share) return true;
    const creator = taskCreator(task, profile.ownerId);
    const members = new Set([profile.ownerId, ...share.members.filter(m => m.access !== "revoked").map(m => m.userId)]);
    if (!broadcast && !members.has(creator)) return true;
    const targets = broadcast ? [...members] : [creator];
    const placeholders = targets.map(() => "?").join(",");
    const users = new Map((await store.all("SELECT id,role,disabled FROM web_users WHERE id IN (" + placeholders + ")", ...targets)).map(row => [row.id, row]));
    const dialogs = await store.sessionsByIds(share.members.flatMap(m => m.session && targets.includes(m.userId) ? [m.session] : []));
    for (const id of targets) {
      const user = users.get(id);
      if ((id !== profile.ownerId && !user) || user?.disabled) continue;
      const viewer = { id, role: user?.role || "operator" };
      const access = botAccess(profile, share, viewer);
      if (access.readOnly) {
        if (!broadcast && !message.text && !message.stepOutput) continue;
        const alerts = await botAlerts(store, employeeId, id);
        const key = message.taskNoticeId || [task.id, task.status, task.attentionSeq, message.text].join("/");
        const previous = alerts.find(a => a.id === key);
        const text = message.text || task.summary || "";
        if (previous && previous.text === text && previous.status === task.status) continue;
        const alert = { id: key, taskId: task.id, at: Date.now(), title: task.title || task.text.slice(0, 80), text, status: task.status };
        await store.save("bot-alerts", employeeId + ":" + id, [alert, ...alerts.filter(a => a.id !== key)].slice(0, 50));
      } else if (access.mine || access.writable) {
        const saved = access.member?.session && dialogs.get(access.member.session);
        const sessionId = access.mine ? profile.chatSession :
          saved && saved.botUserId === id && saved.employeeId === employeeId ? saved.id : undefined;
        const dialog = sessionId || (await botDialog(employee, viewer)).id;
        await deliver(dialog, !task.group && task.chatSource?.session === dialog);
      }
    }
    return true;
  });
}

export function sharedTask(task: Record<string, any>, writable: boolean, browser = false) {
  // Only taskDetail resolves the fenced offer. Never substitute an unfenced
  // preview, a historical version or the ordinary report for manual approval.
  const draft = task.partialReport;
  const privateDraft=task.deliveryVersions?.at(-1)?.ownerOnly;
  const reviewable = !privateDraft && writable && (task.status === "waiting" || task.status === "review_paused") &&
    task.unverifiedDraftVersion && draft?.kind === "draft" && draft.unverifiedVersion === task.unverifiedDraftVersion;
  const fields = [
    "id", "title", "text", "status", "createdAt", "finishedAt", "queueReason", "approval", "waiting", "waitingAssist", "legacyDraftContinuation", "attentionSeq", "waitingNoticeId", "partialReviewRequired",
    "partialDelivery", "partialOfferVersion", "unverifiedDraftVersion", "deliveryQuality", "deliveryReviewStatus", "deliveryReviewReason", "hostAcceptance", "caveats", "progress", "plan", "result",
    "completion", "summary", "checkpoint", "error", "deliverableFiles", "deliverable", "preview", "artifactReviews", "matterId", "chainId",
    "parentId", "edgeKind", "retryOf", "chainSeq", "branchLabel", "chainTitle", "schedule", "scheduleTemplateId", "runSeq", "silent",
    "delivered", "scheduleFiredAt", "templateTitle", "scheduleStats", "deliveryVersions", "interimDelivery", "stepOutputCount",
    "continuousDelivery", "hasReviewDraft", "reportOmitted", "artifactVersion", "requirement", "requirementAlignment", "creatorId", "creatorName", "tag", "tagCreatedAt", "tagOrder",
  ];
  // The caller has already applied requirementView with the BOT's live
  // alignment setting and the requested detail/summary scope. Share only
  // the audience-facing fields of those stored versions, not raw chat sources
  // or internal planner/worker state that might be present on a persisted row.
  const versionFields = [
    "goal", "finding", "constraints", "assumptions", "acceptance",
    "counterexample", "preview", "change", "question",
  ];
  const requirementHistory = Array.isArray(task.requirementHistory) ? task.requirementHistory.flatMap(version =>
    version && Number.isSafeInteger(version.version) && Number.isSafeInteger(version.revision) && Number.isFinite(version.at) ? [{
      version: version.version, revision: version.revision, at: version.at,
      ...Object.fromEntries(versionFields.filter(k => typeof version[k] === "string").map(k => [k, version[k]])),
    }] : []) : [];
  return {
    ...Object.fromEntries(fields.filter(k => k in task && !(privateDraft&&["unverifiedDraftVersion","waiting","waitingAssist","hasReviewDraft","deliveryReviewStatus","deliveryReviewReason","hostAcceptance"].includes(k))).map(k => [k, k==="deliveryVersions" ? (task[k]||[]).filter((v:any)=>!v.ownerOnly) : task[k]])),
    ...(!privateDraft&&writable&&task.waitingAssist?.recoveryDisplay&&typeof task.recoveryOriginalQuestion==="string"&&{
      recoveryOriginalQuestion:task.recoveryOriginalQuestion,
    }),
    ...(!privateDraft && requirementHistory.length > 0 && {
      requirementHistory,
      revision: Number.isSafeInteger(task.revision) ? task.revision : 0,
      ...(task.supplementPending === true && { supplementPending: true }),
    }),
    ...(reviewable && { partialReport: {
      kind: draft.kind, unverifiedVersion: draft.unverifiedVersion, text: draft.text,
      summary: draft.summary, caveats: draft.caveats, refs: draft.refs,
      files: draft.files?.map(({ name, url, mime, size, verificationMedia }: FileRef) => ({ name, url, mime, size, ...(verificationMedia&&{verificationMedia}) })),
    } }),
    ...(task.stepOutputs && { stepOutputs: task.stepOutputs.map((output:any) => ({ step:output.step, label:output.label, ...(output.explicitLabel ? { explicitLabel: true } : {}), ...stepRevisionDisplay(task,output), text:output.text, files:output.files, preview:output.preview, at:output.at })) }),
    canControl: writable, canApprove: writable, canDecideFinalOffer: writable&&!privateDraft, isOwner: false,
    canViewBrowser: browser, canOperateBrowser: writable && browser, canSubmitCredential: false,
  };
}

// A shared status overview must not become a second raw inspect endpoint.
// Omit drafts, results, proof internals, raw runs, notes and personal memories.
export function historyScheduleStats(stats:Record<string,any>|undefined) {
  if(!stats)return;
  const keys=["totalRuns","deliveredRuns","silentRuns","failedRuns","activeRunId","activeRunStatus","activeRunNextCheckAt","activeRunWaitCount",
    "latestRunId","latestRunSeq","latestRunAt","latestRunEndedAt","latestRunStatus","latestRunSilent","latestDeliveredRunId","latestDeliveredAt"];
  return Object.fromEntries(keys.filter(k=>typeof stats[k]==="number"||typeof stats[k]==="string"||typeof stats[k]==="boolean").map(k=>[k,stats[k]]));
}
export function historyStatus(summary:Record<string,any>):Record<string,any> {
  const keys=["id","title","status","sealedFrom","matterId","chainId","parentId","businessParentId","edgeKind","retryOf","chainSeq","branchLabel","chainTitle",
    "isScheduleTemplate","scheduleRepeat","scheduleTemplateId","runSeq","silent","delivered","deliveryQuality","templateTitle","createdAt","nextAt","finishedAt","nextScheduledFireAt"];
  return {...Object.fromEntries(keys.filter(k=>summary[k]!==undefined).map(k=>[k,summary[k]])),
    ...(summary.title===undefined&&summary.excerpt&&{title:summary.excerpt}),
    ...(summary.scheduleStats&&{scheduleStats:historyScheduleStats(summary.scheduleStats)})};
}
