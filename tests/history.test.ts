import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import {
  promptHistory,
  historyImages,
  epochPruneCount,
  HISTORY_RETENTION_EPOCH,
  HISTORY_HYSTERESIS_HIGH_DEFAULT,
  HISTORY_HYSTERESIS_LOW_DEFAULT,
  HISTORY_MAX_TOTAL_IMAGES_DEFAULT,
  type HistoryEvictionState,
} from "../server/core/history";
test("completed records and business keys are not silently deleted when history exceeds200", async () => {
  const store = await Store.open(":memory:"),
    employee = new Employee(store, new Vault(store), {
      run: async () => {},
      cancel: () => {},
      isRunning: () => false,
      emit: () => {},
      config: () => ({ scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] }, model: "p/m" }),
    });
  employee.closed = true;
  try {
    await employee.update((s) => {
            for (let i = 0; i < 201; i++)
              s.tasks.push({
                id: "old-" + i,
                key: "business-" + i,
                text: "finished task " + i,
                status: "done",
                profile: "lightweight",
                cwd: process.cwd(),
                owner: { token: "", name: "" },
                createdAt: i,
                finishedAt: i,
              });
          });
    const added = await employee.execute("", {
      action: "add",
      kind: "todo",
      text: "new task",
    });
    await employee.update(
            (s) => (s.tasks.find((t) => t.id === added.value.id)!.status = "running"),
          );
    const job = (await employee.state()).tasks.find((t) => t.id === added.value.id)!;
    employee.busy.set(job.id, { computer: false, session: "" });
    await employee.run(job);
    const duplicate = await employee.execute("", {
      action: "add",
      kind: "todo",
      key: "business-0",
      text: "must not repeat",
    });
    assert.equal(duplicate.value.id, "old-0");
    assert.equal(duplicate.value.exists, true);
    assert.equal((await employee.state()).tasks.length, 202);
    assert((await employee.state()).tasks.some((t) => t.id === "old-0"));
  } finally {
    employee.close();
    await store.close();
  }
});

test("promptHistory rolls off old browser elements/text and appuse controls/images per stream", () => {
  const rows: Message[] = [];
  const pushBrowser = (id: string, tab: string) => {
    rows.push(
      { role: "assistant", calls: [{ id, name: "browser_view", arguments: {} }] },
      {
        role: "tool",
        name: "browser_view",
        callId: id,
        text: `[m${String(rows.length + 1).padStart(5, "0")}] ` + JSON.stringify({
          tab,
          snapshotId: id,
          elements: `[1] button "Btn ${id}" @(10,20)`,
          text: `body ${id}`,
          images: [{ path: `${id}.jpg`, frameStream: `${tab}:viewport` }],
        }),
        images: [{ mime: "image/jpeg", path: `${id}.jpg` }],
      },
    );
  };
  const pushAppuse = (id: string, stream: string, asString: boolean) => {
    rows.push(
      { role: "assistant", calls: [{ id, name: "appuse_view", arguments: {} }] },
      {
        role: "tool",
        name: "appuse_view",
        callId: id,
        text: JSON.stringify({
          snapshotId: id,
          status: "executed",
          elements: asString ? `[1] button "${id}" @(100,80)` : [`[1] button "${id}" @(100,80)`],
          images: [{ imageId: stream, frameStream: stream, path: `${id}.jpg` }],
        }),
        images: [{ mime: "image/jpeg", path: `${id}.jpg` }],
      },
    );
  };

  for (let i = 1; i <= 6; i++) pushBrowser(`b${i}`, "C1");
  pushAppuse("a1", "monitor-0", false);
  pushAppuse("a-other", "monitor-1", true);
  for (let i = 2; i <= 6; i++) pushAppuse(`a${i}`, "monitor-0", i % 2 === 0);

  const projected = promptHistory(rows);
  // Quantized epoch pruning (minKeep=2, stride=4): at 6 captures, oldest 4 flush while latest 2 stay.
  const oldBrowser = JSON.parse(projected[1].text!.replace(/^\[m\d+\]\s*/, ""));
  assert.equal(oldBrowser.elements, undefined);
  assert.equal(oldBrowser.text, undefined);
  assert.equal(oldBrowser.domOmitted, "该标签仅保留最近两次 DOM；旧观察正文已省略。");
  assert.deepEqual(oldBrowser.images, [{ path: "b1.jpg" }]);
  assert.match(oldBrowser.imagesOmitted, /截图已移出上下文：b1\.jpg/);
  assert.equal(projected[1].images?.length, 0);

  const keptBrowser = JSON.parse(projected[9].text!.replace(/^\[m\d+\]\s*/, ""));
  assert.match(keptBrowser.elements, /Btn b5/);
  assert.equal(projected[9].images?.length, 1);

  const oldAppuse = JSON.parse(projected[13].text!);
  assert.equal(oldAppuse.elements, undefined);
  assert.equal(oldAppuse.elementsOmitted, "仅保留最近两次桌面控件清单；旧控件列表已省略。");
  assert.deepEqual(oldAppuse.images, [{ imageId: "monitor-0", path: "a1.jpg" }]);
  assert.match(oldAppuse.imagesOmitted, /桌面截图已移出上下文：a1\.jpg/);
  assert.equal(projected[13].images?.length, 0);

  const otherMonitor = JSON.parse(projected[15].text!);
  assert.match(otherMonitor.elements, /a-other/);
  assert.equal(projected[15].images?.length, 1);

  const recentAppuse = JSON.parse(projected[25].text!);
  assert.match(recentAppuse.elements, /a6/);
  assert.equal(projected[25].images?.length, 1);
  assert.deepEqual(promptHistory(projected), projected);
});

