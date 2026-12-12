import { test } from "node:test";
import assert from "node:assert/strict";
import { generateOfficeLayout } from "../shared/office-layout";
import type { TownNpcSnapshot, TownSnapshot } from "../shared/town-types";
import {
  createOfficeEnginePixel,
  initWalkStartStatePixel,
  stepActorLocomotionPixel,
} from "../web/src/office-engine-pixel.js";

function walker(x: number, y: number, path: { x: number; y: number }[]) {
  const actor = {
    x, y, path, pathIdx: 0, moving: false, running: false,
    dir: "up", walkCycle: 0, yieldUntilMs: 0, reservation: { facing: "down" },
  };
  initWalkStartStatePixel(actor);
  return actor;
}

test("pixel diagonal travel keeps a single facing and gait across frame rates", () => {
  for (const fps of [30, 60, 90, 120, 144]) {
    const actor = walker(56, 184, [{ x: 200, y: 328 }]);
    for (let frame = 1; frame <= fps * 4; frame++) {
      const arrived = stepActorLocomotionPixel(actor, 1 / fps, frame * 1000 / fps);
      if (arrived) break;
      assert.equal(actor.dir, "right", `facing flickered at ${fps} Hz on frame ${frame}`);
      assert.ok(Math.abs(actor.walkCycle - 7 * frame / fps) < 1e-8);
      assert.ok(Math.abs(actor.x - 56 - frame * 56 / fps / Math.SQRT2) < 1e-8);
    }
    assert.deepEqual([actor.x, actor.y, actor.moving, actor.dir], [200, 328, false, "down"]);
  }
});

test("pixel walking carries distance through corners, filters short turns and reacts to a reversal", () => {
  const actor = walker(0, 0, [
    { x: 0, y: 0 }, { x: 24, y: 0 }, { x: 24, y: 3 },
    { x: 56, y: 3 }, { x: 56, y: 83 },
  ]);
  for (let frame = 1; frame <= 30; frame++) {
    stepActorLocomotionPixel(actor, 1 / 30, frame * 1000 / 30);
    assert.equal(actor.dir, "right");
    assert.ok(Math.abs(actor.x + actor.y - 56 * frame / 30) < 1e-8);
  }
  for (let i = 0; i < 5; i++) stepActorLocomotionPixel(actor, 1 / 30, 1033 + i * 33);
  assert.equal(actor.dir, "down");
  const cycle = actor.walkCycle;
  actor.path = [{ x: 56, y: -40 }];
  initWalkStartStatePixel(actor);
  assert.equal(actor.walkCycle, cycle);
  stepActorLocomotionPixel(actor, 0.016, 1183);
  assert.equal(actor.dir, "up");
});

test("pixel doorway yield holds the walking pose and a coincident endpoint settles once", () => {
  const actor = walker(39, 40, [{ x: 40, y: 40 }, { x: 56, y: 40 }, { x: 56, y: 40 }]);
  const door = { touchDoorway: () => 1 };
  stepActorLocomotionPixel(actor, 0.05, 100, door);
  const cycle = actor.walkCycle;
  assert.ok(cycle > 0);
  for (let t = 120; t < 340; t += 20) {
    assert.equal(stepActorLocomotionPixel(actor, 0.02, t, door), false);
    assert.deepEqual([actor.x, actor.dir, actor.walkCycle, actor.moving], [40, "right", cycle, true]);
  }
  let arrivals = 0;
  for (let t = 340; t < 1000; t += 20) {
    if (stepActorLocomotionPixel(actor, 0.02, t, door)) arrivals++;
  }
  assert.equal(arrivals, 1);
  assert.deepEqual([actor.x, actor.dir, actor.moving, actor.yieldUntilMs], [56, "down", false, 0]);
});

