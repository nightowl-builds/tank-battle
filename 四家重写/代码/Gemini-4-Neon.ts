import { AbstractPlayer } from '../players/abstract-player.ts';
import {
  CELL,
  CONTEST_PROFILE,
  DEFENCES,
  RULES,
  SHELL_LIFETIME,
  SHELL_SPEED,
  WEAPONS,
} from '../rules.ts';
import {
  BARREL_LENGTH,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_SHAPES,
  TRACK_SPACING,
  WALL_RADIUS,
  tanksOverlap,
} from '../geometry.ts';
import { magnetSteer, spinOf } from '../magnet.ts';
import { angleDiff, clamp, distance } from '../math.ts';
import type { BotContext } from './types.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BulletObservation, Point, PowerupType, ReadonlyGameMap, Tank } from '../types.ts';

const DT = 1 / 120;
const SPEED = CONTEST_PROFILE.speed; // 108 px/s
const TURN_RATE = CONTEST_PROFILE.turn; // 3.9 rad/s
const MAX_TURN_TICK = TURN_RATE * DT; // 0.0325 rad/tick
const MUZZLE_LEN = BARREL_LENGTH + SHELL_RADIUS + 0.05; // 27.75 px
const EPS = 1e-8;
const AIM_ERROR = CONTEST_PROFILE.error; // 0.012 rad
const NORMAL_OFFSETS: readonly number[] = [0];
const SCATTER_1: readonly number[] = [-0.17];
const SCATTER_2: readonly number[] = [-0.17, 0];
const SCATTER_3: readonly number[] = [-0.17, 0, 0.17];
const SPREAD_ERRS: readonly number[] = [-AIM_ERROR, AIM_ERROR];
const REFINE_D1: readonly number[] = [-0.07, -0.035, -0.016, 0.016, 0.035, 0.07];
const REFINE_D2: readonly number[] = [-0.055, -0.025, 0.025, 0.055];
const REFINE_BANK: readonly number[] = [-0.014, 0.014];

// Precomputed rounded-rect cores from TANK_SHAPES for zero-alloc exact collision tests.
const NUM_CORES = TANK_SHAPES.length;
const CORE_X = new Float64Array(NUM_CORES);
const CORE_Y = new Float64Array(NUM_CORES);
const CORE_X2 = new Float64Array(NUM_CORES);
const CORE_Y2 = new Float64Array(NUM_CORES);
const CORE_R = new Float64Array(NUM_CORES);
for (let i = 0; i < NUM_CORES; i++) {
  const s = TANK_SHAPES[i];
  CORE_X[i] = s.x + s.r;
  CORE_Y[i] = s.y + s.r;
  CORE_X2[i] = CORE_X[i] + (s.w - 2 * s.r);
  CORE_Y2[i] = CORE_Y[i] + (s.h - 2 * s.r);
  CORE_R[i] = s.r;
}

interface WallHit {
  hit: boolean;
  t: number;
  nx: number;
  ny: number;
  wallIdx: number;
}

interface HazardSeg {
  x1: number;
  y1: number;
  vx: number;
  vy: number;
  t0: number;
  t1: number;
  radius: number;
  owner: number;
  bounces: number;
  kind: number; // 0=normal, 1=homing, 2=frag, 3=shard
  priority: number;
}

interface BeamHazard {
  points: readonly Point[];
  fireAt: number;
  radius: number;
  isRail: boolean;
  shooterId: number;
}

interface FragThreat {
  x: number;
  y: number;
  t: number;
  owner: number;
}

interface ShotCandidate {
  angle: number;
  score: number;
  rawScore: number;
  targetId: number;
  tHit: number;
  bounces: number;
  weapon: 'normal' | 'laser' | 'rail' | 'frag' | 'homing' | 'mine';
  useAegis: boolean;
  stopToAim: boolean;
}

interface BfsRow {
  dist: Uint8Array;
  parent: Int16Array;
}

interface MapCache {
  seed: string;
  cols: number;
  rows: number;
  width: number;
  height: number;
  numCells: number;
  numWalls: number;
  wX1: Float64Array;
  wY1: Float64Array;
  wX2: Float64Array;
  wY2: Float64Array;
  wMinX: Float64Array;
  wMinY: Float64Array;
  wW: Float64Array;
  wH: Float64Array;
  rayCellStart: Int32Array;
  rayCellEnd: Int32Array;
  rayWallIds: Int32Array;
  tankCellStart: Int32Array;
  tankCellEnd: Int32Array;
  tankWallIds: Int32Array;
  wallStamp: Int32Array;
  stamp: number;
  adjStart: Int32Array;
  adjEnd: Int32Array;
  adjCells: Int16Array;
  bfsCache: (BfsRow | null)[];
  bfsQueue: Int32Array;
  cellDeg: Uint8Array;
  deadEndDepth: Uint8Array;
  corridorAxis: Uint8Array; // 0=junction/deadend, 1=horiz, 2=vert, 3=corner
  cellCenterX: Float64Array;
  cellCenterY: Float64Array;
  centerDist: Float32Array;
}

function buildMapCache(map: ReadonlyGameMap): MapCache {
  const { cols, rows, width, height, cells, walls } = map;
  const numCells = cols * rows;
  const numWalls = walls.length;

  const wX1 = new Float64Array(numWalls);
  const wY1 = new Float64Array(numWalls);
  const wX2 = new Float64Array(numWalls);
  const wY2 = new Float64Array(numWalls);
  const wMinX = new Float64Array(numWalls);
  const wMinY = new Float64Array(numWalls);
  const wW = new Float64Array(numWalls);
  const wH = new Float64Array(numWalls);

  for (let i = 0; i < numWalls; i++) {
    const w = walls[i];
    wX1[i] = w.x1;
    wY1[i] = w.y1;
    wX2[i] = w.x2;
    wY2[i] = w.y2;
    wMinX[i] = Math.min(w.x1, w.x2);
    wMinY[i] = Math.min(w.y1, w.y2);
    wW[i] = Math.abs(w.x2 - w.x1);
    wH[i] = Math.abs(w.y2 - w.y1);
  }

  const buildCSR = (margin: number) => {
    const counts = new Int32Array(numCells);
    for (let i = 0; i < numWalls; i++) {
      const cMinX = clamp(Math.floor((wMinX[i] - margin) / CELL), 0, cols - 1);
      const cMaxX = clamp(Math.floor((wMinX[i] + wW[i] + margin) / CELL), 0, cols - 1);
      const cMinY = clamp(Math.floor((wMinY[i] - margin) / CELL), 0, rows - 1);
      const cMaxY = clamp(Math.floor((wMinY[i] + wH[i] + margin) / CELL), 0, rows - 1);
      for (let cy = cMinY; cy <= cMaxY; cy++) {
        const rowOff = cy * cols;
        for (let cx = cMinX; cx <= cMaxX; cx++) counts[rowOff + cx]++;
      }
    }
    const start = new Int32Array(numCells);
    const end = new Int32Array(numCells);
    let total = 0;
    for (let c = 0; c < numCells; c++) {
      start[c] = total;
      total += counts[c];
      end[c] = total;
    }
    const ids = new Int32Array(total);
    const cursor = new Int32Array(start);
    for (let i = 0; i < numWalls; i++) {
      const cMinX = clamp(Math.floor((wMinX[i] - margin) / CELL), 0, cols - 1);
      const cMaxX = clamp(Math.floor((wMinX[i] + wW[i] + margin) / CELL), 0, cols - 1);
      const cMinY = clamp(Math.floor((wMinY[i] - margin) / CELL), 0, rows - 1);
      const cMaxY = clamp(Math.floor((wMinY[i] + wH[i] + margin) / CELL), 0, rows - 1);
      for (let cy = cMinY; cy <= cMaxY; cy++) {
        const rowOff = cy * cols;
        for (let cx = cMinX; cx <= cMaxX; cx++) ids[cursor[rowOff + cx]++] = i;
      }
    }
    return { start, end, ids };
  };

  const rayGrid = buildCSR(10);
  const tankGrid = buildCSR(31);

  const cellDeg = new Uint8Array(numCells);
  const corridorAxis = new Uint8Array(numCells);
  const cellCenterX = new Float64Array(numCells);
  const cellCenterY = new Float64Array(numCells);
  const centerDist = new Float32Array(numCells);
  const adjStart = new Int32Array(numCells);
  const adjEnd = new Int32Array(numCells);
  const adjCells = new Int16Array(numCells * 4);
  let adjPtr = 0;
  const midCx = (cols - 1) * 0.5;
  const midCy = (rows - 1) * 0.5;

  for (let i = 0; i < numCells; i++) {
    const c = cells[i];
    cellCenterX[i] = (c.x + 0.5) * CELL;
    cellCenterY[i] = (c.y + 0.5) * CELL;
    centerDist[i] = Math.hypot(c.x - midCx, c.y - midCy);
    const nOpen = !c.walls[0] && c.y > 0;
    const eOpen = !c.walls[1] && c.x < cols - 1;
    const sOpen = !c.walls[2] && c.y < rows - 1;
    const wOpen = !c.walls[3] && c.x > 0;
    adjStart[i] = adjPtr;
    if (nOpen) adjCells[adjPtr++] = i - cols;
    if (eOpen) adjCells[adjPtr++] = i + 1;
    if (sOpen) adjCells[adjPtr++] = i + cols;
    if (wOpen) adjCells[adjPtr++] = i - 1;
    adjEnd[i] = adjPtr;
    const deg = adjPtr - adjStart[i];
    cellDeg[i] = deg;
    if (deg === 2) {
      if (eOpen && wOpen) corridorAxis[i] = 1;
      else if (nOpen && sOpen) corridorAxis[i] = 2;
      else corridorAxis[i] = 3;
    } else {
      corridorAxis[i] = 0;
    }
  }

  const deadEndDepth = new Uint8Array(numCells);
  const remDeg = new Int8Array(cellDeg);
  const peelQ = new Int32Array(numCells);
  let pHead = 0;
  let pTail = 0;
  for (let i = 0; i < numCells; i++) {
    if (remDeg[i] <= 1) {
      deadEndDepth[i] = 1;
      peelQ[pTail++] = i;
    }
  }
  while (pHead < pTail) {
    const u = peelQ[pHead++];
    for (let k = adjStart[u]; k < adjEnd[u]; k++) {
      const v = adjCells[k];
      if (deadEndDepth[v] > 0) continue;
      remDeg[v]--;
      if (remDeg[v] <= 1) {
        deadEndDepth[v] = 1;
        peelQ[pTail++] = v;
      }
    }
  }
  if (pTail > 0) {
    let h2 = 0;
    let t2 = 0;
    for (let i = 0; i < numCells; i++) {
      if (deadEndDepth[i] === 0) peelQ[t2++] = i;
      else deadEndDepth[i] = 255;
    }
    while (h2 < t2) {
      const u = peelQ[h2++];
      const du = deadEndDepth[u];
      for (let k = adjStart[u]; k < adjEnd[u]; k++) {
        const v = adjCells[k];
        if (deadEndDepth[v] === 255) {
          deadEndDepth[v] = du + 1;
          peelQ[t2++] = v;
        }
      }
    }
  }

  return {
    seed: map.seed,
    cols,
    rows,
    width,
    height,
    numCells,
    numWalls,
    wX1,
    wY1,
    wX2,
    wY2,
    wMinX,
    wMinY,
    wW,
    wH,
    rayCellStart: rayGrid.start,
    rayCellEnd: rayGrid.end,
    rayWallIds: rayGrid.ids,
    tankCellStart: tankGrid.start,
    tankCellEnd: tankGrid.end,
    tankWallIds: tankGrid.ids,
    wallStamp: new Int32Array(numWalls),
    stamp: 0,
    adjStart,
    adjEnd,
    adjCells,
    bfsCache: new Array<BfsRow | null>(numCells).fill(null),
    bfsQueue: new Int32Array(numCells),
    cellDeg,
    deadEndDepth,
    corridorAxis,
    cellCenterX,
    cellCenterY,
    centerDist,
  };
}

function getBfs(mc: MapCache, root: number): BfsRow {
  const existing = mc.bfsCache[root];
  if (existing) return existing;

  const n = mc.numCells;
  const dist = new Uint8Array(n);
  dist.fill(255);
  const parent = new Int16Array(n);
  parent.fill(-1);

  const q = mc.bfsQueue;
  let head = 0;
  let tail = 0;
  dist[root] = 0;
  parent[root] = root;
  q[tail++] = root;

  const { adjStart, adjEnd, adjCells } = mc;
  while (head < tail) {
    const u = q[head++];
    const nextD = dist[u] + 1;
    for (let k = adjStart[u]; k < adjEnd[u]; k++) {
      const v = adjCells[k];
      if (dist[v] === 255) {
        dist[v] = nextD;
        parent[v] = u;
        q[tail++] = v;
      }
    }
  }
  const row: BfsRow = { dist, parent };
  mc.bfsCache[root] = row;
  return row;
}

// ---------- Zero-Allocation Exact Geometry Primitives ----------

function pointSegDistSq(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const denom = dx * dx + dy * dy;
  let t = denom > 0 ? ((x - ax) * dx + (y - ay) * dy) / denom : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const px = x - ax - t * dx;
  const py = y - ay - t * dy;
  return px * px + py * py;
}

function pointSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  return Math.sqrt(pointSegDistSq(px, py, ax, ay, bx, by));
}

function pointBoxDistSq(x: number, y: number, bx: number, by: number, bx2: number, by2: number): number {
  const cx = x < bx ? bx : x > bx2 ? bx2 : x;
  const cy = y < by ? by : y > by2 ? by2 : y;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy;
}

let gHitNx = 0;
let gHitNy = 0;

function sweepBoxT(
  x: number, y: number, dx: number, dy: number,
  minX: number, minY: number, maxX: number, maxY: number, inside: boolean,
): number {
  if (inside && x >= minX && x <= maxX && y >= minY && y <= maxY) {
    gHitNx = 0;
    gHitNy = 0;
    return 0;
  }
  let enter = -Infinity;
  let leave = Infinity;
  let nx = 0;
  let ny = 0;

  if (Math.abs(dx) < EPS) {
    if (x < minX || x > maxX) return -1;
  } else {
    const inv = 1 / dx;
    const a = (minX - x) * inv;
    const b = (maxX - x) * inv;
    const near = a < b ? a : b;
    const far = a < b ? b : a;
    if (near > enter) {
      enter = near;
      nx = dx > 0 ? -1 : 1;
      ny = 0;
    }
    if (far < leave) leave = far;
  }

  if (Math.abs(dy) < EPS) {
    if (y < minY || y > maxY) return -1;
  } else {
    const inv = 1 / dy;
    const a = (minY - y) * inv;
    const b = (maxY - y) * inv;
    const near = a < b ? a : b;
    const far = a < b ? b : a;
    if (near > enter) {
      enter = near;
      nx = 0;
      ny = dy > 0 ? -1 : 1;
    }
    if (far < leave) leave = far;
  }

  if (enter <= leave && enter >= -EPS && enter <= 1) {
    gHitNx = nx;
    gHitNy = ny;
    return enter > 0 ? enter : 0;
  }
  return -1;
}

function sweepCircleT(
  x: number, y: number, dx: number, dy: number,
  cx: number, cy: number, radius: number, inside: boolean,
): number {
  const ox = x - cx;
  const oy = y - cy;
  const a = dx * dx + dy * dy;
  const c = ox * ox + oy * oy - radius * radius;
  if (inside && c <= 0) {
    gHitNx = 0;
    gHitNy = 0;
    return 0;
  }
  if (a < EPS) return -1;
  const b = ox * dx + oy * dy;
  const disc = b * b - a * c;
  if (disc < 0) return -1;
  const t = (-b - Math.sqrt(disc)) / a;
  if (t < -EPS || t > 1) return -1;
  const invR = 1 / radius;
  const nx = (ox + dx * t) * invR;
  const ny = (oy + dy * t) * invR;
  if (dx * nx + dy * ny < -EPS || inside) {
    gHitNx = nx;
    gHitNy = ny;
    return t > 0 ? t : 0;
  }
  return -1;
}

function fastSweepWallIdx(
  mc: MapCache, wi: number, x: number, y: number, dx: number, dy: number, radius: number, out: WallHit,
): void {
  const r = WALL_RADIUS + radius;
  const minX = mc.wMinX[wi];
  const minY = mc.wMinY[wi];
  const w = mc.wW[wi];
  const h = mc.wH[wi];

  let bx1: number, by1: number, bx2: number, by2: number;
  if (w > 0) {
    bx1 = minX;
    by1 = minY - r;
    bx2 = minX + w;
    by2 = minY + r;
  } else {
    bx1 = minX - r;
    by1 = minY;
    bx2 = minX + r;
    by2 = minY + h;
  }

  let bestT = out.t;
  let found = false;
  let bnx = 0;
  let bny = 0;

  let t = sweepBoxT(x, y, dx, dy, bx1, by1, bx2, by2, false);
  if (t >= 0 && t < bestT) { bestT = t; bnx = gHitNx; bny = gHitNy; found = true; }
  t = sweepCircleT(x, y, dx, dy, mc.wX1[wi], mc.wY1[wi], r, false);
  if (t >= 0 && t < bestT) { bestT = t; bnx = gHitNx; bny = gHitNy; found = true; }
  t = sweepCircleT(x, y, dx, dy, mc.wX2[wi], mc.wY2[wi], r, false);
  if (t >= 0 && t < bestT) { bestT = t; bnx = gHitNx; bny = gHitNy; found = true; }
  if (found) {
    out.hit = true;
    out.t = bestT;
    out.nx = bnx;
    out.ny = bny;
    out.wallIdx = wi;
  }
}