test("historyImages retains up to 6 distinct mediaReady URLs in one tab while preserving 2-frame cap for regular pages", () => {
  const rows: Message[] = [];
  const pushMedia = (id: string, url: string) => {
    rows.push(
      { role: "assistant", calls: [{ id, name: "browser_tabs", arguments: { action: "goto", url } }] },
      {
        role: "tool",
        name: "browser_tabs",
        callId: id,
        text: JSON.stringify({
          tab: "C7",
          url,
          snapshotId: id,
          mediaReady: { contentType: "image/png", naturalWidth: 1000, naturalHeight: 800 },
          images: [{ path: `${id}.jpg`, frameStream: "C7:viewport" }],
        }),
        images: [{ mime: "image/jpeg", path: `${id}.jpg` }],
      },
    );
  };
  const pushPage = (id: string, url: string) => {
    rows.push(
      { role: "assistant", calls: [{ id, name: "browser_view", arguments: { tab: "C7" } }] },
      {
        role: "tool",
        name: "browser_view",
        callId: id,
        text: JSON.stringify({
          tab: "C7",
          url,
          snapshotId: id,
          elements: `[1] button "${id}"`,
          text: `page ${id}`,
          images: [{ path: `${id}.jpg`, frameStream: "C7:viewport" }],
        }),
        images: [{ mime: "image/jpeg", path: `${id}.jpg` }],
      },
    );
  };

  pushMedia("m-dup-old", "https://example.test/1.png");
  pushMedia("m-1", "https://example.test/1.png");
  pushMedia("m-2", "https://example.test/2.png");
  pushMedia("m-3", "https://example.test/3.png");
  for (let i = 1; i <= 6; i++) pushPage(`p-${i}`, `https://example.test/p${i}`);

  const projected = promptHistory(rows);
  const kept = projected.flatMap((m) => (m.images || []).map((im) => im.path));
  assert.deepEqual(kept, ["m-dup-old.jpg", "m-2.jpg", "m-3.jpg", "p-5.jpg", "p-6.jpg"]);
  assert.deepEqual(promptHistory(projected), projected);
});