// Observe the actual sprite atlas cells submitted by the engine. No renderer
// internals or extra Canvas packages are needed for the test.
function runPixelScene(t: import("node:test").TestContext, employeeId: string, slotId: string) {
  const globals = globalThis as Record<string, unknown>;
  let tick: FrameRequestCallback;
  let now = 1000;
  const frames: { x: number; y: number; row: number; pixels: Uint8ClampedArray }[] = [];
  const noop = () => {};
  class Surface {
    cells = new Map<string, Uint8ClampedArray>();
    constructor(public width: number, public height: number) {}
    getContext() {
      return new Proxy({
        createRadialGradient: () => ({ addColorStop: noop }),
        createLinearGradient: () => ({ addColorStop: noop }),
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (img: ImageData, x: number, y: number) => this.cells.set(`${x},${y}`, img.data),
        drawImage(source: Surface, sx: number, sy: number, w: number, h: number, x: number, y: number) {
          if (w !== 22 || h !== 30 || x === undefined) return;
          const pixels = source.cells.get(`${sx},${sy}`);
          assert.ok(pixels);
          frames.push({ x, y, row: sy / h, pixels });
        },
      }, { get: (target, prop) => Reflect.get(target, prop) ?? noop });
    }
  }
  for (const [key, value] of Object.entries({
    OffscreenCanvas: Surface,
    requestAnimationFrame: (callback: FrameRequestCallback) => { tick = callback; return 1; },
    cancelAnimationFrame: noop,
  })) {
    const old = globals[key];
    t.after(() => {
      if (old === undefined) delete globals[key];
      else globals[key] = old;
    });
    globals[key] = value;
  }
  const canvas = Object.assign(new Surface(1024, 640), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 640 }),
    addEventListener: noop, removeEventListener: noop,
  });
  const layout = generateOfficeLayout("d0", 0, 4);
  const engine = createOfficeEnginePixel(canvas as unknown as HTMLCanvasElement, { layout, residentMode: "off" });
  t.after(() => engine.destroy());
  const npc: TownNpcSnapshot = {
    employeeId, slotId, zone: layout.slots[slotId].zone, activity: "idle", stateVersion: 1,
    name: "小麦", avatar: "pixel:artist:pink", mine: true, ownerId: "test",
    sleeping: false, moodWeather: "sun", priority: "autonomous",
  };
  const snapshot: TownSnapshot = {
    groupId: layout.groupId, groupName: "测试", serverTime: now, npcs: [npc], bonds: [],
    trophies: [], rumors: [], sideQuests: [], tavernTopics: [], latestChronicle: null, unreadChronicle: false,
    town: {
      groupId: layout.groupId, townHour: 11, townDay: 1, dayPhase: "day", scheduledRest: "none",
      dayCycleMs: 86400000, weather: "sun", vividness: "off", showResidents: false, residentMode: "off",
      activeEvent: null, budget: { tier: "off", usedTokens: 0, dailyCap: 0, remainingTokens: 0,
        hasLightweightModel: false, paused: false },
    },
  };
  const sync = (data: TownNpcSnapshot) => engine.applySnapshot({ ...snapshot, npcs: [data] });
  sync(npc);
  const draw = () => {
    frames.length = 0;
    tick(now);
    now += 1000 / 60;
    assert.equal(frames.length, 1);
    return frames[0];
  };
  return { draw, engine, npc, sync };
}

test("pixel snapshots in flight cannot undo a newer move or flash a seated pose", (t) => {
  const { draw, engine, npc, sync } = runPixelScene(t, "walk", "workshop_desk_1");
  const next: TownNpcSnapshot = { ...npc, slotId: "residence_porch_3", zone: "residence", stateVersion: 2 };
  engine.applyEvent({ type: "npc_intent", data: { intents: [next] } });
  let prev = draw();
  const rows = [prev.row];
  for (let i = 0; i < 325; i++) {
    if (i === 60) sync(npc);
    if (i % 50 === 0) sync(next);
    const frame = draw();
    assert.ok(frame.x >= prev.x && frame.y >= prev.y, "route must never backtrack");
    if (frame.row !== prev.row) rows.push(frame.row);
    prev = frame;
  }
  assert.deepEqual(rows, [0, 3], "the only turn should be from down to right");
  assert.deepEqual([prev.x, prev.y], [248 - 11, 328 - 27]);
});

test("pixel desk work animates the hands without moving the head or feet", (t) => {
  const { draw, npc, sync } = runPixelScene(t, "emp1", "workshop_desk_1");
  sync({ ...npc, activity: "work_desk", priority: "task_running", stateVersion: 2 });
  const start = draw();
  let changed = false;
  for (let i = 0; i < 100; i++) {
    const frame = draw();
    assert.equal(frame.row, 1);
    const pixels = frame.pixels;
    if (pixels === start.pixels) continue;
    changed = true;
    assert.deepEqual(pixels.subarray(0, 22 * 17 * 4), start.pixels.subarray(0, 22 * 17 * 4));
    assert.deepEqual(pixels.subarray(22 * 26 * 4), start.pixels.subarray(22 * 26 * 4));
  }
  assert.ok(changed, "typing still animates");
});

test("pixel blinking keeps a seated character's head, shoulders and feet fixed", (t) => {
  const { draw } = runPixelScene(t, "emp1", "plaza_spot_1");
  // The first blink for emp1 falls between 1.23s and 1.39s.
  for (let i = 0; i < 71; i++) draw();
  const open = draw();
  for (let i = 0; i < 5; i++) draw();
  const closed = draw();
  assert.notDeepEqual(open.pixels, closed.pixels, "eyes should still blink");
  for (let i = 0; i < open.pixels.length; i++) {
    const row = Math.floor(i / (22 * 4));
    if (row !== 13 && row !== 14) assert.equal(open.pixels[i], closed.pixels[i], `blink moved row ${row}`);
  }
});
