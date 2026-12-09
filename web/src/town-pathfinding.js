// Fast Zero-GC Typed-Array A* Pathfinder + Anchor Reservation Registry for Vega Mercenary Town.
// Works seamlessly in browser and Node tests with zero external dependencies.

const SQRT2 = Math.SQRT2;
const TURN_PENALTY = 0.04;
const CROWD_SOFT_PENALTY = 1.6;

// 8-connected neighbor offsets: cardinal first (0..3), then diagonal (4..7)
const DIR_DX = new Int8Array([1, -1, 0, 0, 1, 1, -1, -1]);
const DIR_DY = new Int8Array([0, 0, 1, -1, 1, -1, 1, -1]);
const DIR_STEP = new Float32Array([1, 1, 1, 1, SQRT2, SQRT2, SQRT2, SQRT2]);

function hashString(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function facingBetween(fromTx, fromTy, toTx, toTy) {
  const dx = toTx - fromTx;
  const dy = toTy - fromTy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? "right" : "left";
  }
  return dy >= 0 ? "down" : "up";
}

function normalizeMapSpec(mapSpec) {
  const tileSize = Math.max(1, Number(mapSpec?.tileSize) || 16);
  const cols = Math.max(1, Number(mapSpec?.cols) || 40);
  const rows = Math.max(1, Number(mapSpec?.rows) || 26);
  const total = cols * rows;

  const solid = new Uint8Array(total);
  const cost = new Float32Array(total);
  const rawCollision = mapSpec?.collision;
  const rawCost = mapSpec?.moveCost;

  let minWalkCost = Infinity;
  for (let i = 0; i < total; i++) {
    const isSolid = rawCollision ? Number(rawCollision[i]) !== 0 : false;
    solid[i] = isSolid ? 1 : 0;
    if (isSolid) {
      cost[i] = 0;
    } else {
      const c = rawCost && Number(rawCost[i]) > 0 ? Number(rawCost[i]) : 1.0;
      cost[i] = c;
      if (c < minWalkCost) minWalkCost = c;
    }
  }
  if (!Number.isFinite(minWalkCost) || minWalkCost <= 0) minWalkCost = 1.0;

  return {
    tileSize,
    cols,
    rows,
    total,
    solid,
    cost,
    minWalkCost,
    zoneGrid: Array.isArray(mapSpec?.zoneGrid) ? mapSpec.zoneGrid : null,
    slots: mapSpec?.slots && typeof mapSpec.slots === "object" ? mapSpec.slots : {},
    buildings: Array.isArray(mapSpec?.buildings) ? mapSpec.buildings : [],
    zones: mapSpec?.zones && typeof mapSpec.zones === "object" ? mapSpec.zones : {},
    residentAnchors: mapSpec?.residentAnchors && typeof mapSpec.residentAnchors === "object" ? mapSpec.residentAnchors : {},
  };
}

/**
 * Create a zero-GC typed-array A* pathfinder with cobblestone road preference,
 * corner-safe diagonal movement, soft turn penalty, and dynamic crowd avoidance.
 */