test("historyImages drops older browser pixels from payload while preserving clean evidence url/path refs", () => {
  const rows: Message[] = [];
  for (let i = 1; i <= 6; i++) {
    const id = `snap000000000000000000000000000${i}`;
    rows.push(
      { role: "assistant", calls: [{ id: `act-${i}`, name: "browser_act", arguments: {} }] },
      {
        role: "tool",
        name: "browser_act",
        callId: `act-${i}`,
        text: JSON.stringify({
          tab: "C1-abc",
          snapshotId: id,
          url: `http://databrain-dev.test/page-${i}`,
          images: [{
            imageId: `${id}-0`,
            snapshotId: id,
            path: `/device/files/employees/e/t/${id}.jpg`,
            url: `/api/files/employees/e/t/${id}.jpg`,
            mime: "image/jpeg",
            pixelWidth: 1445,
            pixelHeight: 796,
            x: 0,
            y: 0,
            width: 1920,
            height: 1057,
            frameStream: "C1-abc:viewport",
          }],
        }),
        images: [{
          mime: "image/jpeg",
          path: `/device/files/employees/e/t/${id}-som.jpg`,
          url: `/api/files/employees/e/t/${id}-som.jpg`,
        }],
      },
    );
  }

  const projected = promptHistory(rows);
  // Request body still carries only the latest 2 pixel attachments.
  assert.deepEqual(
    projected.flatMap((m) => (m.images || []).map((im) => im.path)),
    [
      "/device/files/employees/e/t/snap0000000000000000000000000005-som.jpg",
      "/device/files/employees/e/t/snap0000000000000000000000000006-som.jpg",
    ],
  );
  // Older frames keep compact clean evidence refs (url/path/snapshotId/imageId) without bloated layout metadata.
  const first = JSON.parse(projected[1].text!);
  assert.equal(projected[1].images?.length, 0);
  assert.deepEqual(first.images, [{
    imageId: "snap0000000000000000000000000001-0",
    snapshotId: "snap0000000000000000000000000001",
    url: "/api/files/employees/e/t/snap0000000000000000000000000001.jpg",
    path: "/device/files/employees/e/t/snap0000000000000000000000000001.jpg",
  }]);
  assert.match(first.imagesOmitted, /snap0000000000000000000000000001\.jpg/);
  assert.doesNotMatch(first.imagesOmitted, /-som\.jpg/);
  assert.deepEqual(promptHistory(projected), projected);
});

test("historyImages applies bounded epoch retention to read-tool images even without trimImages", () => {
  assert.equal(HISTORY_RETENTION_EPOCH, 4);
  assert.equal(epochPruneCount(5, 2, 4), 0);
  assert.equal(epochPruneCount(6, 2, 4), 4);
  assert.equal(epochPruneCount(9, 2, 4), 4);
  assert.equal(epochPruneCount(10, 2, 4), 8);
  assert.equal(epochPruneCount(5, 2, 4, true), 3);

  const rows: Message[] = [];
  for (let i = 1; i <= 10; i++) {
    rows.push(
      { role: "assistant", calls: [{ id: `r-${i}`, name: "read", arguments: { path: `/tmp/shot-${i}.png` } }] },
      {
        role: "tool",
        name: "read",
        callId: `r-${i}`,
        text: `Read file [image/png]\npath: /tmp/shot-${i}.png`,
        images: [{ mime: "image/png", path: `/tmp/shot-${i}.png` }],
      },
    );
  }

  // At 7 read images (minKeep=3, stride=4): oldest 4 flush, keeping 5..7.
  const at7 = historyImages(rows.slice(0, 14));
  assert.deepEqual(
    at7.flatMap((m) => (m.images || []).map((im) => im.path)),
    ["/tmp/shot-5.png", "/tmp/shot-6.png", "/tmp/shot-7.png"],
  );
  assert.match(at7[1].text!, /imagesOmitted/);
  assert.equal(at7[1].images?.length, 0);

  // Adding reads 8, 9, 10 keeps cutoff fixed at 4 -> prefix 0..13 stays byte-identical for prompt cache!
  const at8 = historyImages(rows.slice(0, 16));
  const at9 = historyImages(rows.slice(0, 18));
  const at10 = historyImages(rows.slice(0, 20));
  assert.deepEqual(at8.slice(0, at7.length), at7);
  assert.deepEqual(at9.slice(0, at8.length), at8);
  assert.deepEqual(at10.slice(0, at9.length), at9);
  assert.deepEqual(historyImages(at10), at10, "read-image pruning must be idempotent");

  // With trimImages=true (413 / no output budget recovery), tightly cap to latest 2 read images.
  const tight = historyImages(rows, { trimImages: true });
  assert.deepEqual(
    tight.flatMap((m) => (m.images || []).map((im) => im.path)),
    ["/tmp/shot-9.png", "/tmp/shot-10.png"],
  );
});

