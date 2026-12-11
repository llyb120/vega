import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Auth } from "../server/core/auth";
import { storeAttachments } from "../server/core/attachments";
import { updateEmployeeAvatar, updateUserAvatar } from "../server/core/employee-avatar";
import { importSkill, materializeSkill } from "../server/core/skills";
import { BLOBS_MIGRATED_KEY, migrateBlobsToFiles } from "../server/core/blob-migration";

const userA = { id: "u-a", role: "operator" } as any;
const userB = { id: "u-b", role: "operator" } as any;
const outsider = { id: "u-c", role: "operator" } as any;

async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  for (const [id, name] of [["u-a", "alice"], ["u-b", "bob"], ["u-c", "carol"]]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", "operator", 0, Date.now(), 0);
  }
  const auth = new Auth(store, "test-token-at-least-16-characters");
  const close = async () => { await engine.close(); await store.close(); };
  return { store, engine, auth, close };
}

test("group chat pure-file permissions: A reads B's group files, never B's private files, and loses access upon leaving", async () => {
  const { store, engine, auth, close } = await fixture();
  try {
    const empB = await engine.employee.for((await engine.employee.create({ name: "BobBot" }, userB.id)).id);
    const group = await engine.groups.create(userB, { name: "协作群", users: [userA.id], employees: [empB.employeeId] });
    const groupSession = (await engine.groups.get(group.id))!.session;

    // 1) B pre-uploads a file: only B can read pre-upload before sending
    const pre = await store.files.writeUpload(userB.id, "draft.txt", Buffer.from("secret draft"));
    const preParts = store.files.parseUrl(pre.url)!.parts;
    assert(await auth.canFile(userB, preParts));
    assert(!await auth.canFile(userA, preParts), "A cannot read B's unsent pre-upload");
    assert(!await auth.canFile(outsider, preParts));

    // 2) B attaches the pre-uploaded file to the group chat -> moves to groups/<groupId>/
    const attached = await storeAttachments(store, groupSession, {
      files: [{ url: pre.url, name: "draft.txt", mime: "text/plain" }],
    }, userB.id);
    assert.equal(attached.files.length, 1);
    const groupFileParts = store.files.parseUrl(attached.files[0].url!)!.parts;
    assert.equal(groupFileParts[0], "groups");
    assert.equal(groupFileParts[1], group.id);
    assert(await auth.canFile(userA, groupFileParts), "A can read B's file in shared group");
    assert(await auth.canFile(userB, groupFileParts));
    assert(!await auth.canFile(outsider, groupFileParts), "outsider cannot read group file");
    assert(!existsSync(pre.path), "temporary pre-upload file is cleaned up after moving into group");

    // 3) B's private chat file stays private to B
    const privateSession = await store.newSession({ ownerId: userB.id, cwd: process.cwd() });
    const priv = await storeAttachments(store, privateSession.id, {
      files: [{ name: "private.txt", mime: "text/plain", data: Buffer.from("private").toString("base64") }],
    }, userB.id);
    const privParts = store.files.parseUrl(priv.files[0].url!)!.parts;
    assert(await auth.canFile(userB, privParts));
    assert(!await auth.canFile(userA, privParts), "A cannot read B's private session file");

    // 4) B's private employee task vs group employee task
    const privTaskPath = await store.files.write(
      { id: "s-priv", cwd: process.cwd(), employeeId: empB.employeeId, taskId: "t-priv", ownerId: userB.id } as any,
      join("deliverables", "d1", "priv.zip"),
      Buffer.from("priv-zip"),
    );
    const privTaskParts = store.files.parseUrl(store.files.url(privTaskPath))!.parts;
    assert(await auth.canFile(userB, privTaskParts));
    assert(!await auth.canFile(userA, privTaskParts), "A cannot read B's private task file");

    // 5) Removing A from group immediately revokes access to group files
    await engine.groups.removeUser(userB, group.id, userA.id);
    assert(!await auth.canFile(userA, groupFileParts), "A loses access immediately after leaving group");

    // 6) Verify zero DB blob rows were written throughout
    assert.equal(Number((await store.one("SELECT count(*) n FROM blobs"))!.n), 0);
    assert.equal(Number((await store.one("SELECT count(*) n FROM blob_access"))!.n), 0);
    assert.equal(Number((await store.one("SELECT count(*) n FROM blob_user_access"))!.n), 0);
  } finally {
    await close();
  }
});