export function createTownPathfinder(mapSpec) {
  const m = normalizeMapSpec(mapSpec);
  const { tileSize, cols, rows, total, solid, cost, minWalkCost } = m;

  // Pre-allocated typed-array workspace (zero heap allocations per query)
  const gScore = new Float32Array(total);
  const fScore = new Float32Array(total);
  const parent = new Int32Array(total);
  const closedStamp = new Uint32Array(total);
  const openStamp = new Uint32Array(total);
  const heapIdx = new Int32Array(total);
  const heap = new Int32Array(total);
  const tempPath = new Int32Array(total);
  const dynamicCrowd = new Float32Array(total);

  let searchId = 0;
  let heapSize = 0;

  function inBounds(tx, ty) {
    return tx >= 0 && tx < cols && ty >= 0 && ty < rows;
  }

  function idxOf(tx, ty) {
    return ty * cols + tx;
  }

  function isWalkable(tx, ty) {
    if (!inBounds(tx, ty)) return false;
    return solid[ty * cols + tx] === 0;
  }

  function getTileCost(tx, ty) {
    if (!inBounds(tx, ty)) return 0;
    return cost[ty * cols + tx];
  }

  function tileToWorld(tx, ty) {
    return {
      x: (tx + 0.5) * tileSize,
      y: (ty + 0.5) * tileSize,
    };
  }

  function worldToTile(x, y) {
    return {
      tx: Math.max(0, Math.min(cols - 1, Math.floor(x / tileSize))),
      ty: Math.max(0, Math.min(rows - 1, Math.floor(y / tileSize))),
    };
  }

  function nextSearchStamp() {
    searchId = (searchId + 1) >>> 0;
    if (searchId === 0) {
      closedStamp.fill(0);
      openStamp.fill(0);
      searchId = 1;
    }
    return searchId;
  }

  function heapSwap(a, b) {
    const na = heap[a];
    const nb = heap[b];
    heap[a] = nb;
    heap[b] = na;
    heapIdx[nb] = a;
    heapIdx[na] = b;
  }

  function heapBubbleUp(pos) {
    while (pos > 0) {
      const p = (pos - 1) >> 1;
      if (fScore[heap[pos]] >= fScore[heap[p]]) break;
      heapSwap(pos, p);
      pos = p;
    }
  }

  function heapSinkDown(pos) {
    while (true) {
      const l = (pos << 1) + 1;
      if (l >= heapSize) break;
      const r = l + 1;
      let smallest = l;
      if (r < heapSize && fScore[heap[r]] < fScore[heap[l]]) smallest = r;
      if (fScore[heap[pos]] <= fScore[heap[smallest]]) break;
      heapSwap(pos, smallest);
      pos = smallest;
    }
  }

  function heapPush(node) {
    const pos = heapSize++;
    heap[pos] = node;
    heapIdx[node] = pos;
    heapBubbleUp(pos);
  }

  function heapPop() {
    const top = heap[0];
    heapSize--;
    if (heapSize > 0) {
      const last = heap[heapSize];
      heap[0] = last;
      heapIdx[last] = 0;
      heapSinkDown(0);
    }
    heapIdx[top] = -1;
    return top;
  }

  function heuristic(ax, ay, bx, by) {
    const dx = Math.abs(bx - ax);
    const dy = Math.abs(by - ay);
    const minD = dx < dy ? dx : dy;
    return ((dx + dy) + (SQRT2 - 2) * minD) * minWalkCost;
  }

  function findNearestWalkable(tx, ty, maxRadius = 8, excludeSet = null) {
    const cx = Math.max(0, Math.min(cols - 1, Math.round(tx)));
    const cy = Math.max(0, Math.min(rows - 1, Math.round(ty)));
    if (isWalkable(cx, cy) && !(excludeSet && excludeSet.has(idxOf(cx, cy)))) {
      return { tx: cx, ty: cy };
    }
    let bestTx = -1;
    let bestTy = -1;
    let bestScore = Infinity;
    for (let r = 1; r <= maxRadius; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (!isWalkable(nx, ny)) continue;
          const ni = idxOf(nx, ny);
          if (excludeSet && excludeSet.has(ni)) continue;
          const score = dx * dx + dy * dy + (cost[ni] - minWalkCost) * 0.5;
          if (score < bestScore) {
            bestScore = score;
            bestTx = nx;
            bestTy = ny;
          }
        }
      }
      if (bestTx >= 0) return { tx: bestTx, ty: bestTy };
    }
    return null;
  }

  function setCrowdWeights(entries) {
    dynamicCrowd.fill(0);
    if (!entries) return;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e || !inBounds(e.tx, e.ty)) continue;
      dynamicCrowd[idxOf(e.tx, e.ty)] += e.weight ?? CROWD_SOFT_PENALTY;
    }
  }

  function clearCrowdWeights() {
    dynamicCrowd.fill(0);
  }

  /**
   * Find an optimal road-preferring path from `(startTx, startTy)` to `(goalTx, goalTy)`.
   * Writes `{ tx, ty, x, y }` waypoints into `options.out` (if provided) or a fresh array.
   * Excludes start tile when path has >= 2 nodes so callers immediately move toward node[0].
   */
  function findPath(startTx, startTy, goalTx, goalTy, options = {}) {
    const {
      allowDiagonal = true,
      simplify = true,
      useCrowdWeights = false,
      avoidIndices = null,
      maxExpansions = total * 2,
      out = [],
    } = options;
    out.length = 0;

    const s = findNearestWalkable(startTx, startTy, 6);
    const g = findNearestWalkable(goalTx, goalTy, 6);
    if (!s || !g) return out;

    const startIdx = idxOf(s.tx, s.ty);
    const goalIdx = idxOf(g.tx, g.ty);
    if (startIdx === goalIdx) {
      out.push({ tx: g.tx, ty: g.ty, x: (g.tx + 0.5) * tileSize, y: (g.ty + 0.5) * tileSize });
      return out;
    }

    const stamp = nextSearchStamp();
    heapSize = 0;
    gScore[startIdx] = 0;
    fScore[startIdx] = heuristic(s.tx, s.ty, g.tx, g.ty);
    parent[startIdx] = -1;
    openStamp[startIdx] = stamp;
    heapPush(startIdx);

    const dirLimit = allowDiagonal ? 8 : 4;
    let expansions = 0;
    let found = false;

    while (heapSize > 0 && expansions < maxExpansions) {
      const cur = heapPop();
      if (cur === goalIdx) {
        found = true;
        break;
      }
      closedStamp[cur] = stamp;
      expansions++;

      const cx = cur % cols;
      const cy = (cur / cols) | 0;
      const curG = gScore[cur];
      const pIdx = parent[cur];
      const prevDx = pIdx >= 0 ? cx - (pIdx % cols) : 0;
      const prevDy = pIdx >= 0 ? cy - ((pIdx / cols) | 0) : 0;

      for (let d = 0; d < dirLimit; d++) {
        const dx = DIR_DX[d];
        const dy = DIR_DY[d];
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const nIdx = ny * cols + nx;
        if (solid[nIdx] !== 0 || closedStamp[nIdx] === stamp) continue;

        // Corner-cutting prevention for diagonal steps
        if (d >= 4) {
          if (solid[cy * cols + nx] !== 0 || solid[ny * cols + cx] !== 0) continue;
        }

        let tileMoveCost = cost[nIdx];
        if (useCrowdWeights && nIdx !== goalIdx) {
          tileMoveCost += dynamicCrowd[nIdx];
        }
        if (avoidIndices && nIdx !== goalIdx && avoidIndices.has(nIdx)) {
          tileMoveCost += CROWD_SOFT_PENALTY;
        }

        const turn = pIdx >= 0 && (dx !== prevDx || dy !== prevDy) ? TURN_PENALTY : 0;
        const tentativeG = curG + DIR_STEP[d] * tileMoveCost + turn;

        if (openStamp[nIdx] !== stamp) {
          parent[nIdx] = cur;
          gScore[nIdx] = tentativeG;
          fScore[nIdx] = tentativeG + heuristic(nx, ny, g.tx, g.ty);
          openStamp[nIdx] = stamp;
          heapPush(nIdx);
        } else if (tentativeG < gScore[nIdx]) {
          parent[nIdx] = cur;
          gScore[nIdx] = tentativeG;
          fScore[nIdx] = tentativeG + heuristic(nx, ny, g.tx, g.ty);
          heapBubbleUp(heapIdx[nIdx]);
        }
      }
    }

    if (!found) return out;

    // Reconstruct path from goal -> start into tempPath
    let len = 0;
    let cur = goalIdx;
    while (cur >= 0 && len < total) {
      tempPath[len++] = cur;
      if (cur === startIdx) break;
      cur = parent[cur];
    }

    // Reverse into output (skipping startIdx at tempPath[len - 1]), optionally collapsing collinear runs
    let prevX = s.tx;
    let prevY = s.ty;
    let lastDirX = 0;
    let lastDirY = 0;

    for (let i = len - 2; i >= 0; i--) {
      const node = tempPath[i];
      const tx = node % cols;
      const ty = (node / cols) | 0;
      const dx = tx - prevX;
      const dy = ty - prevY;

      if (simplify && out.length > 0 && dx === lastDirX && dy === lastDirY) {
        const last = out[out.length - 1];
        last.tx = tx;
        last.ty = ty;
        last.x = (tx + 0.5) * tileSize;
        last.y = (ty + 0.5) * tileSize;
      } else {
        out.push({
          tx,
          ty,
          x: (tx + 0.5) * tileSize,
          y: (ty + 0.5) * tileSize,
        });
      }
      prevX = tx;
      prevY = ty;
      lastDirX = dx;
      lastDirY = dy;
    }

    return out;
  }

  /**
   * Collect walkable tiles belonging to a semantic zone (cached lazily).
   */
  const zoneWalkableCache = new Map();
  function getWalkableTilesInZone(zone) {
    let cached = zoneWalkableCache.get(zone);
    if (cached) return cached;
    cached = [];
    if (m.zoneGrid) {
      for (let i = 0; i < total; i++) {
        if (m.zoneGrid[i] === zone && solid[i] === 0) {
          cached.push({ tx: i % cols, ty: (i / cols) | 0, idx: i });
        }
      }
    }
    if (cached.length === 0) {
      for (const slot of Object.values(m.slots)) {
        if (slot && slot.zone === zone && isWalkable(slot.tx, slot.ty)) {
          cached.push({ tx: slot.tx, ty: slot.ty, idx: idxOf(slot.tx, slot.ty) });
        }
      }
    }
    zoneWalkableCache.set(zone, cached);
    return cached;
  }

  function findRandomWalkableInZone(zone, rng = Math.random) {
    const tiles = getWalkableTilesInZone(zone);
    if (!tiles.length) return findNearestWalkable(cols >> 1, rows >> 1, 10);
    const pick = tiles[Math.floor(rng() * tiles.length) % tiles.length];
    return { tx: pick.tx, ty: pick.ty };
  }

  return {
    tileSize,
    cols,
    rows,
    total,
    inBounds,
    idxOf,
    isWalkable,
    getTileCost,
    tileToWorld,
    worldToTile,
    findNearestWalkable,
    findPath,
    setCrowdWeights,
    clearCrowdWeights,
    getWalkableTilesInZone,
    findRandomWalkableInZone,
  };
}