test("hysteresis lockstep co-advances DOM and image watermarks on the same turn for mixed image-only, DOM-only, and ui_capture_element streams", () => {
  assert.equal(HISTORY_HYSTERESIS_HIGH_DEFAULT, 10);
  assert.equal(HISTORY_HYSTERESIS_LOW_DEFAULT, 2);
  assert.equal(HISTORY_MAX_TOTAL_IMAGES_DEFAULT, 10);

  const countActiveDom = (projected: Message[], tab: string) =>
    projected.filter((m) => {
      if (m.role !== "tool" || !m.text) return false;
      try {
        const v = JSON.parse(m.text);
        return (v.tabTag ?? v.tab) === tab && (typeof v.elements === "string" || typeof v.text === "string");
      } catch {
        return false;
      }
    }).length;

  // (1) Early image-only browser_tabs(open) (archived, no DOM) + DOM+image browser_act turns:
  // previously images evicted on Turn 7 and DOM evicted on Turn 8 (back-to-back cache busts).
  // Now both wait through Turn 10 and evict in lockstep on Turn 11, with ZERO mutation on Turn 12.
  {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "walkthrough" }];
    let seq = 2;
    let advanceCalls = 0;

    // Turn 1: archived browser_tabs(open) -> image present, DOM omitted by compaction fallback.
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "open-1", name: "browser_tabs", arguments: { action: "open" } }] },
      {
        seq: seq++,
        role: "tool",
        callId: "open-1",
        name: "browser_tabs",
        text: JSON.stringify({
          tabTag: "C1",
          contextCompacted: true,
          evidenceOmitted: true,
          images: [{ path: "/open-1.jpg", url: "/api/files/open-1.jpg" }],
        }),
        images: [{ mime: "image/jpeg", path: "/open-1.jpg" }],
      },
    );
    let prev = promptHistory(rows, { hysteresis: { watermarks: wm, onAdvance: () => { advanceCalls++; } } });
    assert.equal(advanceCalls, 0);

    // Turns 2..10: 9 DOM+image browser_act calls -> total 10 images, 9 DOM, zero prefix mutations.
    for (let t = 2; t <= 10; t++) {
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `act-${t}`, name: "browser_act", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `act-${t}`,
          name: "browser_act",
          text: JSON.stringify({
            tabTag: "C1",
            elements: `[1] button "B${t}"`,
            text: `body ${t}`,
            images: [{ path: `/act-${t}.jpg`, url: `/api/files/act-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/act-${t}.jpg` }],
        },
      );
      const cur = promptHistory(rows, { hysteresis: { watermarks: wm, onAdvance: () => { advanceCalls++; } } });
      assert.deepEqual(cur.slice(0, prev.length), prev, `Turn ${t} must keep previous prefix byte-identical`);
      prev = cur;
    }
    assert.equal(advanceCalls, 0);
    assert.equal(wm.dom["browser:C1"] ?? 0, 0);
    assert.equal(wm.images["browser:C1"] ?? 0, 0);

    // Turn 11: images reach 11 (> HIGH=10) while DOM is only 10 (<= 10) -> BOTH co-advance on Turn 11!
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "act-11", name: "browser_act", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "act-11",
        name: "browser_act",
        text: JSON.stringify({
          tabTag: "C1",
          elements: `[1] button "B11"`,
          text: "body 11",
          images: [{ path: "/act-11.jpg", url: "/api/files/act-11.jpg" }],
        }),
        images: [{ mime: "image/jpeg", path: "/act-11.jpg" }],
      },
    );
    const turn11 = promptHistory(rows, { hysteresis: { watermarks: wm, onAdvance: () => { advanceCalls++; } } });
    assert.equal(advanceCalls, 1, "lockstep co-advancement triggers one combined advance callback");
    assert.equal(wm.dom["browser:C1"], wm.images["browser:C1"], "DOM and image watermarks advance in lockstep");
    assert.ok(wm.dom["browser:C1"] > 0);
    assert.deepEqual(
      turn11.flatMap((m) => (m.images || []).map((im) => im.path)),
      ["/act-10.jpg", "/act-11.jpg"],
      "low=2 recent images stay intact",
    );
    assert.equal(countActiveDom(turn11, "C1"), 2, "low=2 recent DOM snapshots stay intact");
    // Evicted browser_act row must carry BOTH domOmitted and imagesOmitted (no stale-parse clobbering!).
    const evictedAct = JSON.parse(turn11.find((m) => m.callId === "act-2")!.text!);
    assert.equal(evictedAct.elements, undefined);
    assert.equal(evictedAct.text, undefined);
    assert.ok(evictedAct.domOmitted, "evicted row preserves domOmitted");
    assert.ok(evictedAct.imagesOmitted, "evicted row preserves imagesOmitted alongside domOmitted");

    // Turn 12: ZERO prefix mutation (no delayed DOM eviction on the next turn!).
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "act-12", name: "browser_act", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "act-12",
        name: "browser_act",
        text: JSON.stringify({
          tabTag: "C1",
          elements: `[1] button "B12"`,
          text: "body 12",
          images: [{ path: "/act-12.jpg", url: "/api/files/act-12.jpg" }],
        }),
        images: [{ mime: "image/jpeg", path: "/act-12.jpg" }],
      },
    );
    const turn12 = promptHistory(rows, { hysteresis: { watermarks: wm, onAdvance: () => { advanceCalls++; } } });
    assert.deepEqual(turn12.slice(0, turn11.length), turn11, "Turn 12 prefix stays byte-identical after Turn 11 lockstep eviction");
    assert.equal(advanceCalls, 1);
  }

  // (2) Mirror case: early DOM-only browser_view (no image) + DOM+image turns -> DOM crossing high co-advances images!
  {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "dom-first" }];
    let seq = 2;
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "dom-1", name: "browser_view", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "dom-1",
        name: "browser_view",
        text: JSON.stringify({ tabTag: "C2", elements: "[1] link", text: "dom-only" }),
      },
    );
    for (let t = 2; t <= 11; t++) {
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `v-${t}`, name: "browser_view", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `v-${t}`,
          name: "browser_view",
          text: JSON.stringify({
            tabTag: "C2",
            elements: `[1] btn ${t}`,
            text: `body ${t}`,
            images: [{ path: `/v-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/v-${t}.jpg` }],
        },
      );
    }
    // At Turn 11: DOM = 11 (> 10), images = 10 (<= 10) -> DOM trigger co-advances images down to low=2 on Turn 11!
    const turn11 = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.equal(wm.dom["browser:C2"], wm.images["browser:C2"]);
    assert.equal(countActiveDom(turn11, "C2"), 2);
    assert.deepEqual(
      turn11.flatMap((m) => (m.images || []).map((im) => im.path)),
      ["/v-10.jpg", "/v-11.jpg"],
    );

    // Turn 12 must NOT trigger a delayed image eviction.
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "v-12", name: "browser_view", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "v-12",
        name: "browser_view",
        text: JSON.stringify({
          tabTag: "C2",
          elements: "[1] btn 12",
          text: "body 12",
          images: [{ path: "/v-12.jpg" }],
        }),
        images: [{ mime: "image/jpeg", path: "/v-12.jpg" }],
      },
    );
    const turn12 = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.deepEqual(turn12.slice(0, turn11.length), turn11);
  }

  // (3) Cross-stream ui_capture_element + browser_view hitting global maxTotalImages=10 ->
  // global cap eviction co-advances browser:C3 DOM down to low=2 on the same turn!
  {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "ui-polish" }];
    let seq = 2;
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "ui-1", name: "ui_capture_element", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "ui-1",
        name: "ui_capture_element",
        text: JSON.stringify({ path: "/ui-1.png", images: [{ path: "/ui-1.png" }] }),
        images: [{ mime: "image/png", path: "/ui-1.png" }],
      },
    );
    for (let t = 1; t <= 10; t++) {
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `b-${t}`, name: "browser_view", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `b-${t}`,
          name: "browser_view",
          text: JSON.stringify({
            tabTag: "C3",
            elements: `[1] el ${t}`,
            text: `dom ${t}`,
            images: [{ path: `/b-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/b-${t}.jpg` }],
        },
      );
    }
    // 1 ui image + 10 browser images = 11 > maxTotalImages(10); browser DOM alone is 10 (<= 10).
    const turn11 = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.ok((wm.images["ui:ui_capture_element"] ?? 0) > 0, "ui_capture_element evicted by global cap");
    assert.equal(wm.dom["browser:C3"], wm.images["browser:C3"], "global image cap co-advances browser DOM in lockstep");
    assert.equal(countActiveDom(turn11, "C3"), 2);
    assert.deepEqual(
      turn11.flatMap((m) => (m.images || []).map((im) => im.path)),
      ["/b-9.jpg", "/b-10.jpg"],
    );

    // Next turn stays 100% byte-identical on prefix.
    rows.push(
      { seq: seq++, role: "assistant", calls: [{ id: "b-11", name: "browser_view", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: "b-11",
        name: "browser_view",
        text: JSON.stringify({
          tabTag: "C3",
          elements: "[1] el 11",
          text: "dom 11",
          images: [{ path: "/b-11.jpg" }],
        }),
        images: [{ mime: "image/jpeg", path: "/b-11.jpg" }],
      },
    );
    const turn12 = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.deepEqual(turn12.slice(0, turn11.length), turn11);
  }
});