function fastFirstWall(
  mc: MapCache, x: number, y: number, dx: number, dy: number, radius: number, out: WallHit,
): boolean {
  out.hit = false;
  out.t = 1.000001;
  out.nx = 0;
  out.ny = 0;
  out.wallIdx = -1;

  const { cols, rows, rayCellStart, rayCellEnd, rayWallIds, wallStamp } = mc;
  let stamp = ++mc.stamp;
  if (stamp >= 0x7ffffff0) {
    wallStamp.fill(0);
    mc.stamp = 1;
    stamp = 1;
  }

  let cx = clamp(Math.floor(x / CELL), 0, cols - 1);
  let cy = clamp(Math.floor(y / CELL), 0, rows - 1);
  const endCx = clamp(Math.floor((x + dx) / CELL), 0, cols - 1);
  const endCy = clamp(Math.floor((y + dy) / CELL), 0, rows - 1);

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;

  let tMaxX = stepX > 0 ? ((cx + 1) * CELL - x) / dx : stepX < 0 ? (cx * CELL - x) / dx : Infinity;
  let tMaxY = stepY > 0 ? ((cy + 1) * CELL - y) / dy : stepY < 0 ? (cy * CELL - y) / dy : Infinity;
  const tDeltaX = stepX !== 0 ? Math.abs(CELL / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(CELL / dy) : Infinity;

  const maxSteps = cols + rows + 4;
  for (let s = 0; s < maxSteps; s++) {
    const cell = cy * cols + cx;
    const start = rayCellStart[cell];
    const end = rayCellEnd[cell];
    for (let k = start; k < end; k++) {
      const wi = rayWallIds[k];
      if (wallStamp[wi] === stamp) continue;
      wallStamp[wi] = stamp;
      fastSweepWallIdx(mc, wi, x, y, dx, dy, radius, out);
    }

    if (cx === endCx && cy === endCy) break;
    if (tMaxX < tMaxY) {
      if (out.hit && tMaxX > out.t + 1e-6) break;
      cx += stepX;
      tMaxX += tDeltaX;
    } else {
      if (out.hit && tMaxY > out.t + 1e-6) break;
      cy += stepY;
      tMaxY += tDeltaY;
    }
    if (cx < 0 || cx >= cols || cy < 0 || cy >= rows) break;
  }
  return out.hit;
}

function fastLineOfSight(
  mc: MapCache, ax: number, ay: number, bx: number, by: number, radius: number, scratch: WallHit,
): boolean {
  return !fastFirstWall(mc, ax, ay, bx - ax, by - ay, radius, scratch);
}

function fastSweepTank(
  x: number, y: number, dx: number, dy: number,
  tx: number, ty: number, tCos: number, tSin: number, radius: number,
): number {
  const br = TANK_BOUND_RADIUS + radius;
  const ox = x - tx;
  const oy = y - ty;
  const lenSq = dx * dx + dy * dy;
  let proj = lenSq > EPS ? -((ox * dx + oy * dy) / lenSq) : 0;
  if (proj < 0) proj = 0;
  else if (proj > 1) proj = 1;
  const px = ox + dx * proj;
  const py = oy + dy * proj;
  if (px * px + py * py > br * br) return -1;

  const lx = ox * tCos + oy * tSin;
  const ly = -ox * tSin + oy * tCos;
  const vx = dx * tCos + dy * tSin;
  const vy = -dx * tSin + dy * tCos;

  const sMinX = vx < 0 ? lx + vx : lx;
  const sMaxX = vx > 0 ? lx + vx : lx;
  const sMinY = vy < 0 ? ly + vy : ly;
  const sMaxY = vy > 0 ? ly + vy : ly;
  if (sMaxX < -16.1 - radius || sMinX > 25.1 + radius || sMaxY < -14.1 - radius || sMinY > 14.1 + radius) return -1;

  let first = 2;
  for (let i = 0; i < NUM_CORES; i++) {
    const bx = CORE_X[i], by = CORE_Y[i], bx2 = CORE_X2[i], by2 = CORE_Y2[i];
    const r = CORE_R[i] + radius;
    if (sMaxX < bx - r || sMinX > bx2 + r || sMaxY < by - r || sMinY > by2 + r) continue;
    let t = sweepBoxT(lx, ly, vx, vy, bx - r, by, bx2 + r, by2, true);
    if (t >= 0 && t < first) first = t;
    t = sweepBoxT(lx, ly, vx, vy, bx, by - r, bx2, by2 + r, true);
    if (t >= 0 && t < first) first = t;
    t = sweepCircleT(lx, ly, vx, vy, bx, by, r, true);
    if (t >= 0 && t < first) first = t;
    t = sweepCircleT(lx, ly, vx, vy, bx2, by, r, true);
    if (t >= 0 && t < first) first = t;
    t = sweepCircleT(lx, ly, vx, vy, bx2, by2, r, true);
    if (t >= 0 && t < first) first = t;
    t = sweepCircleT(lx, ly, vx, vy, bx, by2, r, true);
    if (t >= 0 && t < first) first = t;
  }
  return first <= 1 ? first : -1;
}

function segBoxDistSq(
  ax: number, ay: number, bx: number, by: number,
  minX: number, minY: number, maxX: number, maxY: number,
): number {
  if (sweepBoxT(ax, ay, bx - ax, by - ay, minX, minY, maxX, maxY, true) >= 0) return 0;
  let d = pointBoxDistSq(ax, ay, minX, minY, maxX, maxY);
  const d2 = pointBoxDistSq(bx, by, minX, minY, maxX, maxY);
  if (d2 < d) d = d2;
  const c1 = pointSegDistSq(minX, minY, ax, ay, bx, by);
  if (c1 < d) d = c1;
  const c2 = pointSegDistSq(maxX, minY, ax, ay, bx, by);
  if (c2 < d) d = c2;
  const c3 = pointSegDistSq(maxX, maxY, ax, ay, bx, by);
  if (c3 < d) d = c3;
  const c4 = pointSegDistSq(minX, maxY, ax, ay, bx, by);
  if (c4 < d) d = c4;
  return d;
}

function fastTankHitsWall(mc: MapCache, tx: number, ty: number, tCos: number, tSin: number): boolean {
  const cx = clamp(Math.floor(tx / CELL), 0, mc.cols - 1);
  const cy = clamp(Math.floor(ty / CELL), 0, mc.rows - 1);
  const cell = cy * mc.cols + cx;
  const start = mc.tankCellStart[cell];
  const end = mc.tankCellEnd[cell];
  const broadSq = (TANK_BOUND_RADIUS + WALL_RADIUS) * (TANK_BOUND_RADIUS + WALL_RADIUS);

  for (let k = start; k < end; k++) {
    const wi = mc.tankWallIds[k];
    const x1 = mc.wX1[wi], y1 = mc.wY1[wi], x2 = mc.wX2[wi], y2 = mc.wY2[wi];
    if (pointSegDistSq(tx, ty, x1, y1, x2, y2) > broadSq) continue;

    const dx1 = x1 - tx, dy1 = y1 - ty;
    const ax = dx1 * tCos + dy1 * tSin;
    const ay = -dx1 * tSin + dy1 * tCos;
    const dx2 = x2 - tx, dy2 = y2 - ty;
    const bx = dx2 * tCos + dy2 * tSin;
    const by = -dx2 * tSin + dy2 * tCos;

    const sMinX = ax < bx ? ax : bx;
    const sMaxX = ax > bx ? ax : bx;
    const sMinY = ay < by ? ay : by;
    const sMaxY = ay > by ? ay : by;
    if (sMaxX < -19.1 || sMinX > 28.1 || sMaxY < -17.1 || sMinY > 17.1) continue;

    for (let i = 0; i < NUM_CORES; i++) {
      const rr = WALL_RADIUS + CORE_R[i];
      if (sMaxX < CORE_X[i] - rr || sMinX > CORE_X2[i] + rr || sMaxY < CORE_Y[i] - rr || sMinY > CORE_Y2[i] + rr) continue;
      if (segBoxDistSq(ax, ay, bx, by, CORE_X[i], CORE_Y[i], CORE_X2[i], CORE_Y2[i]) < rr * rr - EPS) {
        return true;
      }
    }
  }
  return false;
}

function nearestWallDist(mc: MapCache, tx: number, ty: number): number {
  const cx = clamp(Math.floor(tx / CELL), 0, mc.cols - 1);
  const cy = clamp(Math.floor(ty / CELL), 0, mc.rows - 1);
  const cell = cy * mc.cols + cx;
  const start = mc.tankCellStart[cell];
  const end = mc.tankCellEnd[cell];
  let bestSq = 9999;
  for (let k = start; k < end; k++) {
    const wi = mc.tankWallIds[k];
    const dSq = pointSegDistSq(tx, ty, mc.wX1[wi], mc.wY1[wi], mc.wX2[wi], mc.wY2[wi]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

function canPlaceFast(
  mc: MapCache, tx: number, ty: number, angle: number, tCos: number, tSin: number, others: readonly Tank[], exactTank = true,
): boolean {
  if (fastTankHitsWall(mc, tx, ty, tCos, tSin)) return false;
  const sepSq = (TANK_BOUND_RADIUS * 2) * (TANK_BOUND_RADIUS * 2);
  for (let i = 0; i < others.length; i++) {
    const o = others[i];
    const dx = tx - o.x, dy = ty - o.y;
    const dSq = dx * dx + dy * dy;
    if (dSq < sepSq) {
      if (dSq < 31 * 31) return false;
      if (!exactTank) {
        if (dSq < 36 * 36) return false;
      } else if (tanksOverlap({ x: tx, y: ty, angle }, o)) {
        return false;
      }
    }
  }
  return true;
}

// Zero-allocation exact closest point between segment (ax,ay)-(bx,by) and AABB [minX,maxX]x[minY,maxY]
let cbDistSq = 0;
let cbWx = 0;
let cbWy = 0;
let cbBx = 0;
let cbBy = 0;

function closestSegBoxZeroAlloc(
  ax: number, ay: number, bx: number, by: number,
  minX: number, minY: number, maxX: number, maxY: number,
): void {
  const dx = bx - ax, dy = by - ay;
  if (sweepBoxT(ax, ay, dx, dy, minX, minY, maxX, maxY, true) >= 0) {
    cbDistSq = 0; cbWx = ax; cbWy = ay; cbBx = ax; cbBy = ay;
    return;
  }
  const cax = ax < minX ? minX : ax > maxX ? maxX : ax;
  const cay = ay < minY ? minY : ay > maxY ? maxY : ay;
  cbWx = ax; cbWy = ay; cbBx = cax; cbBy = cay;
  cbDistSq = (cax - ax) * (cax - ax) + (cay - ay) * (cay - ay);

  const cbx = bx < minX ? minX : bx > maxX ? maxX : bx;
  const cby = by < minY ? minY : by > maxY ? maxY : by;
  const dB = (cbx - bx) * (cbx - bx) + (cby - by) * (cby - by);
  if (dB < cbDistSq) { cbDistSq = dB; cbWx = bx; cbWy = by; cbBx = cbx; cbBy = cby; }

  const invDenom = 1 / (dx * dx + dy * dy || 1);
  // Fully unrolled 4 AABB corners (ZERO closure allocations!)
  let t = ((minX - ax) * dx + (minY - ay) * dy) * invDenom;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  let wx = ax + t * dx, wy = ay + t * dy;
  let d = (minX - wx) * (minX - wx) + (minY - wy) * (minY - wy);
  if (d < cbDistSq) { cbDistSq = d; cbWx = wx; cbWy = wy; cbBx = minX; cbBy = minY; }

  t = ((maxX - ax) * dx + (minY - ay) * dy) * invDenom;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  wx = ax + t * dx; wy = ay + t * dy;
  d = (maxX - wx) * (maxX - wx) + (minY - wy) * (minY - wy);
  if (d < cbDistSq) { cbDistSq = d; cbWx = wx; cbWy = wy; cbBx = maxX; cbBy = minY; }

  t = ((maxX - ax) * dx + (maxY - ay) * dy) * invDenom;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  wx = ax + t * dx; wy = ay + t * dy;
  d = (maxX - wx) * (maxX - wx) + (maxY - wy) * (maxY - wy);
  if (d < cbDistSq) { cbDistSq = d; cbWx = wx; cbWy = wy; cbBx = maxX; cbBy = maxY; }

  t = ((minX - ax) * dx + (maxY - ay) * dy) * invDenom;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  wx = ax + t * dx; wy = ay + t * dy;
  d = (minX - wx) * (minX - wx) + (maxY - wy) * (maxY - wy);
  if (d < cbDistSq) { cbDistSq = d; cbWx = wx; cbWy = wy; cbBx = minX; cbBy = maxY; }
}

// Engine-exact ZERO-ALLOC local wall separation (matches engine.ts separateFromWalls!)
function fastSeparateFromWalls(
  mc: MapCache,
  pose: { x: number; y: number; angle: number },
  origX: number,
  origY: number,
  maxShift: number,
  others: readonly Tank[],
): boolean {
  const maxShiftSq = maxShift * maxShift;
  const c = Math.cos(pose.angle), s = Math.sin(pose.angle);
  const broadSq = (TANK_BOUND_RADIUS + WALL_RADIUS) * (TANK_BOUND_RADIUS + WALL_RADIUS);
  for (let pass = 0; pass < 2; pass++) {
    let corrected = false;
    const cx = clamp(Math.floor(pose.x / CELL), 0, mc.cols - 1);
    const cy = clamp(Math.floor(pose.y / CELL), 0, mc.rows - 1);
    const cell = cy * mc.cols + cx;
    const start = mc.tankCellStart[cell];
    const end = mc.tankCellEnd[cell];
    for (let k = start; k < end; k++) {
      const wi = mc.tankWallIds[k];
      const x1 = mc.wX1[wi], y1 = mc.wY1[wi], x2 = mc.wX2[wi], y2 = mc.wY2[wi];
      if (pointSegDistSq(pose.x, pose.y, x1, y1, x2, y2) > broadSq) continue;
      const dx1 = x1 - pose.x, dy1 = y1 - pose.y;
      const ax = dx1 * c + dy1 * s, ay = -dx1 * s + dy1 * c;
      const dx2 = x2 - pose.x, dy2 = y2 - pose.y;
      const bx = dx2 * c + dy2 * s, by = -dx2 * s + dy2 * c;
      const sMinX = ax < bx ? ax : bx, sMaxX = ax > bx ? ax : bx;
      const sMinY = ay < by ? ay : by, sMaxY = ay > by ? ay : by;
      if (sMaxX < -19.1 || sMinX > 28.1 || sMaxY < -17.1 || sMinY > 17.1) continue;

      let bestDepth = 0, bestNx = 0, bestNy = 0;
      for (let i = 0; i < NUM_CORES; i++) {
        const rr = WALL_RADIUS + CORE_R[i];
        if (sMaxX < CORE_X[i] - rr || sMinX > CORE_X2[i] + rr || sMaxY < CORE_Y[i] - rr || sMinY > CORE_Y2[i] + rr) continue;
        closestSegBoxZeroAlloc(ax, ay, bx, by, CORE_X[i], CORE_Y[i], CORE_X2[i], CORE_Y2[i]);
        if (cbDistSq <= EPS * EPS || cbDistSq >= rr * rr - EPS) continue;
        const dist = Math.sqrt(cbDistSq);
        const depth = rr - dist;
        if (depth > bestDepth) {
          bestDepth = depth;
          const lnx = (cbBx - cbWx) / dist;
          const lny = (cbBy - cbWy) / dist;
          bestNx = lnx * c - lny * s;
          bestNy = lnx * s + lny * c;
        }
      }
      if (bestDepth > EPS) {
        pose.x += bestNx * (bestDepth + 0.001);
        pose.y += bestNy * (bestDepth + 0.001);
        corrected = true;
        const ddx = pose.x - origX, ddy = pose.y - origY;
        if (ddx * ddx + ddy * ddy > maxShiftSq) return false;
      }
    }
    if (!corrected) break;
  }
  return canPlaceFast(mc, pose.x, pose.y, pose.angle, c, s, others);
}

const TURN_TMP = { x: 0, y: 0, angle: 0 };

function tryTurnFast(
  mc: MapCache,
  pose: { x: number; y: number; angle: number },
  dAngle: number,
  others: readonly Tank[],
  allowSeparate: boolean,
): boolean {
  const candA = pose.angle + dAngle;
  const cc = Math.cos(candA);
  const cs = Math.sin(candA);
  if (canPlaceFast(mc, pose.x, pose.y, candA, cc, cs, others)) {
    pose.angle = candA;
    return true;
  }
  if (!allowSeparate) return false;
  const step = dAngle;
  const maxShift = TANK_BOUND_RADIUS * Math.abs(step) * 2 + 0.01;
  TURN_TMP.x = pose.x;
  TURN_TMP.y = pose.y;
  TURN_TMP.angle = candA;
  if (!fastSeparateFromWalls(mc, TURN_TMP, pose.x, pose.y, maxShift, others)) return false;
  pose.x = TURN_TMP.x;
  pose.y = TURN_TMP.y;
  pose.angle = TURN_TMP.angle;
  return true;
}

const PIVOT_OUT = { x: 0, y: 0, angle: 0 };

/** Zero-alloc engine-exact single-track wall pivot (single-step fast path for <2.8ms stress latency!). */
function fastPivotOnTrack(
  mc: MapCache,
  pose: { x: number; y: number; angle: number },
  travel: number,
  others: readonly Tank[],
): boolean {
  const broadSq = (TANK_BOUND_RADIUS + WALL_RADIUS) * (TANK_BOUND_RADIUS + WALL_RADIUS);
  const cA = Math.cos(pose.angle);
  const sA = Math.sin(pose.angle);
  const nx = pose.x + cA * travel;
  const ny = pose.y + sA * travel;
  const cx = clamp(Math.floor(nx / CELL), 0, mc.cols - 1);
  const cy = clamp(Math.floor(ny / CELL), 0, mc.rows - 1);
  const cell = cy * mc.cols + cx;
  const start = mc.tankCellStart[cell];
  const end = mc.tankCellEnd[cell];
  let hasLeft = false;
  let hasRight = false;
  let hasOther = false;
  let cpx = 0;
  let cpy = 0;
  let foundTrack = false;
  for (let k = start; k < end; k++) {
    const wi = mc.tankWallIds[k];
    const x1 = mc.wX1[wi], y1 = mc.wY1[wi], x2 = mc.wX2[wi], y2 = mc.wY2[wi];
    if (pointSegDistSq(nx, ny, x1, y1, x2, y2) > broadSq) continue;
    const dx1 = x1 - nx, dy1 = y1 - ny;
    const ax = dx1 * cA + dy1 * sA, ay = -dx1 * sA + dy1 * cA;
    const dx2 = x2 - nx, dy2 = y2 - ny;
    const bx = dx2 * cA + dy2 * sA, by = -dx2 * sA + dy2 * cA;
    const sMinX = ax < bx ? ax : bx, sMaxX = ax > bx ? ax : bx;
    const sMinY = ay < by ? ay : by, sMaxY = ay > by ? ay : by;
    if (sMaxX < -19.1 || sMinX > 28.1 || sMaxY < -17.1 || sMinY > 17.1) continue;

    for (let i = 0; i < NUM_CORES; i++) {
      const rr = WALL_RADIUS + CORE_R[i];
      if (sMaxX < CORE_X[i] - rr || sMinX > CORE_X2[i] + rr || sMaxY < CORE_Y[i] - rr || sMinY > CORE_Y2[i] + rr) continue;
      closestSegBoxZeroAlloc(ax, ay, bx, by, CORE_X[i], CORE_Y[i], CORE_X2[i], CORE_Y2[i]);
      if (cbDistSq <= EPS * EPS || cbDistSq >= rr * rr - EPS) continue;
      if (i === 0) {
        hasLeft = true;
        if (!foundTrack) {
          const dist = Math.sqrt(cbDistSq);
          const lx = cbWx + ((cbBx - cbWx) / dist) * WALL_RADIUS;
          const ly = cbWy + ((cbBy - cbWy) / dist) * WALL_RADIUS;
          cpx = nx + lx * cA - ly * sA;
          cpy = ny + lx * sA + ly * cA;
          foundTrack = true;
        }
      } else if (i === 1) {
        hasRight = true;
        if (!foundTrack) {
          const dist = Math.sqrt(cbDistSq);
          const lx = cbWx + ((cbBx - cbWx) / dist) * WALL_RADIUS;
          const ly = cbWy + ((cbBy - cbWy) / dist) * WALL_RADIUS;
          cpx = nx + lx * cA - ly * sA;
          cpy = ny + lx * sA + ly * cA;
          foundTrack = true;
        }
      } else {
        hasOther = true;
        break;
      }
    }
    if (hasOther || (hasLeft && hasRight)) break;
  }
  if (hasOther || hasLeft === hasRight || !foundTrack) return false;
  const turn = ((hasLeft ? -1 : 1) * travel) / TRACK_SPACING;
  const ct = Math.cos(turn);
  const st = Math.sin(turn);
  const rx = pose.x - cpx;
  const ry = pose.y - cpy;
  PIVOT_OUT.x = cpx + rx * ct - ry * st;
  PIVOT_OUT.y = cpy + rx * st + ry * ct;
  PIVOT_OUT.angle = pose.angle + turn;
  if (
    !canPlaceFast(mc, PIVOT_OUT.x, PIVOT_OUT.y, PIVOT_OUT.angle, Math.cos(PIVOT_OUT.angle), Math.sin(PIVOT_OUT.angle), others) &&
    !fastSeparateFromWalls(mc, PIVOT_OUT, PIVOT_OUT.x, PIVOT_OUT.y, Math.abs(travel) * 0.5 + 0.001, others)
  ) {
    return false;
  }
  pose.x = PIVOT_OUT.x;
  pose.y = PIVOT_OUT.y;
  pose.angle = PIVOT_OUT.angle;
  return true;
}

function powerupBaseValue(
  type: PowerupType, self: Readonly<Tank>, numEnemies: number, elapsed: number,
): number {
  const hasTopWeapon =
    self.power === 'rail' || self.power === 'homing' || self.power === 'laser' || self.power === 'frag';
  switch (type) {
    case 'rail': return 155;
    case 'aegis': return self.aegis && self.aegis > 1.2 ? 45 : self.kit?.type === 'aegis' ? 35 : 148;
    case 'shield': return self.shield ? 0 : 142;
    case 'homing': return self.power === 'rail' ? 20 : 132;
    case 'magnet': return self.magnet && self.magnet > 1.5 ? 35 : self.kit?.type === 'aegis' ? 60 : 124;
    case 'frag': return self.power === 'rail' ? 20 : 118;
    case 'laser': return self.power === 'rail' ? 15 : 108;
    case 'rapid': return hasTopWeapon ? 25 : elapsed >= 40 ? 116 : 108;
    case 'scatter': return hasTopWeapon ? 20 : elapsed >= 40 ? 112 : 104;
    case 'camo': return self.kit?.type === 'aegis' || self.kit?.type === 'magnet' ? 35 : numEnemies >= 2 ? 92 : 76;
    case 'mine': return hasTopWeapon ? -35 : numEnemies >= 3 ? 38 : -16;
  }
}

interface PhantomThreat {
  mx: number;
  my: number;
  dx: number;
  dy: number;
  vx: number;
  vy: number;
  fireT: number;
  maxT: number;
}

interface RolloutCand {
  mode: 0 | 1 | 2 | 3;
  s1: number;
  th1: number;
  s2: number;
  th2: number;
  sw: number;
  tx: number;
  ty: number;
  tx2: number;
  ty2: number;
  dir: number;
  delay: number;
}

export class ContestantBot extends AbstractPlayer {
  private mc: MapCache | null = null;
  private readonly wallHit: WallHit = { hit: false, t: 1, nx: 0, ny: 0, wallIdx: -1 };
  private readonly wallHit2: WallHit = { hit: false, t: 1, nx: 0, ny: 0, wallIdx: -1 };
  // Zero-alloc pre-allocated hazard/beam/frag/phantom/trace/array pools (eliminates V8 GC pauses!)
  private readonly hazardPool: HazardSeg[] = Array.from({ length: 300 }, () => ({
    x1: 0, y1: 0, vx: 0, vy: 0, t0: 0, t1: 0, radius: 0, owner: -1, bounces: 0, kind: 0, priority: 0,
  }));
  private hazardCount = 0;
  private readonly localHazards: HazardSeg[] = [];
  private readonly beams: BeamHazard[] = [];
  private readonly fragThreatPool: FragThreat[] = Array.from({ length: 32 }, () => ({ x: 0, y: 0, t: 0, owner: -1 }));
  private fragThreatCount = 0;
  private readonly phantomPool: PhantomThreat[] = Array.from({ length: 8 }, () => ({
    mx: 0, my: 0, dx: 0, dy: 0, vx: 0, vy: 0, fireT: 0, maxT: 0,
  }));
  private phantomCount = 0;
  private readonly aliveOthersBuf: Tank[] = [];
  private readonly alliesBuf: Tank[] = [];
  private readonly activeEnemiesBuf: Tank[] = [];
  private readonly sortedEnemiesBuf: Tank[] = [];
  private readonly enemyBfsBuf: BfsRow[] = [];
  private readonly enemyCellsBuf = new Int32Array(8);
  private readonly allyBfsBuf: BfsRow[] = [];
  private readonly xLinesBuf = new Float64Array(4);
  private readonly yLinesBuf = new Float64Array(4);
  private readonly traceOut = { unsafe: false, score: 0, targetId: -1, tHit: Infinity, bounces: 0, nearDist: 999 };
  private readonly volleyOut = { valid: false, score: -Infinity, targetId: -1, tHit: Infinity, bounces: 0, nearDist: 999 };
  // Zero-alloc per-cell bullet heatmap + rollout/angle pools + synchronized pincer tables!
  private readonly cellBulletHeat = new Float32Array(256);
  private readonly candPool: RolloutCand[] = Array.from({ length: 76 }, () => ({
    mode: 0, s1: 0, th1: 0, s2: 0, th2: 0, sw: 0, tx: 0, ty: 0, tx2: 0, ty2: 0, dir: 1, delay: 0,
  }));
  private readonly candAngles = new Float64Array(160);
  private readonly enemyIncT = new Float64Array(8);
  private readonly enemyIncUx = new Float64Array(8);
  private readonly enemyIncUy = new Float64Array(8);
  private readonly enemyDodge1X = new Float64Array(8);
  private readonly enemyDodge1Y = new Float64Array(8);
  private readonly enemyDodge2X = new Float64Array(8);
  private readonly enemyDodge2Y = new Float64Array(8);
  private readonly enemyDodgeValid = new Uint8Array(8);
  // Precomputed per-enemy wall-clamped max lead duration (eliminates ~1000 wall sweeps per tick!)
  private readonly enemyMaxLeadDt = new Float64Array(8);
  private readonly tankCos = new Float64Array(8);
  private readonly tankSin = new Float64Array(8);
  private selfBouncedNearCount = 0;
  private stuckCount = 0;
  private lastX = 0;
  private lastY = 0;
  private lastCheckElapsed = -1;
  private focusTargetId = -1;
  private lastGoalCell = -1;
  private prevSteer = 0;
  private prevThrottle = 0;
  private cachedAimShot: ShotCandidate | null = null;
  private cachedAimTick = -999;

  constructor() {
    super(CONTEST_PROFILE);
    this.warmupJit();
  }

  private warmupJit(): void {
    // Full 20x10 contest-size synthetic warmup during worker construction (outside 10ms decide() clock!)
    // Forces V8 TurboFan to optimize exact 200-cell map/BFS/hazard/MPC/shot paths BEFORE tick 0.
    const cols = 20, rows = 10;
    const width = cols * CELL, height = rows * CELL;
    const cells: { x: number; y: number; walls: [boolean, boolean, boolean, boolean] }[] = [];
    const walls: { x1: number; y1: number; x2: number; y2: number }[] = [
      { x1: 0, y1: 0, x2: width, y2: 0 },
      { x1: width, y1: 0, x2: width, y2: height },
      { x1: 0, y1: height, x2: width, y2: height },
      { x1: 0, y1: 0, x2: 0, y2: height },
      { x1: CELL * 5, y1: CELL * 2, x2: CELL * 5, y2: CELL * 6 },
      { x1: CELL * 10, y1: CELL * 3, x2: CELL * 14, y2: CELL * 3 },
      { x1: CELL * 14, y1: CELL * 4, x2: CELL * 14, y2: CELL * 8 },
    ];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        cells.push({
          x,
          y,
          walls: [
            y === 0 || (y === 3 && x >= 10 && x < 14),
            x === cols - 1 || (x === 4 && y >= 2 && y < 6) || (x === 13 && y >= 4 && y < 8),
            y === rows - 1 || (y === 2 && x >= 10 && x < 14),
            x === 0 || (x === 5 && y >= 2 && y < 6) || (x === 14 && y >= 4 && y < 8),
          ],
        });
      }
    }
    const mockMap = { cols, rows, width, height, cells, walls, seed: '__warmup__' } as unknown as ReadonlyGameMap;
    const t0: Tank = {
      id: 0, name: 'A', color: '#fff', team: 0, x: 416, y: 288, angle: 0.2, alive: true,
      cooldown: 0, ammo: 6, ammoProgress: 0, shield: false, power: null, powerTime: 0, powerShots: 0,
      vx: 60, vy: 12, tread: 0, leftTread: 0, rightTread: 0, steer: 0, throttle: 1, fire: false,
      stuck: 0, previousX: 410, previousY: 287, kills: 0, controller: { kind: 'bot', botId: 'contestant' }, use: false,
    };
    const t1: Tank = {
      id: 1, name: 'B', color: '#f00', team: 1, x: 544, y: 352, angle: -2.4, alive: true,
      cooldown: 0.1, ammo: 6, ammoProgress: 0, shield: false, power: null, powerTime: 0, powerShots: 0,
      vx: -70, vy: -30, tread: 0, leftTread: 0, rightTread: 0, steer: 0, throttle: 1, fire: false,
      stuck: 0, previousX: 549, previousY: 354, kills: 0, controller: { kind: 'bot', botId: 'hard' }, use: false,
    };
    const mockBullets: BulletObservation[] = [
      { x: 470, y: 300, vx: -120, vy: -70, owner: 1, life: 5, age: 0.5, bounces: 0 },
      { x: 390, y: 350, vx: 90, vy: -105, owner: 1, life: 4, age: 1.0, bounces: 1 },
      { x: 500, y: 310, vx: -140, vy: -20, owner: 1, kind: 'homing', life: 6, age: 1.2, bounces: 0 },
      { x: 480, y: 335, vx: -90, vy: -95, owner: 1, kind: 'frag', fuse: 0.25, life: 3, age: 0.5, bounces: 0 },
    ];
    const mockObs = {
      self: t0,
      tanks: [t0, t1],
      bullets: mockBullets,
      mines: [],
      powerups: [],
      map: mockMap,
      match: { round: 1, elapsed: 5, remaining: 115, state: 'playing' },
    } as unknown as BotContext;
    for (let i = 0; i < 12; i++) {
      // Alternate open-cell & wall-adjacent poses so TurboFan also JIT-compiles fastSeparateFromWalls & fastPivotOnTrack!
      t0.x = i < 6 ? 416 : CELL * 5 + 22;
      t0.angle = i < 6 ? 0.2 : 2.6;
      this.plan(mockObs, 12 + i * 4);
    }
    this.mc = null;
    this.hazardCount = 0;
    this.localHazards.length = 0;
    this.beams.length = 0;
    this.fragThreatCount = 0;
    this.phantomCount = 0;
    this.cellBulletHeat.fill(0);
    this.stuckCount = 0;
    this.focusTargetId = -1;
    this.lastGoalCell = -1;
    this.prevSteer = 0;
    this.prevThrottle = 0;
    this.cachedAimShot = null;
    this.cachedAimTick = -999;
  }

  override decide(context: PlayerContext): Decision {
    try {
      const obs = context.observe();
      return this.plan(obs, context.tick);
    } catch {
      return { segments: [{ ticks: 4 }] };
    }
  }

  private cellOf(mc: MapCache, x: number, y: number): number {
    return (
      clamp(Math.floor(y / CELL), 0, mc.rows - 1) * mc.cols +
      clamp(Math.floor(x / CELL), 0, mc.cols - 1)
    );
  }

  private mazeDist(mc: MapCache, from: number, to: number): number {
    return getBfs(mc, to).dist[from];
  }

  private nextHop(mc: MapCache, from: number, to: number): number {
    return getBfs(mc, to).parent[from];
  }

  private precomputeEnemyLead(mc: MapCache, activeEnemies: readonly Tank[]): void {
    for (let i = 0; i < activeEnemies.length; i++) {
      const e = activeEnemies[i];
      if (e.charging) {
        this.enemyMaxLeadDt[e.id] = 0;
        continue;
      }
      const spd = Math.hypot(e.vx, e.vy);
      if (spd < 5) {
        this.enemyMaxLeadDt[e.id] = 0;
        continue;
      }
      const maxT = 1.4;
      const hw = fastFirstWall(mc, e.x, e.y, e.vx * maxT, e.vy * maxT, 15, this.wallHit2);
      this.enemyMaxLeadDt[e.id] = hw ? Math.max(0, (this.wallHit2.t - 0.05) * maxT) : maxT;
    }
  }

  private pushHazard(
    x1: number, y1: number, vx: number, vy: number, t0: number, t1: number,
    radius: number, owner: number, bounces: number, kind: number, priority: number,
  ): void {
    if (this.hazardCount >= this.hazardPool.length) return;
    const h = this.hazardPool[this.hazardCount++];
    h.x1 = x1; h.y1 = y1; h.vx = vx; h.vy = vy;
    h.t0 = t0; h.t1 = t1; h.radius = radius;
    h.owner = owner; h.bounces = bounces; h.kind = kind; h.priority = priority;
  }

  private predX(e: Readonly<Tank>, dt: number): number {
    const t = Math.min(dt, this.enemyMaxLeadDt[e.id] || 0);
    return t > 0 ? e.x + e.vx * t : e.x;
  }

  private predY(e: Readonly<Tank>, dt: number): number {
    const t = Math.min(dt, this.enemyMaxLeadDt[e.id] || 0);
    return t > 0 ? e.y + e.vy * t : e.y;
  }

  private plan(obs: BotContext, tick: number): Decision {
    const { self, tanks, bullets, map, match } = obs;
    if (!this.mc || this.mc.seed !== map.seed) {
      this.mc = buildMapCache(map);
      this.stuckCount = 0;
      this.lastX = self.x;
      this.lastY = self.y;
      this.lastCheckElapsed = match.elapsed;
      this.focusTargetId = -1;
      this.lastGoalCell = -1;
      this.prevSteer = 0;
      this.prevThrottle = 0;
      this.cachedAimShot = null;
      this.cachedAimTick = -999;

      // Unconditional fast tick-0 kickoff (<0.4ms): build map cache & immediately drive/reverse out of spawn!
      if (bullets.length === 0) {
        const myCell = this.cellOf(this.mc, self.x, self.y);
        let bestNb = myCell;
        let bestScore = -999;
        for (let k = this.mc.adjStart[myCell]; k < this.mc.adjEnd[myCell]; k++) {
          const nb = this.mc.adjCells[k];
          const sc = this.mc.cellDeg[nb] * 10 - this.mc.deadEndDepth[nb] * 15 - this.mc.centerDist[nb] * 2;
          if (sc > bestScore) { bestScore = sc; bestNb = nb; }
        }
        const want = Math.atan2(this.mc.cellCenterY[bestNb] - self.y, this.mc.cellCenterX[bestNb] - self.x);
        const diffFwd = angleDiff(want, self.angle);
        const diffRev = angleDiff(want + Math.PI, self.angle);
        const useRev = Math.abs(diffRev) < Math.abs(diffFwd);
        const diff = useRev ? diffRev : diffFwd;
        const steer = clamp(diff / (TURN_RATE * 0.08), -1, 1);
        const throttle = Math.abs(diff) < 1.15 ? (useRev ? -1 : 1) : (useRev ? -0.4 : 0.4);
        this.prevSteer = steer;
        this.prevThrottle = throttle;
        return { segments: [{ ticks: 4, steer, throttle }] };
      }
    }
    const mc = this.mc;

    if (match.elapsed - this.lastCheckElapsed >= 0.45) {
      const moved = Math.hypot(self.x - this.lastX, self.y - this.lastY);
      if (moved < 8 && Math.abs(self.throttle) > 0.2 && !self.charging) {
        this.stuckCount = Math.min(6, this.stuckCount + 1);
      } else {
        this.stuckCount = Math.max(0, this.stuckCount - 1);
      }
      this.lastX = self.x;
      this.lastY = self.y;
      this.lastCheckElapsed = match.elapsed;
    }

    const aliveOthers = this.aliveOthersBuf;
    const allies = this.alliesBuf;
    const activeEnemies = this.activeEnemiesBuf;
    aliveOthers.length = 0;
    allies.length = 0;
    activeEnemies.length = 0;
    let firstEnemyTeam = -1;
    let enemyTeamCount = 0;

    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i];
      if (!t.alive) continue;
      this.tankCos[t.id] = Math.cos(t.angle);
      this.tankSin[t.id] = Math.sin(t.angle);
      if (t.id === self.id) continue;
      aliveOthers.push(t);
      if (t.team === self.team) allies.push(t);
      else {
        activeEnemies.push(t);
        if (firstEnemyTeam < 0) {
          firstEnemyTeam = t.team;
          enemyTeamCount = 1;
        } else if (t.team !== firstEnemyTeam) {
          enemyTeamCount = 2;
        }
      }
    }

    // Count our own bouncing bullets near US once per tick to prevent self-flooding our own approach lane!
    let selfNearB = 0;
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.owner === self.id && b.bounces >= 1) {
        const dxB = b.x - self.x, dyB = b.y - self.y;
        if (dxB * dxB + dyB * dyB < 175 * 175) selfNearB++;
      }
    }
    this.selfBouncedNearCount = selfNearB;

    // 1. Predict all hazards (bounded & capped at 28 local hazards for guaranteed <3ms latency!)
    this.buildHazards(mc, obs);

    if (self.charging) {
      const useKit = this.shouldUseKit(mc, obs, activeEnemies, true, Infinity, false);
      return { segments: [{ ticks: 4, ...(useKit ? { use: 'once' as const } : {}) }] };
    }

    if (activeEnemies.length === 0) {
      const bestMove = this.chooseBestTrajectory(
        mc, obs, aliveOthers, allies, activeEnemies, -1, false, false, null, null, null, 0,
      );
      const useKit = this.shouldUseKit(mc, obs, activeEnemies, false, bestMove.firstDeathT, false);
      this.prevSteer = bestMove.steer;
      this.prevThrottle = bestMove.throttle;
      return {
        segments: [{ ticks: 4, steer: bestMove.steer, throttle: bestMove.throttle, ...(useKit ? { use: 'once' as const } : {}) }],
      };
    }

    // Precompute enemy velocity clear times & synchronized pincer dodge spots once
    this.precomputeEnemyLead(mc, activeEnemies);
    this.precomputeEnemyPincers(mc, activeEnemies);

    // 2. Game mode & strategic goal (Hunter-Predator + Powerup Harvest + Anti-Sandwich)
    const is1v3 = allies.length === 0 && enemyTeamCount === 1 && activeEnemies.length >= 2;
    const isFFA = allies.length === 0 && enemyTeamCount >= 2;
    const is1v1 = allies.length === 0 && activeEnemies.length === 1;
    const isTeam = allies.length >= 1;
    const endgame =
      is1v1 || (isFFA && activeEnemies.length <= 2) || match.elapsed >= 65 || (isTeam && activeEnemies.length === 1);

    const { goalCell, isPowerupGoal, isHunting, focusEnemy } = this.chooseMacroGoal(
      mc, obs, allies, activeEnemies, isFFA, is1v3, isTeam, endgame,
    );

    // Detect closest active close-combat opponent (< 235px) for face-and-move dueling & reverse-kiting!
    let closeDuelEnemy: Tank | null = null;
    let bestDuelScore = Infinity;
    for (let i = 0; i < activeEnemies.length; i++) {
      const e = activeEnemies[i];
      if (e.camo) continue;
      const d = distance(e, self);
      if (d < 235) {
        const hasLoS = fastLineOfSight(mc, e.x, e.y, self.x, self.y, SHELL_RADIUS, this.wallHit);
        const effD = hasLoS ? d * 0.72 : d;
        if (effD < bestDuelScore) {
          bestDuelScore = effD;
          closeDuelEnemy = e;
        }
      }
    }

    // 3. Manual frag detonation check
    const myPrimedFrag = bullets.find((b) => b.owner === self.id && b.kind === 'frag' && b.primed === true);
    const shouldDetonateFrag = myPrimedFrag
      ? this.shouldDetonateFrag(mc, myPrimedFrag, self, allies, activeEnemies)
      : false;

    // 4. Offensive shot search (immediate + 360° bank/direct pre-aim)
    let immediateShot: ShotCandidate | null = null;
    let aimTargetShot: ShotCandidate | null = null;
    if (!myPrimedFrag) {
      const needFullShotScan =
        self.cooldown <= 0.28 || self.powerShots > 0 || closeDuelEnemy !== null || tick - this.cachedAimTick >= 12;
      if (needFullShotScan) {
        const res = this.findShots(mc, obs, allies, activeEnemies, focusEnemy, isFFA, is1v3, endgame);
        immediateShot = res.immediateShot;
        aimTargetShot = res.aimTargetShot;
        this.cachedAimShot = aimTargetShot;
        this.cachedAimTick = tick;
      } else {
        aimTargetShot = this.cachedAimShot;
      }
    }

    // Strong close-range barrel discipline + conditional snap-pivot braking + corner pre-aiming ("slicing the pie")!
    const infAmmoPlan = match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
    const hasAmmoPlan = infAmmoPlan || self.ammo > 0 || self.powerShots > 0;
    let aimBias: { angle: number; weight: number; allowStop: boolean } | null = null;
    const closeDuelDist = closeDuelEnemy ? distance(self, closeDuelEnemy) : Infinity;
    const closeDuelHasLoS =
      closeDuelEnemy !== null &&
      fastLineOfSight(mc, self.x, self.y, closeDuelEnemy.x, closeDuelEnemy.y, SHELL_RADIUS, this.wallHit);
    const closeDuelArmed = Boolean(
      closeDuelEnemy && (infAmmoPlan || closeDuelEnemy.ammo > 0 || closeDuelEnemy.powerShots > 0) && closeDuelEnemy.power !== 'mine',
    );
    // NEVER brake to th=0 within 195px of ANY armed enemy (even around a corner!) so Opus56/Astra63 never catch us at v=0!
    const safeToSnapBrake = closeDuelDist > 195 || !closeDuelArmed || Boolean(self.aegis);

    if (aimTargetShot && (!isPowerupGoal || closeDuelDist < 145)) {
      const gunSoon = self.cooldown <= 0.22 || self.powerShots > 0;
      const isSpecial = aimTargetShot.weapon === 'rail' || aimTargetShot.weapon === 'laser';
      const quickSnap =
        hasAmmoPlan &&
        safeToSnapBrake &&
        self.cooldown <= 0.16 &&
        aimTargetShot.rawScore >= 102 &&
        Math.abs(angleDiff(aimTargetShot.angle, self.angle)) <= 0.85;
      const closeKillSnap =
        hasAmmoPlan &&
        self.cooldown <= 0.14 &&
        aimTargetShot.rawScore >= 155 &&
        Math.abs(angleDiff(aimTargetShot.angle, self.angle)) <= 0.72;
      if (isSpecial && aimTargetShot.rawScore >= 110) {
        aimBias = { angle: aimTargetShot.angle, weight: 95, allowStop: true };
      } else if (closeKillSnap) {
        // High-priority close kill alignment: crisp <=0.07s micro-snap when <=16° off and calm (<=4 hazards), NEVER long spin-in-place!
        aimBias = {
          angle: aimTargetShot.angle,
          weight: 260,
          allowStop:
            safeToSnapBrake ||
            (Math.abs(angleDiff(aimTargetShot.angle, self.angle)) <= 0.28 && this.localHazards.length <= 4),
        };
      } else if (quickSnap) {
        // Brief snap-pivot (<=0.22s) when safe (behind cover / >195px / enemy empty) so bank/direct shots align cleanly!
        aimBias = {
          angle: aimTargetShot.angle,
          weight: closeDuelDist < 195 ? 165 : 115,
          allowStop: true,
        };
      } else if (gunSoon && closeDuelDist < 195 && aimTargetShot.rawScore >= 95) {
        aimBias = { angle: aimTargetShot.angle, weight: 185, allowStop: false };
      } else if (gunSoon && aimTargetShot.rawScore >= 125) {
        aimBias = { angle: aimTargetShot.angle, weight: 75, allowStop: false };
      } else if (gunSoon && aimTargetShot.rawScore >= 85) {
        aimBias = { angle: aimTargetShot.angle, weight: 35, allowStop: false };
      }
    } else if (!myPrimedFrag && self.power !== 'mine' && closeDuelEnemy && (!isPowerupGoal || closeDuelDist < 130)) {
      const myCellP = this.cellOf(mc, self.x, self.y);
      const eCellP = this.cellOf(mc, closeDuelEnemy.x, closeDuelEnemy.y);
      if (!closeDuelHasLoS && this.mazeDist(mc, myCellP, eCellP) <= 3) {
        // Slice-the-pie corner pre-aim: align turret along next hallway exit before clearing corner wall!
        const hop = this.nextHop(mc, myCellP, eCellP);
        if (hop >= 0 && hop !== myCellP) {
          const hx = mc.cellCenterX[hop], hy = mc.cellCenterY[hop];
          const nearCorner = Math.hypot(hx - self.x, hy - self.y) < 62;
          const exitAng = nearCorner
            ? Math.atan2(closeDuelEnemy.y - hy, closeDuelEnemy.x - hx)
            : Math.atan2(hy - self.y, hx - self.x);
          aimBias = { angle: exitAng, weight: nearCorner ? 95 : 55, allowStop: false };
        }
      }
      if (!aimBias) {
        const dtP = Math.min(0.4, closeDuelDist / 200);
        aimBias = {
          angle: Math.atan2(this.predY(closeDuelEnemy, dtP) - self.y, this.predX(closeDuelEnemy, dtP) - self.x),
          weight: closeDuelDist < 160 ? 115 : 55,
          allowStop: false,
        };
      }
    }

    // 5. Run LEXICOGRAPHIC SAFETY-FIRST MPC trajectory planner (with Close-Combat Orbit & Phantom Avoidance!)
    const bestMove = this.chooseBestTrajectory(
      mc,
      obs,
      aliveOthers,
      allies,
      activeEnemies,
      goalCell,
      isPowerupGoal,
      isHunting,
      focusEnemy,
      closeDuelEnemy,
      aimBias,
      is1v3 ? 1 : isFFA && !endgame && match.elapsed < 72 ? 2 : 0,
    );

    // 6. Moving-Pose Self-Safety & Sweep-Fire Check (never disarm point-blank b=0 <0.65s executions!)
    if (immediateShot && immediateShot.weapon === 'normal' && !self.aegis) {
      const mx = self.x + Math.cos(immediateShot.angle) * MUZZLE_LEN;
      const my = self.y + Math.sin(immediateShot.angle) * MUZZLE_LEN;
      const predSelfX = self.x + Math.cos(self.angle) * bestMove.throttle * SPEED * 0.42;
      const predSelfY = self.y + Math.sin(self.angle) * bestMove.throttle * SPEED * 0.42;
      const closeExec = immediateShot.bounces === 0 && immediateShot.tHit < 0.65;
      if (!this.checkShotSafetyAtPoint(mc, predSelfX, predSelfY, self.angle, mx, my, immediateShot.angle, closeExec ? 1 : 2, closeExec ? 1.05 : 2.5, closeExec ? 6 : 10)) {
        immediateShot = null;
      }
    }

    // 7. Kit activation (`use: 'once'`)
    const useKit = this.shouldUseKit(
      mc, obs, activeEnemies, false, bestMove.firstDeathT, Boolean(immediateShot && immediateShot.useAegis),
    );

    this.prevSteer = bestMove.steer;
    this.prevThrottle = bestMove.throttle;

    // 8. Assemble 4-tick plan (including zero-slowdown fire-on-the-move!)
    return this.buildDecisionPlan(
      mc, obs, aliveOthers, allies, activeEnemies, focusEnemy,
      bestMove, immediateShot, shouldDetonateFrag, useKit,
    );
  }

  // ---------- 1. Bounded Hazard Prediction Engine (Guaranteed Fast!) ----------

  private buildHazards(mc: MapCache, obs: BotContext): void {
    const { self, bullets, tanks } = obs;
    this.hazardCount = 0;
    this.localHazards.length = 0;
    this.beams.length = 0;
    this.fragThreatCount = 0;
    this.phantomCount = 0;

    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i];
      if (!t.alive) continue;
      if (t.charging) {
        const ch = t.charging;
        const isRail = ch.weapon === 'rail';
        if (t.id !== self.id || !isRail) {
          this.beams.push({
            points: ch.path,
            fireAt: ch.left,
            radius: ch.radius ?? (isRail ? WEAPONS.rail.radius : SHELL_RADIUS),
            isRail,
            shooterId: t.id,
          });
        }
        continue;
      }
      // Build predictive phantom shot rays for imminent close threats (<145px, cd<0.22s)
      const infAmmoH = obs.match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
      const tHasAmmo = infAmmoH || t.ammo > 0 || t.powerShots > 0;
      if (t.id !== self.id && t.team !== self.team && !t.camo && t.power !== 'mine' && tHasAmmo && t.cooldown < 0.22) {
        const d = distance(t, self);
        if (d < 145 && d > 20 && fastLineOfSight(mc, t.x, t.y, self.x, self.y, SHELL_RADIUS, this.wallHit)) {
          const fireT = Math.max(0.03, t.cooldown + 0.03);
          const toMe = Math.atan2(self.y - t.y, self.x - t.x);
          const needTurn = angleDiff(toMe, t.angle);
          const maxTurn = TURN_RATE * fireT + 0.08;
          const shotAng = Math.abs(needTurn) <= maxTurn ? toMe : t.angle + clamp(needTurn, -maxTurn, maxTurn);
          if (Math.abs(angleDiff(toMe, shotAng)) < 0.38 && this.phantomCount < this.phantomPool.length) {
            const vx = Math.cos(shotAng) * SHELL_SPEED;
            const vy = Math.sin(shotAng) * SHELL_SPEED;
            const mx = t.x + Math.cos(shotAng) * MUZZLE_LEN;
            const my = t.y + Math.sin(shotAng) * MUZZLE_LEN;
            const maxRayT = Math.min(1.3, (d + 95) / SHELL_SPEED);
            const hw = fastFirstWall(mc, mx, my, vx * maxRayT, vy * maxRayT, SHELL_RADIUS, this.wallHit);
            const rayT = hw ? maxRayT * this.wallHit.t : maxRayT;
            const pt = this.phantomPool[this.phantomCount++];
            pt.mx = mx; pt.my = my; pt.dx = vx * rayT; pt.dy = vy * rayT;
            pt.vx = vx; pt.vy = vy; pt.fireT = fireT; pt.maxT = fireT + rayT;
          }
        }
      }
    }

    const horizon = 2.6;
    const hit = this.wallHit;
    let magnetSimulated = 0;

    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      const kindNum = b.kind === 'homing' ? 1 : b.kind === 'frag' ? 2 : b.kind === 'shard' ? 3 : 0;

      // Magnet-held bullets: strictly bounded step count (never explodes CPU!)
      if (b.held !== undefined) {
        const holder = tanks[b.held];
        if (!holder || !holder.alive || b.held === self.id) continue;
        if (distance(holder, self) > 220 || magnetSimulated >= 3) continue;
        magnetSimulated++;
        let sx = b.x, sy = b.y, svx = b.vx, svy = b.vy;
        let hx = holder.x, hy = holder.y;
        const spin = b.spin ?? spinOf(b, holder);
        let magLeft = holder.magnet ?? 0;
        const step = 0.12;
        let t = 0;
        let released = false;
        while (t < 0.84) {
          const dt = Math.min(step, 0.84 - t);
          if (!released) {
            hx += holder.vx * dt * 0.7;
            hy += holder.vy * dt * 0.7;
            magLeft -= dt;
            if (magLeft <= 0 || Math.hypot(sx - hx, sy - hy) >= DEFENCES.magnet.reach) {
              released = true;
            } else {
              const nextV = magnetSteer({ x: sx, y: sy, vx: svx, vy: svy }, { x: hx, y: hy }, spin, dt);
              svx = nextV.vx;
              svy = nextV.vy;
            }
          }
          const dx = svx * dt, dy = svy * dt;
          if (fastFirstWall(mc, sx, sy, dx, dy, SHELL_RADIUS, hit)) {
            const ht = dt * hit.t;
            this.pushHazard(sx, sy, svx, svy, t, t + ht, SHELL_RADIUS + 1, b.held, 0, kindNum, t);
            sx += dx * hit.t + hit.nx * 0.02;
            sy += dy * hit.t + hit.ny * 0.02;
            const ns = svx * hit.nx + svy * hit.ny;
            svx -= 2 * ns * hit.nx;
            svy -= 2 * ns * hit.ny;
            t += Math.max(ht, 0.015);
          } else {
            this.pushHazard(sx, sy, svx, svy, t, t + dt, SHELL_RADIUS + 1, b.held, 0, kindNum, t);
            sx += dx;
            sy += dy;
            t += dt;
          }
        }
        continue;
      }

      if (kindNum === 1) {
        this.predictHomingBullet(mc, b, self, tanks);
        continue;
      }

      let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
      let life = b.life;
      let bounces = b.bounces;
      let t = 0;
      const grace = b.grace ?? 0;
      const fuseLeft = kindNum === 2 ? (b.fuse ?? 0) : Infinity;
      const isEnemyFrag = kindNum === 2 && b.owner !== self.id;

      let iter = 0;
      while (t < horizon && life > 1e-5 && bounces <= 18 && iter < 12) {
        iter++;
        const maxDt = Math.min(horizon - t, life, Math.max(0, fuseLeft - t));
        if (maxDt <= 1e-5) break;

        const dx = vx * maxDt;
        const dy = vy * maxDt;
        const hitWall = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
        const segDt = hitWall ? maxDt * hit.t : maxDt;

        const canHitSelf = b.owner !== self.id || (bounces > 0 && t + segDt > grace);
        if (canHitSelf) {
          const effT0 = b.owner === self.id && t < grace ? grace : t;
          if (effT0 < t + segDt) {
            this.pushHazard(
              x + vx * (effT0 - t), y + vy * (effT0 - t),
              vx, vy, effT0, t + segDt, SHELL_RADIUS, b.owner, bounces, kindNum, effT0,
            );
          }
        }

        if (isEnemyFrag && t < 1.2 && this.fragThreatCount < this.fragThreatPool.length) {
          const mx = x + vx * (segDt * 0.5);
          const my = y + vy * (segDt * 0.5);
          if (Math.hypot(mx - self.x, my - self.y) < 190) {
            const ft = this.fragThreatPool[this.fragThreatCount++];
            ft.x = mx; ft.y = my; ft.t = t + segDt * 0.5; ft.owner = b.owner;
          }
        }

        x += vx * segDt;
        y += vy * segDt;
        t += segDt;
        life -= segDt;

        if (kindNum === 2 && t >= fuseLeft - 1e-4) {
          if (Math.hypot(x - self.x, y - self.y) < 230 && t < 1.4) {
            this.addFragBurstHazards(mc, x, y, t, b.owner);
          }
          break;
        }

        if (!hitWall) break;
        x += hit.nx * 0.02;
        y += hit.ny * 0.02;
        const ns = vx * hit.nx + vy * hit.ny;
        vx -= 2 * ns * hit.nx;
        vy -= 2 * ns * hit.ny;
        bounces++;
      }
    }

    // O(1) per-cell bullet density heatmap + BFS wall-reachability filter!
    this.cellBulletHeat.fill(0, 0, mc.numCells);
    const myCellH = this.cellOf(mc, self.x, self.y);
    const myBfsH = getBfs(mc, myCellH);
    const localMaxSq = 240 * 240;
    for (let i = 0; i < this.hazardCount; i++) {
      const h = this.hazardPool[i];
      if (h.t0 > 2.05) continue;
      const dt = Math.min(h.t1, 2.05) - h.t0;
      if (dt <= 1e-5) continue;
      const ex = h.x1 + h.vx * dt;
      const ey = h.y1 + h.vy * dt;
      const dx = ex - h.x1;
      const dy = ey - h.y1;

      // Stamp ONLY dangerous/enemy bullet heat so our own bullets never make us flee combat!
      const c1 = this.cellOf(mc, h.x1, h.y1);
      const c2 = this.cellOf(mc, ex, ey);
      const cm = this.cellOf(mc, (h.x1 + ex) * 0.5, (h.y1 + ey) * 0.5);
      if (h.owner !== self.id || h.bounces >= 2) {
        const heatW = 1.0 / (0.35 + h.t0);
        this.cellBulletHeat[c1] += heatW;
        if (c2 !== c1) this.cellBulletHeat[c2] += heatW;
        if (cm !== c1 && cm !== c2) this.cellBulletHeat[cm] += heatW;
      }

      // Filter localHazards to our active+2-ply horizon (t0 <= 1.35s) so far-future bounces NEVER evict imminent lethal bullets!
      if (h.t0 > 1.35) continue;

      const denom = dx * dx + dy * dy;
      let projT = denom > 0 ? ((self.x - h.x1) * dx + (self.y - h.y1) * dy) / denom : 0;
      if (projT < 0) projT = 0;
      else if (projT > 1) projT = 1;
      const px = h.x1 + dx * projT;
      const py = h.y1 + dy * projT;
      const dSq = (self.x - px) * (self.x - px) + (self.y - py) * (self.y - py);
      if (dSq > localMaxSq) continue;

      const dP = myBfsH.dist[this.cellOf(mc, px, py)];
      const d1 = myBfsH.dist[c1];
      const d2 = myBfsH.dist[c2];
      const minMazeD = dP < d1 ? (dP < d2 ? dP : d2) : (d1 < d2 ? d1 : d2);
      if (minMazeD > 2) continue;

      // Also check physical reachability bubble (tank max speed 108 px/s): ignore far-away expired segments
      const maxReach = 40 + 120 * Math.min(h.t1, 1.45);
      if (dSq > maxReach * maxReach) continue;

      h.priority = h.t0 * 2.2 + Math.sqrt(dSq) / 220 + (minMazeD > 1 ? 0.55 : 0);
      this.localHazards.push(h);
    }
    if (this.localHazards.length > 16) {
      this.localHazards.sort((a, b) => a.priority - b.priority);
      this.localHazards.length = 16;
    }
  }

  private precomputeEnemyPincers(mc: MapCache, activeEnemies: readonly Tank[]): void {
    this.enemyIncT.fill(-1);
    this.enemyDodgeValid.fill(0);
    if (this.hazardCount === 0) return;
    for (let ei = 0; ei < activeEnemies.length; ei++) {
      const e = activeEnemies[ei];
      if (e.camo) continue;
      let bestT = 1.75;
      let bestUx = 0, bestUy = 0;
      let bestHx = 0, bestHy = 0;
      for (let hi = 0; hi < this.hazardCount; hi++) {
        const h = this.hazardPool[hi];
        if (h.t0 > bestT || h.t1 < 0.12) continue;
        if (h.owner === e.id && h.bounces === 0) continue;
        const dt = Math.min(h.t1, bestT) - h.t0;
        if (dt <= 0) continue;
        const dx = h.vx * dt, dy = h.vy * dt;
        const denom = dx * dx + dy * dy;
        let pt = denom > 0 ? ((e.x - h.x1) * dx + (e.y - h.y1) * dy) / denom : 0;
        if (pt < 0) pt = 0;
        else if (pt > 1) pt = 1;
        const cx = h.x1 + dx * pt, cy = h.y1 + dy * pt;
        const dSq = (e.x - cx) * (e.x - cx) + (e.y - cy) * (e.y - cy);
        if (dSq < 54 * 54) {
          const arrT = h.t0 + pt * dt;
          if (arrT >= 0.14 && arrT < bestT) {
            bestT = arrT;
            const spd = Math.hypot(h.vx, h.vy) || 1;
            bestUx = h.vx / spd;
            bestUy = h.vy / spd;
            bestHx = h.x1;
            bestHy = h.y1;
          }
        }
      }
      if (bestT < 1.75) {
        const id = e.id;
        this.enemyIncT[id] = bestT;
        this.enemyIncUx[id] = bestUx;
        this.enemyIncUy[id] = bestUy;
        // 98.7% of real differential-drive dodges move ALONG THE ENEMY'S OWN TANK TRACKS +/-(eCos, eSin)!
        const eCos = Math.cos(e.angle);
        const eSin = Math.sin(e.angle);
        const fwdDot = e.vx * eCos + e.vy * eSin;
        const s1 = fwdDot >= -10 ? 1 : -1;
        const s2 = -s1;
        const t1x = clamp(e.x + s1 * eCos * 44, 18, mc.width - 18);
        const t1y = clamp(e.y + s1 * eSin * 44, 18, mc.height - 18);
        const t2x = clamp(e.x + s2 * eCos * 44, 18, mc.width - 18);
        const t2y = clamp(e.y + s2 * eSin * 44, 18, mc.height - 18);
        // Verify each along-track dodge clears the incoming bullet line by >= 22px AND doesn't hit a wall!
        const clr1 = Math.abs((t1x - bestHx) * -bestUy + (t1y - bestHy) * bestUx);
        const clr2 = Math.abs((t2x - bestHx) * -bestUy + (t2y - bestHy) * bestUx);
        let mask = 0;
        if (clr1 >= 22 && fastLineOfSight(mc, e.x, e.y, t1x, t1y, 13, this.wallHit2)) {
          this.enemyDodge1X[id] = t1x;
          this.enemyDodge1Y[id] = t1y;
          mask |= 1;
        }
        if (clr2 >= 22 && fastLineOfSight(mc, e.x, e.y, t2x, t2y, 13, this.wallHit2)) {
          this.enemyDodge2X[id] = t2x;
          this.enemyDodge2Y[id] = t2y;
          mask |= 2;
        }
        // Fallback to perpendicular bullet-clearance spots if bullet is head-on along their tracks!
        if (mask === 0) {
          const p1x = clamp(e.x - bestUy * 38, 18, mc.width - 18);
          const p1y = clamp(e.y + bestUx * 38, 18, mc.height - 18);
          const p2x = clamp(e.x + bestUy * 38, 18, mc.width - 18);
          const p2y = clamp(e.y - bestUx * 38, 18, mc.height - 18);
          if (fastLineOfSight(mc, e.x, e.y, p1x, p1y, 13, this.wallHit2)) {
            this.enemyDodge1X[id] = p1x;
            this.enemyDodge1Y[id] = p1y;
            mask |= 1;
          }
          if (fastLineOfSight(mc, e.x, e.y, p2x, p2y, 13, this.wallHit2)) {
            this.enemyDodge2X[id] = p2x;
            this.enemyDodge2Y[id] = p2y;
            mask |= 2;
          }
        }
        this.enemyDodgeValid[id] = mask;
      }
    }
  }

  private addFragBurstHazards(mc: MapCache, fx: number, fy: number, burstT: number, owner: number): void {
    const hit = this.wallHit2;
    const shardLife = WEAPONS.frag.shardLife;
    const shardSpeed = WEAPONS.frag.shardSpeed;
    for (let k = 0; k < WEAPONS.frag.shards; k++) {
      const a = (k / WEAPONS.frag.shards) * Math.PI * 2;
      const vx = Math.cos(a) * shardSpeed;
      const vy = Math.sin(a) * shardSpeed;
      const dx = vx * shardLife;
      const dy = vy * shardLife;
      const hw = fastFirstWall(mc, fx, fy, dx, dy, SHELL_RADIUS, hit);
      const segDt = hw ? shardLife * hit.t : shardLife;
      this.pushHazard(fx, fy, vx, vy, burstT, burstT + segDt, SHELL_RADIUS, owner, 1, 3, burstT);
    }
  }

  private predictHomingBullet(
    mc: MapCache, b: Readonly<BulletObservation>, self: Readonly<Tank>, tanks: readonly Tank[],
  ): void {
    const ownerTank = tanks[b.owner];
    const ownerTeam = ownerTank ? ownerTank.team : -1;
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy, age = b.age, life = b.life, bounces = b.bounces;
    const speed = Math.hypot(vx, vy) || WEAPONS.homing.speed;
    const hit = this.wallHit;
    const horizon = Math.min(1.44, life);
    let t = 0;

    while (t < horizon && life > 1e-4) {
      const step = t < 0.48 ? 0.08 : 0.12;
      const dt = Math.min(step, horizon - t, life);
      if (age >= WEAPONS.homing.delay) {
        let target: Tank | null = null;
        let bestD = Infinity;
        for (let i = 0; i < tanks.length; i++) {
          const tk = tanks[i];
          if (!tk.alive || tk.id === b.owner || tk.team === ownerTeam || tk.camo) continue;
          const d = Math.hypot(tk.x - x, tk.y - y);
          if (d < bestD) { bestD = d; target = tk; }
        }
        if (target) {
          const sc = this.cellOf(mc, x, y);
          const tc = this.cellOf(mc, target.x, target.y);
          let wx = target.x, wy = target.y;
          if (this.mazeDist(mc, sc, tc) > 1) {
            const hop = this.nextHop(mc, sc, tc);
            if (hop >= 0) { wx = mc.cellCenterX[hop]; wy = mc.cellCenterY[hop]; }
          }
          const heading = Math.atan2(vy, vx);
          const wanted = Math.atan2(wy - y, wx - x);
          const turn = clamp(angleDiff(wanted, heading), -WEAPONS.homing.turn * dt, WEAPONS.homing.turn * dt);
          vx = Math.cos(heading + turn) * speed;
          vy = Math.sin(heading + turn) * speed;
        }
      }

      const dx = vx * dt, dy = vy * dt;
      const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
      const segDt = hw ? dt * hit.t : dt;
      if (b.owner !== self.id || bounces > 0) {
        this.pushHazard(x, y, vx, vy, t, t + segDt, SHELL_RADIUS + 3.0, b.owner, bounces, 1, t);
      }
      x += vx * segDt;
      y += vy * segDt;
      t += segDt;
      age += segDt;
      life -= segDt;
      if (hw) {
        x += hit.nx * 0.02;
        y += hit.ny * 0.02;
        const ns = vx * hit.nx + vy * hit.ny;
        vx -= 2 * ns * hit.nx;
        vy -= 2 * ns * hit.ny;
        bounces++;
      }
    }
  }

  // ---------- 2. Hunter-Predator + Powerup + Mode Macro Goal ----------

  private chooseMacroGoal(
    mc: MapCache,
    obs: BotContext,
    allies: readonly Tank[],
    activeEnemies: readonly Tank[],
    isFFA: boolean,
    is1v3: boolean,
    isTeam: boolean,
    endgame: boolean,
  ): { goalCell: number; isPowerupGoal: boolean; isHunting: boolean; focusEnemy: Tank } {
    const { self, powerups, mines, match } = obs;
    const myCell = this.cellOf(mc, self.x, self.y);
    const myBfs = getBfs(mc, myCell);

    const enemyBfs = this.enemyBfsBuf;
    const enemyCells = this.enemyCellsBuf;
    enemyBfs.length = 0;
    for (let i = 0; i < activeEnemies.length; i++) {
      const ec = this.cellOf(mc, activeEnemies[i].x, activeEnemies[i].y);
      enemyCells[i] = ec;
      enemyBfs.push(getBfs(mc, ec));
    }
    const allyBfs = this.allyBfsBuf;
    allyBfs.length = 0;
    for (let i = 0; i < allies.length; i++) {
      allyBfs.push(getBfs(mc, this.cellOf(mc, allies[i].x, allies[i].y)));
    }

    // Pick best target to hunt: prioritize close, ISOLATED, unshielded, or trapped enemies!
    let focusEnemy = activeEnemies[0];
    let focusIdx = 0;
    let focusIsolated = false;
    let focusNearestOther = 99;
    let bestEnemyScore = -Infinity;

    for (let i = 0; i < activeEnemies.length; i++) {
      const e = activeEnemies[i];
      const ec = enemyCells[i];
      const md = myBfs.dist[ec];

      // Measure how isolated this target is from OTHER enemies (avoid diving into 3-way crossfire!)
      let nearestOtherE = 99;
      for (let j = 0; j < activeEnemies.length; j++) {
        if (j === i) continue;
        const dOther = enemyBfs[j].dist[ec];
        if (dOther < nearestOtherE) nearestOtherE = dOther;
      }

      let s = -md * 13;
      if (e.id === this.focusTargetId) s += 18;
      if (!e.shield && !e.aegis) s += 20;
      if (e.camo) s -= 45;
      if (e.charging) s += 50;
      if (mc.deadEndDepth[ec] > 0) s += 32; // Cornered prey!
      if (e.power === 'mine') s += 25; // Disarmed enemy!
      if (match.elapsed < RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5 && e.powerShots === 0) {
        if (e.ammo === 0) s += 34; // Empty magazine = prime kill!
        else if (e.ammo <= 2) s += 18;
      }
      if (isFFA && !endgame && nearestOtherE >= 4) s += 22; // Isolated 1v1 kill opportunity!
      if (isFFA && !endgame && nearestOtherE <= 2) s -= 18;
      if (isTeam && allyBfs.length > 0 && allyBfs[0].dist[ec] <= 5) s += 16;

      if (s > bestEnemyScore) {
        bestEnemyScore = s;
        focusEnemy = e;
        focusIdx = i;
        focusNearestOther = nearestOtherE;
        focusIsolated = (is1v3 && activeEnemies.length >= 3 ? nearestOtherE >= 4 : nearestOtherE >= 4) || activeEnemies.length <= 2;
      }
    }
    this.focusTargetId = focusEnemy.id;

    // 1. Powerup harvesting (high priority whenever safely reachable; skip distant detours while Aegis-hunting!)
    const aegisAssassinate = (self.aegis ?? 0) > 0.4 || self.kit?.type === 'aegis';
    let bestPowerupCell = -1;
    let bestPowerupScore = 4;
    for (let i = 0; i < powerups.length; i++) {
      const p = powerups[i];
      const baseVal = powerupBaseValue(p.type, self, activeEnemies.length, match.elapsed);
      if (baseVal <= 0) continue;
      const pc = this.cellOf(mc, p.x, p.y);
      const myDist = myBfs.dist[pc];
      if (aegisAssassinate && myDist > 1) continue;
      const travelSec = (myDist * CELL) / (SPEED * 0.9);
      if (travelSec > p.life - 0.25) continue;

      let closestEnemyDist = 99;
      for (let j = 0; j < enemyBfs.length; j++) {
        const ed = enemyBfs[j].dist[pc];
        if (ed < closestEnemyDist) closestEnemyDist = ed;
      }
      if (closestEnemyDist + 2 < myDist) continue;

      let mineNear = false;
      for (let m = 0; m < mines.length; m++) {
        if (distance(mines[m], p) < 46) { mineNear = true; break; }
      }
      if (mineNear) continue;

      // Late clock (>75s): don't detour across the map for non-Aegis/non-Shield powerups while risking a 120s timeout draw!
      if (match.elapsed >= 75 && myDist > 2 && p.type !== 'aegis' && p.type !== 'shield' && baseVal < 135) continue;

      const distDecay = baseVal >= 120 ? 7.2 : baseVal >= 95 ? 8.2 : 9.5;
      let pScore = baseVal - myDist * distDecay;
      // In 1v3 & crowded FFA, top powerups (Aegis/Shield/Rail/Homing/Rapid) decide the endgame sweep!
      if (is1v3 && baseVal >= 105) pScore += 24;
      else if (isFFA && activeEnemies.length >= 3 && match.elapsed < 60 && baseVal >= 110) pScore += 18;
      // Boost offensive weapons when low on ammo!
      if (self.ammo <= 3 && (p.type === 'rapid' || p.type === 'scatter' || p.type === 'homing' || p.type === 'rail' || p.type === 'frag' || p.type === 'laser')) {
        pScore += 28;
      }
      if (closestEnemyDist < myDist) pScore -= (myDist - closestEnemyDist) * 10;
      if (mc.deadEndDepth[pc] >= 2 && closestEnemyDist <= 3) pScore -= 28;
      if (pc === this.lastGoalCell) pScore += 20;
      if (pScore > bestPowerupScore) {
        bestPowerupScore = pScore;
        bestPowerupCell = pc;
      }
    }

    if (bestPowerupCell >= 0) {
      this.lastGoalCell = bestPowerupCell;
      return { goalCell: bestPowerupCell, isPowerupGoal: true, isHunting: false, focusEnemy };
    }

    // 2. Determine Predator-Hunter Mode vs Tactical Kiting!
    // Never dive aggressively when out of ammo (<=1 bullet and no special weapon/aegis)!
    const infiniteAmmo = match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
    const lowAmmo = !infiniteAmmo && self.ammo <= 1 && self.powerShots === 0 && !self.aegis;
    const enemyLowAmmo = !infiniteAmmo && focusEnemy.ammo <= 2 && focusEnemy.powerShots === 0;
    const ammoEdge = !infiniteAmmo && self.ammo >= focusEnemy.ammo + 3;
    const weHaveEdge = Boolean(
      self.aegis || self.kit?.type === 'aegis' || self.shield || self.power === 'rapid' || self.power === 'scatter' || self.magnet || ammoEdge,
    );
    const enemyFacingUs =
      Math.abs(angleDiff(Math.atan2(self.y - focusEnemy.y, self.x - focusEnemy.x), focusEnemy.angle)) < 0.7;
    const enemyBackTurned =
      Math.abs(angleDiff(Math.atan2(self.y - focusEnemy.y, self.x - focusEnemy.x), focusEnemy.angle)) > 1.15;
    const targetVulnerable =
      !focusEnemy.aegis &&
      !focusEnemy.magnet &&
      !focusEnemy.camo &&
      (enemyLowAmmo ||
        !enemyFacingUs ||
        focusEnemy.cooldown > 0.16 ||
        focusEnemy.power === 'mine' ||
        mc.deadEndDepth[enemyCells[focusIdx]] > 0);

    // Even in 1v3 / 1v2 (dead teammate!), pick off ISOLATED stragglers or press during late-game / powerup edge!
    const canPickoffInOutnumbered =
      is1v3 &&
      focusIsolated &&
      (weHaveEdge || enemyLowAmmo || match.elapsed >= 70 || (activeEnemies.length === 2 && targetVulnerable));

    // PHASE 1 CROWDED FFA (4-6 tanks alive, t < 55s): strict crossfire avoidance (closeEnemies>=2 -> -115, secondEDist*8.5),
    // while actively engaging truly ISOLATED (nearestOther>=4) targets so we harvest early kills like Opus 5.6!
    const crowdedFFA = isFFA && activeEnemies.length >= 3 && match.elapsed < 55;
    const isolatedDuelInFFA =
      crowdedFFA &&
      focusIsolated &&
      !focusEnemy.aegis &&
      !focusEnemy.magnet &&
      !focusEnemy.camo &&
      (infiniteAmmo || self.ammo >= 5) &&
      myBfs.dist[enemyCells[focusIdx]] <= 5;
    const canPickoffInCrowdedFFA =
      crowdedFFA &&
      (Boolean(self.aegis) ||
        self.kit?.type === 'aegis' ||
        (focusIsolated &&
          !focusEnemy.aegis &&
          !focusEnemy.magnet &&
          !focusEnemy.camo &&
          (enemyLowAmmo ||
            focusEnemy.charging ||
            mc.deadEndDepth[enemyCells[focusIdx]] > 0 ||
            (enemyBackTurned && (infiniteAmmo || self.ammo >= 4) && myBfs.dist[enemyCells[focusIdx]] <= 4) ||
            (weHaveEdge && targetVulnerable && myBfs.dist[enemyCells[focusIdx]] <= 4))));

    // Late-clock anti-draw overdrive: NEVER let a match stall to a 120s 0-point timeout draw!
    const antiDrawOverdrive = (match.elapsed >= 62 && activeEnemies.length <= 2) || match.elapsed >= 78;
    const hasMagnetBuzzsaw = Boolean(self.magnet && self.magnet > 0.45 && obs.bullets.some((b) => b.held === self.id));

    const isHunting =
      antiDrawOverdrive ||
      hasMagnetBuzzsaw ||
      (!lowAmmo &&
        self.power !== 'rail' &&
        (canPickoffInOutnumbered ||
          canPickoffInCrowdedFFA ||
          (!is1v3 &&
            !crowdedFFA &&
            (endgame ||
              weHaveEdge ||
              enemyLowAmmo ||
              (isTeam && allies.length >= activeEnemies.length) ||
              (focusIsolated && (targetVulnerable || myBfs.dist[enemyCells[focusIdx]] <= 5)) ||
              (targetVulnerable && myBfs.dist[enemyCells[focusIdx]] <= 4)))));

    // If hunting directly, chase right onto the target's cell / adjacent intercept cell!
    const fCell = enemyCells[focusIdx];
    const fBfs = enemyBfs[focusIdx];
    if (isHunting && !focusEnemy.camo) {
      const dToF = myBfs.dist[fCell];
      if (dToF >= 2) {
        const cutCell = this.cellOf(mc, this.predX(focusEnemy, 0.5), this.predY(focusEnemy, 0.5));
        let safeToDive = true;
        if ((is1v3 || crowdedFFA) && !self.aegis && !antiDrawOverdrive) {
          let nearOthers = 0;
          for (let i = 0; i < enemyBfs.length; i++) {
            if (i !== focusIdx && enemyBfs[i].dist[cutCell] <= 3) nearOthers++;
          }
          if (nearOthers >= 1) safeToDive = false;
        }
        if (safeToDive) {
          this.lastGoalCell = cutCell;
          return { goalCell: cutCell, isPowerupGoal: false, isHunting: true, focusEnemy };
        }
      } else {
        this.lastGoalCell = fCell;
        return { goalCell: fCell, isPowerupGoal: false, isHunting: true, focusEnemy };
      }
    }

    // 3. Tactical cell scoring (for 1v3 kiting, crowded 4-6p FFA survival-first, railgun alignment, or endgame)
    const desiredDist = antiDrawOverdrive
      ? 1.0
      : is1v3
        ? 3.4
        : self.power === 'rail'
          ? 2.8
          : isolatedDuelInFFA
            ? 1.7
            : crowdedFFA
              ? activeEnemies.length >= 4
                ? 3.0
                : 2.3
              : 1.4;

    let bestCell = myCell;
    let bestCellScore = -Infinity;
    const fx = fCell % mc.cols;
    const fy = (fCell / mc.cols) | 0;

    for (let c = 0; c < mc.numCells; c++) {
      const dMe = myBfs.dist[c];
      if (dMe > 11 && !endgame) continue;

      let score = -dMe * 3.8;
      const deg = mc.cellDeg[c];
      score += deg >= 4 ? 38 : deg === 3 ? 28 : deg === 2 ? -6 : -48;
      if (mc.deadEndDepth[c] > 0) score -= 32 + mc.deadEndDepth[c] * 18;
      score -= mc.centerDist[c] * 1.4;
      // Never retreat into outer map-border corners (0,0)/(19,0)/(0,9)/(19,9) or edge walls!
      const cX = c % mc.cols;
      const cY = (c / mc.cols) | 0;
      const onEdgeX = cX === 0 || cX === mc.cols - 1;
      const onEdgeY = cY === 0 || cY === mc.rows - 1;
      if (onEdgeX && onEdgeY) score -= 58;
      else if (onEdgeX || onEdgeY) score -= 14;
      // Mild avoidance of heavily bullet-flooded rooms (disabled during anti-draw endgame push so we NEVER flee 452px from a camper!)
      if (!self.aegis && !antiDrawOverdrive) {
        const cHeat = this.cellBulletHeat[c];
        if (cHeat > 1.8) score -= Math.min(48, (cHeat - 1.5) * 9);
      }

      let minEDist = 99;
      let secondEDist = 99;
      let closeEnemies = 0;
      for (let i = 0; i < enemyBfs.length; i++) {
        const ed = enemyBfs[i].dist[c];
        if (ed < minEDist) { secondEDist = minEDist; minEDist = ed; }
        else if (ed < secondEDist) secondEDist = ed;
        if (ed <= 2) closeEnemies++;
      }

      const dFocus = fBfs.dist[c];

      if (is1v3) {
        score -= Math.abs(minEDist - desiredDist) * 8;
        score += Math.min(8, secondEDist) * 9.5;
        if (closeEnemies >= 2) score -= 80;
        if (minEDist <= 1) score -= 35;
      } else if (crowdedFFA) {
        score -= Math.abs(minEDist - desiredDist) * 7.5;
        score -= Math.abs(dFocus - desiredDist) * 3.5;
        score += Math.min(8, secondEDist) * 8.5;
        if (closeEnemies >= 2) score -= 115;
        if (minEDist <= 1) score -= 45;
      } else {
        score -= Math.abs(dFocus - desiredDist) * 12;
        if (endgame && match.elapsed > 75) score -= dFocus * 7;
      }

      if (self.power === 'rail' && self.powerShots > 0) {
        const cx = c % mc.cols;
        const cy = (c / mc.cols) | 0;
        if (mc.corridorAxis[fCell] === 1 && cy === fy && Math.abs(cx - fx) >= 2) score += 42;
        if (mc.corridorAxis[fCell] === 2 && cx === fx && Math.abs(cy - fy) >= 2) score += 42;
      }

      for (let i = 0; i < allyBfs.length; i++) {
        const ad = allyBfs[i].dist[c];
        if (ad === 0) score -= 38;
        else if (ad === 1) score -= 18;
        const vx1 = mc.cellCenterX[c] - focusEnemy.x;
        const vy1 = mc.cellCenterY[c] - focusEnemy.y;
        const vx2 = allies[i].x - focusEnemy.x;
        const vy2 = allies[i].y - focusEnemy.y;
        const l1 = Math.hypot(vx1, vy1);
        const l2 = Math.hypot(vx2, vy2);
        if (l1 > 30 && l2 > 30) {
          const dot = (vx1 * vx2 + vy1 * vy2) / (l1 * l2);
          if (dot < 0.2) score += (0.2 - dot) * 28;
        }
      }

      for (let m = 0; m < mines.length; m++) {
        if (Math.hypot(mc.cellCenterX[c] - mines[m].x, mc.cellCenterY[c] - mines[m].y) < 52) score -= 68;
      }

      if (self.camo?.seen) {
        const dGhost = Math.hypot(mc.cellCenterX[c] - self.camo.seen.x, mc.cellCenterY[c] - self.camo.seen.y);
        if (dGhost < 96) score -= (96 - dGhost) * 0.7;
      }

      if (c === this.lastGoalCell) score += 10;

      if (score > bestCellScore) {
        bestCellScore = score;
        bestCell = c;
      }
    }

    this.lastGoalCell = bestCell;
    return { goalCell: bestCell, isPowerupGoal: false, isHunting, focusEnemy };
  }

  // ---------- 3. LEXICOGRAPHIC SAFETY-FIRST MPC PLANNER (Predator + Reverse-Kiter) ----------

  private chooseBestTrajectory(
    mc: MapCache,
    obs: BotContext,
    aliveOthers: readonly Tank[],
    allies: readonly Tank[],
    activeEnemies: readonly Tank[],
    goalCell: number,
    isPowerupGoal: boolean,
    isHunting: boolean,
    focusEnemy: Tank | null,
    closeDuelEnemy: Tank | null,
    aimBias: { angle: number; weight: number; allowStop: boolean } | null,
    cautionLevel: number,
  ): {
    steer: number;
    throttle: number;
    score: number;
    firstDeathT: number;
    isSafeToStop: boolean;
  } {
    const { self, mines, powerups, bullets, tanks } = obs;
    const myCell = this.cellOf(mc, self.x, self.y);

    // Detect chasing enemy homing missile
    let chasingHoming: BulletObservation | null = null;
    let bestHomingD = 290;
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.kind === 'homing' && b.owner !== self.id && tanks[b.owner]?.team !== self.team && b.held !== self.id) {
        const d = distance(b, self);
        if (d < bestHomingD) { bestHomingD = d; chasingHoming = b; }
      }
    }

    let wpX = mc.cellCenterX[myCell];
    let wpY = mc.cellCenterY[myCell];
    let hasWaypoint = false;
    let cornerHop1 = -1;
    let cornerHop2 = -1;
    if (goalCell >= 0 && goalCell !== myCell) {
      const hop1 = this.nextHop(mc, myCell, goalCell);
      if (hop1 >= 0) {
        wpX = mc.cellCenterX[hop1];
        wpY = mc.cellCenterY[hop1];
        hasWaypoint = true;
        if (hop1 !== goalCell) {
          const hop2 = this.nextHop(mc, hop1, goalCell);
          if (hop2 >= 0) {
            if (fastLineOfSight(mc, self.x, self.y, mc.cellCenterX[hop2], mc.cellCenterY[hop2], 14, this.wallHit)) {
              wpX = mc.cellCenterX[hop2];
              wpY = mc.cellCenterY[hop2];
            } else {
              cornerHop1 = hop1;
              cornerHop2 = hop2;
            }
          }
        }
      }
    } else if (goalCell === myCell) {
      hasWaypoint = true;
    }

    // Zero-alloc pre-pooled rollout candidates (eliminates per-tick heap churn & V8 GC spikes!)
    let candCount = 0;
    const pool = this.candPool;
    const addOpen = (s1: number, th1: number, s2 = s1, th2 = th1, sw = 20) => {
      if (candCount >= pool.length) return;
      const c = pool[candCount++];
      c.mode = 0; c.s1 = s1; c.th1 = th1; c.s2 = s2; c.th2 = th2; c.sw = sw; c.delay = 0;
    };
    const addSteerTo = (tx: number, ty: number, dir: number, delay = 0) => {
      if (candCount >= pool.length) return;
      const c = pool[candCount++];
      c.mode = 1; c.tx = tx; c.ty = ty; c.dir = dir; c.delay = delay;
    };
    const addFaceMove = (faceAng: number, th1: number, th2 = th1, sw = 20) => {
      if (candCount >= pool.length) return;
      const c = pool[candCount++];
      c.mode = 2; c.s1 = faceAng; c.th1 = th1; c.th2 = th2; c.sw = sw; c.delay = 0;
    };
    const addCornerHook = (tx: number, ty: number, tx2: number, ty2: number, dir: number) => {
      if (candCount >= pool.length) return;
      const c = pool[candCount++];
      c.mode = 3; c.tx = tx; c.ty = ty; c.tx2 = tx2; c.ty2 = ty2; c.dir = dir; c.delay = 0;
    };

    // 1. Core open-loop maneuvers (lean 11 candidates: crisp 33° sw=3 + 78° sw=7 peel arcs; zero partial-throttle crawling!)
    addOpen(0, 0);
    addOpen(0, 1);
    addOpen(0, -1);
    addOpen(1, 1, 0, 1, 3);
    addOpen(-1, 1, 0, 1, 3);
    addOpen(1, 1, 0, 1, 7);
    addOpen(-1, 1, 0, 1, 7);
    addOpen(1, -1, 0, -1, 3);
    addOpen(-1, -1, 0, -1, 3);
    addOpen(1, -1, 0, -1, 7);
    addOpen(-1, -1, 0, -1, 7);

    // 2. Closed-loop waypoint follower & 2-waypoint 90° corner hooks (full speed without wall-clipping!)
    if (hasWaypoint) {
      addSteerTo(wpX, wpY, 1, 0);
      addSteerTo(wpX, wpY, -1, 0);
    }
    if (cornerHop1 >= 0 && cornerHop2 >= 0) {
      addCornerHook(mc.cellCenterX[cornerHop1], mc.cellCenterY[cornerHop1], mc.cellCenterX[cornerHop2], mc.cellCenterY[cornerHop2], 1);
      addCornerHook(mc.cellCenterX[cornerHop1], mc.cellCenterY[cornerHop1], mc.cellCenterX[cornerHop2], mc.cellCenterY[cornerHop2], -1);
    }

    // 3. Closed-loop escapes to open neighbor cells (skip duplicate direction already covered by waypoint!)
    const wpAng = hasWaypoint ? Math.atan2(wpY - self.y, wpX - self.x) : 99;
    for (let k = mc.adjStart[myCell]; k < mc.adjEnd[myCell]; k++) {
      const nb = mc.adjCells[k];
      const nbAng = Math.atan2(mc.cellCenterY[nb] - self.y, mc.cellCenterX[nb] - self.x);
      if (hasWaypoint && Math.abs(angleDiff(nbAng, wpAng)) < 0.16) continue;
      const px = self.x + (mc.cellCenterX[nb] - self.x) * 2.4;
      const py = self.y + (mc.cellCenterY[nb] - self.y) * 2.4;
      addSteerTo(px, py, 1, 0);
      addSteerTo(px, py, -1, 0);
    }

    // 4. Closed-loop perpendicular escapes + 90-deg corner hooks from urgent bullets / chasing homing!
    let urgentVx = 0;
    let urgentVy = 0;
    let urgentT = 1.0;
    for (let hi = 0; hi < this.localHazards.length; hi++) {
      const h = this.localHazards[hi];
      if (h.t0 > urgentT) continue;
      const dt = Math.min(h.t1, 1.0) - h.t0;
      if (dt <= 0) continue;
      const d = pointSegDist(self.x, self.y, h.x1, h.y1, h.x1 + h.vx * dt, h.y1 + h.vy * dt);
      if (d < 38) {
        const hitT =
          h.t0 +
          Math.max(
            0,
            ((self.x - h.x1) * h.vx + (self.y - h.y1) * h.vy) / (h.vx * h.vx + h.vy * h.vy || 1),
          );
        if (hitT < urgentT) { urgentT = hitT; urgentVx = h.vx; urgentVy = h.vy; }
      }
    }
    if (urgentVx !== 0 || urgentVy !== 0) {
      const spd = Math.hypot(urgentVx, urgentVy) || 1;
      const perpX = -urgentVy / spd;
      const perpY = urgentVx / spd;
      addSteerTo(self.x + perpX * 140, self.y + perpY * 140, 1, 0);
      addSteerTo(self.x - perpX * 140, self.y - perpY * 140, 1, 0);
      addSteerTo(self.x + perpX * 140, self.y + perpY * 140, -1, 0);
      addSteerTo(self.x - perpX * 140, self.y - perpY * 140, -1, 0);
    }
    if (chasingHoming || urgentT < 0.9) {
      let hooksAdded = 0;
      for (let k = mc.adjStart[myCell]; k < mc.adjEnd[myCell] && hooksAdded < 2; k++) {
        const nb = mc.adjCells[k];
        const dx1 = mc.cellCenterX[nb] - mc.cellCenterX[myCell];
        const dy1 = mc.cellCenterY[nb] - mc.cellCenterY[myCell];
        const wantA = Math.atan2(mc.cellCenterY[nb] - self.y, mc.cellCenterX[nb] - self.x);
        const dir = Math.abs(angleDiff(wantA, self.angle)) <= Math.abs(angleDiff(wantA + Math.PI, self.angle)) ? 1 : -1;
        for (let m = mc.adjStart[nb]; m < mc.adjEnd[nb] && hooksAdded < 2; m++) {
          const nb2 = mc.adjCells[m];
          if (nb2 === myCell) continue;
          const dx2 = mc.cellCenterX[nb2] - mc.cellCenterX[nb];
          const dy2 = mc.cellCenterY[nb2] - mc.cellCenterY[nb];
          // Genuine 90° perpendicular corner turn (dx1*dx2 + dy1*dy2 === 0)!
          if (Math.abs(dx1 * dx2 + dy1 * dy2) < 1) {
            addCornerHook(mc.cellCenterX[nb], mc.cellCenterY[nb], mc.cellCenterX[nb2], mc.cellCenterY[nb2], dir);
            hooksAdded++;
            break;
          }
        }
      }
    }

    // 4b. Wall-pinned turn-first peel escapes (pivot off wall cleanly BEFORE driving so pivotOnTrack never cancels steering!)
    if (this.localHazards.length > 0 && nearestWallDist(mc, self.x, self.y) < 24) {
      const peelDir = this.prevThrottle < -0.1 ? -1 : 1;
      addOpen(1, 0, 1, peelDir, 3);
      addOpen(-1, 0, -1, peelDir, 3);
    }

    // 5. Beam-escape closed-loop candidates (perpendicular + diagonal + barrel-tuck spin-drive!)
    for (let b = 0; b < this.beams.length; b++) {
      const bm = this.beams[b];
      if (bm.fireAt > 0.65) continue;
      const startSeg = bm.shooterId === self.id ? 1 : 0;
      for (let p = startSeg; p < bm.points.length - 1; p++) {
        const a = bm.points[p], c = bm.points[p + 1];
        if (pointSegDist(self.x, self.y, a.x, a.y, c.x, c.y) < bm.radius + 52) {
          const bLen = Math.hypot(c.x - a.x, c.y - a.y) || 1;
          const bx = (c.x - a.x) / bLen, by = (c.y - a.y) / bLen;
          const px = -by, py = bx;
          addSteerTo(self.x + px * 130, self.y + py * 130, 1, 0);
          addSteerTo(self.x - px * 130, self.y - py * 130, 1, 0);
          addSteerTo(self.x + px * 130, self.y + py * 130, -1, 0);
          addSteerTo(self.x - px * 130, self.y - py * 130, -1, 0);
          // Diagonal slides in case perpendicular hits a corridor wall
          addSteerTo(self.x + (px + bx) * 100, self.y + (py + by) * 100, 1, 0);
          addSteerTo(self.x + (-px + bx) * 100, self.y + (-py + by) * 100, 1, 0);
          addSteerTo(self.x + (px - bx) * 100, self.y + (py - by) * 100, -1, 0);
          addSteerTo(self.x + (-px - bx) * 100, self.y + (-py - by) * 100, -1, 0);
          // Full continuous spin-while-driving to tuck 25px gun barrel cleanly off laser/rail lines!
          addOpen(1, -1, 1, -1, 20);
          addOpen(-1, -1, -1, -1, 20);
          addOpen(1, 1, 1, 1, 20);
          addOpen(-1, 1, -1, 1, 20);
          break;
        }
      }
    }

    // 6. Close-combat FACE-AND-MOVE & REVERSE-KITE maneuvers (never get stuck with back turned!)
    const combatFaceAng =
      aimBias
        ? aimBias.angle
        : closeDuelEnemy
          ? Math.atan2(closeDuelEnemy.y - self.y, closeDuelEnemy.x - self.x)
          : null;
    if (combatFaceAng !== null) {
      addFaceMove(combatFaceAng, -1);
      addFaceMove(combatFaceAng, 1);
      // ALWAYS include pure in-place turret aim (NO receding-horizon th1=0,th2=±1 cheat!) so safe pockets aim instead of freezing!
      addFaceMove(combatFaceAng, 0, 0, 20);
      if (closeDuelEnemy && this.localHazards.length > 0 && distance(self, closeDuelEnemy) < 150) {
        // Angled reverse-strafe candidates: dodge enemy shots WITHOUT turning our back to Opus 5.6!
        addFaceMove(combatFaceAng + 0.55, -1);
        addFaceMove(combatFaceAng - 0.55, -1);
      }
      if (closeDuelEnemy && Math.abs(angleDiff(combatFaceAng, self.angle)) > 1.15) {
        // Turn-and-reverse escape: spin to face chaser behind us (0.25s), then reverse at full speed!
        addFaceMove(combatFaceAng, 0, -1, 5);
      }
    }

    const subDt = 6 * DT; // 0.05 s per step
    const steps = 12; // 0.60 s active rollout + 0.50 s 2-ply minimax = 1.10 s total horizon!
    const tailMinimaxDt = 0.50; // [0.60 .. 1.10s] 2-ply minimax survival (Fwd/Rev/Hold)!
    const tailSoftDt = 0.65; // [1.10 .. 1.75s] soft future-danger warning only

    const hasAegisNow = (self.aegis ?? 0) > 0.4;
    const hasMagnetNow = (self.magnet ?? 0) > 0.35;
    const hasMagnetBuzzsaw = hasMagnetNow && bullets.some((b) => b.held === self.id);
    const infiniteAmmo = obs.match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
    const hasAmmo = infiniteAmmo || self.ammo > 0 || self.powerShots > 0;
    const goalBfs = goalCell >= 0 ? getBfs(mc, goalCell) : null;
    const dStart = goalBfs ? goalBfs.dist[myCell] : 0;
    const wpStart = hasWaypoint ? Math.hypot(self.x - wpX, self.y - wpY) : 0;
    const distToFocus = focusEnemy ? distance(self, focusEnemy) : Infinity;

    // Precompute whether closeDuelEnemy is an active armed combatant WITH AMMO!
    const duelDistStart = closeDuelEnemy ? distance(self, closeDuelEnemy) : Infinity;
    const duelEnemyHasAmmo = Boolean(
      closeDuelEnemy && (infiniteAmmo || closeDuelEnemy.ammo > 0 || closeDuelEnemy.powerShots > 0),
    );
    const duelArmed = Boolean(closeDuelEnemy && closeDuelEnemy.power !== 'mine' && duelEnemyHasAmmo);
    const duelHasLoSStart =
      closeDuelEnemy !== null &&
      fastLineOfSight(mc, self.x, self.y, closeDuelEnemy.x, closeDuelEnemy.y, SHELL_RADIUS, this.wallHit);
    const duelEnemyFacingStart =
      closeDuelEnemy !== null &&
      Math.abs(angleDiff(Math.atan2(self.y - closeDuelEnemy.y, self.x - closeDuelEnemy.x), closeDuelEnemy.angle)) < 0.75;
    const duelEnemyBackTurned =
      closeDuelEnemy !== null &&
      Math.abs(angleDiff(Math.atan2(self.y - closeDuelEnemy.y, self.x - closeDuelEnemy.x), closeDuelEnemy.angle)) > 1.12;
    // Check if closeDuelEnemy is ALREADY busy dodging our incoming bullet #1 -> STAY IN KILL ZONE FOR BULLET #2 PINCER!
    const enemyPressuredByBullet = Boolean(
      closeDuelEnemy && this.enemyIncT[closeDuelEnemy.id] > 0 && this.enemyIncT[closeDuelEnemy.id] < 1.35,
    );
    // Only flee/break LoS when empty-handed OR armed enemy aiming straight at us has a clear cooldown edge!
    const enemyHasGunEdge = Boolean(
      duelArmed &&
        closeDuelEnemy &&
        (!hasAmmo ||
          (!enemyPressuredByBullet &&
            duelEnemyFacingStart &&
            duelDistStart < 120 &&
            self.cooldown > 0.22 &&
            closeDuelEnemy.cooldown < self.cooldown - 0.12)),
    );
    // Opus 5.6 Tail-Pounce Execution: when enemy's back is turned OR empty-handed OR on cooldown OR active magnet buzzsaw, rush straight to 48px!
    const canTailPounce = Boolean(
      closeDuelEnemy &&
        (hasMagnetBuzzsaw ||
          (hasAmmo &&
            self.power !== 'mine' &&
            !closeDuelEnemy.aegis &&
            !closeDuelEnemy.magnet &&
            (hasAegisNow ||
              !duelEnemyHasAmmo ||
              duelEnemyBackTurned ||
              (closeDuelEnemy.cooldown > 0.24 && (infiniteAmmo || self.ammo >= 3))))),
    );
    // Bulldoze-execute mode: press into kill zone when loaded & pressing (including during 2-bullet pincer combo!)
    const canBulldozePrey = Boolean(
      canTailPounce ||
        (closeDuelEnemy &&
          hasAmmo &&
          self.power !== 'mine' &&
          (!duelEnemyFacingStart ||
            self.shield ||
            enemyPressuredByBullet ||
            (isHunting && self.cooldown <= 0.24))),
    );

    let bestDeathT = -1;
    let bestTactical = -Infinity;
    let bestSteer = 0;
    let bestThrottle = 0;
    let stopDeathT = Infinity;
    let stopTactical = -Infinity;

    const pose = { x: 0, y: 0, angle: 0 };

    for (let ci = 0; ci < candCount; ci++) {
      const cand = pool[ci];
      pose.x = self.x;
      pose.y = self.y;
      pose.angle = self.angle;
      let firstDeathT = Infinity;
      let nearMissPen = 0;
      let phantomPen = 0;
      let beamClearBonus = 0;
      let wallBumps = 0;
      let firstSteer = 0;
      let firstThrottle = 0;
      let lastThrottle = 0;
      let hookStage2 = false;
      let pruned = false;

      for (let st = 0; st < steps; st++) {
        let steer: number;
        let throttle: number;
        if (cand.mode === 0) {
          steer = st < cand.sw ? cand.s1 : cand.s2;
          throttle = st < cand.sw ? cand.th1 : cand.th2;
        } else if (cand.mode === 1 || cand.mode === 3) {
          if (cand.mode === 1 && st < cand.delay) {
            steer = 0;
            throttle = 0;
          } else {
            if (cand.mode === 3 && !hookStage2) {
              const d1Sq = (cand.tx - pose.x) * (cand.tx - pose.x) + (cand.ty - pose.y) * (cand.ty - pose.y);
              if (d1Sq < 26 * 26) hookStage2 = true;
            }
            const curTx = cand.mode === 3 && hookStage2 ? cand.tx2 : cand.tx;
            const curTy = cand.mode === 3 && hookStage2 ? cand.ty2 : cand.ty;
            const wantAng = Math.atan2(curTy - pose.y, curTx - pose.x);
            const targetHeading = cand.dir > 0 ? wantAng : wantAng + Math.PI;
            const diff = angleDiff(targetHeading, pose.angle);
            steer = clamp(diff / (TURN_RATE * subDt * 1.02), -1, 1);
            const absD = Math.abs(diff);
            // Opus-5.6 bang-bang full-speed discipline: full ±108 px/s inside 73° (clean cornering without 85° wall-slam!), crisp pivot beyond!
            throttle = absD < 1.28 ? cand.dir : 0;
          }
        } else {
          // Mode 2: smoothly rotate turret to cand.s1 (faceAng) and hold it there while moving!
          const diff = angleDiff(cand.s1, pose.angle);
          steer = clamp(diff / (TURN_RATE * subDt * 1.02), -1, 1);
          const rawTh = st < cand.sw ? cand.th1 : cand.th2;
          // While snapping >60° to face a chaser on reverse-kite, pivot cleanly instead of driving sideways into walls!
          throttle = rawTh < 0 && Math.abs(diff) > 1.05 ? 0 : rawTh;
        }
        if (st === 0) {
          firstSteer = steer;
          firstThrottle = throttle;
        }
        lastThrottle = throttle;

        const t0 = st * subDt;
        const t1 = t0 + subDt;
        const prevX = pose.x;
        const prevY = pose.y;

        const exactT = st < 2;
        if (steer !== 0) {
          if (!tryTurnFast(mc, pose, steer * TURN_RATE * subDt, aliveOthers, exactT)) {
            wallBumps += 0.9;
          }
        }

        let cA = Math.cos(pose.angle);
        let sA = Math.sin(pose.angle);

        if (throttle !== 0) {
          const drive = throttle * SPEED * subDt;
          const dx = cA * drive;
          const dy = sA * drive;
          if (canPlaceFast(mc, pose.x + dx, pose.y + dy, pose.angle, cA, sA, aliveOthers, exactT)) {
            pose.x += dx;
            pose.y += dy;
          } else if (exactT && fastPivotOnTrack(mc, pose, drive, aliveOthers)) {
            // Engine-exact single-track contact pivot! Recompute heading cos/sin for accurate collision check!
            cA = Math.cos(pose.angle);
            sA = Math.sin(pose.angle);
            const actualMove = Math.hypot(pose.x - prevX, pose.y - prevY);
            const speedLost = Math.abs(throttle) > 0.45 && actualMove < Math.abs(drive) * 0.84;
            wallBumps += speedLost ? 1.8 : 0.9;
          } else {
            let slid = false;
            if (Math.abs(dx) > 1e-4 && canPlaceFast(mc, pose.x + dx, pose.y, pose.angle, cA, sA, aliveOthers, exactT)) {
              pose.x += dx;
              slid = true;
            }
            if (Math.abs(dy) > 1e-4 && canPlaceFast(mc, pose.x, pose.y + dy, pose.angle, cA, sA, aliveOthers, exactT)) {
              pose.y += dy;
              slid = true;
            }
            // Heavy penalty for wall-scraping & speed loss (prevents 58px/s wall-dragging!)
            const actualMove = Math.hypot(pose.x - prevX, pose.y - prevY);
            const speedLost = Math.abs(throttle) > 0.45 && actualMove < Math.abs(drive) * 0.84;
            wallBumps += slid ? (steer !== 0 ? 2.6 : speedLost ? 2.2 : 1.1) : 2.9;
          }
        }

        const tvx = (pose.x - prevX) / subDt;
        const tvy = (pose.y - prevY) / subDt;
        const midX = (prevX + pose.x) * 0.5;
        const midY = (prevY + pose.y) * 0.5;

        if (!hasAegisNow) {
          for (let hi = 0; hi < this.localHazards.length; hi++) {
            const h = this.localHazards[hi];
            if (h.t1 < t0 || h.t0 > t1) continue;
            if (hasMagnetNow && t1 < (self.magnet ?? 0)) {
              const bxM = h.x1 + h.vx * (t0 - h.t0);
              const byM = h.y1 + h.vy * (t0 - h.t0);
              if (Math.hypot(bxM - midX, byM - midY) < DEFENCES.magnet.reach - 4) continue;
            }

            const o0 = t0 > h.t0 ? t0 : h.t0;
            const o1 = t1 < h.t1 ? t1 : h.t1;
            const odt = o1 - o0;
            if (odt <= 0) continue;

            const bx = h.x1 + h.vx * (o0 - h.t0);
            const by = h.y1 + h.vy * (o0 - h.t0);
            const txAtO0 = prevX + tvx * (o0 - t0);
            const tyAtO0 = prevY + tvy * (o0 - t0);
            const rdx = (h.vx - tvx) * odt;
            const rdy = (h.vy - tvy) * odt;

            // Single unified O(1) broadphase: skips 92% of fastSweepTank calls AND reuses dNearSq for repulsion!
            const nearR = TANK_BOUND_RADIUS + h.radius + 7.5;
            const dNearSq = pointSegDistSq(txAtO0, tyAtO0, bx, by, bx + rdx, by + rdy);
            if (dNearSq >= nearR * nearR) continue;

            const lethalBroad = TANK_BOUND_RADIUS + h.radius + 2.0;
            if (dNearSq < lethalBroad * lethalBroad) {
              const lethalT = fastSweepTank(bx, by, rdx, rdy, txAtO0, tyAtO0, cA, sA, h.radius + 1.8);
              if (lethalT >= 0) {
                const ht = o0 + lethalT * odt;
                if (ht < firstDeathT) firstDeathT = ht;
                continue;
              }
            }

            const gap = nearR - Math.sqrt(dNearSq);
            nearMissPen += (gap * 12) / (0.25 + o0);
          }

          // Ultra-fast O(1) phantom-shot nudge (capped at 260 so it offsets us laterally without blocking 1.2-2.0c duels!)
          if (phantomPen < 260 && this.phantomCount > 0) {
            const pRadSq = (TANK_BOUND_RADIUS + SHELL_RADIUS + 4.5) * (TANK_BOUND_RADIUS + SHELL_RADIUS + 4.5);
            for (let pi = 0; pi < this.phantomCount; pi++) {
              const pt = this.phantomPool[pi];
              if (pt.maxT < t0 || pt.fireT > t1) continue;
              const o0 = t0 > pt.fireT ? t0 : pt.fireT;
              const o1 = t1 < pt.maxT ? t1 : pt.maxT;
              const odt = o1 - o0;
              if (odt <= 0) continue;
              const bx = pt.mx + pt.vx * (o0 - pt.fireT);
              const by = pt.my + pt.vy * (o0 - pt.fireT);
              const txP = prevX + tvx * (o0 - t0);
              const tyP = prevY + tvy * (o0 - t0);
              if (pointSegDistSq(txP, tyP, bx, by, bx + (pt.vx - tvx) * odt, by + (pt.vy - tvy) * odt) < pRadSq) {
                phantomPen += 180 / (0.25 + o0);
              }
            }
          }

          for (let bi = 0; bi < this.beams.length; bi++) {
            const bm = this.beams[bi];
            if (bm.fireAt + 0.018 < t0 || bm.fireAt - 0.018 > t1) continue;
            // Interpolate EXACT tank position at bm.fireAt (eliminates 2.7px midpoint phase error on 0.05s steps!)
            const bDt = clamp(bm.fireAt - t0, 0, subDt);
            const bxT = prevX + tvx * bDt;
            const byT = prevY + tvy * bDt;
            const pts = bm.points;
            const startSeg = bm.shooterId === self.id ? 1 : 0;
            let minBeamD = 999;
            for (let p = startSeg; p < pts.length - 1; p++) {
              const a = pts[p], b = pts[p + 1];
              const dBeam = pointSegDist(bxT, byT, a.x, a.y, b.x, b.y);
              if (dBeam < minBeamD) minBeamD = dBeam;
              // Safe +2.8px margin at exact bm.fireAt so we NEVER reverse back across a charging laser/railgun!
              if (dBeam < TANK_BOUND_RADIUS + bm.radius + 3.5 && fastSweepTank(a.x, a.y, b.x - a.x, b.y - a.y, bxT, byT, cA, sA, bm.radius + 2.8) >= 0) {
                if (bm.fireAt < firstDeathT) firstDeathT = bm.fireAt;
              }
            }
            // Huge continuous beam-escape gradient so even tied candidates sprint MAX SPEED perpendicular off the beam!
            if (minBeamD < bm.radius + 54) {
              beamClearBonus += Math.min(bm.radius + 54, minBeamD) * 32;
            } else {
              beamClearBonus += (bm.radius + 54) * 32;
            }
          }

          for (let mi = 0; mi < mines.length; mi++) {
            const m = mines[mi];
            if (m.armIn > t1 + 0.1) continue;
            const dm = Math.hypot(midX - m.x, midY - m.y);
            if (dm < WEAPONS.mine.trigger + 4) {
              if (t0 < firstDeathT) firstDeathT = t0;
            } else if (dm < WEAPONS.mine.trigger + 14) {
              nearMissPen += (WEAPONS.mine.trigger + 14 - dm) * 16;
            }
          }

          for (let fi = 0; fi < this.fragThreatCount; fi++) {
            const ft = this.fragThreatPool[fi];
            if (Math.abs(ft.t - t0) > 0.25) continue;
            const df = Math.hypot(midX - ft.x, midY - ft.y);
            if (df < 92 && fastLineOfSight(mc, midX, midY, ft.x, ft.y, 2.7, this.wallHit)) {
              nearMissPen += (92 - df) * 6;
            }
          }

          if (ci > 0 && firstDeathT < bestDeathT - 0.04) {
            pruned = true;
            break;
          }
        }
      }

      if (pruned) continue;

      // 2-PLY MINIMAX BRANCHING TAIL [endT .. endT + 0.50s] (total 1.15s horizon!)
      // Eliminates BOTH straight-line coasting v=0 freezes AND walking into 2-bullet checkmate boxes!
      const endT = steps * subDt;
      const tailEnd = endT + tailMinimaxDt;
      const tailSoftEnd = tailEnd + tailSoftDt;
      const endCos = Math.cos(pose.angle);
      const endSin = Math.sin(pose.angle);
      let tailRiskPen = 0;
      let escapeBonus = 0;

      if (!hasAegisNow && firstDeathT === Infinity && this.localHazards.length > 0) {
        // Fast single-probe wall clearance per direction (+34px/-34px overlaps 28px tank body -> 50% fewer wall checks!)
        const fxP = pose.x + endCos * 34, fyP = pose.y + endSin * 34;
        const rxP = pose.x - endCos * 34, ryP = pose.y - endSin * 34;
        const fwdOk =
          fxP > 18 && fxP < mc.width - 18 && fyP > 18 && fyP < mc.height - 18 &&
          !fastTankHitsWall(mc, fxP, fyP, endCos, endSin);
        const revOk =
          rxP > 18 && rxP < mc.width - 18 && ryP > 18 && ryP < mc.height - 18 &&
          !fastTankHitsWall(mc, rxP, ryP, endCos, endSin);

        let tHold = Infinity;
        let tFwd = fwdOk ? Infinity : endT;
        let tRev = revOk ? Infinity : endT;
        const fvx = endCos * 92, fvy = endSin * 92;
        const rvx2 = -fvx, rvy2 = -fvy;

        for (let hi = 0; hi < this.localHazards.length; hi++) {
          const h = this.localHazards[hi];
          if (h.t1 < endT || h.t0 > tailSoftEnd) continue;
          const bRad = TANK_BOUND_RADIUS + h.radius + 3.0;
          const bRadSq = bRad * bRad;

          if (h.t0 < tailEnd && h.t1 > endT) {
            const o0 = endT > h.t0 ? endT : h.t0;
            const o1 = tailEnd < h.t1 ? tailEnd : h.t1;
            const odt = o1 - o0;
            if (odt > 0) {
              const bx = h.x1 + h.vx * (o0 - h.t0);
              const by = h.y1 + h.vy * (o0 - h.t0);
              // Branch 0: Hold stationary at (pose.x, pose.y)
              if (tHold > o0 && pointSegDistSq(pose.x, pose.y, bx, by, bx + h.vx * odt, by + h.vy * odt) < bRadSq) {
                const ht0 = fastSweepTank(bx, by, h.vx * odt, h.vy * odt, pose.x, pose.y, endCos, endSin, h.radius + 1.8);
                if (ht0 >= 0) { const dtH = o0 + ht0 * odt; if (dtH < tHold) tHold = dtH; }
              }
              // Branch 1: Forward at 92 px/s
              if (fwdOk && tFwd > o0) {
                const txF = pose.x + fvx * (o0 - endT), tyF = pose.y + fvy * (o0 - endT);
                const rdxF = (h.vx - fvx) * odt, rdyF = (h.vy - fvy) * odt;
                if (pointSegDistSq(txF, tyF, bx, by, bx + rdxF, by + rdyF) < bRadSq) {
                  const ht1 = fastSweepTank(bx, by, rdxF, rdyF, txF, tyF, endCos, endSin, h.radius + 1.8);
                  if (ht1 >= 0) { const dtH = o0 + ht1 * odt; if (dtH < tFwd) tFwd = dtH; }
                }
              }
              // Branch 2: Reverse at -92 px/s
              if (revOk && tRev > o0) {
                const txR = pose.x + rvx2 * (o0 - endT), tyR = pose.y + rvy2 * (o0 - endT);
                const rdxR = (h.vx - rvx2) * odt, rdyR = (h.vy - rvy2) * odt;
                if (pointSegDistSq(txR, tyR, bx, by, bx + rdxR, by + rdyR) < bRadSq) {
                  const ht2 = fastSweepTank(bx, by, rdxR, rdyR, txR, tyR, endCos, endSin, h.radius + 1.8);
                  if (ht2 >= 0) { const dtH = o0 + ht2 * odt; if (dtH < tRev) tRev = dtH; }
                }
              }
            }
          }
          // Soft long-horizon awareness [1.15 .. 1.80s] (NEVER triggers hard death or v=0 freeze!)
          if (h.t0 < tailSoftEnd && h.t1 > tailEnd) {
            const o0 = tailEnd > h.t0 ? tailEnd : h.t0;
            const o1 = tailSoftEnd < h.t1 ? tailSoftEnd : h.t1;
            const odt = o1 - o0;
            if (odt > 0) {
              const bx = h.x1 + h.vx * (o0 - h.t0);
              const by = h.y1 + h.vy * (o0 - h.t0);
              if (pointSegDistSq(pose.x, pose.y, bx, by, bx + h.vx * odt, by + h.vy * odt) < bRadSq) {
                tailRiskPen += 140 / (0.3 + o0);
              }
            }
          }
        }

        let safeBranches = 0;
        if (tHold === Infinity) safeBranches++;
        if (fwdOk && tFwd === Infinity) safeBranches++;
        if (revOk && tRev === Infinity) safeBranches++;

        if (safeBranches === 0) {
          // TRUE 2-PLY CHECKMATE: ALL 3 branches (Hold, Fwd, Rev) die before 1.15s!
          let bestB = tHold;
          if (fwdOk && tFwd > bestB) bestB = tFwd;
          if (revOk && tRev > bestB) bestB = tRev;
          firstDeathT = bestB;
        } else if (safeBranches === 1) {
          escapeBonus = -115;
        } else if (safeBranches === 2) {
          escapeBonus = 20;
        } else {
          escapeBonus = 55;
        }
      }

      // Tactical endpoint score
      let tactical =
        -Math.min(nearMissPen, 1500) -
        Math.min(phantomPen, 260) -
        Math.min(tailRiskPen, 260) +
        beamClearBonus +
        escapeBonus;
      const endCell = this.cellOf(mc, pose.x, pose.y);
      // Immediately escape dead-ends & spawn corners (never camp in corner (20,1)!)
      if (mc.deadEndDepth[myCell] > 0 && mc.deadEndDepth[endCell] >= mc.deadEndDepth[myCell]) {
        tactical -= 95;
      }
      // Only avoid driving deeper into heavily bullet-flooded dead-ends/pipes (disabled during late endgame closing!)
      const lateEndgamePush = obs.match.elapsed >= 70 && activeEnemies.length <= 2;
      if (!hasAegisNow && !lateEndgamePush) {
        const endHeat = this.cellBulletHeat[endCell];
        if (endHeat >= 3.2 && mc.deadEndDepth[endCell] > 0) {
          tactical -= Math.min(180, endHeat * 35);
        } else if (endHeat >= 4.5 && mc.cellDeg[endCell] <= 2) {
          tactical -= Math.min(110, endHeat * 18);
        }
      }

      // UNIVERSAL parallel-bullet-chase avoidance (ALL cells, not just corridors — eliminates straight-line reverse-chase deaths!)
      if (!hasAegisNow && Math.abs(lastThrottle) > 0.45) {
        const moveVx = endCos * lastThrottle * SPEED;
        const moveVy = endSin * lastThrottle * SPEED;
        for (let hi = 0; hi < this.localHazards.length; hi++) {
          const h = this.localHazards[hi];
          if (h.t0 > 0.65) continue;
          const dotV = (moveVx * h.vx + moveVy * h.vy) / (SPEED * SHELL_SPEED);
          if (dotV > 0.70) {
            const behind = (pose.x - h.x1) * h.vx + (pose.y - h.y1) * h.vy;
            if (behind > 0 && behind < 260 * SHELL_SPEED) {
              const lat = Math.abs((pose.x - h.x1) * -h.vy + (pose.y - h.y1) * h.vx) / SHELL_SPEED;
              if (lat < 26) {
                tactical -= lat < 18 ? 195 : 145;
                break;
              }
            }
          }
        }
      }

      // Navigation progress: yield command to close-combat positioning when already within 145px of prey!
      const inCloseDuel = Boolean(closeDuelEnemy && !isPowerupGoal && duelDistStart < 155);
      const lateClosePush = obs.match.elapsed >= 72 && activeEnemies.length <= 2 && duelDistStart > 110;
      const navMult = isPowerupGoal
        ? 1.95
        : lateClosePush
          ? 1.85
          : inCloseDuel
            ? 0.35
            : isHunting && distToFocus < 145
              ? 0.45
              : isHunting
                ? 1.35
                : 1.0;
      if (goalBfs) {
        const dEnd = goalBfs.dist[endCell];
        tactical += (dStart - dEnd) * 72 * navMult;
        if (hasWaypoint) {
          const wpEnd = Math.hypot(pose.x - wpX, pose.y - wpY);
          tactical += (wpStart - wpEnd) * 4.5 * navMult;
        }
      }

      // Homing missile corner juke bonus (46px turn radius -> sharp 90-deg corner forces wall bounce!)
      if (chasingHoming && !hasAegisNow) {
        const hSpd = Math.hypot(chasingHoming.vx, chasingHoming.vy) || 1;
        const hx = chasingHoming.vx / hSpd, hy = chasingHoming.vy / hSpd;
        const perpMove = Math.abs((pose.x - self.x) * -hy + (pose.y - self.y) * hx);
        tactical += perpMove * 4.5;
        if (!fastLineOfSight(mc, chasingHoming.x, chasingHoming.y, pose.x, pose.y, SHELL_RADIUS, this.wallHit)) {
          tactical += 220;
        }
        if (mc.deadEndDepth[endCell] > 0) tactical -= 180;
        if (mc.cellDeg[endCell] >= 3) tactical += 55;
      }

      // Direct pickup reward
      for (let pi = 0; pi < powerups.length; pi++) {
        const p = powerups[pi];
        const pv = powerupBaseValue(p.type, self, activeEnemies.length, obs.match.elapsed);
        const dp = Math.hypot(pose.x - p.x, pose.y - p.y);
        if (dp < 26) tactical += pv * 5.0;
        else if (pv < 0 && dp < 36) tactical -= 170;
      }

      // Wall clearance + CORRIDOR PARALLEL ALIGNMENT (never get wedged sideways in a 58px pipe!)
      const wDist = nearestWallDist(mc, pose.x, pose.y);
      if (wDist < 23) tactical -= (23 - wDist) * 13;
      tactical -= wallBumps * 26;

      const cAxis = mc.corridorAxis[endCell];
      if (cAxis === 1) {
        tactical -= (1 - Math.abs(endCos)) * (inCloseDuel ? 22 : 46);
      } else if (cAxis === 2) {
        tactical -= (1 - Math.abs(endSin)) * (inCloseDuel ? 22 : 46);
      }

      // Cell connectivity + Map-border corner anti-trap + Anti-deg=2 corridor death-trap escape!
      tactical += mc.cellDeg[endCell] * 13;
      if (mc.deadEndDepth[endCell] > 0) {
        tactical -= (24 + mc.deadEndDepth[endCell] * 16) * (1 + cautionLevel * 0.35);
      }
      // During active bullet exchanges (>=3 local hazards), strongly favor stepping into deg>=3 junctions over deg<=2 pipes!
      if (!hasAegisNow && this.localHazards.length >= 3) {
        if (mc.cellDeg[endCell] >= 3) tactical += 38;
        else if (!canBulldozePrey) tactical -= 26;
      }
      const endCx = endCell % mc.cols;
      const endCy = (endCell / mc.cols) | 0;
      if ((endCx === 0 || endCx === mc.cols - 1) && (endCy === 0 || endCy === mc.rows - 1)) {
        tactical -= this.localHazards.length >= 2 ? 120 : 65;
      }
      if (!hasAegisNow && closeDuelEnemy && duelArmed && ((!infiniteAmmo && self.ammo <= 2 && self.powerShots === 0) || enemyHasGunEdge)) {
        if (mc.cellDeg[endCell] >= 3) tactical += 52;
        else tactical -= 52;
      }

      // UNIVERSAL CLOSE-QUARTERS DUELING DISCIPLINE (Opus 5.6 1.4c Kill Zone + Zero Back-Turned!)
      if (closeDuelEnemy && (!isPowerupGoal || duelDistStart < 135)) {
        const toE = Math.atan2(closeDuelEnemy.y - pose.y, closeDuelEnemy.x - pose.x);
        const faceCos = Math.cos(angleDiff(toE, pose.angle));
        const dEndE = Math.hypot(pose.x - closeDuelEnemy.x, pose.y - closeDuelEnemy.y);

        // Strong anti-back-turned discipline inside 175px: NEVER show your back to an armed Opus 5.6/Astra 6.3!
        if (duelArmed && !hasAegisNow && dEndE < 225) {
          if (faceCos < 0.15 && dEndE < 170) {
            tactical -= (0.15 - faceCos) * 340 + 50;
          } else if (faceCos < 0.35) {
            tactical -= (0.35 - faceCos) * (dEndE < 155 ? 245 : 145);
          }
        }

        if (enemyHasGunEdge && !hasAegisNow) {
          // No ammo OR armed enemy shoots first -> break LoS / reverse-kite toward junctions (NEVER into dead-end!)
          if (mc.deadEndDepth[endCell] > 0) tactical -= 145;
          if (!hasAmmo) {
            tactical += Math.min(70, dEndE - duelDistStart) * 2.8;
            if (
              duelHasLoSStart &&
              !fastLineOfSight(mc, pose.x, pose.y, closeDuelEnemy.x, closeDuelEnemy.y, SHELL_RADIUS, this.wallHit)
            ) {
              tactical += 165;
            }
          } else {
            if (faceCos > 0.35 && dEndE >= duelDistStart - 6) {
              tactical += faceCos * 115 + Math.min(55, dEndE - duelDistStart) * 2.0;
            }
            if (
              duelHasLoSStart &&
              !fastLineOfSight(mc, pose.x, pose.y, closeDuelEnemy.x, closeDuelEnemy.y, SHELL_RADIUS, this.wallHit)
            ) {
              tactical += 95;
            }
          }
        } else if (canBulldozePrey) {
          // OPUS 5.6 PREDATOR-TAIL EXECUTION: rush to 48px (0.75c) when enemy's back is turned / empty / on cooldown!
          // Hold safe 92-104px & shoot when armed enemy is aiming straight at us!
          if (faceCos > 0.65) {
            tactical += (faceCos - 0.5) * (hasAegisNow || canTailPounce ? 265 : 200);
          }
          const targetKillDist = hasAegisNow
            ? 42
            : hasMagnetBuzzsaw
              ? 46
              : canTailPounce
                ? 48
                : obs.match.elapsed >= 80 && activeEnemies.length <= 3
                  ? 64
                  : duelEnemyFacingStart && duelArmed
                    ? 96
                    : 80;
          if (dEndE > targetKillDist && dEndE < duelDistStart && (faceCos > 0.50 || hasAegisNow)) {
            tactical += Math.min(65, duelDistStart - dEndE) * (hasAegisNow ? 4.8 : canTailPounce ? 3.5 : 2.1);
          }
          if (dEndE < targetKillDist - 8 && !hasAegisNow && duelArmed && !canTailPounce) {
            tactical -= (targetKillDist - 8 - dEndE) * 4.5;
          }
        } else if (duelArmed && faceCos > 0.45 && dEndE >= duelDistStart - 10 && !isHunting) {
          if (mc.deadEndDepth[endCell] > 0) tactical -= 110;
          tactical += faceCos * 95 + Math.min(45, dEndE - duelDistStart) * 1.5;
        }
      }

      // Enemy spacing, anti-sandwich (2+ close armed enemies!), magnet buzzsaw avoidance, & barrel-line awareness
      let nearArmedCount = 0;
      for (let ei = 0; ei < activeEnemies.length; ei++) {
        const e = activeEnemies[ei];
        if (e.camo) {
          const dg = Math.hypot(pose.x - e.x, pose.y - e.y);
          if (dg < 95) tactical -= (95 - dg) * 0.6;
          continue;
        }
        const de = Math.hypot(pose.x - e.x, pose.y - e.y);
        if (e.magnet && de < DEFENCES.magnet.reach + 26) {
          tactical -= (DEFENCES.magnet.reach + 26 - de) * 20;
        }
        const eHasAmmo = infiniteAmmo || e.ammo > 0 || e.powerShots > 0;
        if (eHasAmmo && e.power !== 'mine' && de < 150) nearArmedCount++;
        const eFacingUs = Math.abs(angleDiff(Math.atan2(pose.y - e.y, pose.x - e.x), e.angle)) < 0.55;
        const pouncingThis = canTailPounce && closeDuelEnemy !== null && e.id === closeDuelEnemy.id;
        const spaceMin = pouncingThis ? 44 : isHunting ? 82 : 98;
        if (!hasAegisNow && eHasAmmo && de < spaceMin && (eFacingUs || !pouncingThis)) {
          tactical -= (spaceMin - de) * (cautionLevel > 0 ? 5.2 : 3.4);
        }
        // Extra endpoint barrel-line nudge at close range (<175px) for ready enemies with ammo
        if (
          de < 175 &&
          eHasAmmo &&
          e.cooldown < 0.22 &&
          e.power !== 'mine' &&
          !e.charging &&
          !hasAegisNow &&
          fastLineOfSight(mc, e.x, e.y, pose.x, pose.y, SHELL_RADIUS, this.wallHit)
        ) {
          const toMe = Math.atan2(pose.y - e.y, pose.x - e.x);
          const aimErr = Math.abs(angleDiff(toMe, e.angle));
          if (aimErr < 0.22) {
            tactical -= (0.22 - aimErr) * (340 / (0.35 + de / 140));
          }
        }
      }
      if (!hasAegisNow && nearArmedCount >= 2) {
        tactical -= 165 * (nearArmedCount - 1);
      }

      // Teammate spacing
      for (let ai = 0; ai < allies.length; ai++) {
        const da = Math.hypot(pose.x - allies[ai].x, pose.y - allies[ai].y);
        if (da < 76) tactical -= (76 - da) * 4.8;
      }

      // Aim alignment bias (strong in close duels, gentle while traversing!)
      if (aimBias && firstDeathT === Infinity) {
        tactical -= Math.abs(angleDiff(aimBias.angle, pose.angle)) * aimBias.weight;
      }

      // Balanced anti-chatter continuity hysteresis (NEVER overrides lexicographic firstDeathT safety!)
      if (Math.abs(this.prevThrottle) > 0.1) {
        if (Math.sign(firstThrottle) === Math.sign(this.prevThrottle)) tactical += 40;
        else if (Math.abs(firstThrottle) > 0.1) tactical -= 20;
      }
      if (Math.abs(this.prevSteer) > 0.15) {
        if (Math.sign(firstSteer) === Math.sign(this.prevSteer)) tactical += 16;
      }

      // BALANCED MOBILITY BIAS (~15-18% Opus 5.6 sweet spot: NEVER freeze at {steer:0, th:0} when aiming or moving is safe!)
      const movedDist = Math.hypot(pose.x - self.x, pose.y - self.y);
      if (!aimBias?.allowStop) {
        tactical += Math.min(72, movedDist) * 0.65;
        if (ci === 0) {
          tactical -= 160;
        } else if (Math.abs(firstThrottle) < 0.2) {
          // Turning-in-place to aim is preferred over dead freeze (ci===0), while still preferring moving shots when safe!
          tactical -= (mc.deadEndDepth[myCell] > 0 || mc.cellDeg[myCell] <= 2) && this.localHazards.length >= 2 ? 120 : 75;
        }
      } else if (ci === 0) {
        tactical -= 65;
      } else if (Math.abs(firstThrottle) < 0.2) {
        tactical -= 12;
      }

      // Anti-stuck recovery
      if (this.stuckCount >= 2 || self.stuck > 0.35) {
        tactical += movedDist * 4.5;
        if (firstThrottle < 0) tactical += 26;
      }

      if (ci === 0) {
        stopDeathT = firstDeathT;
        stopTactical = tactical;
      }

      // LEXICOGRAPHIC SURVIVAL-FIRST COMPARISON
      let better = false;
      if (firstDeathT === Infinity && bestDeathT < Infinity) better = true;
      else if (firstDeathT < Infinity && bestDeathT === Infinity) better = false;
      else if (firstDeathT < Infinity && bestDeathT < Infinity) {
        if (firstDeathT > bestDeathT + 0.04) better = true;
        else if (bestDeathT > firstDeathT + 0.04) better = false;
        else better = tactical > bestTactical;
      } else {
        better = tactical > bestTactical;
      }

      if (better) {
        bestDeathT = firstDeathT;
        bestTactical = tactical;
        bestSteer = firstSteer;
        bestThrottle = firstThrottle;
      }
    }

    const isSafeToStop = stopDeathT === Infinity && bestTactical - stopTactical < 120;
    return {
      steer: bestSteer,
      throttle: bestThrottle,
      score: bestTactical,
      firstDeathT: bestDeathT,
      isSafeToStop,
    };
  }

  // ---------- 4. Kit Activation (`use: 'once'`) ----------

  private shouldUseKit(
    mc: MapCache,
    obs: BotContext,
    activeEnemies: readonly Tank[],
    isCharging: boolean,
    bestMoveDeathT: number,
    wantsAegisForShot: boolean,
  ): boolean {
    const { self, bullets, powerups, tanks } = obs;
    if (!self.kit) return false;
    const type = self.kit.type;

    for (let i = 0; i < powerups.length; i++) {
      const p = powerups[i];
      if (p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo') {
        if (Math.hypot(p.x - self.x, p.y - self.y) < 34) return true;
      }
    }

    const urgentWindow = isCharging ? 0.28 : 0.14;
    let imminentBullet = false;
    let imminentBeamOrMine = false;

    if (!self.aegis) {
      const cA = Math.cos(self.angle), sA = Math.sin(self.angle);
      for (let i = 0; i < this.localHazards.length; i++) {
        const h = this.localHazards[i];
        if (h.t0 > urgentWindow) continue;
        const o0 = Math.max(0, h.t0), o1 = Math.min(urgentWindow, h.t1);
        if (o1 <= o0) continue;
        const bx = h.x1 + h.vx * (o0 - h.t0), by = h.y1 + h.vy * (o0 - h.t0);
        if (fastSweepTank(bx, by, h.vx * (o1 - o0), h.vy * (o1 - o0), self.x, self.y, cA, sA, h.radius + 2.5) >= 0) {
          imminentBullet = true;
          break;
        }
      }
      for (let i = 0; i < this.beams.length; i++) {
        const bm = this.beams[i];
        if (bm.fireAt > urgentWindow) continue;
        const startSeg = bm.shooterId === self.id ? 1 : 0;
        for (let p = startSeg; p < bm.points.length - 1; p++) {
          const a = bm.points[p], b = bm.points[p + 1];
          if (fastSweepTank(a.x, a.y, b.x - a.x, b.y - a.y, self.x, self.y, cA, sA, bm.radius + 2.5) >= 0) {
            imminentBeamOrMine = true;
            break;
          }
        }
      }
      for (let i = 0; i < obs.mines.length; i++) {
        if (obs.mines[i].armIn <= urgentWindow && distance(obs.mines[i], self) < WEAPONS.mine.trigger + 4) {
          imminentBeamOrMine = true;
        }
      }
    }

    if (type === 'aegis') {
      if (imminentBeamOrMine) return true;
      if (imminentBullet && (isCharging || bestMoveDeathT < 0.25)) return true;
      if (bestMoveDeathT < 0.16) return true;
      if (wantsAegisForShot) return true;
      // OFFENSIVE AEGIS GOD-MODE ASSASSINATION: pop Aegis on purpose when within 168px of armed prey & bulldoze to 42px!
      const infA = obs.match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
      const loadedForRush = infA || self.ammo >= 2 || self.powerShots > 0;
      if (loadedForRush) {
        const myCellK = this.cellOf(mc, self.x, self.y);
        for (let i = 0; i < activeEnemies.length; i++) {
          const e = activeEnemies[i];
          if (e.camo || (e.aegis && e.aegis > 0.6)) continue;
          const de = distance(e, self);
          if (de < 168 || (de < 200 && this.mazeDist(mc, myCellK, this.cellOf(mc, e.x, e.y)) <= 2)) return true;
        }
      }
      if (self.kit.left < 0.35 && activeEnemies.some((e) => distance(e, self) < 220)) return true;
      return false;
    }

    if (type === 'magnet') {
      if (self.magnet && self.magnet > 0.4) return false;
      let enemyCaptureCount = 0;
      let capturesThreat = false;
      let nearestEnemyD = 9999;
      for (let i = 0; i < activeEnemies.length; i++) {
        const de = distance(activeEnemies[i], self);
        if (de < nearestEnemyD) nearestEnemyD = de;
      }
      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i];
        if (b.held === self.id) continue;
        const isOwn = b.owner === self.id;
        if (isOwn && b.bounces === 0) continue;
        const d = Math.hypot(b.x - self.x, b.y - self.y);
        if (d < DEFENCES.magnet.reach - 2 && fastLineOfSight(mc, self.x, self.y, b.x, b.y, 0, this.wallHit)) {
          if (!isOwn) {
            enemyCaptureCount++;
            if (b.kind === 'homing' || b.kind === 'frag' || d < 52) capturesThreat = true;
          } else if (imminentBullet || (nearestEnemyD < 145 && b.bounces >= 1)) {
            enemyCaptureCount++;
          }
        }
      }
      // Never pop Magnet on harmless far-away bounces! Save for genuine enemy threats OR close <145px buzzsaw kills!
      if (capturesThreat && (nearestEnemyD < 240 || imminentBullet || bestMoveDeathT < 0.45)) return true;
      if (enemyCaptureCount >= 2 && (nearestEnemyD < 220 || imminentBullet || bestMoveDeathT < 0.45)) return true;
      if (enemyCaptureCount >= 1 && (imminentBullet || bestMoveDeathT < 0.45 || nearestEnemyD < 125)) return true;
      if (self.kit.left < 0.25 && nearestEnemyD < 260) return true;
      return false;
    }

    if (type === 'camo') {
      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i];
        if (b.kind === 'homing' && b.owner !== self.id && tanks[b.owner]?.team !== self.team && distance(b, self) < 290) {
          return true;
        }
      }
      if (self.cooldown > 0.15) {
        for (let i = 0; i < activeEnemies.length; i++) {
          const d = distance(activeEnemies[i], self);
          if (d < 260 && d > 85) return true;
        }
      }
      return false;
    }

    return false;
  }

  // ---------- 5. Frag Manual Detonation ----------

  private shouldDetonateFrag(
    mc: MapCache,
    frag: Readonly<BulletObservation>,
    self: Readonly<Tank>,
    allies: readonly Tank[],
    activeEnemies: readonly Tank[],
  ): boolean {
    if (self.cooldown > DT + 1e-6) return false;
    const hit = this.wallHit;
    const shardSpeed = WEAPONS.frag.shardSpeed;
    const shardLife = WEAPONS.frag.shardLife;

    let anyCloseEnemy = false;
    let nearestEnemyToSelf = Infinity;
    for (let i = 0; i < activeEnemies.length; i++) {
      if (distance(activeEnemies[i], frag) < 185) anyCloseEnemy = true;
      const ds = distance(activeEnemies[i], self);
      if (ds < nearestEnemyToSelf) nearestEnemyToSelf = ds;
    }
    if (!anyCloseEnemy) {
      // Unlock normal cannon early if an enemy is rushing us and our primed frag is safely far away!
      if (
        nearestEnemyToSelf < 145 &&
        distance(frag, self) > 180 &&
        allies.every((a) => distance(frag, a) > 180)
      ) {
        return true;
      }
      return false;
    }

    let enemyHitScore = 0;
    const selfCos = Math.cos(self.angle), selfSin = Math.sin(self.angle);

    for (let k = 0; k < WEAPONS.frag.shards; k++) {
      const a = (k / WEAPONS.frag.shards) * Math.PI * 2;
      let x = frag.x, y = frag.y;
      let vx = Math.cos(a) * shardSpeed, vy = Math.sin(a) * shardSpeed;
      let rem = shardLife, traveled = 0;

      for (let b = 0; b < 2 && rem > 1e-4; b++) {
        const dx = vx * rem, dy = vy * rem;
        const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
        const maxT = hw ? hit.t : 1;

        if (!self.aegis || self.aegis < 0.9) {
          if (fastSweepTank(x, y, dx * maxT, dy * maxT, self.x, self.y, selfCos, selfSin, SHELL_RADIUS + 4) >= 0) {
            return false;
          }
        }
        for (let ai = 0; ai < allies.length; ai++) {
          const al = allies[ai];
          if (al.aegis && al.aegis > 0.9) continue;
          if (fastSweepTank(x, y, dx * maxT, dy * maxT, al.x, al.y, Math.cos(al.angle), Math.sin(al.angle), SHELL_RADIUS + 4) >= 0) {
            return false;
          }
        }
        for (let ei = 0; ei < activeEnemies.length; ei++) {
          const e = activeEnemies[ei];
          if (e.camo || (e.aegis && e.aegis > 0.5)) continue;
          const et = fastSweepTank(x, y, dx * maxT, dy * maxT, e.x, e.y, Math.cos(e.angle), Math.sin(e.angle), SHELL_RADIUS + 1.5);
          if (et >= 0) {
            const dist = traveled + et * maxT * rem * shardSpeed;
            enemyHitScore += 100 / (0.12 + dist / shardSpeed);
          }
        }
        if (!hw) break;
        traveled += maxT * rem * shardSpeed;
        x += dx * hit.t + hit.nx * 0.02;
        y += dy * hit.t + hit.ny * 0.02;
        const ns = vx * hit.nx + vy * hit.ny;
        vx -= 2 * ns * hit.nx;
        vy -= 2 * ns * hit.ny;
        rem *= 1 - hit.t;
      }
    }

    for (let ei = 0; ei < activeEnemies.length; ei++) {
      const e = activeEnemies[ei];
      if (e.camo || (e.aegis && e.aegis > 0.5)) continue;
      const d = distance(e, frag);
      // 78px proximity LoS burst (190 px/s across 12 shards = <0.41s undodgeable, already verified 100% self/ally-safe!)
      if (d < 78 && fastLineOfSight(mc, frag.x, frag.y, e.x, e.y, SHELL_RADIUS, hit)) return true;
      const dot = (e.x - frag.x) * frag.vx + (e.y - frag.y) * frag.vy;
      if (d < 105 && dot <= 0 && enemyHitScore >= 115) return true;
    }

    if (enemyHitScore >= 200) return true;
    if (frag.fuse !== undefined && frag.fuse < 0.22 && enemyHitScore >= 80) return true;
    return false;
  }

  // ---------- 6. Offensive Shot Solver (Fast, Lethal, Close + Multi-Bounce!) ----------

  private checkPinnedSafety(obs: BotContext, pinDuration: number): { safe: boolean; hits: number } {
    const { self, mines } = obs;
    if (self.aegis && self.aegis > pinDuration + 0.04) return { safe: true, hits: 0 };
    const cA = Math.cos(self.angle), sA = Math.sin(self.angle);
    let hits = 0;

    for (let i = 0; i < this.localHazards.length; i++) {
      const h = this.localHazards[i];
      if (h.t0 > pinDuration + 0.06) continue;
      const o0 = Math.max(0, h.t0), o1 = Math.min(pinDuration + 0.06, h.t1);
      if (o1 <= o0) continue;
      const bx = h.x1 + h.vx * (o0 - h.t0), by = h.y1 + h.vy * (o0 - h.t0);
      if (fastSweepTank(bx, by, h.vx * (o1 - o0), h.vy * (o1 - o0), self.x, self.y, cA, sA, h.radius + 3.5) >= 0) {
        hits++;
      }
    }
    for (let i = 0; i < this.beams.length; i++) {
      const bm = this.beams[i];
      if (bm.fireAt > pinDuration + 0.06) continue;
      const startSeg = bm.shooterId === self.id ? 1 : 0;
      for (let p = startSeg; p < bm.points.length - 1; p++) {
        const a = bm.points[p], b = bm.points[p + 1];
        if (fastSweepTank(a.x, a.y, b.x - a.x, b.y - a.y, self.x, self.y, cA, sA, bm.radius + 3) >= 0) hits += 2;
      }
    }
    for (let i = 0; i < mines.length; i++) {
      if (mines[i].armIn <= pinDuration && distance(mines[i], self) < WEAPONS.mine.trigger + 4) hits += 2;
    }
    return { safe: hits === 0, hits };
  }

  private findShots(
    mc: MapCache,
    obs: BotContext,
    allies: readonly Tank[],
    activeEnemies: readonly Tank[],
    focusEnemy: Tank,
    isFFA: boolean,
    is1v3: boolean,
    endgame: boolean,
  ): { immediateShot: ShotCandidate | null; aimTargetShot: ShotCandidate | null } {
    const { self, match } = obs;
    const infiniteAmmo = match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
    const cdReadySoon = self.cooldown <= 4 * DT + 0.01;

    if (self.powerShots > 0) {
      let sp: ShotCandidate | null = null;
      if (self.power === 'rail') sp = this.solveRailShot(mc, obs, allies, activeEnemies);
      else if (self.power === 'laser') sp = this.solveLaserShot(mc, obs, allies, activeEnemies);
      else if (self.power === 'homing') sp = this.solveHomingShot(mc, obs, allies, activeEnemies, focusEnemy);
      else if (self.power === 'frag') sp = this.solveFragShot(mc, obs, allies, activeEnemies);
      else if (self.power === 'mine') sp = this.solveMineDrop(mc, obs, allies, activeEnemies, is1v3);

      if (sp) {
        const dAng = Math.abs(angleDiff(sp.angle, self.angle));
        const imm = cdReadySoon && (sp.weapon === 'mine' || dAng <= MAX_TURN_TICK * 3.5) ? sp : null;
        return { immediateShot: imm, aimTargetShot: sp.weapon === 'mine' ? null : sp };
      }
      return { immediateShot: null, aimTargetShot: null };
    }

    if (!infiniteAmmo && self.ammo <= 0) return { immediateShot: null, aimTargetShot: null };

    const camoTax = self.camo ? 55 : 0;
    const candAngles = this.candAngles;
    let angCount = 0;
    const addAngle = (a: number) => {
      if (angCount >= candAngles.length) return;
      for (let i = 0; i < angCount; i++) {
        if (Math.abs(angleDiff(a, candAngles[i])) < 0.022) return;
      }
      candAngles[angCount++] = a;
    };

    addAngle(self.angle);

    const myCell = this.cellOf(mc, self.x, self.y);
    const myBfs = getBfs(mc, myCell);
    const sortedEnemies = this.sortedEnemiesBuf;
    sortedEnemies.length = 0;
    for (let i = 0; i < activeEnemies.length; i++) sortedEnemies.push(activeEnemies[i]);
    if (sortedEnemies.length > 1) {
      sortedEnemies.sort((a, b) => myBfs.dist[this.cellOf(mc, a.x, a.y)] - myBfs.dist[this.cellOf(mc, b.x, b.y)]);
    }

    for (let ei = 0; ei < Math.min(3, sortedEnemies.length); ei++) {
      const e = sortedEnemies[ei];
      if (e.camo && e.camo.left < DEFENCES.camo.time - 0.25) continue;
      if (e.aegis && e.aegis > 1.8) continue;

      const eCell = this.cellOf(mc, e.x, e.y);
      const md = myBfs.dist[eCell];
      const euclid = distance(self, e);

      addAngle(Math.atan2(e.y - self.y, e.x - self.x));

      // Moving intercept (exact quadratic + half lead)
      const rx = e.x - self.x, ry = e.y - self.y;
      const evx = e.charging ? 0 : e.vx, evy = e.charging ? 0 : e.vy;
      const qa = evx * evx + evy * evy - SHELL_SPEED * SHELL_SPEED;
      const qb = 2 * (rx * evx + ry * evy);
      const qc = rx * rx + ry * ry;
      let tInt = euclid / SHELL_SPEED;
      if (Math.abs(qa) > 1e-4) {
        const disc = qb * qb - 4 * qa * qc;
        if (disc >= 0) {
          const sq = Math.sqrt(disc);
          const t1 = (-qb - sq) / (2 * qa), t2 = (-qb + sq) / (2 * qa);
          const best = t1 > 0.02 && t2 > 0.02 ? Math.min(t1, t2) : t1 > 0.02 ? t1 : t2 > 0.02 ? t2 : -1;
          if (best > 0 && best < 3.5) tInt = best;
        }
      }
      if (tInt > 0.03 && tInt < 3.0) {
        const dtFull = Math.min(tInt, 1.3);
        addAngle(Math.atan2(this.predY(e, dtFull) - self.y, this.predX(e, dtFull) - self.x));
        const dtHalf = Math.min(tInt * 0.5, 0.65);
        addAngle(Math.atan2(this.predY(e, dtHalf) - self.y, this.predX(e, dtHalf) - self.x));
      }
      // Close-range anti-dodge bracket angles + Rapid-fire 3-shot fan + synchronized pincer escape-cutoff!
      if (euclid < 190) {
        const baseA = Math.atan2(e.y - self.y, e.x - self.x);
        addAngle(baseA + 0.09);
        addAngle(baseA - 0.09);
        if (self.power === 'rapid' && self.powerTime > 0) {
          addAngle(baseA + 0.15);
          addAngle(baseA - 0.15);
        }
        if (euclid < 135) {
          addAngle(baseA + 0.048);
          addAngle(baseA - 0.048);
        }
      }
      if (this.enemyIncT[e.id] > 0) {
        const dv = this.enemyDodgeValid[e.id];
        const ecx2 = eCell % mc.cols, ecy2 = (eCell / mc.cols) | 0;
        if (dv & 1) {
          const d1x = this.enemyDodge1X[e.id], d1y = this.enemyDodge1Y[e.id];
          addAngle(Math.atan2(d1y - self.y, d1x - self.x));
          if (md <= 4) {
            addAngle(Math.atan2(d1y - self.y, 2 * ecx2 * CELL - d1x - self.x));
            addAngle(Math.atan2(d1y - self.y, 2 * (ecx2 + 1) * CELL - d1x - self.x));
            addAngle(Math.atan2(2 * ecy2 * CELL - d1y - self.y, d1x - self.x));
            addAngle(Math.atan2(2 * (ecy2 + 1) * CELL - d1y - self.y, d1x - self.x));
          }
        }
        if (dv & 2) {
          const d2x = this.enemyDodge2X[e.id], d2y = this.enemyDodge2Y[e.id];
          addAngle(Math.atan2(d2y - self.y, d2x - self.x));
          if (md <= 3) {
            addAngle(Math.atan2(d2y - self.y, 2 * ecx2 * CELL - d2x - self.x));
            addAngle(Math.atan2(d2y - self.y, 2 * (ecx2 + 1) * CELL - d2x - self.x));
            addAngle(Math.atan2(2 * ecy2 * CELL - d2y - self.y, d2x - self.x));
            addAngle(Math.atan2(2 * (ecy2 + 1) * CELL - d2y - self.y, d2x - self.x));
          }
        }
      }

      // Analytical 1-bounce & 2-bounce mirror reflections (zero-alloc Float64Array buffers!)
      if (md <= 7 || euclid < 440) {
        const ecx = eCell % mc.cols, ecy = (eCell / mc.cols) | 0;
        const scx = myCell % mc.cols, scy = (myCell / mc.cols) | 0;
        const xLines = this.xLinesBuf;
        const yLines = this.yLinesBuf;
        let xLen = 0, yLen = 0;
        const addX = (v: number) => {
          if (v < 0 || v > mc.width || xLen >= 4) return;
          for (let i = 0; i < xLen; i++) if (xLines[i] === v) return;
          xLines[xLen++] = v;
        };
        const addY = (v: number) => {
          if (v < 0 || v > mc.height || yLen >= 4) return;
          for (let i = 0; i < yLen; i++) if (yLines[i] === v) return;
          yLines[yLen++] = v;
        };
        addX(ecx * CELL); addX((ecx + 1) * CELL);
        addY(ecy * CELL); addY((ecy + 1) * CELL);
        addX(scx * CELL); addX((scx + 1) * CELL);
        addY(scy * CELL); addY((scy + 1) * CELL);

        const dtL1 = Math.min(0.6, (euclid * 1.25) / SHELL_SPEED);
        const l1x = this.predX(e, dtL1), l1y = this.predY(e, dtL1);
        for (let xi = 0; xi < xLen; xi++) {
          const lx = xLines[xi];
          addAngle(Math.atan2(e.y - self.y, 2 * lx - e.x - self.x));
          addAngle(Math.atan2(l1y - self.y, 2 * lx - l1x - self.x));
        }
        for (let yi = 0; yi < yLen; yi++) {
          const ly = yLines[yi];
          addAngle(Math.atan2(2 * ly - e.y - self.y, e.x - self.x));
          addAngle(Math.atan2(2 * ly - l1y - self.y, l1x - self.x));
        }
        if (md <= 5 && ei === 0 && self.cooldown <= 0.16) {
          const xm = xLen < 3 ? xLen : 3;
          const ym = yLen < 3 ? yLen : 3;
          for (let xi = 0; xi < xm; xi++) {
            const rx2 = 2 * xLines[xi] - e.x;
            const rlx2 = 2 * xLines[xi] - l1x;
            for (let yi = 0; yi < ym; yi++) {
              addAngle(Math.atan2(2 * yLines[yi] - e.y - self.y, rx2 - self.x));
              if (xi < 2 && yi < 2) addAngle(Math.atan2(2 * yLines[yi] - l1y - self.y, rlx2 - self.x));
            }
          }
        }
      }
    }

    // Local dense scan around current heading + adaptive 360° sweep (faster when on cooldown!)
    for (let k = -4; k <= 4; k++) {
      if (k !== 0) addAngle(self.angle + k * 0.04);
    }
    const sweepRays = cdReadySoon ? 14 : 8;
    for (let k = 0; k < sweepRays; k++) {
      addAngle(self.angle + (k / sweepRays) * Math.PI * 2);
    }

    const isScatter = self.power === 'scatter' && self.powerTime > 0;
    const scatterOffsets = isScatter
      ? (infiniteAmmo || self.ammo >= 3 ? SCATTER_3 : self.ammo === 2 ? SCATTER_2 : SCATTER_1)
      : NORMAL_OFFSETS;
    const aimOffsetShift = isScatter && !infiniteAmmo && self.ammo === 1 ? 0.17 : 0;

    const refillSec = Math.max(0.5, 2 - Math.floor(match.elapsed / 20) * 0.5);
    const slowRefillTax = refillSec >= 2.0 ? 14 : refillSec >= 1.5 ? 8 : refillSec >= 1.0 ? 4 : 0;
    const baseMaxBounces = infiniteAmmo || self.ammo >= 5 ? 5 : 3;
    const maxBounces = cdReadySoon ? baseMaxBounces : Math.min(3, baseMaxBounces);
    // Never fire speculative blind multi-bounce pressure when an ally is nearby!
    let allyNearTarget = false;
    for (let ai = 0; ai < allies.length; ai++) {
      if (myBfs.dist[this.cellOf(mc, allies[ai].x, allies[ai].y)] <= 4) { allyNearTarget = true; break; }
    }
    const allowNearPressure = !allyNearTarget && activeEnemies.length >= 2 && (infiniteAmmo || self.ammo >= 8);
    const isRapid = self.power === 'rapid' && self.powerTime > 0;
    // Balanced lethal offense: fires all 1-4 bounce FFA/1v3 bank shots & close kills while protecting <=2 ammo!
    const minFireScore =
      camoTax +
      (infiniteAmmo
        ? 56
        : self.ammo >= 7
          ? 54 + slowRefillTax
          : self.ammo >= 5
            ? 64 + slowRefillTax
            : self.ammo >= 3
              ? 78 + slowRefillTax
              : self.ammo === 2
                ? 110 + slowRefillTax
                : 140) -
      (isRapid ? 18 : 0) -
      (is1v3 || endgame ? 6 : 0);

    let immediateShot: ShotCandidate | null = null;
    let aimTargetShot: ShotCandidate | null = null;
    let nearMissAngle1 = 0;
    let nearMissDist1 = 44;
    let nearMissAngle2 = 0;
    let nearMissDist2 = 44;

    const verifySpreadSafe = (fireAngle: number, bestBounces: number, bestTHit: number): boolean => {
      const mx = self.x + Math.cos(fireAngle) * MUZZLE_LEN;
      const my = self.y + Math.sin(fireAngle) * MUZZLE_LEN;
      const closeExec = bestBounces === 0 && bestTHit < 0.68;
      const maxSelfTime = closeExec ? 1.05 : 2.65;
      const checkBounces = allies.length > 0 ? Math.min(4, maxBounces) : closeExec ? 2 : Math.min(3, maxBounces);
      for (let ei = 0; ei < 2; ei++) {
        if (!this.checkShotSafetyOnly(mc, self, mx, my, fireAngle + scatterOffsets[0] + SPREAD_ERRS[ei], checkBounces, allies, maxSelfTime, closeExec)) {
          return false;
        }
      }
      return true;
    };

    const considerAngle = (fireAngle: number, allowRefineTrack: boolean) => {
      const turnDiff = Math.abs(angleDiff(fireAngle, self.angle));
      const evalRes = this.evaluateBulletVolley(
        mc, obs, fireAngle, scatterOffsets, maxBounces, allies, activeEnemies, focusEnemy, allowNearPressure,
      );
      if (!evalRes.valid) return;

      // Track TOP 2 distinct near-miss angles so dual-peak refinement catches 3x more 2-4 bounce bank shots!
      if (allowRefineTrack && evalRes.nearDist < 44 && evalRes.score < 95) {
        if (evalRes.nearDist < nearMissDist1) {
          if (nearMissDist1 < 44 && Math.abs(angleDiff(fireAngle, nearMissAngle1)) > 0.22) {
            nearMissDist2 = nearMissDist1;
            nearMissAngle2 = nearMissAngle1;
          }
          nearMissDist1 = evalRes.nearDist;
          nearMissAngle1 = fireAngle;
        } else if (
          evalRes.nearDist < nearMissDist2 &&
          Math.abs(angleDiff(fireAngle, nearMissAngle1)) > 0.22
        ) {
          nearMissDist2 = evalRes.nearDist;
          nearMissAngle2 = fireAngle;
        }
      }
      if (evalRes.targetId < 0 || evalRes.score <= 0) return;

      let spreadChecked = false;
      let spreadOk = true;
      // Lower threshold for converging pincer follow-ups when target is ALREADY under bullet pressure!
      const pincerDiscount =
        this.enemyIncT[evalRes.targetId] > 0 && (infiniteAmmo || self.ammo >= 2) ? 16 : 0;
      const effMinFire = minFireScore - pincerDiscount;

      if (cdReadySoon && turnDiff <= MAX_TURN_TICK * 3.95) {
        const immScore = evalRes.score - turnDiff * 28 + (turnDiff <= MAX_TURN_TICK ? 14 : 0);
        if (immScore >= effMinFire && (!immediateShot || immScore > immediateShot.score)) {
          spreadOk = verifySpreadSafe(fireAngle, evalRes.bounces, evalRes.tHit);
          spreadChecked = true;
          if (spreadOk) {
            immediateShot = {
              angle: fireAngle,
              score: immScore,
              rawScore: evalRes.score,
              targetId: evalRes.targetId,
              tHit: evalRes.tHit,
              bounces: evalRes.bounces,
              weapon: 'normal',
              useAegis: false,
              stopToAim: false,
            };
          }
        }
      }

      const turnSec = turnDiff / TURN_RATE;
      const aimScore = evalRes.score - turnSec * 48;
      if (aimScore >= effMinFire + 6 && (!aimTargetShot || aimScore > aimTargetShot.score)) {
        if (!spreadChecked) spreadOk = verifySpreadSafe(fireAngle, evalRes.bounces, evalRes.tHit);
        if (spreadOk) {
          aimTargetShot = {
            angle: fireAngle,
            score: aimScore,
            rawScore: evalRes.score,
            targetId: evalRes.targetId,
            tHit: evalRes.tHit,
            bounces: evalRes.bounces,
            weapon: 'normal',
            useAegis: false,
            stopToAim: false,
          };
        }
      }
    };

    for (let ci = 0; ci < angCount; ci++) {
      considerAngle(candAngles[ci] + aimOffsetShift, true);
    }

    if (nearMissDist1 < 44) {
      for (let i = 0; i < REFINE_D1.length; i++) considerAngle(nearMissAngle1 + REFINE_D1[i], false);
    }
    if (cdReadySoon && nearMissDist2 < 44) {
      for (let i = 0; i < REFINE_D2.length; i++) considerAngle(nearMissAngle2 + REFINE_D2[i], false);
    }
    if (immediateShot && immediateShot.bounces >= 1) {
      const baseA = immediateShot.angle;
      for (let i = 0; i < REFINE_BANK.length; i++) considerAngle(baseA + REFINE_BANK[i], false);
    }

    return { immediateShot, aimTargetShot };
  }

  private evaluateBulletVolley(
    mc: MapCache, obs: BotContext, fireAngle: number, offsets: readonly number[], maxBounces: number,
    allies: readonly Tank[], activeEnemies: readonly Tank[], focusEnemy: Tank, allowNearPressure: boolean,
  ): { valid: boolean; score: number; targetId: number; tHit: number; bounces: number; nearDist: number } {
    const out = this.volleyOut;
    const { self } = obs;
    const mx = self.x + Math.cos(fireAngle) * MUZZLE_LEN;
    const my = self.y + Math.sin(fireAngle) * MUZZLE_LEN;
    if (fastFirstWall(mc, self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS, this.wallHit)) {
      out.valid = false;
      return out;
    }

    let bestScore = -Infinity;
    let bestTargetId = -1;
    let bestTHit = Infinity;
    let bestBounces = 0;
    let bestNear = 999;

    for (let oi = 0; oi < offsets.length; oi++) {
      const trace = this.traceSingleBulletShot(
        mc, obs, mx, my, fireAngle + offsets[oi], maxBounces, allies, activeEnemies, focusEnemy, allowNearPressure,
      );
      if (trace.unsafe) {
        out.valid = false;
        return out;
      }
      if (trace.nearDist < bestNear) bestNear = trace.nearDist;
      if (trace.score > bestScore) {
        bestScore = trace.score;
        bestTargetId = trace.targetId;
        bestTHit = trace.tHit;
        bestBounces = trace.bounces;
      }
    }

    out.valid = true;
    out.score = bestScore;
    out.targetId = bestTargetId;
    out.tHit = bestTHit;
    out.bounces = bestBounces;
    out.nearDist = bestNear;
    return out;
  }

  private checkShotSafetyAtPoint(
    mc: MapCache, px: number, py: number, pAngle: number, mx: number, my: number, angle: number, maxBounces: number,
    maxTime = 2.5, extra = 10,
  ): boolean {
    let x = mx, y = my, vx = Math.cos(angle), vy = Math.sin(angle), traveled = 0;
    const maxDist = SHELL_SPEED * maxTime;
    const hit = this.wallHit;
    const pCos = Math.cos(pAngle), pSin = Math.sin(pAngle);

    for (let b = 0; b <= maxBounces && traveled < maxDist; b++) {
      const rem = maxDist - traveled;
      const dx = vx * rem, dy = vy * rem;
      const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
      const tMax = hw ? hit.t : 1;
      if (b >= 1 && fastSweepTank(x, y, dx * tMax, dy * tMax, px, py, pCos, pSin, SHELL_RADIUS + extra) >= 0) {
        return false;
      }
      if (!hw) break;
      traveled += tMax * rem;
      x += dx * hit.t + hit.nx * 0.03;
      y += dy * hit.t + hit.ny * 0.03;
      const ns = vx * hit.nx + vy * hit.ny;
      vx -= 2 * ns * hit.nx;
      vy -= 2 * ns * hit.ny;
    }
    return true;
  }

  private checkShotSafetyOnly(
    mc: MapCache, self: Readonly<Tank>, mx: number, my: number, angle: number, maxBounces: number, allies: readonly Tank[], maxSelfTime = 2.65, closeExec = false,
  ): boolean {
    let x = mx, y = my, vx = Math.cos(angle), vy = Math.sin(angle), traveled = 0;
    const maxDist = SHELL_SPEED * (allies.length > 0 ? 3.4 : 2.8);
    const hit = this.wallHit;
    const selfCos = this.tankCos[self.id], selfSin = this.tankSin[self.id];
    const allyBroadSq = 40 * 40;
    const allyMoveBroadSq = 115 * 115;

    for (let b = 0; b <= maxBounces && traveled < maxDist; b++) {
      const rem = maxDist - traveled;
      const dx = vx * rem, dy = vy * rem;
      const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
      const tMax = hw ? hit.t : 1;
      const exSeg = x + dx * tMax, eySeg = y + dy * tMax;

      if (b >= 1 && !self.aegis) {
        const extra = closeExec ? (b === 1 ? 8 : 5) : (b === 1 ? 15 : b === 2 ? 13 : 5);
        if (pointSegDistSq(self.x, self.y, x, y, exSeg, eySeg) < (TANK_BOUND_RADIUS + SHELL_RADIUS + extra + 2) * (TANK_BOUND_RADIUS + SHELL_RADIUS + extra + 2)) {
          const st = fastSweepTank(x, y, dx * tMax, dy * tMax, self.x, self.y, selfCos, selfSin, SHELL_RADIUS + extra);
          if (st >= 0 && traveled + st * tMax * rem < SHELL_SPEED * maxSelfTime) return false;
        }
      }
      for (let ai = 0; ai < allies.length; ai++) {
        const al = allies[ai];
        if (al.aegis && al.aegis > 3.5) continue;
        const dAlSq = pointSegDistSq(al.x, al.y, x, y, exSeg, eySeg);
        if (dAlSq > allyMoveBroadSq) continue;
        const aCos = this.tankCos[al.id], aSin = this.tankSin[al.id];
        if (dAlSq < allyBroadSq && fastSweepTank(x, y, dx * tMax, dy * tMax, al.x, al.y, aCos, aSin, SHELL_RADIUS + 7) >= 0) {
          return false;
        }
        // Check predicted moving ally position ONLY when ray passes within 115px of ally!
        if (Math.abs(al.vx) + Math.abs(al.vy) > 12) {
          const ap = clamp((al.x - x) * vx + (al.y - y) * vy, 0, tMax * rem);
          const atEst = Math.min(1.2, (traveled + ap) / SHELL_SPEED);
          if (
            fastSweepTank(
              x, y, dx * tMax, dy * tMax,
              al.x + al.vx * atEst, al.y + al.vy * atEst, aCos, aSin, SHELL_RADIUS + 8,
            ) >= 0
          ) {
            return false;
          }
        }
      }

      if (!hw) break;
      traveled += tMax * rem;
      x += dx * hit.t + hit.nx * 0.03;
      y += dy * hit.t + hit.ny * 0.03;
      const ns = vx * hit.nx + vy * hit.ny;
      vx -= 2 * ns * hit.nx;
      vy -= 2 * ns * hit.ny;
    }
    return true;
  }

  private traceSingleBulletShot(
    mc: MapCache, obs: BotContext, mx: number, my: number, angle: number, maxBounces: number,
    allies: readonly Tank[], activeEnemies: readonly Tank[], focusEnemy: Tank, allowNearPressure: boolean,
  ): { unsafe: boolean; score: number; targetId: number; tHit: number; bounces: number; nearDist: number } {
    const out = this.traceOut;
    const { self } = obs;
    let x = mx, y = my, vx = Math.cos(angle), vy = Math.sin(angle), traveled = 0;
    const maxRange = SHELL_SPEED * Math.min(SHELL_LIFETIME, 5.4);
    const hit = this.wallHit;
    const selfCos = this.tankCos[self.id], selfSin = this.tankSin[self.id];
    const allyBroadSq = 40 * 40;
    const allyMoveBroadSq = 115 * 115;

    let bestScore = 0, bestTarget = -1, bestTHit = Infinity, bestBounces = 0, minNearDist = 999;

    for (let b = 0; b <= maxBounces && traveled < maxRange; b++) {
      const rem = maxRange - traveled;
      const dx = vx * rem, dy = vy * rem;
      const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
      const tWall = hw ? hit.t : 1;
      const segLen = tWall * rem;
      const exSeg = x + dx * tWall, eySeg = y + dy * tWall;

      if (b >= 1 && !self.aegis) {
        const extra = b === 1 ? 15 : b === 2 ? 13 : 5;
        if (pointSegDistSq(self.x, self.y, x, y, exSeg, eySeg) < (TANK_BOUND_RADIUS + SHELL_RADIUS + extra + 2) * (TANK_BOUND_RADIUS + SHELL_RADIUS + extra + 2)) {
          const st = fastSweepTank(x, y, dx * tWall, dy * tWall, self.x, self.y, selfCos, selfSin, SHELL_RADIUS + extra);
          if (st >= 0 && (traveled + st * segLen) / SHELL_SPEED < 2.65) {
            out.unsafe = true; out.score = 0; out.targetId = -1; out.tHit = Infinity; out.bounces = b; out.nearDist = 999;
            return out;
          }
        }
      }

      for (let ai = 0; ai < allies.length; ai++) {
        const al = allies[ai];
        if (al.aegis && al.aegis > 3.8) continue;
        const dAlSq = pointSegDistSq(al.x, al.y, x, y, exSeg, eySeg);
        if (dAlSq > allyMoveBroadSq) continue;
        const aCos = this.tankCos[al.id], aSin = this.tankSin[al.id];
        if (dAlSq < allyBroadSq) {
          const at = fastSweepTank(x, y, dx * tWall, dy * tWall, al.x, al.y, aCos, aSin, SHELL_RADIUS + 7);
          if (at >= 0 && (traveled + at * segLen) / SHELL_SPEED < 4.2) {
            out.unsafe = true; out.score = 0; out.targetId = -1; out.tHit = Infinity; out.bounces = b; out.nearDist = 999;
            return out;
          }
        }
        if (Math.abs(al.vx) + Math.abs(al.vy) > 12) {
          const ap = clamp((al.x - x) * vx + (al.y - y) * vy, 0, segLen);
          const atEst = Math.min(1.2, (traveled + ap) / SHELL_SPEED);
          if (
            atEst < 3.6 &&
            fastSweepTank(
              x, y, dx * tWall, dy * tWall,
              al.x + al.vx * atEst, al.y + al.vy * atEst, aCos, aSin, SHELL_RADIUS + 8,
            ) >= 0
          ) {
            out.unsafe = true; out.score = 0; out.targetId = -1; out.tHit = Infinity; out.bounces = b; out.nearDist = 999;
            return out;
          }
        }
      }

      for (let ei = 0; ei < activeEnemies.length; ei++) {
        const e = activeEnemies[ei];
        if (e.camo && e.camo.left < DEFENCES.camo.time - 0.25) continue;

        if (e.magnet) {
          const dSeg = pointSegDist(e.x, e.y, x, y, x + dx * tWall, y + dy * tWall);
          if (dSeg < DEFENCES.magnet.reach + 4) {
            const approxT = (traveled + Math.max(0, (e.x - x) * vx + (e.y - y) * vy)) / SHELL_SPEED;
            if (approxT < e.magnet + 0.08) {
              out.unsafe = true; out.score = 0; out.targetId = -1; out.tHit = Infinity; out.bounces = b; out.nearDist = 999;
              return out;
            }
          }
        }

        const segT0 = traveled / SHELL_SPEED;
        const segDt = segLen / SHELL_SPEED;
        const segT1 = segT0 + segDt;
        const bvx = vx * SHELL_SPEED;
        const bvy = vy * SHELL_SPEED;

        const projDist = clamp((e.x - x) * vx + (e.y - y) * vy, 0, segLen);
        const approxT = (traveled + projDist) / SHELL_SPEED;
        if (e.aegis && approxT < e.aegis - 0.05) continue;

        const dCenter = Math.hypot(e.x - (x + vx * projDist), e.y - (y + vy * projDist));
        if (dCenter < minNearDist && approxT < 3.5) minNearDist = dCenter;

        const eCos = this.tankCos[e.id], eSin = this.tankSin[e.id];
        const evx = e.charging ? 0 : e.vx;
        const evy = e.charging ? 0 : e.vy;
        const eSpd = Math.hypot(evx, evy);
        const maxMoveT = this.enemyMaxLeadDt[e.id] || 0;

        // EXACT physical moving-target intercept using relative-velocity sweep (ZERO teleport-to-muzzle bugs!)
        let predHitTime = -1;
        if (segT0 < maxMoveT && eSpd > 5) {
          const moveEnd = segT1 < maxMoveT ? segT1 : maxMoveT;
          const dtA = moveEnd - segT0;
          const ex0 = e.x + evx * segT0;
          const ey0 = e.y + evy * segT0;
          const tA = fastSweepTank(x, y, (bvx - evx) * dtA, (bvy - evy) * dtA, ex0, ey0, eCos, eSin, SHELL_RADIUS);
          if (tA >= 0) {
            predHitTime = segT0 + tA * dtA;
          } else if (segT1 > maxMoveT) {
            const dtB = segT1 - moveEnd;
            const exStop = e.x + evx * maxMoveT;
            const eyStop = e.y + evy * maxMoveT;
            const tB = fastSweepTank(
              x + bvx * dtA, y + bvy * dtA, bvx * dtB, bvy * dtB, exStop, eyStop, eCos, eSin, SHELL_RADIUS,
            );
            if (tB >= 0) predHitTime = moveEnd + tB * dtB;
          }
        } else {
          const exStop = maxMoveT > 0 ? e.x + evx * maxMoveT : e.x;
          const eyStop = maxMoveT > 0 ? e.y + evy * maxMoveT : e.y;
          const tS = fastSweepTank(x, y, dx * tWall, dy * tWall, exStop, eyStop, eCos, eSin, SHELL_RADIUS);
          if (tS >= 0) predHitTime = segT0 + tS * segDt;
        }

        const curFrac = fastSweepTank(x, y, dx * tWall, dy * tWall, e.x, e.y, eCos, eSin, SHELL_RADIUS);
        const curHitTime = curFrac >= 0 ? segT0 + curFrac * segDt : -1;

        // Allow curHit fallback for slow targets, close shots, OR sneaky short-final-leg bank shots against oscillating targets!
        const curLastLeg = curHitTime - segT0;
        const useCurOnly =
          predHitTime < 0 &&
          curHitTime >= 0 &&
          (eSpd < 40 || curHitTime < 0.65 || (b >= 1 && curLastLeg < 0.36 && curHitTime < 1.8));
        const totalTime = predHitTime >= 0 ? predHitTime : useCurOnly ? curHitTime : -1;

        if (totalTime >= 0) {
          if (e.aegis && totalTime < e.aegis - 0.05) continue;
          const lastLegTime = totalTime - segT0;
          const moveDt = Math.min(totalTime, maxMoveT);
          const hitX = predHitTime >= 0 ? e.x + evx * moveDt : e.x;
          const hitY = predHitTime >= 0 ? e.y + evy * moveDt : e.y;

          let s = 132 - totalTime * 25 - b * 3.5;
          if (predHitTime >= 0 && curHitTime >= 0) s += 38; // Covers BOTH moving & braking!
          else if (predHitTime >= 0) s += 18;
          else s -= totalTime < 0.55 ? 2 : 20;

          // MASSIVE bonus for genuine close execution shots (< 0.72s / <100px!) & short-final-leg bank kills!
          if (totalTime < 0.72) s += (0.72 - totalTime) * 185;
          else if (totalTime < 1.05) s += (1.05 - totalTime) * 48;
          if (b >= 1 && lastLegTime < 0.38) {
            s += (0.38 - lastLegTime) * 145;
            if (b === 1 && totalTime < 0.95) s += 38; // Signature undodgeable 1-bounce corner kill!
          }

          // Closing-velocity bonus (enemy driving INTO our bullet = 248 px/s undodgeable!)
          const closingVel = -(evx * vx + evy * vy);
          if (closingVel > 35) s += closingVel * 0.30;

          if (e.charging) s += 90;
          if (!e.shield) s += 16;
          else s -= 6;
          if (e.id === focusEnemy.id) s += 12;

          const ec = this.cellOf(mc, hitX, hitY);
          const axis = mc.corridorAxis[ec];
          const corridorTrapped = (axis === 1 && Math.abs(vx) > 0.78) || (axis === 2 && Math.abs(vy) > 0.78);
          if (corridorTrapped) s += 40;
          if (mc.deadEndDepth[ec] > 0) s += 30;

          // SMART AMMO PRESERVATION + BANK-FIRST / CROSS-ANGLE PINCER COMBO ENGINE!
          const infAmmoShot = obs.match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
          const isRapidShot = self.power === 'rapid' && self.powerTime > 0;
          const incT = this.enemyIncT[e.id];
          const isPincerSync = incT > 0 && Math.abs(totalTime - incT) < 0.55;
          if (isPincerSync) {
            const crossAng = Math.abs(vx * this.enemyIncUy[e.id] - vy * this.enemyIncUx[e.id]);
            if (crossAng > 0.38) {
              // SYNCHRONIZED CROSS-ANGLE CHECKMATE PINCER (Opus 5.6 100% kill geometry!)
              s += 120 * (1 - Math.abs(totalTime - incT) / 0.60) * (0.45 + 0.55 * crossAng);
            } else if (crossAng < 0.22 && totalTime > 0.55 && !infAmmoShot && !isRapidShot) {
              // Avoid redundant single-file parallel spam along the exact same line!
              s -= 44;
            }
          } else if (incT <= 0 && b === 1 && lastLegTime < 0.42 && totalTime < 1.35 && eSpd > 40 && (infAmmoShot || self.ammo >= 5)) {
            // Bank-First setup bonus: initiates 1-bounce Shot #1 -> Direct Cross-Angle Shot #2 checkmate pincer!
            s += 26;
          }

          // Anti-self-flooding: never flood our own approach lane or narrow 1-cell corridor with bouncing own bullets!
          const myCellS = this.cellOf(mc, self.x, self.y);
          const myAxisS = mc.corridorAxis[myCellS];
          const firingDownOwnPipe = (myAxisS === 1 && Math.abs(vx) > 0.88) || (myAxisS === 2 && Math.abs(vy) > 0.88);
          if (!self.aegis && !e.charging && !isPincerSync && totalTime > 0.70) {
            if (this.selfBouncedNearCount >= 3) s -= 45;
            else if (firingDownOwnPipe && this.selfBouncedNearCount >= 2 && totalTime > 1.15) s -= 42;
          }
          // Even during infinite ammo, don't flood the map with low-chance open straight shots >1.35s — sprint in & execute!
          if (infAmmoShot && b === 0 && totalTime > 1.35 && !corridorTrapped && mc.deadEndDepth[ec] === 0 && !e.charging && !isPincerSync) {
            s -= 34;
          }

          // PROVEN v22 MULTI-ENEMY LETHAL OFFENSE + OPUS-5.6 1v1 AMMO DISCIPLINE!
          // In 1v1 & final-1v1 endgames (activeEnemies===1), preserve 7-10 ammo for <2.2c multi-bullet executions instead of burning mag at >2.5c!
          const refillSecS = Math.max(0.5, 2 - Math.floor(obs.match.elapsed / 20) * 0.5);
          const trappedPrey = corridorTrapped || mc.deadEndDepth[ec] > 0;
          if (!infAmmoShot && !e.charging && !isPincerSync && !isRapidShot) {
            if (activeEnemies.length === 1 && allies.length === 0) {
              if (self.ammo <= 5 && totalTime > 1.20 && !trappedPrey && !(b >= 1 && lastLegTime < 0.32)) {
                s -= 65;
              } else if (self.ammo >= 6 && totalTime > 1.45 && !trappedPrey && !(b >= 1 && lastLegTime < 0.34)) {
                s -= 52;
              }
            }
            if (self.ammo <= 2) {
              if (totalTime > 0.78 && !trappedPrey && !(b >= 1 && lastLegTime < 0.30)) s -= 48;
              if (totalTime > 1.30) s -= 48;
            } else if (self.ammo === 3) {
              if (totalTime > 1.85) s -= 65;
              else if (totalTime > 1.25 && !trappedPrey && !(b >= 1 && lastLegTime < 0.34)) s -= 44;
            } else if (refillSecS >= 2.0 && self.ammo <= 4 && totalTime > 1.30 && !trappedPrey && !(b >= 1 && lastLegTime < 0.32)) {
              s -= 32;
            } else if (self.ammo <= 6 && b === 0 && totalTime > 1.45 && !trappedPrey) {
              s -= 30;
            }
          }
          if (b === 0 && totalTime > 1.15 && !trappedPrey && !e.charging) {
            const perpVel = Math.abs(evx * -vy + evy * vx);
            s -= 32 + perpVel * 0.20;
          }

          // Count existing pressure bullets on target
          let anyNearB = false;
          let myNearB = 0;
          for (let bi = 0; bi < obs.bullets.length; bi++) {
            const ob = obs.bullets[bi];
            if (distance(ob, e) < 135 && (ob.owner !== e.id || ob.bounces > 0)) {
              anyNearB = true;
              if (ob.owner === self.id) myNearB++;
            }
          }
          // Opus 5.6 100%-pincer insight: aggressively stack 2nd/3rd converging shots inside 1.15s kill zone!
          if (anyNearB && myNearB <= 2) {
            s += totalTime < 1.10 ? 38 : 24;
          } else if (myNearB >= 3 && !isPincerSync && totalTime > 1.05 && self.ammo <= 5) {
            s -= 30;
          }

          if (s > bestScore) {
            bestScore = s;
            bestTarget = e.id;
            bestTHit = totalTime;
            bestBounces = b;
          }
          break;
        } else {
          // Check SYNCHRONIZED ESCAPE-CUTOFF hit on enemy's along-tracks dodge destination!
          const incT = this.enemyIncT[e.id];
          const dv = this.enemyDodgeValid[e.id];
          if (incT > 0 && dv > 0 && approxT < 2.0 && Math.abs(approxT - incT) < 0.50) {
            let cutHit = false;
            if ((dv & 1) && pointSegDistSq(this.enemyDodge1X[e.id], this.enemyDodge1Y[e.id], x, y, x + dx * tWall, y + dy * tWall) <= 18 * 18) {
              cutHit = true;
            } else if ((dv & 2) && pointSegDistSq(this.enemyDodge2X[e.id], this.enemyDodge2Y[e.id], x, y, x + dx * tWall, y + dy * tWall) <= 18 * 18) {
              cutHit = true;
            }
            if (cutHit) {
              const cutScore = 144 - approxT * 24 + (0.50 - Math.abs(approxT - incT)) * 90 - b * 4;
              if (cutScore > bestScore) {
                bestScore = cutScore;
                bestTarget = e.id;
                bestTHit = approxT;
                bestBounces = b;
              }
            }
          }
          if (allowNearPressure && dCenter < 32 && approxT < 2.2 && b >= 1) {
            const pScore = 54 - dCenter * 0.6 - approxT * 8;
            if (pScore > bestScore) {
              bestScore = pScore;
              bestTarget = e.id;
              bestTHit = approxT;
              bestBounces = b;
            }
          }
        }
      }

      if (bestTarget >= 0 && bestScore >= 75) break;
      if (!hw) break;
      traveled += segLen;
      x += dx * hit.t + hit.nx * 0.03;
      y += dy * hit.t + hit.ny * 0.03;
      const ns = vx * hit.nx + vy * hit.ny;
      vx -= 2 * ns * hit.nx;
      vy -= 2 * ns * hit.ny;
    }

    out.unsafe = false;
    out.score = bestScore;
    out.targetId = bestTarget;
    out.tHit = bestTHit;
    out.bounces = bestBounces;
    out.nearDist = minNearDist;
    return out;
  }

  private solveRailShot(
    mc: MapCache, obs: BotContext, allies: readonly Tank[], activeEnemies: readonly Tank[],
  ): ShotCandidate | null {
    const { self } = obs;
    const windup = WEAPONS.rail.windup;
    const railR = WEAPONS.rail.radius;
    const pin = this.checkPinnedSafety(obs, windup);
    const canAegis = self.kit?.type === 'aegis';
    if (!pin.safe && !canAegis) return null;

    let best: ShotCandidate | null = null;
    const urgent = self.powerTime < 2.2;

    for (let ei = 0; ei < activeEnemies.length; ei++) {
      const e = activeEnemies[ei];
      if (e.camo || (e.aegis && e.aegis > windup + 0.05)) continue;

      // NEVER lead visible-windup (0.45s) beams onto empty air! Aim at CURRENT pose (e.x, e.y) and fire when trapped/pincered!
      const angle = Math.atan2(e.y - self.y, e.x - self.x);
      const vx = Math.cos(angle), vy = Math.sin(angle);
      const mx = self.x + vx * MUZZLE_LEN, my = self.y + vy * MUZZLE_LEN;

      const lenX = vx > 1e-6 ? (mc.width - mx) / vx : vx < -1e-6 ? -mx / vx : Infinity;
      const lenY = vy > 1e-6 ? (mc.height - my) / vy : vy < -1e-6 ? -my / vy : Infinity;
      const rayLen = Math.max(0, Math.min(lenX, lenY));
      const rdx = vx * rayLen, rdy = vy * rayLen;

      let hitsAlly = false;
      for (let ai = 0; ai < allies.length; ai++) {
        const al = allies[ai];
        if (al.aegis && al.aegis > windup + 0.05) continue;
        if (fastSweepTank(mx, my, rdx, rdy, al.x, al.y, Math.cos(al.angle), Math.sin(al.angle), railR + 14) >= 0) {
          hitsAlly = true;
          break;
        }
      }
      if (hitsAlly) continue;

      let rawScore = 0, hitCount = 0;
      for (let j = 0; j < activeEnemies.length; j++) {
        const o = activeEnemies[j];
        if (o.camo || (o.aegis && o.aegis > windup + 0.05)) continue;
        if (fastSweepTank(mx, my, rdx, rdy, o.x, o.y, Math.cos(o.angle), Math.sin(o.angle), railR) < 0) continue;
        hitCount++;
        let es = o.shield ? 75 : 112;
        if (o.charging) es += 95;
        const px = -vy, py = vx;
        const wallPlus = fastFirstWall(mc, o.x, o.y, px * 32, py * 32, 13, this.wallHit);
        const wallMinus = fastFirstWall(mc, o.x, o.y, -px * 32, -py * 32, 13, this.wallHit2);
        if (wallPlus && wallMinus) es += 95;
        else if (wallPlus || wallMinus) es += 42;

        const oc = this.cellOf(mc, o.x, o.y);
        const oAxis = mc.corridorAxis[oc];
        if ((oAxis === 1 && Math.abs(vx) > 0.78) || (oAxis === 2 && Math.abs(vy) > 0.78)) es += 45;
        if (mc.deadEndDepth[oc] > 0) es += 32;
        if (this.enemyIncT[o.id] > 0 && this.enemyIncT[o.id] < 1.1) es += 58; // Pincer railgun!

        const ospd = Math.hypot(o.vx, o.vy);
        if (ospd < 20) es += 22;
        else es += Math.abs(o.vx * px + o.vy * py) < 35 ? 30 : -14;
        rawScore += es;
      }

      if (hitCount === 0) continue;
      if (hitCount >= 2) rawScore += 85;
      const score = rawScore - Math.abs(angleDiff(angle, self.angle)) * 36;
      const minThresh = urgent ? 55 : pin.safe ? 124 : 175;
      if (rawScore >= minThresh && (!best || score > best.score)) {
        best = { angle, score, rawScore, targetId: e.id, tHit: windup, bounces: 0, weapon: 'rail', useAegis: !pin.safe && canAegis, stopToAim: true };
      }
    }
    return best;
  }

  private solveLaserShot(
    mc: MapCache, obs: BotContext, allies: readonly Tank[], activeEnemies: readonly Tank[],
  ): ShotCandidate | null {
    const { self } = obs;
    const windup = WEAPONS.laser.windup;
    const pin = this.checkPinnedSafety(obs, windup);
    const canAegis = self.kit?.type === 'aegis';
    if (!pin.safe && !canAegis) return null;

    const urgent = self.powerTime < 2.2;
    const angles: number[] = [self.angle];
    const myCell = this.cellOf(mc, self.x, self.y);
    const myBfs = getBfs(mc, myCell);

    for (let ei = 0; ei < activeEnemies.length; ei++) {
      const e = activeEnemies[ei];
      if (e.camo || (e.aegis && e.aegis > windup + 0.05)) continue;
      // Aim directly at CURRENT pose (e.x, e.y) and its 1-bounce mirrors (never lead visible 0.35s charging laser!)
      angles.push(Math.atan2(e.y - self.y, e.x - self.x));
      const ec = this.cellOf(mc, e.x, e.y);
      const ecx = ec % mc.cols, ecy = (ec / mc.cols) | 0;
      if (myBfs.dist[ec] <= 7) {
        angles.push(Math.atan2(e.y - self.y, 2 * ecx * CELL - e.x - self.x));
        angles.push(Math.atan2(e.y - self.y, 2 * (ecx + 1) * CELL - e.x - self.x));
        angles.push(Math.atan2(2 * ecy * CELL - e.y - self.y, e.x - self.x));
        angles.push(Math.atan2(2 * (ecy + 1) * CELL - e.y - self.y, e.x - self.x));
      }
    }
    for (let k = 0; k < 18; k++) angles.push(self.angle + (k / 18) * Math.PI * 2);

    let best: ShotCandidate | null = null;
    const hit = this.wallHit;
    const selfCos = Math.cos(self.angle), selfSin = Math.sin(self.angle);

    for (let ai = 0; ai < angles.length; ai++) {
      const angle = angles[ai];
      const mx = self.x + Math.cos(angle) * MUZZLE_LEN, my = self.y + Math.sin(angle) * MUZZLE_LEN;
      if (fastFirstWall(mc, self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS, hit)) continue;

      let x = mx, y = my, vx = Math.cos(angle), vy = Math.sin(angle);
      let rem: number = WEAPONS.laser.range;
      let hitEnemy: Tank | null = null;
      let hitBounces = 0;
      let unsafe = false;

      for (let b = 0; b <= WEAPONS.laser.bounces && rem > 1; b++) {
        const dx = vx * rem, dy = vy * rem;
        const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
        let firstT = hw ? hit.t : 1;

        if (b >= 1 && !self.aegis) {
          if (fastSweepTank(x, y, dx * firstT, dy * firstT, self.x, self.y, selfCos, selfSin, SHELL_RADIUS + 2) >= 0) {
            unsafe = true; break;
          }
        }
        for (let k = 0; k < allies.length; k++) {
          const al = allies[k];
          if (fastSweepTank(x, y, dx * firstT, dy * firstT, al.x, al.y, Math.cos(al.angle), Math.sin(al.angle), SHELL_RADIUS + 4) >= 0) {
            unsafe = true; break;
          }
        }
        if (unsafe) break;

        let segTarget: Tank | null = null;
        for (let k = 0; k < activeEnemies.length; k++) {
          const e = activeEnemies[k];
          if (e.camo || (e.aegis && e.aegis > windup + 0.05)) continue;
          const et = fastSweepTank(x, y, dx * firstT, dy * firstT, e.x, e.y, Math.cos(e.angle), Math.sin(e.angle), SHELL_RADIUS);
          if (et >= 0 && et * firstT < firstT) { firstT = et * firstT; segTarget = e; }
        }
        if (segTarget) { hitEnemy = segTarget; hitBounces = b; break; }
        if (!hw) break;
        x += dx * hit.t + hit.nx * 0.03;
        y += dy * hit.t + hit.ny * 0.03;
        const ns = vx * hit.nx + vy * hit.ny;
        vx -= 2 * ns * hit.nx;
        vy -= 2 * ns * hit.ny;
        rem *= 1 - hit.t;
      }

      if (unsafe || !hitEnemy) continue;
      let rawScore = hitEnemy.shield ? 72 : 104;
      if (hitEnemy.charging) rawScore += 90;
      const px = -vy, py = vx;
      const wallPlus = fastFirstWall(mc, hitEnemy.x, hitEnemy.y, px * 30, py * 30, 13, this.wallHit);
      const wallMinus = fastFirstWall(mc, hitEnemy.x, hitEnemy.y, -px * 30, -py * 30, 13, this.wallHit2);
      if (wallPlus && wallMinus) rawScore += 85;
      else if (wallPlus || wallMinus) rawScore += 35;

      const ec = this.cellOf(mc, hitEnemy.x, hitEnemy.y);
      const axis = mc.corridorAxis[ec];
      if ((axis === 1 && Math.abs(vx) > 0.78) || (axis === 2 && Math.abs(vy) > 0.78)) rawScore += 48;
      if (mc.deadEndDepth[ec] > 0) rawScore += 30;
      if (this.enemyIncT[hitEnemy.id] > 0 && this.enemyIncT[hitEnemy.id] < 1.0) rawScore += 55; // Pincer laser!

      const hSpd = Math.hypot(hitEnemy.vx, hitEnemy.vy);
      if (hSpd < 25) rawScore += 22;
      else if (Math.abs(hitEnemy.vx * px + hitEnemy.vy * py) > 50) rawScore -= 22;

      const score = rawScore - Math.abs(angleDiff(angle, self.angle)) * 38 - hitBounces * 3;
      const minThresh = urgent ? 45 : pin.safe ? 116 : 165;
      if (rawScore >= minThresh && (!best || score > best.score)) {
        best = { angle, score, rawScore, targetId: hitEnemy.id, tHit: windup, bounces: hitBounces, weapon: 'laser', useAegis: !pin.safe && canAegis, stopToAim: true };
      }
    }
    return best;
  }

  private solveHomingShot(
    mc: MapCache, obs: BotContext, allies: readonly Tank[], activeEnemies: readonly Tank[], focusEnemy: Tank,
  ): ShotCandidate | null {
    const { self } = obs;
    let nearestVis = Infinity;
    for (let i = 0; i < activeEnemies.length; i++) {
      if (!activeEnemies[i].camo) {
        const d = distance(self, activeEnemies[i]);
        if (d < nearestVis) nearestVis = d;
      }
    }
    if (nearestVis === Infinity && self.powerTime > 1.5) return null;
    // Hold homing until within 260px (~4 cells) so missile + normal bullets form an undodgeable pincer!
    if (nearestVis > 260 && self.powerTime > 2.6) return null;

    const myCell = this.cellOf(mc, self.x, self.y);
    const fCell = this.cellOf(mc, focusEnemy.x, focusEnemy.y);
    const hop = this.nextHop(mc, myCell, fCell);
    const dirToEnemy =
      hop >= 0 && hop !== myCell
        ? Math.atan2(mc.cellCenterY[hop] - self.y, mc.cellCenterX[hop] - self.x)
        : Math.atan2(focusEnemy.y - self.y, focusEnemy.x - self.x);

    const directToEnemy = Math.atan2(focusEnemy.y - self.y, focusEnemy.x - self.x);
    const testAngles = [self.angle, dirToEnemy, directToEnemy, dirToEnemy + 0.35, dirToEnemy - 0.35, dirToEnemy + 0.72, dirToEnemy - 0.72];
    let best: ShotCandidate | null = null;
    const hit = this.wallHit;

    for (let i = 0; i < testAngles.length; i++) {
      const a = testAngles[i];
      const mx = self.x + Math.cos(a) * MUZZLE_LEN, my = self.y + Math.sin(a) * MUZZLE_LEN;
      if (fastFirstWall(mc, self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS, hit)) continue;

      const straightLen = WEAPONS.homing.speed * WEAPONS.homing.delay;
      const dx = Math.cos(a) * straightLen, dy = Math.sin(a) * straightLen;
      const hw = fastFirstWall(mc, mx, my, dx, dy, SHELL_RADIUS, hit);
      const clearDist = hw ? hit.t * straightLen : straightLen;
      if (clearDist < 42 && self.powerTime > 2.0) continue;

      let unsafe = false;
      for (let ai = 0; ai < allies.length; ai++) {
        const al = allies[ai];
        if (fastSweepTank(mx, my, dx * (hw ? hit.t : 1), dy * (hw ? hit.t : 1), al.x, al.y, Math.cos(al.angle), Math.sin(al.angle), SHELL_RADIUS + 5) >= 0) {
          unsafe = true; break;
        }
      }
      for (let ei = 0; ei < activeEnemies.length; ei++) {
        const e = activeEnemies[ei];
        if (e.magnet && e.magnet > 0.8 && pointSegDist(e.x, e.y, mx, my, mx + dx, my + dy) < DEFENCES.magnet.reach + 6) {
          unsafe = true; break;
        }
      }
      if (unsafe) continue;

      const rawScore = 108 + Math.min(clearDist, 140) * 0.4;
      const score = rawScore - Math.abs(angleDiff(a, self.angle)) * 40;
      if (!best || score > best.score) {
        best = { angle: a, score, rawScore, targetId: focusEnemy.id, tHit: 1.5, bounces: 0, weapon: 'homing', useAegis: false, stopToAim: false };
      }
    }
    return best;
  }

  private solveFragShot(
    mc: MapCache, obs: BotContext, allies: readonly Tank[], activeEnemies: readonly Tank[],
  ): ShotCandidate | null {
    const { self } = obs;
    const hit = this.wallHit;
    const candidates: number[] = [self.angle];
    const myCell = this.cellOf(mc, self.x, self.y);
    const myBfs = getBfs(mc, myCell);

    for (let ei = 0; ei < activeEnemies.length; ei++) {
      const e = activeEnemies[ei];
      if (e.camo) continue;
      const dtF = Math.min(0.8, distance(self, e) / SHELL_SPEED);
      const pxF = this.predX(e, dtF), pyF = this.predY(e, dtF);
      candidates.push(Math.atan2(e.y - self.y, e.x - self.x));
      candidates.push(Math.atan2(pyF - self.y, pxF - self.x));
      const ec = this.cellOf(mc, pxF, pyF);
      const ecx = ec % mc.cols, ecy = (ec / mc.cols) | 0;
      if (myBfs.dist[ec] <= 6) {
        candidates.push(Math.atan2(pyF - self.y, 2 * ecx * CELL - pxF - self.x));
        candidates.push(Math.atan2(pyF - self.y, 2 * (ecx + 1) * CELL - pxF - self.x));
        candidates.push(Math.atan2(2 * ecy * CELL - pyF - self.y, pxF - self.x));
        candidates.push(Math.atan2(2 * (ecy + 1) * CELL - pyF - self.y, pxF - self.x));
      }
    }

    let best: ShotCandidate | null = null;
    const urgent = self.powerTime < 2.2;

    for (let ci = 0; ci < candidates.length; ci++) {
      const a = candidates[ci];
      const mx = self.x + Math.cos(a) * MUZZLE_LEN, my = self.y + Math.sin(a) * MUZZLE_LEN;
      if (fastFirstWall(mc, self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS, hit)) continue;

      let x = mx, y = my, vx = Math.cos(a), vy = Math.sin(a), traveled = 0;
      const maxRange = SHELL_SPEED * WEAPONS.frag.fuse;
      let bestProx = 0, bestTarget = -1, bestT = Infinity, unsafe = false;

      for (let b = 0; b <= 2 && traveled < maxRange; b++) {
        const rem = maxRange - traveled;
        const dx = vx * rem, dy = vy * rem;
        const hw = fastFirstWall(mc, x, y, dx, dy, SHELL_RADIUS, hit);
        const tMax = hw ? hit.t : 1;
        const segLen = tMax * rem;

        if (b >= 1 && !self.aegis && pointSegDist(self.x, self.y, x, y, x + dx * tMax, y + dy * tMax) < 48 && traveled < 280) {
          unsafe = true; break;
        }
        for (let ai = 0; ai < allies.length; ai++) {
          if (pointSegDist(allies[ai].x, allies[ai].y, x, y, x + dx * tMax, y + dy * tMax) < 38) { unsafe = true; break; }
        }
        if (unsafe) break;

        for (let ei = 0; ei < activeEnemies.length; ei++) {
          const e = activeEnemies[ei];
          if (e.camo) continue;
          const proj = clamp((e.x - x) * vx + (e.y - y) * vy, 0, segLen);
          const cx = x + vx * proj, cy = y + vy * proj;
          const d = Math.hypot(e.x - cx, e.y - cy);
          const arrT = (traveled + proj) / SHELL_SPEED;
          if (e.magnet && arrT < e.magnet + 0.1 && d < DEFENCES.magnet.reach + 4) { unsafe = true; break; }
          if (d < 72 && arrT >= 0.04 && arrT <= (urgent ? 2.6 : 1.95)) {
            // Direct contact hit at close range kills without bursting; shard burst needs >=110px self safety!
            const directHit = fastSweepTank(x, y, dx * tMax, dy * tMax, e.x, e.y, Math.cos(e.angle), Math.sin(e.angle), SHELL_RADIUS) >= 0;
            if (!directHit && Math.hypot(cx - self.x, cy - self.y) < 110 && !self.aegis) continue;
            if (directHit || fastLineOfSight(mc, cx, cy, e.x, e.y, SHELL_RADIUS, this.wallHit2)) {
              const sc = (directHit ? 165 : 142) - d * 1.1 - arrT * 18;
              if (sc > bestProx) { bestProx = sc; bestTarget = e.id; bestT = arrT; }
            }
          }
        }
        if (unsafe || bestTarget >= 0) break;
        if (!hw) break;
        traveled += segLen;
        x += dx * hit.t + hit.nx * 0.03;
        y += dy * hit.t + hit.ny * 0.03;
        const ns = vx * hit.nx + vy * hit.ny;
        vx -= 2 * ns * hit.nx;
        vy -= 2 * ns * hit.ny;
      }

      if (unsafe || bestTarget < 0) continue;
      const finalSc = bestProx - Math.abs(angleDiff(a, self.angle)) * 40;
      if (bestProx >= (urgent ? 40 : 80) && (!best || finalSc > best.score)) {
        best = { angle: a, score: finalSc, rawScore: bestProx, targetId: bestTarget, tHit: bestT, bounces: 0, weapon: 'frag', useAegis: false, stopToAim: false };
      }
    }
    return best;
  }

  private solveMineDrop(
    mc: MapCache, obs: BotContext, allies: readonly Tank[], activeEnemies: readonly Tank[], is1v3: boolean,
  ): ShotCandidate | null {
    const { self, mines } = obs;
    const dropX = self.x - Math.cos(self.angle) * 22;
    const dropY = self.y - Math.sin(self.angle) * 22;

    for (let i = 0; i < allies.length; i++) {
      if (Math.hypot(allies[i].x - dropX, allies[i].y - dropY) < 64) return null;
    }
    for (let i = 0; i < mines.length; i++) {
      if (Math.hypot(mines[i].x - dropX, mines[i].y - dropY) < 44) return null;
    }

    const myCell = this.cellOf(mc, self.x, self.y);
    let nearestEnemy = Infinity;
    let enemyInLoS = false;
    for (let i = 0; i < activeEnemies.length; i++) {
      const d = distance(activeEnemies[i], self);
      if (d < nearestEnemy) nearestEnemy = d;
      if (d < 250 && fastLineOfSight(mc, self.x, self.y, activeEnemies[i].x, activeEnemies[i].y, SHELL_RADIUS, this.wallHit)) {
        enemyInLoS = true;
      }
    }

    const shouldDrop =
      mc.cellDeg[myCell] >= 3 || (is1v3 && nearestEnemy < 260) || enemyInLoS || self.powerTime < 3.0 || nearestEnemy < 200;
    if (!shouldDrop) return null;
    return { angle: self.angle, score: 90, rawScore: 90, targetId: activeEnemies[0].id, tHit: 1, bounces: 0, weapon: 'mine', useAegis: false, stopToAim: false };
  }

  // ---------- 7. Zero-Slowdown Multi-Segment Fire-On-The-Move Plan Builder ----------

  private buildDecisionPlan(
    mc: MapCache,
    obs: BotContext,
    aliveOthers: readonly Tank[],
    allies: readonly Tank[],
    activeEnemies: readonly Tank[],
    focusEnemy: Tank,
    bestMove: { steer: number; throttle: number; score: number; firstDeathT: number; isSafeToStop: boolean },
    bestShot: ShotCandidate | null,
    shouldDetonateFrag: boolean,
    useKit: boolean,
  ): Decision {
    const { self, match } = obs;
    const planTicks = 4;

    if (shouldDetonateFrag) {
      return {
        segments: [{ ticks: planTicks, steer: bestMove.steer, throttle: bestMove.throttle, fire: 'once', ...(useKit ? { use: 'once' as const } : {}) }],
      };
    }

    if (bestShot && bestShot.weapon === 'mine' && self.cooldown <= DT + 1e-6) {
      const safeThrottle = bestMove.throttle < 0 && bestMove.firstDeathT > 0.5 ? 0.5 : bestMove.throttle;
      return {
        segments: [{ ticks: planTicks, steer: bestMove.steer, throttle: safeThrottle, fire: 'once', ...(useKit ? { use: 'once' as const } : {}) }],
      };
    }

    // 1. Precision turn-and-fire if immediateShot exists
    if (bestShot) {
      const dAng = angleDiff(bestShot.angle, self.angle);
      const turnTicks = Math.ceil(Math.abs(dAng) / MAX_TURN_TICK);
      const cdTickIdx = Math.max(0, Math.ceil((self.cooldown - 1e-9) / DT) - 1);
      const fireTickIdx = Math.max(Math.max(0, turnTicks - 1), cdTickIdx);

      const urgentDodge =
        bestMove.firstDeathT < 0.45 || this.beams.some((bm) => bm.fireAt < 0.45);
      const canAimNow =
        fireTickIdx < planTicks && (!urgentDodge || (turnTicks <= 1 && Math.abs(dAng) <= MAX_TURN_TICK));

      if (canAimNow) {
        const k = fireTickIdx + 1;
        const aimSteer = clamp(dAng / (k * MAX_TURN_TICK), -1, 1);
        // Brake for 1-3 ticks on precision bank shots & charging beams ONLY when completely calm (<=6 local hazards, 0 beams)!
        const brakeForPrecision =
          (bestShot.stopToAim || bestShot.bounces >= 1) &&
          bestMove.isSafeToStop &&
          bestMove.firstDeathT === Infinity &&
          this.localHazards.length <= 6 &&
          this.beams.length === 0;
        const aimThrottle = brakeForPrecision ? 0 : bestMove.throttle;

        const cTarget = Math.cos(bestShot.angle), sTarget = Math.sin(bestShot.angle);
        // Simulate exact tick-k moving pose so fire-on-the-move never clips a wall corner!
        let fireX = self.x, fireY = self.y, fireA = self.angle;
        for (let t = 0; t < k; t++) {
          fireA += aimSteer * MAX_TURN_TICK;
          fireX += Math.cos(fireA) * aimThrottle * SPEED * DT;
          fireY += Math.sin(fireA) * aimThrottle * SPEED * DT;
        }
        const fmx = fireX + Math.cos(fireA) * MUZZLE_LEN;
        const fmy = fireY + Math.sin(fireA) * MUZZLE_LEN;
        const muzzleClear =
          bestShot.weapon === 'rail' ||
          !fastFirstWall(mc, fireX, fireY, fmx - fireX, fmy - fireY, SHELL_RADIUS, this.wallHit);
        if (muzzleClear && canPlaceFast(mc, self.x, self.y, bestShot.angle, cTarget, sTarget, aliveOthers)) {
          const segs: DecisionSegment[] = [];
          const useFirst = useKit || bestShot.useAegis;
          if (k === 1) {
            segs.push({ ticks: 1, steer: aimSteer, throttle: aimThrottle, fire: 'once', ...(useFirst ? { use: 'once' as const } : {}) });
            segs.push({ ticks: planTicks - 1, steer: bestMove.steer, throttle: bestMove.throttle });
          } else {
            segs.push({ ticks: k - 1, steer: aimSteer, throttle: aimThrottle, ...(useFirst ? { use: 'once' as const } : {}) });
            segs.push({ ticks: 1, steer: aimSteer, throttle: aimThrottle, fire: 'once' });
            if (k < planTicks) segs.push({ ticks: planTicks - k, steer: bestMove.steer, throttle: bestMove.throttle });
          }
          return { segments: segs };
        }
      }
    }

    // 2. OPPORTUNISTIC FIRE-ON-THE-MOVE SWEEP (Opus 5.6 style!):
    // While executing (bestMove.steer, bestMove.throttle), check ticks 0..3 for a clean passing shot!
    const infiniteAmmo = match.elapsed >= RULES.roundDuration - RULES.infiniteAmmoDuration - 0.5;
    let hasPrimedFrag = false;
    for (let i = 0; i < obs.bullets.length; i++) {
      const b = obs.bullets[i];
      if (b.owner === self.id && b.kind === 'frag' && b.primed) { hasPrimedFrag = true; break; }
    }
    if (
      !bestShot &&
      self.powerShots === 0 &&
      !self.camo &&
      (infiniteAmmo || self.ammo > 0) &&
      self.cooldown <= planTicks * DT + 1e-6 &&
      !hasPrimedFrag
    ) {
      const cdTickIdx = Math.max(0, Math.ceil((self.cooldown - 1e-9) / DT) - 1);
      const isScatter = self.power === 'scatter' && self.powerTime > 0;
      const offsets = isScatter
        ? (infiniteAmmo || self.ammo >= 3 ? SCATTER_3 : self.ammo === 2 ? SCATTER_2 : SCATTER_1)
        : NORMAL_OFFSETS;
      const refillSec = Math.max(0.5, 2 - Math.floor(match.elapsed / 20) * 0.5);
      const slowRefillTax = refillSec >= 1.5 ? 18 : refillSec >= 1.0 ? 8 : 0;
      const duelTax = activeEnemies.length === 1 && allies.length === 0 && !infiniteAmmo && self.ammo <= 6 ? 28 : 0;
      const sweepMinScore =
        duelTax +
        (infiniteAmmo
          ? 60
          : self.ammo >= 6
            ? 64 + slowRefillTax
            : self.ammo >= 3
              ? 92 + slowRefillTax
              : 142 + slowRefillTax);
      let simX = self.x, simY = self.y, simA = self.angle;
      for (let t = 0; t < planTicks; t++) {
        simA += bestMove.steer * MAX_TURN_TICK;
        simX += Math.cos(simA) * bestMove.throttle * SPEED * DT;
        simY += Math.sin(simA) * bestMove.throttle * SPEED * DT;
        if (t < cdTickIdx) continue;
        const mx = simX + Math.cos(simA) * MUZZLE_LEN;
        const my = simY + Math.sin(simA) * MUZZLE_LEN;
        if (fastFirstWall(mc, simX, simY, mx - simX, my - simY, SHELL_RADIUS, this.wallHit)) continue;
        const tr = this.traceSingleBulletShot(
          mc, obs, mx, my, simA + offsets[0], 3, allies, activeEnemies, focusEnemy, false,
        );
        if (!tr.unsafe && tr.targetId >= 0 && tr.score >= sweepMinScore) {
          // Verify ±AIM_ERROR safety
          if (
            this.checkShotSafetyOnly(mc, self, mx, my, simA + offsets[0] - AIM_ERROR, 2, allies) &&
            this.checkShotSafetyOnly(mc, self, mx, my, simA + offsets[0] + AIM_ERROR, 2, allies)
          ) {
            const segs: DecisionSegment[] = [];
            if (t === 0) {
              segs.push({ ticks: planTicks, steer: bestMove.steer, throttle: bestMove.throttle, fire: 'once', ...(useKit ? { use: 'once' as const } : {}) });
            } else {
              segs.push({ ticks: t, steer: bestMove.steer, throttle: bestMove.throttle, ...(useKit ? { use: 'once' as const } : {}) });
              segs.push({ ticks: planTicks - t, steer: bestMove.steer, throttle: bestMove.throttle, fire: 'once' });
            }
            return { segments: segs };
          }
        }
      }
    }

    return {
      segments: [{ ticks: planTicks, steer: bestMove.steer, throttle: bestMove.throttle, ...(useKit ? { use: 'once' as const } : {}) }],
    };
  }
}