// ============================================================================
// Anchor Reservation Registry (Seats, Desks, Board Watch Slots, Benches, Doorways)
// ============================================================================

const ACTIVITY_HINT_MATCH = Object.freeze({
  inspect_board: ["inspect_board", "board_watch", "board", "watch"],
  work_desk: ["work_desk", "desk", "craft", "workbench", "forge"],
  sit_coffee: ["sit_coffee", "seat", "cafe", "coffee", "chair", "tavern_seat", "bar"],
  nap: ["nap", "bench", "hammock", "rest", "seat"],
  sleeping_mode: ["sleeping_mode", "sleep", "home", "residence", "indoor", "cottage"],
  read_memory: ["read_memory", "library", "read", "study", "desk"],
  alert_help: ["alert_help", "plaza", "board", "fountain"],
  carry_depart: ["carry_depart", "gate", "dock", "depart"],
  cheer_deliver: ["cheer_deliver", "plaza", "trophy", "fountain"],
  chat_pair: ["chat_pair", "plaza", "tavern", "bench", "seat"],
  idle: ["idle", "plaza", "bench", "stroll"],
  stroll: ["stroll", "plaza", "idle"],
});

function matchesActivityHint(slot, activity) {
  if (!slot || !activity) return false;
  const hint = String(slot.activityHint || "").toLowerCase();
  const id = String(slot.id || "").toLowerCase();
  if (hint === activity) return true;
  const tokens = ACTIVITY_HINT_MATCH[activity];
  if (!tokens) return false;
  for (const tok of tokens) {
    if (hint.includes(tok) || id.includes(tok)) return true;
  }
  return false;
}