test("60-turn mixed browser sequence sharply reduces prefix mutations, eliminates back-to-back cache busts, and preserves monotonicity + low=2", () => {
  const runSequence = (opts?: { high?: number; low?: number; maxTotalImages?: number }) => {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "60-turn browser audit" }];
    let seq = 2;
    let prev: Message[] | undefined;
    const mutationTurns: number[] = [];
    const prevDomWm: Record<string, number> = {};
    const prevImgWm: Record<string, number> = {};
    const everOmittedDom = new Set<string>();
    const everOmittedImg = new Set<string>();

    for (let turn = 1; turn <= 60; turn++) {
      if (turn === 1) {
        // Archived browser_tabs(open): image-only without DOM (real-world phase offset trigger).
        rows.push(
          { seq: seq++, role: "assistant", calls: [{ id: `t-${turn}`, name: "browser_tabs", arguments: { action: "open" } }] },
          {
            seq: seq++,
            role: "tool",
            callId: `t-${turn}`,
            name: "browser_tabs",
            text: JSON.stringify({
              tabTag: "C1",
              contextCompacted: true,
              evidenceOmitted: true,
              images: [{ path: `/t-${turn}.jpg` }],
            }),
            images: [{ mime: "image/jpeg", path: `/t-${turn}.jpg` }],
          },
        );
      } else if (turn % 15 === 0) {
        // Occasional ui_capture_element image-only turn on a separate stream.
        rows.push(
          { seq: seq++, role: "assistant", calls: [{ id: `t-${turn}`, name: "ui_capture_element", arguments: {} }] },
          {
            seq: seq++,
            role: "tool",
            callId: `t-${turn}`,
            name: "ui_capture_element",
            text: JSON.stringify({ path: `/ui-${turn}.png`, images: [{ path: `/ui-${turn}.png` }] }),
            images: [{ mime: "image/png", path: `/ui-${turn}.png` }],
          },
        );
      } else {
        rows.push(
          { seq: seq++, role: "assistant", calls: [{ id: `t-${turn}`, name: "browser_act", arguments: {} }] },
          {
            seq: seq++,
            role: "tool",
            callId: `t-${turn}`,
            name: "browser_act",
            text: JSON.stringify({
              tabTag: "C1",
              elements: `[1] btn ${turn}`,
              text: `page ${turn}`,
              images: [{ path: `/t-${turn}.jpg` }],
            }),
            images: [{ mime: "image/jpeg", path: `/t-${turn}.jpg` }],
          },
        );
      }

      const projected = promptHistory(rows, { hysteresis: { watermarks: wm, ...opts } });
      if (prev) {
        const prefixMutated = JSON.stringify(projected.slice(0, prev.length)) !== JSON.stringify(prev);
        if (prefixMutated) mutationTurns.push(turn);
      }
      prev = projected;

      // Monotonicity check on watermarks.
      for (const [k, v] of Object.entries(wm.dom)) {
        assert(v >= (prevDomWm[k] ?? 0), `DOM watermark ${k} decreased: ${v} < ${prevDomWm[k]}`);
        prevDomWm[k] = v;
      }
      for (const [k, v] of Object.entries(wm.images)) {
        assert(v >= (prevImgWm[k] ?? 0), `image watermark ${k} decreased: ${v} < ${prevImgWm[k]}`);
        prevImgWm[k] = v;
      }

      // Previously omitted items must never reappear.
      let activeDom = 0;
      let activeImg = 0;
      for (const m of projected) {
        if (m.role !== "tool" || !m.callId) continue;
        const parsed = m.text ? JSON.parse(m.text) : {};
        if (parsed.domOmitted) {
          everOmittedDom.add(m.callId);
        } else if (typeof parsed.elements === "string") {
          assert(!everOmittedDom.has(m.callId), `compacted DOM ${m.callId} reappeared on turn ${turn}`);
          activeDom++;
        }
        if (parsed.imagesOmitted) {
          everOmittedImg.add(m.callId);
        } else if (m.images?.length) {
          assert(!everOmittedImg.has(m.callId), `compacted image ${m.callId} reappeared on turn ${turn}`);
          activeImg += m.images.length;
        }
      }
      const cap = opts?.maxTotalImages ?? HISTORY_MAX_TOTAL_IMAGES_DEFAULT;
      assert(activeImg <= cap, `active images ${activeImg} exceeded cap ${cap} on turn ${turn}`);
      if (turn >= 3) {
        assert(activeDom >= (opts?.low ?? 2), `at least low recent DOM items must stay intact on turn ${turn} (got ${activeDom})`);
        assert(activeImg >= (opts?.low ?? 2), `at least low recent image items must stay intact on turn ${turn} (got ${activeImg})`);
      }
    }

    // Idempotency check on final projected view.
    assert.deepEqual(promptHistory(prev!, { hysteresis: { watermarks: wm, ...opts } }), prev);
    return { mutationTurns, wm };
  };

  // Default widened stride (high=10 -> low=2, stride=9) + lockstep: only 6 mutations across 60 turns (vs 22 previously)!
  const wide = runSequence();
  assert.deepEqual(wide.mutationTurns, [11, 20, 29, 38, 47, 56]);
  for (let i = 1; i < wide.mutationTurns.length; i++) {
    assert(wide.mutationTurns[i] - wide.mutationTurns[i - 1] >= 8, "zero back-to-back alternating prefix mutations");
  }

  // Explicit override (high=6 -> low=2, maxTotalImages=6): still honors explicit options AND eliminates back-to-back pairs (11 vs 22)!
  const explicit6 = runSequence({ high: 6, low: 2, maxTotalImages: 6 });
  assert.deepEqual(explicit6.mutationTurns, [7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57]);
});