test("new avatars and skill assets write directly to disk with zero DB blob rows", async () => {
  const { store, engine, close } = await fixture();
  const skillDir = await mkdtemp(join(tmpdir(), "vega-skill-pure-"));
  try {
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#3366aa" } }).png().toBuffer();
    const emp = await engine.employee.for((await engine.employee.create({ name: "PureBot" }, userA.id)).id);
    const empAv = await updateEmployeeAvatar(emp, { mime: "image/png", data: png.toString("base64") });
    const usrAv = await updateUserAvatar(store, userA.id, { mime: "image/png", data: png.toString("base64") });
    assert.match(empAv.avatar, /^avatar-[a-f\d]{32}$/);
    assert.match(usrAv.avatar, /^avatar-[a-f\d]{32}$/);
    assert(await store.files.readAvatar("employees", emp.employeeId, empAv.avatar));
    assert(await store.files.readAvatar("users", userA.id, usrAv.avatar));

    await writeFile(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: pure file test\n---\n# Demo\n");
    await writeFile(join(skillDir, "helper.txt"), "hello skill asset");
    await importSkill(store, join(skillDir, "SKILL.md"));
    const skill = await store.object<any>("skill", "demo-skill");
    assert(skill.assets.every((a: any) => typeof a.file === "string" && a.file.startsWith("skill-") && !a.blob));
    const mat = await materializeSkill(store, skill);
    assert.equal(await readFile(join(mat.resourceRoot!, "helper.txt"), "utf8"), "hello skill asset");

    assert.equal(Number((await store.one("SELECT count(*) n FROM blobs"))!.n), 0);
  } finally {
    await rm(skillDir, { recursive: true, force: true });
    await close();
  }
});

test("migrateBlobsToFiles exports all legacy raw & disk-ref blobs, rewrites all DB references, purges blob tables, and runs once idempotently", async () => {
  const { store, engine, auth, close } = await fixture();
  try {
    assert.ok(await store.get(BLOBS_MIGRATED_KEY, null), "a new database needs no legacy migration");
    await store.unset(BLOBS_MIGRATED_KEY); // Simulate a pre-migration backup.
    const webp = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#22aa55" } }).webp().toBuffer();
    const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: "#aa3322" } }).png().toBuffer();

    // Helper to insert a true legacy raw-BLOB row directly into `blobs` (pre-4b80ce1 style)
    const insertRawBlob = async (idHex: string, mime: string, data: Buffer) => {
      const key = "blob-" + idHex;
      await store.run("INSERT INTO blobs VALUES(?,?,?,?)", key, mime, data, Date.now());
      return key;
    };

    // 1) Legacy user avatar + named employee avatar (raw DB blobs)
    const userAvatarBlob = await insertRawBlob("1".repeat(32), "image/webp", webp);
    await store.save("user-avatar", userA.id, { avatar: userAvatarBlob });

    const emp = await engine.employee.for((await engine.employee.create({ name: "LegacyBot" }, userA.id)).id);
    const empAvatarBlob = await insertRawBlob("2".repeat(32), "image/webp", webp);
    await emp.update((s) => { s.avatar = empAvatarBlob; });

    // 2) Legacy skill asset (raw DB blob)
    const skillBlob = await insertRawBlob("3".repeat(32), "application/octet-stream", Buffer.from("legacy-skill-script"));
    await store.save("skill", "legacy-skill", {
      id: "legacy-skill",
      name: "legacy-skill",
      description: "old",
      content: "# old",
      assets: [{ path: "run.txt", blob: skillBlob, mode: 0o600 }],
      digest: "abc123",
    });

    // 3) Legacy employee task with deliverableFiles, stepOutputs, attachments, and inline /api/blobs/ markdown
    const delBlob = await insertRawBlob("4".repeat(32), "application/octet-stream", Buffer.from("deliverable-bytes"));
    const stepBlob = await store.blob("application/octet-stream", Buffer.from("step-diskref-bytes")); // 4b80ce1 disk-ref style!
    const mdImgBlob = await insertRawBlob("5".repeat(32), "image/png", png);
    const missingBlob = "blob-" + "f".repeat(32); // dangling ref must not break migration

    const created = await emp.execute("", { action: "add", kind: "todo", text: "老任务" });
    const workSession = await store.newSession({ cwd: process.cwd(), employeeId: emp.employeeId, taskId: created.value.id, ownerId: userA.id });
    await store.grantBlob(delBlob, workSession.id);
    await store.grantBlob(stepBlob, workSession.id);
    await store.grantBlob(mdImgBlob, workSession.id);
    await emp.update((s) => {
      const t = emp.task(s, created.value.id);
      t.workSession = workSession.id;
      t.deliverableFiles = [{ name: "report.zip", mime: "application/octet-stream", size: 17, blobId: delBlob }];
      t.stepOutputs = [{ step: 1, label: "步骤1", text: `图：![a](/api/blobs/${mdImgBlob})`, files: [{ name: "step.bin", mime: "application/octet-stream", size: 18, blobId: stepBlob }] }];
      t.result = `完成，见 /api/blobs/${mdImgBlob} 以及缺失 /api/blobs/${missingBlob}`;
    });

    // 4) Legacy messages in group chat + plain chat + fold
    const group = await engine.groups.create(userA, { name: "迁移群", users: [userB.id], employees: [emp.employeeId] });
    const groupSession = (await engine.groups.get(group.id))!.session;
    const groupFileBlob = await insertRawBlob("6".repeat(32), "text/plain", Buffer.from("group-hello"));
    const groupImgBlob = await insertRawBlob("7".repeat(32), "image/png", png);
    await store.grantBlob(groupFileBlob, groupSession);
    await store.grantBlob(groupImgBlob, groupSession);
    await store.append(groupSession, {
      role: "user",
      text: `看图 sqlite:blob/${groupImgBlob}`,
      images: [{ mime: "image/png", blobId: groupImgBlob }],
      files: [{ name: "notes.txt", mime: "text/plain", size: 11, blobId: groupFileBlob }],
    });

    const foldBlob = await insertRawBlob("8".repeat(32), "image/png", png);
    await store.run("INSERT INTO folds VALUES(?,?,?)", workSession.id, "f1", JSON.stringify({ summary: `见 /api/blobs/${foldBlob}` }));

    const diskRefFile = join(store.files.root, "blobs", stepBlob);
    assert(existsSync(diskRefFile), "pre-migration 4b80ce1 disk-ref blob exists under files/blobs/");

    // Run migration!
    const res = await migrateBlobsToFiles(store, { batchSize: 2, yieldMs: 0 });
    assert.equal(res.completed, true);
    assert.equal(res.transientErrors, 0);
    assert(res.migratedBlobs >= 7);
    assert.equal(res.missingBlobs, 1);

    // Verify all legacy blob tables & old files/blobs/ disk-ref are purged
    assert.equal(Number((await store.one("SELECT count(*) n FROM blobs"))!.n), 0);
    assert.equal(Number((await store.one("SELECT count(*) n FROM blob_access"))!.n), 0);
    assert.equal(Number((await store.one("SELECT count(*) n FROM blob_user_access"))!.n), 0);
    assert(!existsSync(diskRefFile), "old files/blobs/ disk-ref file was cleaned up");
    assert(await store.get(BLOBS_MIGRATED_KEY, null), "completion flag recorded in settings");

    // Verify migrated avatars
    const nextUserAv = (await store.object<any>("user-avatar", userA.id))?.avatar;
    assert.equal(nextUserAv, "avatar-" + "1".repeat(32));
    assert.deepEqual(await store.files.readAvatar("users", userA.id, nextUserAv), webp);

    const nextEmpAv = (await emp.state()).avatar;
    assert.equal(nextEmpAv, "avatar-" + "2".repeat(32));
    assert.deepEqual(await store.files.readAvatar("employees", emp.employeeId, nextEmpAv), webp);

    // Verify migrated skill asset materializes cleanly
    const migratedSkill = await store.object<any>("skill", "legacy-skill");
    assert.equal(migratedSkill.assets[0].blob, undefined);
    assert.equal(migratedSkill.assets[0].file, "skill-" + "3".repeat(32));
    const mat = await materializeSkill(store, migratedSkill);
    assert.equal(await readFile(join(mat.resourceRoot!, "run.txt"), "utf8"), "legacy-skill-script");

    // Verify migrated employee task files & inline markdown URLs
    const migratedTask = (await emp.findTask(created.value.id))!;
    assert.equal(migratedTask.deliverableFiles[0].blobId, undefined);
    assert.match(migratedTask.deliverableFiles[0].url, /^\/api\/files\/employees\//);
    assert.equal((await store.readArchiveFile(migratedTask.deliverableFiles[0]))!.data.toString(), "deliverable-bytes");
    assert.equal((await store.readArchiveFile(migratedTask.stepOutputs[0].files[0]))!.data.toString(), "step-diskref-bytes");
    assert.match(migratedTask.stepOutputs[0].text, /\/api\/files\/employees\//);
    assert(!migratedTask.result.includes(`/api/blobs/${mdImgBlob}`));
    assert(migratedTask.result.includes("/api/files/employees/"));

    // Verify migrated group message files & images are readable by both A and B, not outsider
    const groupMsgs = await store.messages(groupSession);
    const gm = groupMsgs.find((m) => m.files?.length)!;
    assert.equal(gm.files![0].blobId, undefined);
    assert.equal(gm.images![0].blobId, undefined);
    assert.match(gm.files![0].url!, new RegExp(`^/api/files/groups/${group.id}/`));
    assert.match(gm.images![0].url!, new RegExp(`^/api/files/groups/${group.id}/`));
    assert(!gm.text!.includes("sqlite:blob/"));
    assert.equal((await store.readArchiveFile(gm.files![0]))!.data.toString(), "group-hello");
    const gmParts = store.files.parseUrl(gm.files![0].url!)!.parts;
    assert(await auth.canFile(userA, gmParts));
    assert(await auth.canFile(userB, gmParts));
    assert(!await auth.canFile(outsider, gmParts));

    // Verify migrated fold
    const foldRow = (await store.one("SELECT data FROM folds WHERE session=? AND id='f1'", workSession.id)) as { data: string };
    assert(foldRow.data.includes("/api/files/employees/"));
    assert(!foldRow.data.includes("/api/blobs/"));

    // Verify second run skips immediately
    const second = await migrateBlobsToFiles(store);
    assert.equal(second.skipped, true);
    assert.equal(second.completed, true);
  } finally {
    await close();
  }
});