/**
 * Coordinates slot reservations across all town zones so NPCs sit neatly on cafe chairs,
 * gather in arcs around the notice board, work at distinct workshop desks, share indoor
 * cottages cleanly when crowded, and space out across building doorways.
 *
 * @param {any} mapSpec
 * @param {ReturnType<typeof createTownPathfinder> | null} [pathfinder]
 */
export function createAnchorReservationRegistry(mapSpec, pathfinder = null) {
  const m = normalizeMapSpec(mapSpec);
  const pf = pathfinder || createTownPathfinder(mapSpec);
  const { tileSize, cols } = m;

  const slotById = new Map();
  const slotsByZone = new Map();
  const doorwayTileSet = new Set();
  const buildingDoorByZone = new Map();

  for (const [id, raw] of Object.entries(m.slots)) {
    if (!raw) continue;
    const slot = {
      id: raw.id || id,
      zone: raw.zone || "plaza",
      tx: Number(raw.tx) | 0,
      ty: Number(raw.ty) | 0,
      facing: raw.facing || "down",
      activityHint: raw.activityHint || "",
      indoor: Boolean(raw.indoor),
      capacity: Math.max(1, Number(raw.capacity) || (raw.indoor ? 4 : 1)),
      seatOffsetY: Number.isFinite(raw.seatOffsetY) ? raw.seatOffsetY : 0,
      buildingId: raw.buildingId || null,
    };
    slotById.set(slot.id, slot);
    let list = slotsByZone.get(slot.zone);
    if (!list) {
      list = [];
      slotsByZone.set(slot.zone, list);
    }
    list.push(slot);
  }

  for (const b of m.buildings) {
    if (!b?.doorTile) continue;
    const dtx = Number(b.doorTile.tx) | 0;
    const dty = Number(b.doorTile.ty) | 0;
    doorwayTileSet.add(dty * cols + dtx);
    if (b.zone && !buildingDoorByZone.has(b.zone)) {
      buildingDoorByZone.set(b.zone, { tx: dtx, ty: dty, buildingId: b.id });
    }
  }

  // Track slots owned preferentially by resident anchor NPCs (tavern keeper, guild maid, postman)
  const residentSlotOwner = new Map(); // slotId -> residentId
  for (const [resId, anchor] of Object.entries(m.residentAnchors)) {
    const sid = typeof anchor === "string" ? anchor : anchor?.slotId;
    if (sid) residentSlotOwner.set(sid, resId);
  }

  const actorReservation = new Map(); // actorId -> ReservationRecord
  const slotOccupants = new Map(); // slotId -> Set<actorId>
  const overflowByTile = new Map(); // tileIdx -> actorId
  const doorwayTraffic = new Map(); // tileIdx -> Map<actorId, expireAtMs>

  function getOccupantSet(slotId) {
    let set = slotOccupants.get(slotId);
    if (!set) {
      set = new Set();
      slotOccupants.set(slotId, set);
    }
    return set;
  }

  function release(actorId) {
    const prev = actorReservation.get(actorId);
    if (!prev) return;
    actorReservation.delete(actorId);
    if (prev.overflow) {
      const key = prev.ty * cols + prev.tx;
      if (overflowByTile.get(key) === actorId) overflowByTile.delete(key);
    } else if (prev.slotId) {
      slotOccupants.get(prev.slotId)?.delete(actorId);
    }
  }

  function makeRecord(slot, overflow = false) {
    return {
      slotId: slot.id,
      slot,
      zone: slot.zone,
      tx: slot.tx,
      ty: slot.ty,
      x: (slot.tx + 0.5) * tileSize,
      y: (slot.ty + 0.5) * tileSize,
      facing: slot.facing || "down",
      indoor: Boolean(slot.indoor),
      seatOffsetY: Number(slot.seatOffsetY) || 0,
      buildingId: slot.buildingId || null,
      overflow,
    };
  }

  function isSlotAvailable(slot, actorId, allowResidentSlot) {
    const owner = residentSlotOwner.get(slot.id);
    if (owner && owner !== actorId && !allowResidentSlot) return false;
    const occ = slotOccupants.get(slot.id);
    if (!occ) return true;
    if (occ.has(actorId)) return true;
    return occ.size < slot.capacity;
  }

  function getZoneCenterTile(zone) {
    const zInfo = m.zones?.[zone];
    if (zInfo && Number.isFinite(zInfo.tx) && Number.isFinite(zInfo.ty)) {
      return { tx: Math.round(zInfo.tx), ty: Math.round(zInfo.ty) };
    }
    if (zInfo && Number.isFinite(zInfo.x) && Number.isFinite(zInfo.y)) {
      return pf.worldToTile(zInfo.x, zInfo.y);
    }
    const list = slotsByZone.get(zone);
    if (list && list.length > 0) {
      let sx = 0;
      let sy = 0;
      for (const s of list) {
        sx += s.tx;
        sy += s.ty;
      }
      return { tx: Math.round(sx / list.length), ty: Math.round(sy / list.length) };
    }
    const door = buildingDoorByZone.get(zone);
    if (door) return { tx: door.tx, ty: door.ty };
    return { tx: m.cols >> 1, ty: m.rows >> 1 };
  }

  function allocateOverflow(actorId, zone, anchorTx, anchorTy) {
    const occupiedTiles = new Set(overflowByTile.keys());
    for (const [sid, occ] of slotOccupants.entries()) {
      if (occ.size > 0) {
        const s = slotById.get(sid);
        if (s) occupiedTiles.add(s.ty * cols + s.tx);
      }
    }
    for (const dt of doorwayTileSet) occupiedTiles.add(dt);

    const picked = pf.findNearestWalkable(anchorTx, anchorTy, 7, occupiedTiles)
      || pf.findNearestWalkable(anchorTx, anchorTy, 7, doorwayTileSet)
      || pf.findNearestWalkable(anchorTx, anchorTy, 7)
      || { tx: anchorTx, ty: anchorTy };

    const tileKey = picked.ty * cols + picked.tx;
    overflowByTile.set(tileKey, actorId);
    const facing = facingBetween(picked.tx, picked.ty, anchorTx, anchorTy);
    const synthetic = {
      id: `overflow:${zone}:${picked.tx}:${picked.ty}`,
      zone,
      tx: picked.tx,
      ty: picked.ty,
      facing,
      activityHint: "",
      indoor: false,
      capacity: 1,
      seatOffsetY: 0,
      buildingId: null,
    };
    const rec = makeRecord(synthetic, true);
    actorReservation.set(actorId, rec);
    return rec;
  }

  /**
   * Reserve the best available anchor slot for `actorId` in `zone`.
   */
  function reserve(actorId, opts = {}) {
    const {
      zone = "plaza",
      preferredSlotId = null,
      activity = "idle",
      preferIndoor = activity === "sleeping_mode",
      preferOutdoor = false,
      allowResidentSlot = false,
      nearTx = null,
      nearTy = null,
    } = opts;

    // 1. Keep existing reservation if already matching preferred slot (in the requested zone) or zone+activity cleanly
    const existing = actorReservation.get(actorId);
    if (existing) {
      if (preferredSlotId && existing.slotId === preferredSlotId && existing.zone === zone) return existing;
      if (!preferredSlotId && !existing.overflow && existing.zone === zone) {
        const indoorOk = preferIndoor ? existing.indoor : preferOutdoor ? !existing.indoor : true;
        if (indoorOk && (matchesActivityHint(existing.slot, activity) || !activity || activity === "idle")) {
          return existing;
        }
      }
    }

    release(actorId);

    // 2. Direct preferred slot (must belong to requested zone so stale cross-zone slotIds never cancel walks)
    if (preferredSlotId) {
      const pref = slotById.get(preferredSlotId);
      if (pref && pref.zone === zone && isSlotAvailable(pref, actorId, allowResidentSlot)) {
        getOccupantSet(pref.id).add(actorId);
        const rec = makeRecord(pref, false);
        actorReservation.set(actorId, rec);
        return rec;
      }
    }

    // 3. Score candidate slots in target zone
    const candidates = slotsByZone.get(zone) || [];
    const actorHash = hashString(actorId);
    let bestSlot = null;
    let bestScore = -Infinity;

    for (let i = 0; i < candidates.length; i++) {
      const slot = candidates[i];
      if (!isSlotAvailable(slot, actorId, allowResidentSlot)) continue;

      let score = 0;
      const occCount = slotOccupants.get(slot.id)?.size || 0;
      score -= occCount * 22; // Spread NPCs across empty slots first
      if (matchesActivityHint(slot, activity)) score += 30;
      if (preferIndoor) score += slot.indoor ? 26 : -14;
      if (preferOutdoor) score += slot.indoor ? -18 : 12;
      if (Number.isFinite(nearTx) && Number.isFinite(nearTy)) {
        const dist = Math.hypot(slot.tx - nearTx, slot.ty - nearTy);
        score -= dist * 1.1;
      }
      // Deterministic spread tie-breaker per actor so NPCs don't all pick slot[0]
      score += ((actorHash ^ hashString(slot.id)) & 255) / 256;

      if (score > bestScore) {
        bestScore = score;
        bestSlot = slot;
      }
    }

    if (bestSlot) {
      getOccupantSet(bestSlot.id).add(actorId);
      const rec = makeRecord(bestSlot, false);
      actorReservation.set(actorId, rec);
      return rec;
    }

    // 4. Fallback overflow standing spot near zone anchor (zero stacking!)
    const center = getZoneCenterTile(zone);
    return allocateOverflow(actorId, zone, center.tx, center.ty);
  }

  /**
   * Reserve a facing pair of slots/tiles for two NPCs having an encounter (`chat_pair`).
   */
  function reservePair(actorA, actorB, zone = "plaza", opts = {}) {
    release(actorA);
    release(actorB);

    const candidates = slotsByZone.get(zone) || [];
    let bestPair = null;
    let bestDist = Infinity;

    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      if (a.indoor || !isSlotAvailable(a, actorA, false)) continue;
      for (let j = i + 1; j < candidates.length; j++) {
        const b = candidates[j];
        if (b.indoor || !isSlotAvailable(b, actorB, false)) continue;
        const d = Math.hypot(a.tx - b.tx, a.ty - b.ty);
        if (d >= 0.9 && d <= 2.6 && d < bestDist) {
          bestDist = d;
          bestPair = [a, b];
        }
      }
    }

    if (bestPair) {
      const [sa, sb] = bestPair;
      getOccupantSet(sa.id).add(actorA);
      getOccupantSet(sb.id).add(actorB);
      const recA = { ...makeRecord(sa, false), facing: facingBetween(sa.tx, sa.ty, sb.tx, sb.ty) };
      const recB = { ...makeRecord(sb, false), facing: facingBetween(sb.tx, sb.ty, sa.tx, sa.ty) };
      actorReservation.set(actorA, recA);
      actorReservation.set(actorB, recB);
      return [recA, recB];
    }

    // Fallback: reserve actorA first, then place actorB on an adjacent walkable tile
    const recA = reserve(actorA, { zone, activity: "chat_pair", preferOutdoor: true, ...opts });
    const adjOffsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0]];
    let placedB = null;
    for (const [dx, dy] of adjOffsets) {
      const bx = recA.tx + dx;
      const by = recA.ty + dy;
      const bIdx = by * cols + bx;
      if (pf.isWalkable(bx, by) && !doorwayTileSet.has(bIdx) && !overflowByTile.has(bIdx)) {
        overflowByTile.set(bIdx, actorB);
        placedB = makeRecord({
          id: `overflow:pair:${zone}:${bx}:${by}`,
          zone,
          tx: bx,
          ty: by,
          facing: facingBetween(bx, by, recA.tx, recA.ty),
          indoor: false,
          capacity: 1,
          seatOffsetY: 0,
        }, true);
        actorReservation.set(actorB, placedB);
        break;
      }
    }
    if (!placedB) {
      placedB = reserve(actorB, { zone, activity: "chat_pair", preferOutdoor: true, nearTx: recA.tx, nearTy: recA.ty });
    }
    recA.facing = facingBetween(recA.tx, recA.ty, placedB.tx, placedB.ty);
    placedB.facing = facingBetween(placedB.tx, placedB.ty, recA.tx, recA.ty);
    return [recA, placedB];
  }

  /**
   * Doorway spacing: register transient doorway occupancy so two NPCs do not clip
   * into the exact same threshold pixel while entering/exiting a building.
   */
  function touchDoorway(actorId, tx, ty, nowMs = performance.now(), holdMs = 950) {
    const key = ty * cols + tx;
    if (!doorwayTileSet.has(key)) return 0;
    let map = doorwayTraffic.get(key);
    if (!map) {
      map = new Map();
      doorwayTraffic.set(key, map);
    }
    for (const [id, exp] of map.entries()) {
      if (exp <= nowMs) map.delete(id);
    }
    map.set(actorId, nowMs + holdMs);
    let rank = 0;
    for (const id of map.keys()) {
      if (id === actorId) break;
      rank++;
    }
    return rank; // 0 = clear, >=1 = yield briefly or offset laterally
  }

  function getIndoorCountsByZone() {
    const counts = new Map();
    for (const rec of actorReservation.values()) {
      if (!rec.indoor) continue;
      counts.set(rec.zone, (counts.get(rec.zone) || 0) + 1);
    }
    return counts;
  }

  function getReservation(actorId) {
    return actorReservation.get(actorId) || null;
  }

  function getSlotOccupants(slotId) {
    const occ = slotOccupants.get(slotId);
    return occ ? [...occ] : [];
  }

  function isDoorwayTile(tx, ty) {
    return doorwayTileSet.has(ty * cols + tx);
  }

  function clear() {
    actorReservation.clear();
    slotOccupants.clear();
    overflowByTile.clear();
    doorwayTraffic.clear();
  }

  return {
    reserve,
    reservePair,
    release,
    getReservation,
    getSlotOccupants,
    getIndoorCountsByZone,
    getZoneCenterTile,
    touchDoorway,
    isDoorwayTile,
    clear,
    slotsByZone,
    slotById,
  };
}