test("hysteresis preserves <= low DOM items when images evict and self-heals legacy desynced watermarks monotonically", () => {
  // Case A: Tab has 11 image-only turns and only 1 DOM turn -> image eviction must NOT evict the sole DOM item.
  {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "few-dom" }];
    let seq = 2;
    for (let t = 1; t <= 11; t++) {
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `f-${t}`, name: "browser_act", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `f-${t}`,
          name: "browser_act",
          text: JSON.stringify({
            tabTag: "C1",
            ...(t === 2 ? { elements: "[1] sole dom", text: "keep me" } : { contextCompacted: true }),
            images: [{ path: `/f-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/f-${t}.jpg` }],
        },
      );
    }
    const out = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.ok((wm.images["browser:C1"] ?? 0) > 0);
    assert.equal(wm.dom["browser:C1"] ?? 0, 0, "must not advance DOM watermark when active DOM count <= low");
    const domRow = JSON.parse(out.find((m) => m.callId === "f-2")!.text!);
    assert.equal(domRow.elements, "[1] sole dom");
    assert.equal(domRow.domOmitted, undefined);
    assert.ok(domRow.imagesOmitted, "image on f-2 is evicted while sole DOM remains intact");
  }

  // Case B: Legacy session with desynced persisted watermarks { dom: 10, images: 0 } self-heals monotonically.
  {
    const wm: HistoryEvictionState = { dom: { "browser:C1": 10 }, images: { "browser:C1": 0 } };
    const rows: Message[] = [{ seq: 1, role: "user", text: "legacy" }];
    let seq = 2;
    for (let t = 1; t <= 11; t++) {
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `l-${t}`, name: "browser_view", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `l-${t}`,
          name: "browser_view",
          text: JSON.stringify({
            tabTag: "C1",
            elements: `[1] el ${t}`,
            text: `body ${t}`,
            images: [{ path: `/l-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/l-${t}.jpg` }],
        },
      );
    }
    const out = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.ok(wm.dom["browser:C1"] >= 10, "DOM watermark stays monotonic");
    assert.equal(wm.dom["browser:C1"], wm.images["browser:C1"], "desynced legacy watermarks re-sync on first eviction");
    assert.deepEqual(
      out.flatMap((m) => (m.images || []).map((im) => im.path)),
      ["/l-10.jpg", "/l-11.jpg"],
    );
  }

  // Case C: Multi-tab global image cap co-advances DOM on all tabs down to low=2 without next-turn mutation;
  // appuse controls+images also lockstep on the same turn.
  {
    const wm: HistoryEvictionState = { dom: {}, images: {} };
    const rows: Message[] = [{ seq: 1, role: "user", text: "multi-tab-and-appuse" }];
    let seq = 2;
    for (let t = 1; t <= 11; t++) {
      const tab = t % 2 === 1 ? "TabA" : "TabB";
      rows.push(
        { seq: seq++, role: "assistant", calls: [{ id: `mt-${t}`, name: "browser_view", arguments: {} }] },
        {
          seq: seq++,
          role: "tool",
          callId: `mt-${t}`,
          name: "browser_view",
          text: JSON.stringify({
            tabTag: tab,
            elements: `[1] ${tab}-${t}`,
            text: `body ${t}`,
            images: [{ path: `/${tab}-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/${tab}-${t}.jpg` }],
        },
      );
    }
    const turn11 = promptHistory(rows, { hysteresis: { watermarks: wm } });
    assert.ok((wm.dom["browser:TabA"] ?? 0) > 0, "TabA DOM co-advances on global image cap");
    assert.ok((wm.dom["browser:TabB"] ?? 0) > 0, "TabB DOM co-advances on global image cap");
    assert.equal(turn11.flatMap((m) => m.images || []).length, 2, "global cap retains 2 newest images");
    const domByTab = (tab: string) =>
      turn11.filter((m) => m.role === "tool" && m.text && JSON.parse(m.text).tabTag === tab && typeof JSON.parse(m.text).elements === "string").length;
    assert.equal(domByTab("TabA"), 2, "TabA retains low=2 recent DOM items");
    assert.equal(domByTab("TabB"), 2, "TabB retains low=2 recent DOM items");

    // Direct historyImages with hysteresis also uses default high=10 / maxTotalImages=10.
    const imgOnlyWm: HistoryEvictionState = { dom: {}, images: {} };
    const at10 = historyImages(rows.slice(0, 21), { hysteresis: { watermarks: imgOnlyWm } });
    assert.equal(at10.flatMap((m) => m.images || []).length, 10);
    const at11 = historyImages(rows, { hysteresis: { watermarks: imgOnlyWm } });
    assert.equal(at11.flatMap((m) => m.images || []).length, 2);

    // Appuse image-only + controls+image lockstep on monitor-0.
    const appWm: HistoryEvictionState = { dom: {}, images: {} };
    const appRows: Message[] = [{ seq: 1, role: "user", text: "desktop" }];
    let aSeq = 2;
    appRows.push(
      { seq: aSeq++, role: "assistant", calls: [{ id: "ap-1", name: "appuse_view", arguments: {} }] },
      {
        seq: aSeq++,
        role: "tool",
        callId: "ap-1",
        name: "appuse_view",
        text: JSON.stringify({ images: [{ frameStream: "monitor-0", path: "/ap-1.jpg" }] }),
        images: [{ mime: "image/jpeg", path: "/ap-1.jpg" }],
      },
    );
    for (let t = 2; t <= 11; t++) {
      appRows.push(
        { seq: aSeq++, role: "assistant", calls: [{ id: `ap-${t}`, name: "appuse_view", arguments: {} }] },
        {
          seq: aSeq++,
          role: "tool",
          callId: `ap-${t}`,
          name: "appuse_view",
          text: JSON.stringify({
            elements: [`[1] ctrl ${t}`],
            images: [{ frameStream: "monitor-0", path: `/ap-${t}.jpg` }],
          }),
          images: [{ mime: "image/jpeg", path: `/ap-${t}.jpg` }],
        },
      );
    }
    const appOut = promptHistory(appRows, { hysteresis: { watermarks: appWm } });
    assert.equal(appWm.dom["appuse:monitor-0"], appWm.images["appuse:monitor-0"], "appuse controls and images advance in lockstep");
    assert.equal(appOut.flatMap((m) => m.images || []).length, 2);
  }
});
