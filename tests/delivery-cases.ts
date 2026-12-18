import type { DeliveryFixture } from "./delivery-fixture";

// All names, source documents, version numbers and URLs are fictional.
const logs = "https://ops.example.test/trace?node=west&env=stage#retry";
const change = "https://code.example.test/reader/diff?branch=fix%2Fresume#bookmark";
const checks = "https://code.example.test/reader/checks#offline";
const rules = "https://park.example.test/guide#weekend";
const note = "https://park.example.test/news?lang=zh#rain";
const hours = "https://desk.example.test/open#main";
const access = "https://archive.example.test/requests#permit";
const catalog = "https://catalog.example.test/manual#offline";
const codeAnswer = "桌面版 v2.4 离线重开时会回到上次阅读的位置。补丁在 `fix/resume` 分支，重启恢复测试通过，尚未发布。";
const blocked = "无法确认原件是否齐全，当前只能查到目录。";
const limit = "缺少原件的读取权限，获授权后才能逐件核对。";

type Case = DeliveryFixture & {
  kind: string;
  first: string;
  expectedAnswer?: string;
  // Visible fragments in reading order. No assumptions about headings or tables.
  reading: string[];
  links: string[];
  legacy?: boolean;
};

export const deliveryCases: Case[] = [
  {
    kind: "diagnosis",
    text: "为什么测试站的附件一直打不开？现在能用了吗？",
    documents: "测试站西区。迁移后仍向旧目录读取附件，返回路径不存在。新目录有同名原文件。改用新目录后原链接可下载，未重新上传，重试成功。生产站存储独立。\n" + logs,
    summary: "测试站已能下载附件。迁移后仍在读旧目录，切换到新目录后重试成功。只查了测试站西区。",
    first: "测试站已能下载附件。",
    body: [
      "## 文件还在，下载请求走错了目录",
      "在测试站西区，点开附件时页面一直提示文件不存在。迁移记录显示文件已移到新目录，下载服务却还在旧目录查找。用同一个附件名检查新目录能找到原文件。[失败请求与迁移记录](" + logs + ")",
      "## 现在可以直接重试",
      "把下载服务的读取位置切到新目录后，重新打开原来的附件，下载成功。复测沿用了报错时的链接，没有换文件，也不用重新上传。可以在原页面再次点开该附件。[修复后的重试记录](" + logs + ")",
      "这里的结论只适用于测试站西区。生产站使用独立的存储配置，不能用这次重试推断它的状态。",
    ].join("\n\n"),
    evidence: "对照迁移前后的目录与同一附件的请求记录，复测下载成功。[请求记录](" + logs + ")",
    reading: ["文件还在", "旧目录", "失败请求与迁移记录", "现在可以直接重试", "修复后的重试记录", "生产站"],
    links: [logs, logs],
  },
  {
    kind: "code",
    text: "阅读器离线时总是跳回第一页，补丁改了哪里，怎么验证的？",
    documents: "阅读器桌面版 v2.4，分支 fix/resume。离线恢复改读本地书签，无书签从首页打开。重启恢复、首次打开与删除书签后重开通过。未发布。\n" + change + "\n" + checks,
    first: "桌面版 v2.4 离线重开时会回到上次阅读的位置。",
    summary: "### " + codeAnswer,
    expectedAnswer: codeAnswer,
    body: [
      "**改动在 `fix/resume` 分支。** 桌面版 v2.4 现在离线时从设备上的书签恢复阅读位置。没有书签时仍然从第一页开始，避免把其他书的位置套过来。[查看书签读取改动](" + change + ")",
      "**在桌面版断网后验证了三种操作。**",
      "- 读到中途，关闭阅读器再打开，回到了上次阅读的位置。",
      "- 首次打开一本没有书签的书，仍从第一页开始。",
      "- 删除书签后重开，回到了第一页，没有恢复已经删除的记录。",
      "[离线测试结果](" + checks + ")",
      "这次交付的是分支上的补丁，尚未发布。要复现上述行为，请使用该分支构建的桌面版。",
    ].join("\n\n"),
    evidence: "核对 `fix/resume` 补丁与桌面版 v2.4 离线测试，恢复和两种无书签情形均通过。[测试记录](" + checks + ")",
    reading: ["改动在", "查看书签读取改动", "断网后验证", "删除书签后重开", "离线测试结果", "尚未发布"],
    links: [change, checks],
  },
  {
    kind: "research",
    text: "周末能直接参加公园的植物导览吗？雨天怎么办？",
    documents: "本季周末植物导览只接受线上预约，不接受现场报名，集合地点为温室门口。入园无需预约。雨天是否取消以当天通知为准，尚未发布本周末通知。\n" + rules + "\n" + note,
    first: "周末参加植物导览要提前预约，单独入园不用。",
    summary: "周末参加植物导览要提前预约，单独入园不用。雨天是否取消看当天通知，目前还不能确定。",
    body: [
      "本季可以直接入园，但不能到了现场再报名参加周末植物导览。园方把入园和参加活动分开管理，免预约的说明只针对入园。要跟随讲解员参观，请先在线预约，届时到温室门口集合。[本季导览说明](" + rules + ")",
      "遇到下雨，不宜仅凭天气预报认定导览已经取消。园方说明会在活动当天发布安排，但目前还没有本周末的通知。临出门前再查看[园方当天通知](" + note + ")，就能知道是否需要调整行程。",
      "这里说的预约办法只适用于本季周末的植物导览。现有说明没有涵盖其他活动，不能据此判断其他活动是否可以现场报名。",
    ].join("\n\n"),
    evidence: "核对本季活动规则与公告页，尚无本周末雨天安排。[活动规则](" + rules + ")、[公告页](" + note + ")",
    reading: ["本季可以直接入园", "在线预约", "本季导览说明", "天气预报", "园方当天通知", "其他活动"],
    links: [rules, note],
  },
  {
    kind: "lookup",
    text: "总台哪天休息？",
    documents: "总台每周一休息。\n" + hours,
    first: "总台每周一休息。",
    summary: "总台每周一休息。",
    evidence: "查阅[总台开放时间](" + hours + ")，周一休息。",
    reading: ["总台开放时间"],
    links: [hours],
  },
  {
    kind: "partial",
    text: "核对归档原件，若无法查看就先交目录核对结果并说明阻碍。",
    documents: "目录与移交清单相符。原件访问被拒绝，目录和原件需分别授权。获授权后才可逐项核对。\n" + access,
    first: blocked,
    summary: blocked,
    body: [
      blocked,
      "目录上的条目与移交清单相符。这只能说明登记的名称对得上，不能据此断言每份原件都在，或者内容都与清单一致。",
      "尝试打开原件时，档案库拒绝了读取请求。目录和原件分别授权，因此能看到条目不代表可以访问文件。[目录核对与访问结果](" + access + ")",
      "要继续核对，需要由档案管理员开放这批原件的读取权限。获得权限后再按清单逐项打开文件，确认它们能读取且与所列条目相符。当前没有证据说明原件已经遗失。",
      "如果只需要确认登记情况，可以采用这次的目录核对结果。若要据此确认原件完整，请等到原件核查结束再作判断。",
    ].join("\n\n"),
    caveats: [limit],
    evidence: "依次核对移交清单和目录，打开原件时被拒绝。[访问结果](" + access + ")",
    reading: [limit, "登记的名称", "目录核对与访问结果", "档案管理员", "当前没有证据"],
    links: [access],
  },
  {
    kind: "legacy",
    legacy: true,
    expectedAnswer: "离线只能查书名，不能搜正文。",
    text: "离线目录能不能直接搜索书的正文？",
    documents: "离线目录支持按书名查找，不能搜索书中正文。\n" + catalog,
    first: "离线只能查书名，不能搜正文。",
    summary: "**已交付**\r\n\r\n### 离线只能查书名，不能搜正文。",
    evidence: "查阅了[离线目录手册](" + catalog + ")。",
    reading: ["离线目录手册"],
    links: [catalog],
  },
];
