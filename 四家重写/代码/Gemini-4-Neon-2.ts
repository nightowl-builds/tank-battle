import { AbstractPlayer } from '../players/abstract-player.ts';
import {
  BARREL_LENGTH,
  muzzlePosition,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_SHAPES,
  tanksOverlap,
  WALL_RADIUS,
} from '../geometry.ts';
import { angleDiff, clamp, distance } from '../math.ts';
import { magnetSteer, spinOf } from '../magnet.ts';
import { CELL, CONTEST_PROFILE, DEFENCES, SHELL_SPEED, WEAPONS } from '../rules.ts';
import type { BotContext } from './types.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BulletObservation, Point, ReadonlyGameMap, Tank, Wall } from '../types.ts';

const TICK_RATE = 120;
const TICK_DT = 1 / TICK_RATE;
const SPEED = CONTEST_PROFILE.speed; // 108 px/s
const TURN = CONTEST_PROFILE.turn; // 3.9 rad/s
const STEP_TURN = TURN * TICK_DT; // 0.0325 rad/tick
const STEP_MOVE = SPEED * TICK_DT; // 0.9 px/tick
const AIM_ERR = CONTEST_PROFILE.error; // 0.012 rad
const MUZZLE_LEN = BARREL_LENGTH + SHELL_RADIUS + 0.05; // 27.75
const EPS = 1e-8;
const TWO_PI = Math.PI * 2;

const CORE_X = new Float64Array(4);
const CORE_Y = new Float64Array(4);
const CORE_X2 = new Float64Array(4);
const CORE_Y2 = new Float64Array(4);
const CORE_R = new Float64Array(4);
for (let i = 0; i < 4; i++) {
  const s = TANK_SHAPES[i];
  CORE_X[i] = s.x + s.r;
  CORE_Y[i] = s.y + s.r;
  CORE_X2[i] = s.x + s.w - s.r;
  CORE_Y2[i] = s.y + s.h - s.r;
  CORE_R[i] = s.r;
}

let gHitNx = 0;
let gHitNy = 0;
let gJitWarmed = false;

function fastSweepBox(
  x: number,
  y: number,
  dx: number,
  dy: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  inside: boolean,
): number {
  if (inside && x >= minX && x <= maxX && y >= minY && y <= maxY) {
    gHitNx = 0;
    gHitNy = 0;
    return 0;
  }
  let enter = -1e30;
  let leave = 1e30;
  let nx = 0;
  let ny = 0;

  if (Math.abs(dx) < EPS) {
    if (x < minX || x > maxX) return -1;
  } else {
    const inv = 1 / dx;
    const a = (minX - x) * inv;
    const b = (maxX - x) * inv;
    const near = a < b ? a : b;
    const far = a > b ? a : b;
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
    const far = a > b ? a : b;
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

function fastSweepCircle(
  x: number,
  y: number,
  dx: number,
  dy: number,
  cx: number,
  cy: number,
  radius: number,
  inside: boolean,
): number {
  const ox = x - cx;
  const oy = y - cy;
  const c = ox * ox + oy * oy - radius * radius;
  if (inside && c <= 0) {
    gHitNx = 0;
    gHitNy = 0;
    return 0;
  }
  const a = dx * dx + dy * dy;
  if (a < EPS) return -1;
  const b = ox * dx + oy * dy;
  const disc = b * b - a * c;
  if (disc < 0) return -1;
  const t = (-b - Math.sqrt(disc)) / a;
  if (t < -EPS || t > 1) return -1;
  const nx = (ox + dx * t) / radius;
  const ny = (oy + dy * t) / radius;
  if (dx * nx + dy * ny < -EPS || inside) {
    gHitNx = nx;
    gHitNy = ny;
    return t > 0 ? t : 0;
  }
  return -1;
}

function fastSweepWall(
  x: number,
  y: number,
  dx: number,
  dy: number,
  w: FastWall,
  radius: number,
): number {
  const r = WALL_RADIUS + radius;
  const bMinX = w.horiz ? w.minX : w.minX - r;
  const bMaxX = w.horiz ? w.maxX : w.maxX + r;
  const bMinY = w.horiz ? w.minY - r : w.minY;
  const bMaxY = w.horiz ? w.maxY + r : w.maxY;

  let bestT = 2;
  let bnx = 0;
  let bny = 0;

  const t0 = fastSweepBox(x, y, dx, dy, bMinX, bMinY, bMaxX, bMaxY, false);
  if (t0 >= 0 && t0 < bestT) {
    bestT = t0;
    bnx = gHitNx;
    bny = gHitNy;
  }
  const t1 = fastSweepCircle(x, y, dx, dy, w.x1, w.y1, r, false);
  if (t1 >= 0 && t1 < bestT) {
    bestT = t1;
    bnx = gHitNx;
    bny = gHitNy;
  }
  const t2 = fastSweepCircle(x, y, dx, dy, w.x2, w.y2, r, false);
  if (t2 >= 0 && t2 < bestT) {
    bestT = t2;
    bnx = gHitNx;
    bny = gHitNy;
  }

  if (bestT <= 1) {
    gHitNx = bnx;
    gHitNy = bny;
    return bestT;
  }
  return -1;
}

function fastSweepTank(
  x: number,
  y: number,
  dx: number,
  dy: number,
  tx: number,
  ty: number,
  tAngle: number,
  radius = SHELL_RADIUS,
): number {
  const bound = TANK_BOUND_RADIUS + radius;
  const rx = tx - x;
  const ry = ty - y;
  const lenSq = dx * dx + dy * dy;
  const proj = lenSq > EPS ? clamp((rx * dx + ry * dy) / lenSq, 0, 1) : 0;
  const cx = rx - dx * proj;
  const cy = ry - dy * proj;
  if (cx * cx + cy * cy > bound * bound) return -1;

  const cos = Math.cos(tAngle);
  const sin = Math.sin(tAngle);
  const lx = -rx * cos - ry * sin;
  const ly = rx * sin - ry * cos;
  const vx = dx * cos + dy * sin;
  const vy = -dx * sin + dy * cos;

  let first = 2;
  for (let i = 0; i < 4; i++) {
    const x0 = CORE_X[i];
    const y0 = CORE_Y[i];
    const x1 = CORE_X2[i];
    const y1 = CORE_Y2[i];
    const r = CORE_R[i] + radius;

    let t = fastSweepBox(lx, ly, vx, vy, x0 - r, y0, x1 + r, y1, true);
    if (t >= 0 && t < first) first = t;
    t = fastSweepBox(lx, ly, vx, vy, x0, y0 - r, x1, y1 + r, true);
    if (t >= 0 && t < first) first = t;
    t = fastSweepCircle(lx, ly, vx, vy, x0, y0, r, true);
    if (t >= 0 && t < first) first = t;
    t = fastSweepCircle(lx, ly, vx, vy, x1, y0, r, true);
    if (t >= 0 && t < first) first = t;
    t = fastSweepCircle(lx, ly, vx, vy, x1, y1, r, true);
    if (t >= 0 && t < first) first = t;
    t = fastSweepCircle(lx, ly, vx, vy, x0, y1, r, true);
    if (t >= 0 && t < first) first = t;
  }
  return first <= 1 ? first : -1;
}

function pointSegDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > EPS ? clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1) : 0;
  const rx = px - (ax + dx * t);
  const ry = py - (ay + dy * t);
  return rx * rx + ry * ry;
}

function fastSegBoxDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): number {
  if (fastSweepBox(ax, ay, bx - ax, by - ay, minX, minY, maxX, maxY, true) >= 0) return 0;
  const paX = ax - clamp(ax, minX, maxX);
  const paY = ay - clamp(ay, minY, maxY);
  let best = paX * paX + paY * paY;
  const pbX = bx - clamp(bx, minX, maxX);
  const pbY = by - clamp(by, minY, maxY);
  const db = pbX * pbX + pbY * pbY;
  if (db < best) best = db;
  let dc = pointSegDistSq(minX, minY, ax, ay, bx, by);
  if (dc < best) best = dc;
  dc = pointSegDistSq(maxX, minY, ax, ay, bx, by);
  if (dc < best) best = dc;
  dc = pointSegDistSq(maxX, maxY, ax, ay, bx, by);
  if (dc < best) best = dc;
  dc = pointSegDistSq(minX, maxY, ax, ay, bx, by);
  if (dc < best) best = dc;
  return best;
}

function fastTankWall(tx: number, ty: number, cos: number, sin: number, w: FastWall): boolean {
  const pad = TANK_BOUND_RADIUS + WALL_RADIUS;
  if (tx < w.minX - pad || tx > w.maxX + pad || ty < w.minY - pad || ty > w.maxY + pad) {
    return false;
  }
  if (pointSegDistSq(tx, ty, w.x1, w.y1, w.x2, w.y2) > pad * pad) {
    return false;
  }
  const dx1 = w.x1 - tx;
  const dy1 = w.y1 - ty;
  const ax = dx1 * cos + dy1 * sin;
  const ay = -dx1 * sin + dy1 * cos;
  const dx2 = w.x2 - tx;
  const dy2 = w.y2 - ty;
  const bx = dx2 * cos + dy2 * sin;
  const by = -dx2 * sin + dy2 * cos;

  for (let i = 0; i < 4; i++) {
    const r = WALL_RADIUS + CORE_R[i];
    if (fastSegBoxDistSq(ax, ay, bx, by, CORE_X[i], CORE_Y[i], CORE_X2[i], CORE_Y2[i]) < r * r - EPS) {
      return true;
    }
  }
  return false;
}

/** Warm up hot geometry kernels during worker init (outside 10ms decide budget) */
function warmJit(): void {
  if (gJitWarmed) return;
  gJitWarmed = true;
  const dummyWall: FastWall = {
    id: 0,
    x1: 0,
    y1: 0,
    x2: 64,
    y2: 0,
    horiz: true,
    minX: 0,
    maxX: 64,
    minY: 0,
    maxY: 0,
    raw: { x1: 0, y1: 0, x2: 64, y2: 0 },
  };
  const dummySeg: HazardSeg = {
    x0: 10,
    y0: 10,
    vx: 100,
    vy: 50,
    t0: 0,
    t1: 0.5,
    minX: 10,
    maxX: 60,
    minY: 10,
    maxY: 35,
    owner: 1,
    bounces: 0,
    isVirtual: false,
    isHoming: false,
    radius: SHELL_RADIUS,
    weight: 1,
  };
  const p0: Pose = { x: 40, y: 25, angle: 0.2 };
  const p1: Pose = { x: 44, y: 27, angle: 0.3 };
  let acc = 0;
  for (let i = 0; i < 160; i++) {
    const a = i * 0.05;
    acc += fastSweepWall(32, 32, Math.cos(a) * 100, Math.sin(a) * 100, dummyWall, SHELL_RADIUS);
    acc += fastSweepTank(10, 10, 80, 40, 50, 30, a, SHELL_RADIUS);
    if (fastTankWall(32, 20, Math.cos(a), Math.sin(a), dummyWall)) acc += 1;
    acc += segmentHitsMovingTank(dummySeg, 0, 0.2, p0, p1, 2.5);
    acc += segmentClearanceToTank(dummySeg, 0, 0.2, p0, p1);
  }
  void acc;
}

interface FastWall {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  horiz: boolean;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  raw: Readonly<Wall>;
}

interface HazardSeg {
  x0: number;
  y0: number;
  vx: number;
  vy: number;
  t0: number;
  t1: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  owner: number;
  bounces: number;
  isVirtual: boolean;
  isHoming: boolean;
  radius: number;
  weight: number;
}

interface BeamThreat {
  points: readonly Point[];
  left: number;
  radius: number;
  isRail: boolean;
  owner: number;
}

interface FragBurstThreat {
  x: number;
  y: number;
  time: number;
  primed: boolean;
  owner: number;
}

interface Pose {
  x: number;
  y: number;
  angle: number;
}

interface ShotCandidate {
  angle: number;
  targetId: number;
  bounces: number;
  travelTime: number;
  distance: number;
  margin: number;
  score: number;
  turnTicks: number;
  lastVx: number;
  lastVy: number;
  weapon: 'normal' | 'laser' | 'rail' | 'frag' | 'homing' | 'scatter' | 'rapid';
}

interface NavGoal {
  x: number;
  y: number;
  cell: number;
  kind: 'powerup' | 'engage' | 'vantage' | 'kite' | 'hunt';
  holdPosition: boolean;
  priority: number;
  targetId: number;
  combatFaceAngle: number | null;
}

interface CachedMemory {
  lastGoalCell: number;
  goalLockUntil: number;
  lastKiteCell: number;
  kiteLockUntil: number;
  lastTargetId: number;
  targetLockUntil: number;
  stuckUntil: number;
  stuckTurnDir: number;
  lastSteer: number;
  lastThrottle: number;
  lastMoveDirX: number;
  lastMoveDirY: number;
  lastDecisionTick: number;
  cachedShot: ShotCandidate | null;
  cachedShotTick: number;
  lastKnownGoodAngles: number[];
  recentShotOnEnemy: Map<number, { vx: number; vy: number; tick: number }>;
}

class SpatialMap {
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
  readonly cellCount: number;
  readonly walls: FastWall[];
  readonly tankCellWalls: Int16Array[];
  readonly rayCellWalls: Int16Array[];
  readonly cellDeg: Uint8Array;
  readonly cellOpen: Uint8Array;
  readonly cellLoop: Uint8Array;
  readonly cellCenterX: Float32Array;
  readonly cellCenterY: Float32Array;
  readonly adj: number[][];
  private readonly distCache: (Int16Array | null)[];
  private readonly nextCache: (Int16Array | null)[];
  private readonly bfsQueue: Int16Array;
  private readonly visitStamp: Int32Array;
  private stamp = 1;

  constructor(readonly map: ReadonlyGameMap) {
    this.cols = map.cols;
    this.rows = map.rows;
    this.width = map.width;
    this.height = map.height;
    this.cellCount = map.cells.length;

    const rawWalls = map.walls;
    this.walls = new Array(rawWalls.length);
    for (let id = 0; id < rawWalls.length; id++) {
      const w = rawWalls[id];
      const minX = w.x1 < w.x2 ? w.x1 : w.x2;
      const maxX = w.x1 > w.x2 ? w.x1 : w.x2;
      const minY = w.y1 < w.y2 ? w.y1 : w.y2;
      const maxY = w.y1 > w.y2 ? w.y1 : w.y2;
      this.walls[id] = {
        id,
        x1: w.x1,
        y1: w.y1,
        x2: w.x2,
        y2: w.y2,
        horiz: Math.abs(w.y2 - w.y1) < 1e-5,
        minX,
        maxX,
        minY,
        maxY,
        raw: w,
      };
    }
    this.visitStamp = new Int32Array(this.walls.length);

    const rayBuckets: number[][] = Array.from({ length: this.cellCount }, () => []);
    const tankBuckets: number[][] = Array.from({ length: this.cellCount }, () => []);
    const rayPad = WALL_RADIUS + 18;
    const tankPad = WALL_RADIUS + TANK_BOUND_RADIUS + 1;

    for (let i = 0; i < this.walls.length; i++) {
      const w = this.walls[i];
      const rx0 = clamp(Math.floor((w.minX - rayPad) / CELL), 0, this.cols - 1);
      const rx1 = clamp(Math.floor((w.maxX + rayPad) / CELL), 0, this.cols - 1);
      const ry0 = clamp(Math.floor((w.minY - rayPad) / CELL), 0, this.rows - 1);
      const ry1 = clamp(Math.floor((w.maxY + rayPad) / CELL), 0, this.rows - 1);
      for (let cy = ry0; cy <= ry1; cy++) {
        const rowOff = cy * this.cols;
        for (let cx = rx0; cx <= rx1; cx++) rayBuckets[rowOff + cx].push(w.id);
      }
      const tx0 = clamp(Math.floor((w.minX - tankPad) / CELL), 0, this.cols - 1);
      const tx1 = clamp(Math.floor((w.maxX + tankPad) / CELL), 0, this.cols - 1);
      const ty0 = clamp(Math.floor((w.minY - tankPad) / CELL), 0, this.rows - 1);
      const ty1 = clamp(Math.floor((w.maxY + tankPad) / CELL), 0, this.rows - 1);
      for (let cy = ty0; cy <= ty1; cy++) {
        const rowOff = cy * this.cols;
        for (let cx = tx0; cx <= tx1; cx++) tankBuckets[rowOff + cx].push(w.id);
      }
    }

    this.rayCellWalls = rayBuckets.map((b) => Int16Array.from(b));
    this.tankCellWalls = tankBuckets.map((b) => Int16Array.from(b));

    this.cellCenterX = new Float32Array(this.cellCount);
    this.cellCenterY = new Float32Array(this.cellCount);
    this.cellDeg = new Uint8Array(this.cellCount);
    this.adj = Array.from({ length: this.cellCount }, () => []);

    for (let i = 0; i < this.cellCount; i++) {
      const c = map.cells[i];
      this.cellCenterX[i] = (c.x + 0.5) * CELL;
      this.cellCenterY[i] = (c.y + 0.5) * CELL;
      const nbs = this.adj[i];
      if (!c.walls[0] && c.y > 0) nbs.push(i - this.cols);
      if (!c.walls[1] && c.x < this.cols - 1) nbs.push(i + 1);
      if (!c.walls[2] && c.y < this.rows - 1) nbs.push(i + this.cols);
      if (!c.walls[3] && c.x > 0) nbs.push(i - 1);
      this.cellDeg[i] = nbs.length;
    }

    this.cellOpen = new Uint8Array(this.cellCount);
    this.cellLoop = new Uint8Array(this.cellCount);
    const seen = new Int16Array(this.cellCount).fill(-1);
    for (let i = 0; i < this.cellCount; i++) {
      seen[i] = i;
      let open = 0;
      const nbs1 = this.adj[i];
      const c = map.cells[i];
      this.cellLoop[i] = (!c.walls[0] || !c.walls[2]) && (!c.walls[1] || !c.walls[3]) ? 1 : 0;
      for (let a = 0; a < nbs1.length; a++) {
        const u = nbs1[a];
        if (seen[u] !== i) {
          seen[u] = i;
          open++;
        }
        const nbs2 = this.adj[u];
        for (let b = 0; b < nbs2.length; b++) {
          const v = nbs2[b];
          if (seen[v] !== i) {
            seen[v] = i;
            open++;
          }
        }
      }
      this.cellOpen[i] = open;
    }

    this.distCache = Array(this.cellCount).fill(null);
    this.nextCache = Array(this.cellCount).fill(null);
    this.bfsQueue = new Int16Array(this.cellCount);
  }

  private ensureTargetBFS(target: number): void {
    if (this.distCache[target] !== null) return;
    const dist = new Int16Array(this.cellCount).fill(999);
    const next = new Int16Array(this.cellCount).fill(-1);
    const q = this.bfsQueue;
    let head = 0;
    let tail = 0;
    q[tail++] = target;
    dist[target] = 0;
    next[target] = target;
    while (head < tail) {
      const cur = q[head++];
      const cd = dist[cur];
      const nbs = this.adj[cur];
      for (let k = 0; k < nbs.length; k++) {
        const nb = nbs[k];
        if (dist[nb] === 999) {
          dist[nb] = cd + 1;
          next[nb] = cur;
          q[tail++] = nb;
        }
      }
    }
    this.distCache[target] = dist;
    this.nextCache[target] = next;
  }

  cellAt(x: number, y: number): number {
    const cx = clamp(Math.floor(x / CELL), 0, this.cols - 1);
    const cy = clamp(Math.floor(y / CELL), 0, this.rows - 1);
    return cy * this.cols + cx;
  }

  cellDist(from: number, to: number): number {
    if (from === to) return 0;
    if (this.distCache[to] !== null) return this.distCache[to]![from];
    if (this.distCache[from] !== null) return this.distCache[from]![to];
    this.ensureTargetBFS(to);
    return this.distCache[to]![from];
  }

  nextCell(from: number, to: number): number {
    if (from === to) return from;
    this.ensureTargetBFS(to);
    return this.nextCache[to]![from];
  }

  private nextStamp(): number {
    this.stamp++;
    if (this.stamp >= 0x3fffffff) {
      this.visitStamp.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  firstWallT(x: number, y: number, dx: number, dy: number, radius = SHELL_RADIUS): number {
    const stamp = this.nextStamp();
    let cx = clamp(Math.floor(x / CELL), 0, this.cols - 1);
    let cy = clamp(Math.floor(y / CELL), 0, this.rows - 1);
    const endCx = clamp(Math.floor((x + dx) / CELL), 0, this.cols - 1);
    const endCy = clamp(Math.floor((y + dy) / CELL), 0, this.rows - 1);

    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;

    let tMaxX = stepX !== 0 ? ((stepX > 0 ? (cx + 1) * CELL : cx * CELL) - x) / dx : 1e30;
    let tMaxY = stepY !== 0 ? ((stepY > 0 ? (cy + 1) * CELL : cy * CELL) - y) / dy : 1e30;
    const tDeltaX = stepX !== 0 ? Math.abs(CELL / dx) : 1e30;
    const tDeltaY = stepY !== 0 ? Math.abs(CELL / dy) : 1e30;

    let bestT = 2;
    let bestNx = 0;
    let bestNy = 0;
    let found = false;

    const maxSteps = this.cols + this.rows + 4;
    for (let step = 0; step < maxSteps; step++) {
      const bucket = this.rayCellWalls[cy * this.cols + cx];
      for (let i = 0; i < bucket.length; i++) {
        const wid = bucket[i];
        if (this.visitStamp[wid] === stamp) continue;
        this.visitStamp[wid] = stamp;
        const t = fastSweepWall(x, y, dx, dy, this.walls[wid], radius);
        if (t >= 0 && t < bestT) {
          bestT = t;
          bestNx = gHitNx;
          bestNy = gHitNy;
          found = true;
        }
      }

      if (cx === endCx && cy === endCy) break;
      const nextT = tMaxX < tMaxY ? tMaxX : tMaxY;
      if (found && nextT > bestT + 1e-6) break;

      if (tMaxX < tMaxY) {
        tMaxX += tDeltaX;
        cx += stepX;
        if (cx < 0 || cx >= this.cols) break;
      } else {
        tMaxY += tDeltaY;
        cy += stepY;
        if (cy < 0 || cy >= this.rows) break;
      }
    }

    if (!found) return -1;
    gHitNx = bestNx;
    gHitNy = bestNy;
    return bestT;
  }

  hasLOS(ax: number, ay: number, bx: number, by: number, radius = 5): boolean {
    return this.firstWallT(ax, ay, bx - ax, by - ay, radius) < 0;
  }

  tankHitsWall(x: number, y: number, angle: number): boolean {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const bucket = this.tankCellWalls[this.cellAt(x, y)];
    for (let i = 0; i < bucket.length; i++) {
      if (fastTankWall(x, y, cos, sin, this.walls[bucket[i]])) return true;
    }
    return false;
  }

  canPlaceTankXYA(x: number, y: number, angle: number, selfId: number, tanks: readonly Tank[]): boolean {
    if (this.tankHitsWall(x, y, angle)) return false;
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i];
      if (t.id === selfId || !t.alive) continue;
      const dx = t.x - x;
      const dy = t.y - y;
      if (dx * dx + dy * dy < (TANK_BOUND_RADIUS * 2) ** 2) {
        if (tanksOverlap(t, { x, y, angle })) return false;
      }
    }
    return true;
  }

  /** Fast O(1) distance-to-nearest-solid-wall inside current cell (detects wall hugging & corner pins) */
  wallHugPenalty(x: number, y: number): number {
    const cellIdx = this.cellAt(x, y);
    const c = this.map.cells[cellIdx];
    const lx = x - c.x * CELL;
    const ly = y - c.y * CELL;
    let pen = 0;
    if (c.walls[0] && ly < 23) pen += 23 - ly;
    if (c.walls[2] && CELL - ly < 23) pen += 23 - (CELL - ly);
    if (c.walls[3] && lx < 23) pen += 23 - lx;
    if (c.walls[1] && CELL - lx < 23) pen += 23 - (CELL - lx);
    return pen;
  }

  /** Zero-allocation honest tank stepper for MPC rollout (never hallucinates wall-pin rotation teleports!) */
  stepTankFast(
    pose: Pose,
    steer: number,
    throttle: number,
    dt: number,
    selfId: number,
    nearTanks: readonly Tank[],
    maxStepPx = 6.5,
  ): void {
    const dAngle = steer * TURN * dt;
    if (Math.abs(dAngle) > 1e-6) {
      const steps = Math.max(1, Math.ceil(Math.abs(dAngle) / 0.16));
      const step = dAngle / steps;
      for (let s = 0; s < steps; s++) {
        const na = pose.angle + step;
        if (this.canPlaceTankXYA(pose.x, pose.y, na, selfId, nearTanks)) {
          pose.angle = na;
        } else {
          break;
        }
      }
    }

    const dist = throttle * SPEED * dt;
    if (Math.abs(dist) > 1e-6) {
      const dx = Math.cos(pose.angle) * dist;
      const dy = Math.sin(pose.angle) * dist;
      const steps = Math.max(1, Math.ceil(Math.abs(dist) / maxStepPx));
      const sx = dx / steps;
      const sy = dy / steps;
      for (let s = 0; s < steps; s++) {
        if (this.canPlaceTankXYA(pose.x + sx, pose.y + sy, pose.angle, selfId, nearTanks)) {
          pose.x += sx;
          pose.y += sy;
          continue;
        }
        if (this.canPlaceTankXYA(pose.x + sx, pose.y, pose.angle, selfId, nearTanks)) pose.x += sx;
        if (this.canPlaceTankXYA(pose.x, pose.y + sy, pose.angle, selfId, nearTanks)) pose.y += sy;
      }
    }
  }
}

function fastPointToTankDist(px: number, py: number, tx: number, ty: number, tAngle: number): number {
  const c = Math.cos(tAngle);
  const s = Math.sin(tAngle);
  const dx = px - tx;
  const dy = py - ty;
  const lx = dx * c + dy * s;
  const ly = -dx * s + dy * c;
  const hx = lx - clamp(lx, -16, 15);
  const hy = ly - clamp(ly, -14, 14);
  const dHull = Math.hypot(hx, hy);
  const bx = lx - clamp(lx, 0, 25);
  const by = ly - clamp(ly, -3, 3);
  const dBarrel = Math.hypot(bx, by);
  return dHull < dBarrel ? dHull : dBarrel;
}

function segmentHitsMovingTank(
  seg: HazardSeg,
  tStart: number,
  tEnd: number,
  p0: Readonly<Pose>,
  p1: Readonly<Pose>,
  extraRadius = 0,
): number {
  const ov0 = tStart > seg.t0 ? tStart : seg.t0;
  const ov1 = tEnd < seg.t1 ? tEnd : seg.t1;
  if (ov1 <= ov0 + 1e-7) return -1;

  const dtSeg = ov1 - ov0;
  const bx0 = seg.x0 + seg.vx * (ov0 - seg.t0);
  const by0 = seg.y0 + seg.vy * (ov0 - seg.t0);
  const bdx = seg.vx * dtSeg;
  const bdy = seg.vy * dtSeg;

  const fullDt = tEnd - tStart;
  const f0 = fullDt > EPS ? (ov0 - tStart) / fullDt : 0;
  const f1 = fullDt > EPS ? (ov1 - tStart) / fullDt : 1;
  const tx0 = p0.x + (p1.x - p0.x) * f0;
  const ty0 = p0.y + (p1.y - p0.y) * f0;
  const tx1 = p0.x + (p1.x - p0.x) * f1;
  const ty1 = p0.y + (p1.y - p0.y) * f1;

  const rad = seg.radius + extraRadius;
  const pad = TANK_BOUND_RADIUS + rad + 2;
  const tMinX = (tx0 < tx1 ? tx0 : tx1) - pad;
  const tMaxX = (tx0 > tx1 ? tx0 : tx1) + pad;
  const tMinY = (ty0 < ty1 ? ty0 : ty1) - pad;
  const tMaxY = (ty0 > ty1 ? ty0 : ty1) + pad;
  const bx1 = bx0 + bdx;
  const by1 = by0 + bdy;
  if (
    (bx0 > bx1 ? bx0 : bx1) < tMinX ||
    (bx0 < bx1 ? bx0 : bx1) > tMaxX ||
    (by0 > by1 ? by0 : by1) < tMinY ||
    (by0 < by1 ? by0 : by1) > tMaxY
  ) {
    return -1;
  }

  const midAngle = p0.angle + angleDiff(p1.angle, p0.angle) * (0.5 * (f0 + f1));
  const hit = fastSweepTank(bx0, by0, bdx - (tx1 - tx0), bdy - (ty1 - ty0), tx0, ty0, midAngle, rad);
  return hit >= 0 ? ov0 + hit * dtSeg : -1;
}

function segmentClearanceToTank(
  seg: HazardSeg,
  tStart: number,
  tEnd: number,
  p0: Readonly<Pose>,
  p1: Readonly<Pose>,
): number {
  const ov0 = tStart > seg.t0 ? tStart : seg.t0;
  const ov1 = tEnd < seg.t1 ? tEnd : seg.t1;
  if (ov1 <= ov0 + 1e-7) return 999;
  const dtSeg = ov1 - ov0;
  const bx0 = seg.x0 + seg.vx * (ov0 - seg.t0);
  const by0 = seg.y0 + seg.vy * (ov0 - seg.t0);
  const fullDt = tEnd - tStart;
  const f0 = fullDt > EPS ? (ov0 - tStart) / fullDt : 0;
  const f1 = fullDt > EPS ? (ov1 - tStart) / fullDt : 1;
  const tx0 = p0.x + (p1.x - p0.x) * f0;
  const ty0 = p0.y + (p1.y - p0.y) * f0;
  const tx1 = p0.x + (p1.x - p0.x) * f1;
  const ty1 = p0.y + (p1.y - p0.y) * f1;
  const bx1 = bx0 + seg.vx * dtSeg;
  const by1 = by0 + seg.vy * dtSeg;
  const pad = 75;
  if (
    (bx0 > bx1 ? bx0 : bx1) < (tx0 < tx1 ? tx0 : tx1) - pad ||
    (bx0 < bx1 ? bx0 : bx1) > (tx0 > tx1 ? tx0 : tx1) + pad ||
    (by0 > by1 ? by0 : by1) < (ty0 < ty1 ? ty0 : ty1) - pad ||
    (by0 < by1 ? by0 : by1) > (ty0 > ty1 ? ty0 : ty1) + pad
  ) {
    return 999;
  }

  const rvx = seg.vx - (tx1 - tx0) / dtSeg;
  const rvy = seg.vy - (ty1 - ty0) / dtSeg;
  const rx = bx0 - tx0;
  const ry = by0 - ty0;
  const vSq = rvx * rvx + rvy * rvy;
  const u = vSq > EPS ? clamp(-(rx * rvx + ry * rvy) / vSq, 0, dtSeg) : 0;
  const px = bx0 + seg.vx * u;
  const py = by0 + seg.vy * u;
  const frac = fullDt > EPS ? (ov0 + u - tStart) / fullDt : 0.5;
  const ttx = p0.x + (p1.x - p0.x) * frac;
  const tty = p0.y + (p1.y - p0.y) * frac;
  const tta = p0.angle + angleDiff(p1.angle, p0.angle) * frac;
  return Math.max(0, fastPointToTankDist(px, py, ttx, tty, tta) - seg.radius);
}

function tankHitsBeam(pose: Readonly<Pose>, path: readonly Point[], radius: number): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    if (fastSweepTank(a.x, a.y, b.x - a.x, b.y - a.y, pose.x, pose.y, pose.angle, radius) >= 0) {
      return true;
    }
  }
  return false;
}

function distToBeam(pose: Readonly<Pose>, path: readonly Point[]): number {
  let best = 1e30;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const dSq = pointSegDistSq(pose.x, pose.y, a.x, a.y, b.x, b.y);
    if (dSq < best) best = dSq;
  }
  return Math.sqrt(best);
}

function solveInterceptTime(
  mx: number,
  my: number,
  tx: number,
  ty: number,
  vx: number,
  vy: number,
  s: number,
): number | null {
  const rx = tx - mx;
  const ry = ty - my;
  const a = vx * vx + vy * vy - s * s;
  const b = 2 * (rx * vx + ry * vy);
  const c = rx * rx + ry * ry;
  if (Math.abs(a) < 1e-6) {
    if (Math.abs(b) < 1e-6) return null;
    const t = -c / b;
    return t > 0 ? t : null;
  }
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t1 = (-b - sqrtD) / (2 * a);
  const t2 = (-b + sqrtD) / (2 * a);
  let best: number | null = null;
  if (t1 > 0) best = t1;
  if (t2 > 0 && (best === null || t2 < best)) best = t2;
  return best;
}

/**
 * Combat-aware closed-loop heading controller:
 * When `preferFaceAngle` is provided, automatically chooses Reverse vs Forward so our gun barrel
 * stays pointed toward the threat instead of exposing our helpless back!
 */
function closedLoopHeadingControls(
  curAngle: number,
  targetHeading: number,
  allowReverse: boolean,
  dt: number,
  forceDir: -1 | 0 | 1 = 0,
  preferFaceAngle: number | null = null,
  stopTurnThresh = 1.05,
): { steer: number; throttle: number } {
  const dFwd = angleDiff(targetHeading, curAngle);
  const dRev = angleDiff(targetHeading + Math.PI, curAngle);
  let useRev = false;
  if (forceDir === -1) useRev = true;
  else if (forceDir === 1) useRev = false;
  else if (allowReverse) {
    if (preferFaceAngle !== null) {
      // Strongly prefer keeping gun pointed toward threat (forward when closing, reverse when kiting!)
      const fwdCost = Math.abs(dFwd) * 0.7 + Math.abs(angleDiff(targetHeading, preferFaceAngle)) * 1.35;
      const revCost = Math.abs(dRev) * 0.7 + Math.abs(angleDiff(targetHeading + Math.PI, preferFaceAngle)) * 1.35;
      useRev = revCost < fwdCost;
    } else {
      useRev = Math.abs(dRev) < Math.abs(dFwd) - 0.1;
    }
  }

  const diff = useRev ? dRev : dFwd;
  const maxTurn = TURN * dt;
  const steer = clamp(diff / Math.max(maxTurn, STEP_TURN * 2), -1, 1);
  const throttle = Math.abs(diff) > stopTurnThresh ? 0 : useRev ? -1 : 1;
  return { steer, throttle };
}

export class ContestantBot extends AbstractPlayer {
  private spatial: SpatialMap | null = null;
  private mapSeed = '';
  private mem: CachedMemory = this.freshMemory();

  constructor() {
    super(CONTEST_PROFILE);
    warmJit();
  }

  private freshMemory(): CachedMemory {
    return {
      lastGoalCell: -1,
      goalLockUntil: 0,
      lastKiteCell: -1,
      kiteLockUntil: 0,
      lastTargetId: -1,
      targetLockUntil: 0,
      stuckUntil: 0,
      stuckTurnDir: 1,
      lastSteer: 0,
      lastThrottle: 0,
      lastMoveDirX: 0,
      lastMoveDirY: 0,
      lastDecisionTick: -100,
      cachedShot: null,
      cachedShotTick: -100,
      lastKnownGoodAngles: [],
      recentShotOnEnemy: new Map(),
    };
  }

  override decide(context: PlayerContext): Decision {
    const tDecideStart = performance.now();
    const world = context.observe();
    const { self, map } = world;
    if (!self.alive) return { segments: [{ ticks: 4 }] };

    if (!this.spatial || this.mapSeed !== map.seed) {
      this.spatial = new SpatialMap(map);
      this.mapSeed = map.seed;
      this.mem = this.freshMemory();
      if (context.tick === 0 && world.bullets.length === 0) {
        const myCell = this.spatial.cellAt(self.x, self.y);
        const nbs = this.spatial.adj[myCell];
        const nextC = nbs.length > 0 ? nbs[0] : myCell;
        const targetAng = Math.atan2(
          this.spatial.cellCenterY[nextC] - self.y,
          this.spatial.cellCenterX[nextC] - self.x,
        );
        const ctrl = closedLoopHeadingControls(self.angle, targetAng, true, 4 * TICK_DT);
        return { segments: [{ ticks: 4, steer: ctrl.steer, throttle: ctrl.throttle }] };
      }
    }
    const smap = this.spatial;

    if (self.charging) {
      const waitTicks = clamp(Math.ceil(self.charging.left * TICK_RATE), 1, 4);
      const useKit = this.shouldUseKitWhileCharging(world, smap);
      return {
        segments: [
          {
            ticks: waitTicks,
            steer: 0,
            throttle: 0,
            ...(useKit ? { use: 'once' as const } : {}),
          },
        ],
      };
    }

    if (self.stuck > 0.55 && context.tick > this.mem.stuckUntil) {
      this.mem.stuckUntil = context.tick + 22;
      this.mem.stuckTurnDir = -this.mem.stuckTurnDir;
    }

    const { hazards, beams, fragThreats, dangerousBulletNear, chasingHoming } = this.buildHazards(world, smap);
    const fragDetonate = this.checkMyFragDetonation(world, smap);
    const navGoal = this.chooseNavigationGoal(world, smap, context.tick, hazards, chasingHoming);

    const hasMyFragInFlight = world.bullets.some(
      (b) => b.kind === 'frag' && b.owner === self.id && b.primed,
    );
    let bestShot: ShotCandidate | null = null;
    if (!hasMyFragInFlight && !fragDetonate && this.canConsiderFiring(world)) {
      if (self.cooldown > 0.14 && this.mem.cachedShot && context.tick - this.mem.cachedShotTick <= 8) {
        bestShot = this.mem.cachedShot;
      } else {
        bestShot = this.findBestShot(world, smap, context.tick, hazards, beams, tDecideStart);
        this.mem.cachedShot = bestShot;
        this.mem.cachedShotTick = context.tick;
        if (bestShot) {
          this.mem.lastKnownGoodAngles.unshift(bestShot.angle);
          if (this.mem.lastKnownGoodAngles.length > 5) this.mem.lastKnownGoodAngles.pop();
        }
      }
    }

    return this.planMovementAndCombat(
      world,
      smap,
      context.tick,
      hazards,
      beams,
      fragThreats,
      dangerousBulletNear,
      chasingHoming,
      navGoal,
      bestShot,
      fragDetonate,
      hasMyFragInFlight,
      tDecideStart,
    );
  }

  private canConsiderFiring(world: BotContext): boolean {
    const { self, match, rules } = world;
    const infAmmo = match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration;
    if (self.powerShots <= 0 && !infAmmo && self.ammo <= 0) return false;
    return true;
  }

  private buildHazards(
    world: BotContext,
    smap: SpatialMap,
  ): {
    hazards: HazardSeg[];
    beams: BeamThreat[];
    fragThreats: FragBurstThreat[];
    dangerousBulletNear: boolean;
    chasingHoming: BulletObservation | null;
  } {
    const { self, tanks, enemies, bullets } = world;
    const hazards: HazardSeg[] = [];
    const beams: BeamThreat[] = [];
    const fragThreats: FragBurstThreat[] = [];
    let dangerousBulletNear = false;
    let chasingHoming: BulletObservation | null = null;
    let closestHomingDist = Infinity;

    const aegisLeft = self.aegis ?? 0;
    const magnetLeft = self.magnet ?? 0;

    for (const t of tanks) {
      if (!t.alive || !t.charging || t.charging.path.length < 2) continue;
      const isRail = t.charging.weapon === 'rail';
      if (isRail && t.id === self.id) continue;
      beams.push({
        points: t.charging.path,
        left: t.charging.left,
        radius: t.charging.radius ?? (isRail ? WEAPONS.rail.radius : SHELL_RADIUS),
        isRail,
        owner: t.id,
      });
    }

    const magnetHolders = tanks.filter((t) => t.alive && t.magnet !== undefined && t.magnet > 0);
    const HORIZON = 1.85;

    for (let bi = 0; bi < bullets.length; bi++) {
      const b = bullets[bi];
      const dSelf = Math.hypot(b.x - self.x, b.y - self.y);

      if (
        !(b.owner === self.id && b.bounces === 0) &&
        b.held !== self.id &&
        dSelf < DEFENCES.magnet.reach - 3 &&
        smap.firstWallT(self.x, self.y, b.x - self.x, b.y - self.y, 0) < 0
      ) {
        dangerousBulletNear = true;
      }

      if (b.held === self.id) continue;

      if (b.kind === 'homing' && b.owner !== self.id && !self.camo && aegisLeft < 0.8 && magnetLeft < 0.8) {
        const ownerTeam = tanks[b.owner]?.team;
        if (ownerTeam !== self.team) {
          let closestOther = Infinity;
          for (const tk of tanks) {
            if (!tk.alive || tk.id === b.owner || tk.team === ownerTeam || tk.id === self.id || tk.camo) continue;
            const d = Math.hypot(tk.x - b.x, tk.y - b.y);
            if (d < closestOther) closestOther = d;
          }
          if ((dSelf < closestOther + 65 || dSelf < 380) && dSelf < closestHomingDist) {
            closestHomingDist = dSelf;
            chasingHoming = b;
          }
        }
      }

      const speed = Math.hypot(b.vx, b.vy) || SHELL_SPEED;
      const maxReach = Math.min(HORIZON, b.life) * speed + 55;
      if (b.kind !== 'homing' && b.kind !== 'frag' && dSelf > maxReach + 140) continue;

      if (b.kind === 'frag') {
        const fuse = b.fuse ?? 0;
        if (fuse <= HORIZON) {
          const burstPos = this.advanceSimpleBullet(b.x, b.y, b.vx, b.vy, fuse, smap);
          fragThreats.push({ x: burstPos.x, y: burstPos.y, time: fuse, primed: Boolean(b.primed), owner: b.owner });
        }
        if (b.primed && b.owner !== self.id) {
          const ownerTank = tanks[b.owner];
          if (ownerTank?.alive && ownerTank.cooldown < 0.35 && dSelf < 215) {
            fragThreats.push({
              x: b.x,
              y: b.y,
              time: Math.max(0.02, ownerTank.cooldown),
              primed: true,
              owner: b.owner,
            });
          }
        }
      }

      if (b.kind === 'homing' || b.held !== undefined) {
        this.traceSteeredBullet(b, smap, tanks, magnetHolders, self, 2.0, aegisLeft, magnetLeft, hazards);
      } else {
        this.traceLinearBullet(b, smap, self, HORIZON, aegisLeft, magnetLeft, hazards);
      }
    }

    // Virtual predictive bullets (V12-proven 215px crossfire shield in FFA/2v2/1v3 & vs charging enemies;
    // tighter in pure 1v1 vs passive targets OR endgame anti-draw closeout so we execute instead of drawing!)
    if (aegisLeft < 0.4 && magnetLeft < 0.4) {
      const { match, rules } = world;
      const timeLeftH = Math.max(0, rules.roundDuration - match.elapsed);
      const infAmmoH = match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration;
      const endgameCloseNow = infAmmoH && ((enemies.length === 1 && timeLeftH < 36) || (enemies.length === 2 && timeLeftH < 22));
      const livingMatesH = tanks.filter((t) => t.alive && t.team === self.team && t.id !== self.id).length;
      const isPure1v1 = enemies.length === 1 && livingMatesH === 0;
      const isManAdv = enemies.length === 1 && livingMatesH >= 1;
      for (let ei = 0; ei < enemies.length; ei++) {
        const e = enemies[ei];
        if (e.camo || e.charging || e.cooldown > 0.24) continue;
        if (e.ammo <= 0 && e.powerShots <= 0) continue;
        const d = Math.hypot(self.x - e.x, self.y - e.y);
        if (d > 215) continue;
        if (endgameCloseNow && d > 85) continue;
        if (isManAdv && d > 125) continue;
        const eClosing = ((self.x - e.x) * e.vx + (self.y - e.y) * e.vy) / (d || 1);
        if (isPure1v1 && eClosing < 10 && d > 140) continue;
        const toSelf = Math.atan2(self.y - e.y, self.x - e.x);
        const aimErr = Math.abs(angleDiff(e.angle, toSelf));
        if (aimErr > 0.68) continue;
        if (!smap.hasLOS(e.x, e.y, self.x, self.y, 3.0)) continue;
        const fireAng = aimErr < 0.22 ? e.angle : toSelf;
        const m = muzzlePosition(e, fireAng);
        if (smap.firstWallT(e.x, e.y, m.x - e.x, m.y - e.y, SHELL_RADIUS) >= 0) continue;
        const vx = Math.cos(fireAng) * SHELL_SPEED;
        const vy = Math.sin(fireAng) * SHELL_SPEED;
        const tStart = Math.max(0.015, e.cooldown, Math.max(0, aimErr - 0.1) / TURN);
        const dur = Math.min(1.0, (d + 55) / SHELL_SPEED);
        const hitT = smap.firstWallT(m.x, m.y, vx * dur, vy * dur, SHELL_RADIUS);
        const frac = hitT >= 0 ? hitT : 1;
        const ex = m.x + vx * dur * frac;
        const ey = m.y + vy * dur * frac;
        hazards.push({
          x0: m.x,
          y0: m.y,
          vx,
          vy,
          t0: tStart,
          t1: tStart + dur * frac,
          minX: m.x < ex ? m.x : ex,
          maxX: m.x > ex ? m.x : ex,
          minY: m.y < ey ? m.y : ey,
          maxY: m.y > ey ? m.y : ey,
          owner: e.id,
          bounces: 0,
          isVirtual: true,
          isHoming: false,
          radius: SHELL_RADIUS + 2.5,
          weight: d < 120 ? 0.8 : 0.45,
        });
      }
    }

    return { hazards, beams, fragThreats, dangerousBulletNear, chasingHoming };
  }

  private advanceSimpleBullet(
    x: number,
    y: number,
    vx: number,
    vy: number,
    time: number,
    smap: SpatialMap,
  ): Point {
    let cx = x;
    let cy = y;
    let cvx = vx;
    let cvy = vy;
    let rem = time;
    for (let bounce = 0; bounce < 8 && rem > 1e-5; bounce++) {
      const dx = cvx * rem;
      const dy = cvy * rem;
      const hitT = smap.firstWallT(cx, cy, dx, dy, SHELL_RADIUS);
      if (hitT < 0) return { x: cx + dx, y: cy + dy };
      const nx = gHitNx;
      const ny = gHitNy;
      cx += dx * hitT + nx * 0.02;
      cy += dy * hitT + ny * 0.02;
      const ns = cvx * nx + cvy * ny;
      cvx -= 2 * ns * nx;
      cvy -= 2 * ns * ny;
      rem *= 1 - hitT;
    }
    return { x: cx, y: cy };
  }

  private traceLinearBullet(
    b: BulletObservation,
    smap: SpatialMap,
    self: Readonly<Tank>,
    horizon: number,
    aegisLeft: number,
    magnetLeft: number,
    out: HazardSeg[],
  ): void {
    let x = b.x;
    let y = b.y;
    let vx = b.vx;
    let vy = b.vy;
    let t = 0;
    let bounces = b.bounces;
    const maxTime = Math.min(horizon, b.life, b.kind === 'frag' ? (b.fuse ?? horizon) : horizon);
    const grace = b.grace ?? 0;

    for (let seg = 0; seg < 8 && t < maxTime - 1e-5; seg++) {
      const rem = maxTime - t;
      const dx = vx * rem;
      const dy = vy * rem;
      const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
      const nx = gHitNx;
      const ny = gHitNy;
      const frac = hitT >= 0 ? hitT : 1;
      const segDt = rem * frac;
      const t1 = t + segDt;

      const canHitSelf =
        !(b.owner === self.id && bounces === 0) &&
        !(b.owner === self.id && grace > t1) &&
        !(aegisLeft > t1 + 0.06);

      if (canHitSelf) {
        const weight = magnetLeft > t1 + 0.15 ? 0.1 : 1.0;
        const ex = x + dx * frac;
        const ey = y + dy * frac;
        out.push({
          x0: x,
          y0: y,
          vx,
          vy,
          t0: t,
          t1,
          minX: x < ex ? x : ex,
          maxX: x > ex ? x : ex,
          minY: y < ey ? y : ey,
          maxY: y > ey ? y : ey,
          owner: b.owner,
          bounces,
          isVirtual: false,
          isHoming: false,
          radius: SHELL_RADIUS,
          weight,
        });
      }

      if (hitT < 0) break;
      x += dx * hitT + nx * 0.02;
      y += dy * hitT + ny * 0.02;
      const ns = vx * nx + vy * ny;
      vx -= 2 * ns * nx;
      vy -= 2 * ns * ny;
      bounces++;
      t = t1;
      if (bounces > 18) break;
    }
  }

  private traceSteeredBullet(
    b: BulletObservation,
    smap: SpatialMap,
    tanks: readonly Tank[],
    magnetHolders: readonly Tank[],
    self: Readonly<Tank>,
    horizon: number,
    aegisLeft: number,
    magnetLeft: number,
    out: HazardSeg[],
  ): void {
    let x = b.x;
    let y = b.y;
    let vx = b.vx;
    let vy = b.vy;
    let age = b.age;
    let bounces = b.bounces;
    let held = b.held;
    let spin: 1 | -1 = b.spin ?? 1;
    let owner = b.owner;
    let grace = b.grace ?? 0;

    const maxTime = Math.min(horizon, b.life);
    const stepDt = 1 / 18;
    let t = 0;

    while (t < maxTime - 1e-5) {
      const dt = Math.min(stepDt, maxTime - t);
      let holder: Tank | null = null;
      if (held !== undefined) {
        const cur = magnetHolders.find((m) => m.id === held && (m.magnet ?? 0) > t);
        if (
          cur &&
          Math.hypot(cur.x - x, cur.y - y) < DEFENCES.magnet.reach &&
          smap.firstWallT(cur.x, cur.y, x - cur.x, y - cur.y, 0) < 0
        ) {
          holder = cur;
        }
      }
      if (!holder) {
        for (let mi = 0; mi < magnetHolders.length; mi++) {
          const m = magnetHolders[mi];
          if ((m.magnet ?? 0) <= t) continue;
          if (owner === m.id && bounces === 0) continue;
          if (
            Math.hypot(m.x - x, m.y - y) < DEFENCES.magnet.reach &&
            smap.firstWallT(m.x, m.y, x - m.x, y - m.y, 0) < 0
          ) {
            holder = m;
            break;
          }
        }
      }

      if (holder) {
        if (held !== holder.id) {
          held = holder.id;
          owner = holder.id;
          spin = spinOf({ x, y, vx, vy }, holder);
          grace = 0;
        }
        const steered = magnetSteer({ x, y, vx, vy }, holder, spin, dt);
        vx = steered.vx;
        vy = steered.vy;
      } else if (held !== undefined) {
        held = undefined;
        grace = DEFENCES.magnet.grace;
        bounces = 0;
        age = 0;
      } else if (grace > 0) {
        grace = Math.max(0, grace - dt);
      }

      if (b.kind === 'homing' && !holder && age >= WEAPONS.homing.delay) {
        const ownerTeam = tanks[owner]?.team;
        let target: Tank | null = null;
        let bestD = Infinity;
        for (let ti = 0; ti < tanks.length; ti++) {
          const tk = tanks[ti];
          if (!tk.alive || tk.id === owner || tk.team === ownerTeam || tk.camo) continue;
          const d = Math.hypot(tk.x - x, tk.y - y);
          if (d < bestD) {
            bestD = d;
            target = tk;
          }
        }
        if (target) {
          const bc = smap.cellAt(x, y);
          const tc = smap.cellAt(target.x, target.y);
          let wx = target.x;
          let wy = target.y;
          if (smap.cellDist(bc, tc) > 1) {
            const nc = smap.nextCell(bc, tc);
            if (nc >= 0) {
              wx = smap.cellCenterX[nc];
              wy = smap.cellCenterY[nc];
            }
          }
          const heading = Math.atan2(vy, vx);
          const wanted = Math.atan2(wy - y, wx - x);
          const turnAmt = clamp(
            angleDiff(wanted, heading),
            -WEAPONS.homing.turn * dt,
            WEAPONS.homing.turn * dt,
          );
          const spd = Math.hypot(vx, vy);
          vx = Math.cos(heading + turnAmt) * spd;
          vy = Math.sin(heading + turnAmt) * spd;
        }
      }

      const dx = vx * dt;
      const dy = vy * dt;
      const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
      const nx = gHitNx;
      const ny = gHitNy;
      const frac = hitT >= 0 ? hitT : 1;
      const ex = x + dx * frac;
      const ey = y + dy * frac;
      const t1 = t + dt * frac;

      const canHitSelf =
        held !== self.id &&
        !(owner === self.id && (bounces === 0 || grace > 0)) &&
        aegisLeft <= t1 + 0.06;

      if (canHitSelf) {
        const weight = magnetLeft > t1 + 0.15 ? 0.1 : 1.0;
        out.push({
          x0: x,
          y0: y,
          vx,
          vy,
          t0: t,
          t1,
          minX: x < ex ? x : ex,
          maxX: x > ex ? x : ex,
          minY: y < ey ? y : ey,
          maxY: y > ey ? y : ey,
          owner,
          bounces,
          isVirtual: false,
          isHoming: b.kind === 'homing',
          radius: SHELL_RADIUS,
          weight,
        });
      }

      if (hitT >= 0) {
        x = ex + nx * 0.02;
        y = ey + ny * 0.02;
        const ns = vx * nx + vy * ny;
        vx -= 2 * ns * nx;
        vy -= 2 * ns * ny;
        if (!holder) bounces++;
      } else {
        x = ex;
        y = ey;
      }
      age += dt * frac;
      t = t1;
    }
  }

  private checkMyFragDetonation(world: BotContext, smap: SpatialMap): boolean {
    const { self, tanks, bullets } = world;
    if (self.cooldown > 0.02) return false;
    const myFrag = bullets.find((b) => b.kind === 'frag' && b.owner === self.id && b.primed);
    if (!myFrag) return false;

    const shardRange = WEAPONS.frag.shardSpeed * WEAPONS.frag.shardLife;
    let enemyHits = 0;
    let selfRisk = false;
    let mateRisk = false;

    for (let i = 0; i < WEAPONS.frag.shards; i++) {
      const ang = (i / WEAPONS.frag.shards) * TWO_PI;
      let sx = myFrag.x;
      let sy = myFrag.y;
      let vx = Math.cos(ang);
      let vy = Math.sin(ang);
      let rem = shardRange;

      for (let bounce = 0; bounce <= 3 && rem > 1; bounce++) {
        const dx = vx * rem;
        const dy = vy * rem;
        const hitT = smap.firstWallT(sx, sy, dx, dy, SHELL_RADIUS);
        const nx = gHitNx;
        const ny = gHitNy;
        let first = hitT >= 0 ? hitT : 1;
        let hitTank: Tank | null = null;

        for (let ti = 0; ti < tanks.length; ti++) {
          const tk = tanks[ti];
          if (!tk.alive) continue;
          if (tk.team !== self.team && tk.camo) continue;
          const estTime = (shardRange - rem + first * rem) / WEAPONS.frag.shardSpeed;
          if (tk.id === self.id) {
            const htS0 = fastSweepTank(sx, sy, dx, dy, self.x, self.y, self.angle, SHELL_RADIUS + 13.0);
            const ptS = Math.min(0.4, estTime);
            const htS1 = fastSweepTank(sx, sy, dx, dy, self.x + self.vx * ptS, self.y + self.vy * ptS, self.angle, SHELL_RADIUS + 11.0);
            const htS = htS0 >= 0 && htS1 >= 0 ? Math.min(htS0, htS1) : htS0 >= 0 ? htS0 : htS1;
            if (htS >= 0 && htS < first) {
              first = htS;
              hitTank = tk;
            }
          } else {
            const px = tk.x + tk.vx * Math.min(0.25, estTime * 0.5);
            const py = tk.y + tk.vy * Math.min(0.25, estTime * 0.5);
            const ht = fastSweepTank(sx, sy, dx, dy, px, py, tk.angle, SHELL_RADIUS + (tk.team === self.team ? 7.0 : 0));
            if (ht >= 0 && ht < first) {
              first = ht;
              hitTank = tk;
            }
          }
        }

        if (hitTank) {
          if (hitTank.id === self.id) {
            if (!self.aegis) selfRisk = true;
          } else if (hitTank.team === self.team) {
            mateRisk = true;
          } else if (!hitTank.aegis && !hitTank.magnet) {
            enemyHits++;
          }
          break;
        }
        if (hitT < 0) break;
        sx += dx * hitT + nx * 0.02;
        sy += dy * hitT + ny * 0.02;
        const ns = vx * nx + vy * ny;
        vx -= 2 * ns * nx;
        vy -= 2 * ns * ny;
        rem *= 1 - hitT;
      }
    }

    if (selfRisk || mateRisk) return false;
    if (enemyHits > 0) return true;

    const selfDist = distance(myFrag, self);
    if (selfDist > 142 || self.aegis) {
      for (const e of world.enemies) {
        if (e.camo || e.aegis || e.magnet) continue;
        const ed = distance(myFrag, e);
        const approaching = myFrag.vx * (e.x - myFrag.x) + myFrag.vy * (e.y - myFrag.y);
        // Detonate immediately at <52px OR at closest approach (<78px and no longer approaching) so frag never flies past in a 30° gap!
        if ((ed < 52 || (ed < 78 && approaching <= 20)) && smap.hasLOS(myFrag.x, myFrag.y, e.x, e.y, 2.7)) {
          const mateNear = tanks.some(
            (t) => t.alive && t.team === self.team && t.id !== self.id && distance(myFrag, t) < 115,
          );
          if (!mateNear) return true;
        }
      }
    }
    return false;
  }

  private chooseNavigationGoal(
    world: BotContext,
    smap: SpatialMap,
    tick: number,
    hazards: readonly HazardSeg[],
    chasingHoming: BulletObservation | null,
  ): NavGoal {
    const { self, tanks, enemies, powerups, match, rules } = world;
    const myCell = smap.cellAt(self.x, self.y);
    const livingMates = tanks.filter((t) => t.alive && t.team === self.team && t.id !== self.id);
    const enemyTeams = new Set(enemies.map((e) => e.team)).size;
    const timeLeft = Math.max(0, rules.roundDuration - match.elapsed);

    const is1v1 = enemies.length === 1 && livingMates.length === 0;
    const is1v3 = enemies.length >= 2 && enemyTeams === 1 && livingMates.length === 0;
    const isFFA = enemyTeams >= 2 && livingMates.length === 0;
    const isTeamMode = livingMates.length > 0;
    const hasAegis = (self.aegis ?? 0) > 0.6;

    // Nearest real enemy for combat facing stance (NEVER expose our back to a close pursuer!)
    const realEnemies = enemies.filter((e) => !e.camo);
    let nearestEnemy: Tank | null = null;
    let nearestEnemyPx = Infinity;
    for (const e of realEnemies) {
      const d = Math.hypot(e.x - self.x, e.y - self.y);
      if (d < nearestEnemyPx) {
        nearestEnemyPx = d;
        nearestEnemy = e;
      }
    }
    const combatFaceAngle =
      nearestEnemy && nearestEnemyPx < 360
        ? Math.atan2(nearestEnemy.y - self.y, nearestEnemy.x - self.x)
        : null;

    // 0. STABLE Homing Missile Kiting
    if (chasingHoming && !hasAegis) {
      const hCell = smap.cellAt(chasingHoming.x, chasingHoming.y);
      const curDistH = smap.cellDist(myCell, hCell);
      if (
        this.mem.lastKiteCell >= 0 &&
        tick < this.mem.kiteLockUntil &&
        this.mem.lastKiteCell !== myCell &&
        smap.cellDist(this.mem.lastKiteCell, hCell) > curDistH &&
        smap.cellDist(myCell, this.mem.lastKiteCell) <= 6
      ) {
        const nextStep = smap.nextCell(myCell, this.mem.lastKiteCell);
        if (nextStep >= 0 && smap.cellDist(nextStep, hCell) >= curDistH) {
          return {
            x: smap.cellCenterX[this.mem.lastKiteCell],
            y: smap.cellCenterY[this.mem.lastKiteCell],
            cell: this.mem.lastKiteCell,
            kind: 'kite',
            holdPosition: false,
            priority: 10,
            targetId: -1,
            combatFaceAngle: null,
          };
        }
      }

      let bestKiteCell = myCell;
      let bestKiteScore = -Infinity;
      const fwdX = Math.cos(self.angle);
      const fwdY = Math.sin(self.angle);

      for (let c = 0; c < smap.cellCount; c++) {
        const dm = smap.cellDist(myCell, c);
        if (dm < 2 || dm > 6) continue;
        const firstHop = smap.nextCell(myCell, c);
        if (firstHop < 0) continue;
        const hopDistH = smap.cellDist(firstHop, hCell);
        if (hopDistH < curDistH) continue;

        const dh = smap.cellDist(hCell, c);
        const cx = smap.cellCenterX[c];
        const cy = smap.cellCenterY[c];
        let sc = dh * 3.2 - dm * 0.45 + (hopDistH > curDistH ? 4.0 : 0);

        if (smap.cellDeg[c] === 1) sc -= 18.0;
        else if (smap.cellDeg[c] >= 3) sc += 4.2;
        if (smap.cellLoop[c]) sc += 3.0;
        sc += smap.cellOpen[c] * 0.55;
        if (!smap.hasLOS(cx, cy, chasingHoming.x, chasingHoming.y, 4)) sc += 3.5;

        const dirLen = Math.hypot(cx - self.x, cy - self.y) || 1;
        sc += (((cx - self.x) * fwdX + (cy - self.y) * fwdY) / dirLen) * 2.4;

        if (isFFA) {
          const dEuclid = Math.hypot(cx - chasingHoming.x, cy - chasingHoming.y);
          for (const e of enemies) {
            if (e.id === chasingHoming.owner || e.camo) continue;
            if (dEuclid > Math.hypot(e.x - chasingHoming.x, e.y - chasingHoming.y) + 40) sc += 2.5;
          }
        }
        for (const mn of world.mines) {
          if (Math.hypot(cx - mn.x, cy - mn.y) < 55) sc -= 14;
        }
        for (const e of enemies) {
          if (!e.camo && smap.cellDist(c, smap.cellAt(e.x, e.y)) <= 1) sc -= 5.0;
        }
        for (const p of powerups) {
          if (
            (p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo' || (p.type === 'shield' && !self.shield)) &&
            smap.cellAt(p.x, p.y) === c
          ) {
            sc += 10.0;
          }
        }
        if (sc > bestKiteScore) {
          bestKiteScore = sc;
          bestKiteCell = c;
        }
      }

      this.mem.lastKiteCell = bestKiteCell;
      this.mem.kiteLockUntil = tick + 90;
      return {
        x: smap.cellCenterX[bestKiteCell],
        y: smap.cellCenterY[bestKiteCell],
        cell: bestKiteCell,
        kind: 'kite',
        holdPosition: false,
        priority: 10,
        targetId: -1,
        combatFaceAngle: null,
      };
    }

    // 1. Evaluate powerups
    let bestPowerup: { p: (typeof powerups)[number]; score: number; cell: number } | null = null;
    for (const p of powerups) {
      const pCell = smap.cellAt(p.x, p.y);
      const myCellDist = smap.cellDist(myCell, pCell);
      const estTime = (myCellDist * CELL) / SPEED;
      if (estTime > p.life - 0.35) continue;

      let val = this.powerupValue(world, p.type);
      if (val <= 0) continue;

      let closestEnemyDist = 999;
      for (const e of enemies) {
        if (e.camo) continue;
        const ed = smap.cellDist(smap.cellAt(e.x, e.y), pCell);
        if (ed < closestEnemyDist) closestEnemyDist = ed;
      }
      if (!hasAegis && closestEnemyDist <= 1 && myCellDist >= 2) val *= 0.2;
      else if (!hasAegis && closestEnemyDist + 1 < myCellDist) val *= 0.42;

      for (const m of livingMates) {
        const md = smap.cellDist(smap.cellAt(m.x, m.y), pCell);
        if (md + 1 < myCellDist) val *= 0.35;
      }
      if (world.mines.some((mn) => distance(mn, p) < 42)) val *= 0.05;

      const score = val / (1 + myCellDist * 0.22);
      if (score > 1.1 && (!bestPowerup || score > bestPowerup.score)) {
        bestPowerup = { p, score, cell: pCell };
      }
    }

    // 2. Pick primary enemy target (with 2v2 focus-fire synergy!)
    const targetPool = realEnemies.length > 0 ? realEnemies : enemies;
    let primaryEnemy: Tank | null = null;
    let bestEnemyScore = -Infinity;
    for (const e of targetPool) {
      const eCell = smap.cellAt(e.x, e.y);
      const cd = smap.cellDist(myCell, eCell);
      let sc = -cd * 1.45;
      if (e.charging) sc += 6.5;
      if (!e.shield && !e.aegis) sc += 1.6;
      if (e.aegis && e.aegis > 1.2) sc -= 4.0;
      if (e.magnet && e.magnet > 1.2) sc -= 2.5;
      if (e.camo) sc -= 3.5;
      if (isTeamMode) {
        for (const m of livingMates) {
          if (smap.cellDist(smap.cellAt(m.x, m.y), eCell) <= 4) sc += 1.8;
        }
      }
      if (e.id === this.mem.lastTargetId && tick < this.mem.targetLockUntil) sc += 2.2;
      if (sc > bestEnemyScore) {
        bestEnemyScore = sc;
        primaryEnemy = e;
      }
    }

    if (primaryEnemy && primaryEnemy.id !== this.mem.lastTargetId) {
      this.mem.lastTargetId = primaryEnemy.id;
      this.mem.targetLockUntil = tick + 120;
    }

    // Aggressively farm powerups like Astra 6.3 unless an enemy is point-blank (< 2.2 cells)
    // In final endgame closeout (<36s, 1 enemy left), don't detour across the map for minor powerups!
    const inFinalCloseout =
      match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration &&
      ((enemies.length === 1 && timeLeft < 36) || (enemies.length === 2 && timeLeft < 22));
    if (bestPowerup && (bestPowerup.score > 1.35 || (!primaryEnemy && bestPowerup.score > 0.8))) {
      const pDistCells = smap.cellDist(myCell, bestPowerup.cell);
      const allowInCloseout = !inFinalCloseout || (pDistCells <= 2 && bestPowerup.score > 3.0);
      if (allowInCloseout && (nearestEnemyPx > 140 || bestPowerup.score > 3.2)) {
        return {
          x: bestPowerup.p.x,
          y: bestPowerup.p.y,
          cell: bestPowerup.cell,
          kind: 'powerup',
          holdPosition: false,
          priority: bestPowerup.score,
          targetId: -1,
          combatFaceAngle,
        };
      }
    }

    if (!primaryEnemy) {
      const centerCell = Math.floor(smap.rows / 2) * smap.cols + Math.floor(smap.cols / 2);
      return {
        x: smap.cellCenterX[centerCell],
        y: smap.cellCenterY[centerCell],
        cell: centerCell,
        kind: 'hunt',
        holdPosition: false,
        priority: 1,
        targetId: -1,
        combatFaceAngle: null,
      };
    }

    if (hasAegis && !primaryEnemy.aegis) {
      return {
        x: primaryEnemy.x,
        y: primaryEnemy.y,
        cell: smap.cellAt(primaryEnemy.x, primaryEnemy.y),
        kind: 'engage',
        holdPosition: false,
        priority: 5,
        targetId: primaryEnemy.id,
        combatFaceAngle,
      };
    }

    const infAmmoNav = match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration;
    const eCell = smap.cellAt(primaryEnemy.x, primaryEnemy.y);
    const curDistToPrimary = smap.cellDist(myCell, eCell);

    // Check if primary enemy is genuinely vulnerable / helpless (ONLY rush < 2c when they can't instant-execute us!)
    const toSelfFromE = Math.atan2(self.y - primaryEnemy.y, self.x - primaryEnemy.x);
    const enemyAimErr = Math.abs(angleDiff(primaryEnemy.angle, toSelfFromE));
    const enemyFacingAway = enemyAimErr > 1.0;
    const enemyDry = !infAmmoNav && primaryEnemy.ammo === 0 && primaryEnemy.powerShots === 0;
    const selfLoadedReady = (infAmmoNav || self.ammo >= 5) && self.cooldown <= 0.14;
    const enemyOnCdPunish = primaryEnemy.cooldown > 0.17 && selfLoadedReady;
    const enemyVulnerable =
      Boolean(primaryEnemy.charging) ||
      enemyDry ||
      primaryEnemy.cooldown > 0.22 ||
      enemyFacingAway ||
      (self.shield && !primaryEnemy.shield) ||
      self.power === 'scatter' ||
      self.power === 'rapid';

    const urgent =
      is1v1 ||
      (enemyTeams === 1 && timeLeft < 55) ||
      (enemies.length === 1 && timeLeft < 65);
    const superUrgent = (enemies.length <= 2 && timeLeft < 48) || (enemies.length === 1 && timeLeft < 55);

    // Check bullet crowding & whether this is an isolated 1v1 duel vs a crowded FFA crossfire!
    let myCellBullets = 0;
    for (let h = 0; h < hazards.length; h++) {
      const seg = hazards[h];
      if (seg.isVirtual || seg.t0 > 1.3) continue;
      if (self.x >= seg.minX - 64 && self.x <= seg.maxX + 64 && self.y >= seg.minY - 64 && self.y <= seg.maxY + 64) {
        myCellBullets++;
      }
    }
    const realEnemyCells = realEnemies.map((e) => smap.cellAt(e.x, e.y));
    let enemiesNearFight = 0;
    for (let ei = 0; ei < realEnemyCells.length; ei++) {
      if (smap.cellDist(myCell, realEnemyCells[ei]) <= 5 || smap.cellDist(eCell, realEnemyCells[ei]) <= 3) {
        enemiesNearFight++;
      }
    }
    const isIsolatedDuel = is1v1 || (enemiesNearFight <= 1 && !is1v3 && myCellBullets < 4);

    // 0b. UNARMED RETREAT LAW & AGGRESSIVE BALANCED SPACING:
    // - Unarmed (ammo=0): break LOS & reload.
    // - Rapid/Scatter/Shield/Aegis or Endgame (infAmmo): press into 1-2c for undodgeable checkmate!
    // - Normal FFA/2v2/1v1: active 1-3c fighting (NEVER passively flee to 4-5c letting Opus 5.6 hunt us down!).
    const isUnarmed = !infAmmoNav && self.ammo === 0 && self.powerShots === 0;
    const isAmmoCritical = !infAmmoNav && self.ammo <= 1 && self.powerShots === 0;
    const enemyAmmoAdvantage = primaryEnemy && !infAmmoNav ? self.ammo - primaryEnemy.ammo : 0;
    const hasCloseKillPower =
      (self.power === 'scatter' || self.power === 'rapid') && self.powerShots > 0;
    const distToPrimaryPx = Math.hypot(self.x - primaryEnemy.x, self.y - primaryEnemy.y) || 1;
    const primaryClosing =
      ((self.x - primaryEnemy.x) * primaryEnemy.vx + (self.y - primaryEnemy.y) * primaryEnemy.vy) /
      distToPrimaryPx;
    const enemyChargingUs =
      primaryClosing >= 25 && !enemyDry && primaryEnemy.cooldown < 0.16 && enemyAimErr < 0.9;

    const endgamePush = infAmmoNav && enemies.length <= 2 && timeLeft < 44;
    const endgameCloseNow = infAmmoNav && ((enemies.length === 1 && timeLeft < 36) || (enemies.length === 2 && timeLeft < 22));
    const magnetRush =
      (self.magnet ?? 0) > 1.5 &&
      !primaryEnemy.aegis &&
      primaryEnemy.power !== 'laser' &&
      primaryEnemy.power !== 'rail';

    if (endgameCloseNow && curDistToPrimary > 1) {
      return {
        x: primaryEnemy.x,
        y: primaryEnemy.y,
        cell: eCell,
        kind: 'engage',
        holdPosition: false,
        priority: 3.5,
        targetId: primaryEnemy.id,
        combatFaceAngle,
      };
    }

    let idealMin = 2;
    let idealMax = 4;
    if (isUnarmed) {
      idealMin = 4;
      idealMax = 6;
    } else if (endgameCloseNow) {
      idealMin = 0;
      idealMax = 1;
    } else if (magnetRush) {
      idealMin = 1;
      idealMax = 2;
    } else if (isAmmoCritical && !superUrgent && !hasCloseKillPower) {
      idealMin = 3;
      idealMax = 4;
    } else if (endgamePush || (isTeamMode && enemies.length === 1)) {
      idealMin = 1;
      idealMax = 2;
    } else if (superUrgent) {
      idealMin = enemyVulnerable || !enemyChargingUs ? 1 : 2;
      idealMax = 2;
    } else if (is1v3) {
      idealMin = 3;
      idealMax = 5;
    } else if (isIsolatedDuel) {
      if (enemyChargingUs && !enemyVulnerable) {
        idealMin = 2;
        idealMax = 3;
      } else if (enemyVulnerable || enemyAmmoAdvantage >= 4 || (is1v1 && selfLoadedReady && primaryClosing < -5)) {
        idealMin = 1;
        idealMax = 2;
      } else {
        idealMin = 2;
        idealMax = 3;
      }
    } else if (isTeamMode) {
      idealMin = enemyVulnerable && !enemyChargingUs ? 1 : 2;
      idealMax = enemies.length === 1 ? 2 : 3;
    } else if (isFFA) {
      idealMin = enemyVulnerable && !enemyChargingUs && enemies.length <= 2 ? 1 : 2;
      idealMax = enemies.length <= 2 ? 3 : 4;
    }

    if (curDistToPrimary > idealMax + 2) {
      return {
        x: primaryEnemy.x,
        y: primaryEnemy.y,
        cell: eCell,
        kind: 'hunt',
        holdPosition: false,
        priority: 2.2,
        targetId: primaryEnemy.id,
        combatFaceAngle,
      };
    }

    let bestCell = myCell;
    let bestScore = -Infinity;

    for (let c = 0; c < smap.cellCount; c++) {
      const dm = smap.cellDist(myCell, c);
      if (dm > 5) continue;
      const de = smap.cellDist(c, eCell);
      if (de > idealMax + 3 && de > curDistToPrimary) continue;

      const cx = smap.cellCenterX[c];
      const cy = smap.cellCenterY[c];
      const cellObj = smap.map.cells[c];
      const isBorder = cellObj.x === 0 || cellObj.x === smap.cols - 1 || cellObj.y === 0 || cellObj.y === smap.rows - 1;
      let sc = 0;

      if (de < idealMin) {
        sc -= (idealMin - de) * (is1v3 ? 5.5 : 3.2);
      } else if (de > idealMax) {
        sc -= (de - idealMax) * (urgent || isIsolatedDuel || endgamePush || hasCloseKillPower ? 4.4 : 2.3);
      } else {
        sc += 3.2;
      }

      const deg = smap.cellDeg[c];
      if (deg === 1) sc -= is1v3 ? 10.0 : 8.0;
      else if (deg >= 3) sc += isBorder ? 2.8 : 3.8;
      if (isBorder) {
        if (myCellBullets >= 2) sc -= 2.8;
        else if (nearestEnemyPx < 280) sc -= 1.2;
      }
      sc += smap.cellOpen[c] * 0.35;
      sc -= dm * 0.5;
      if (c === myCell && deg >= 2 && de >= idealMin && de <= idealMax && myCellBullets < 3) sc += 1.0;

      const directLOS = de <= 6 && smap.hasLOS(cx, cy, primaryEnemy.x, primaryEnemy.y, 4);
      if (directLOS) {
        if (isUnarmed) {
          sc -= 7.5;
        } else if (self.cooldown > 0.14 && !enemyVulnerable && !hasCloseKillPower && de <= 2) {
          sc -= 3.2;
        } else if (hasCloseKillPower || enemyVulnerable || superUrgent || endgamePush) {
          const pxDist = Math.hypot(cx - primaryEnemy.x, cy - primaryEnemy.y);
          sc += pxDist >= 68 && pxDist <= 195 ? 3.5 : 0.4;
        } else if (is1v3 || (isFFA && enemiesNearFight >= 2)) {
          sc -= 2.8;
        } else {
          const pxDist = Math.hypot(cx - primaryEnemy.x, cy - primaryEnemy.y);
          sc += pxDist >= 115 && pxDist <= 225 ? 1.2 : pxDist < 95 ? -2.8 : 0.0;
        }
      } else if (isUnarmed && de >= 3) {
        sc += 4.5;
      } else if (de >= 2 && de <= 3) {
        sc += self.cooldown > 0.14 ? 3.6 : 2.2;
      }

      let exposedCount = directLOS ? 1 : 0;
      for (let ei = 0; ei < realEnemies.length; ei++) {
        const e = realEnemies[ei];
        if (e.id === primaryEnemy.id) continue;
        const dOther = smap.cellDist(c, realEnemyCells[ei]);
        if (dOther <= 1) sc -= 8.5;
        else if (dOther === 2) sc -= 4.2;
        if (dOther <= 5 && smap.hasLOS(cx, cy, e.x, e.y, 4)) exposedCount++;
      }
      if (exposedCount >= 2) sc -= exposedCount * (is1v3 ? 9.5 : 6.0);
      else if (is1v3 && exposedCount === 1 && !isUnarmed && de >= 2 && de <= 5) sc += 2.8;

      if (isTeamMode) {
        for (const m of livingMates) {
          const dMate = smap.cellDist(c, smap.cellAt(m.x, m.y));
          if (dMate === 0) sc -= 3.5;
          else if (dMate === 1) sc -= 1.0;
          const a1 = Math.atan2(cy - primaryEnemy.y, cx - primaryEnemy.x);
          const a2 = Math.atan2(m.y - primaryEnemy.y, m.x - primaryEnemy.x);
          const sep = Math.abs(angleDiff(a1, a2));
          if (sep > 0.9 && sep < 2.6) sc += 1.3;
        }
      }

      for (const mn of world.mines) {
        const md = Math.hypot(cx - mn.x, cy - mn.y);
        if (md < 52) sc -= 12.0;
        else if (md < 85) sc -= 3.0;
      }

      let bulletTraffic = 0;
      for (let h = 0; h < hazards.length; h++) {
        const seg = hazards[h];
        if (seg.t0 > 1.3 || seg.isVirtual) continue;
        if (cx >= seg.minX - 42 && cx <= seg.maxX + 42 && cy >= seg.minY - 42 && cy <= seg.maxY + 42) {
          bulletTraffic++;
        }
      }
      sc -= bulletTraffic * (deg <= 2 ? 2.2 : 1.3);

      if (c === this.mem.lastGoalCell && tick < this.mem.goalLockUntil) sc += 1.5;

      if (sc > bestScore) {
        bestScore = sc;
        bestCell = c;
      }
    }

    if (bestCell !== this.mem.lastGoalCell) {
      this.mem.lastGoalCell = bestCell;
      this.mem.goalLockUntil = tick + 60;
    }

    const holdPosition =
      bestCell === myCell &&
      myCellBullets < 3 &&
      !is1v1 &&
      !endgamePush &&
      !hasCloseKillPower &&
      Math.hypot(self.x - smap.cellCenterX[myCell], self.y - smap.cellCenterY[myCell]) < 22;

    return {
      x: smap.cellCenterX[bestCell],
      y: smap.cellCenterY[bestCell],
      cell: bestCell,
      kind: curDistToPrimary > idealMax ? 'hunt' : 'vantage',
      holdPosition,
      priority: 2.0,
      targetId: primaryEnemy.id,
      combatFaceAngle,
    };
  }

  private powerupValue(world: BotContext, type: string): number {
    const { self, enemies } = world;
    const enemyTeams = new Set(enemies.map((e) => e.team)).size;
    const is1v3 = enemies.length >= 2 && enemyTeams === 1;
    switch (type) {
      case 'aegis':
        return self.kit?.type === 'aegis' ? 0.5 : 9.4;
      case 'magnet':
        return self.kit?.type === 'magnet' ? 0.5 : is1v3 ? 9.8 : 8.5;
      case 'shield':
        return self.shield ? 0 : 10.6;
      case 'rail':
        return self.power === 'rail' ? 0 : 8.6;
      case 'homing':
        return self.power === 'rail' ? 1.5 : 8.2;
      case 'frag':
        return self.power === 'rail' ? 1.5 : 7.4;
      case 'scatter':
        return self.power === 'rail' || self.power === 'homing' ? 2.0 : 6.8;
      case 'rapid':
        return self.power === 'rail' || self.power === 'homing' ? 2.0 : 7.0;
      case 'camo':
        return self.kit ? 1.5 : 5.5;
      case 'laser':
        return self.power === 'rail' ? 0.5 : 5.2;
      case 'mine':
        return is1v3 ? 6.0 : 4.4;
      default:
        return 2.0;
    }
  }

  private findBestShot(
    world: BotContext,
    smap: SpatialMap,
    tick: number,
    hazards: readonly HazardSeg[],
    beams: readonly BeamThreat[],
    tDecideStart = performance.now(),
  ): ShotCandidate | null {
    const { self, enemies } = world;
    if (enemies.length === 0) return null;
    if (self.power === 'mine' && self.powerShots > 0) return this.evaluateMineShot(world, smap);
    if (self.power === 'rail' && self.powerShots > 0) return this.findRailShot(world, smap, hazards, beams);
    if (self.power === 'laser' && self.powerShots > 0) return this.findLaserShot(world, smap, hazards, beams);
    if (self.power === 'homing' && self.powerShots > 0) return this.findHomingShot(world, smap);
    if (self.power === 'frag' && self.powerShots > 0) return this.findFragShot(world, smap);
    return this.findBallisticShot(world, smap, tick, tDecideStart);
  }

  private evaluateMineShot(world: BotContext, smap: SpatialMap): ShotCandidate | null {
    const { self, tanks, enemies } = world;
    if (self.cooldown > 0.02) return null;
    const mx = self.x - Math.cos(self.angle) * 22;
    const my = self.y - Math.sin(self.angle) * 22;
    if (world.mines.some((mn) => Math.hypot(mn.x - mx, mn.y - my) < 55)) return null;
    if (
      tanks.some(
        (t) => t.alive && t.team === self.team && t.id !== self.id && Math.hypot(t.x - mx, t.y - my) < 95,
      )
    ) {
      return null;
    }
    const myCell = smap.cellAt(self.x, self.y);
    const deg = smap.cellDeg[myCell];
    const nearEnemy = enemies.some((e) => !e.camo && Math.hypot(e.x - self.x, e.y - self.y) < 320);
    const movingFwd = self.vx * Math.cos(self.angle) + self.vy * Math.sin(self.angle) > 15;
    const expiringSoon = self.powerTime < 2.5;
    if ((nearEnemy && (movingFwd || deg >= 2)) || expiringSoon) {
      const aheadX = self.x + Math.cos(self.angle) * 45;
      const aheadY = self.y + Math.sin(self.angle) * 45;
      if (smap.firstWallT(self.x, self.y, aheadX - self.x, aheadY - self.y, 14) < 0) {
        return {
          angle: self.angle,
          targetId: -1,
          bounces: 0,
          travelTime: 0.8,
          distance: 22,
          margin: 1,
          score: 7.0,
          turnTicks: 0,
          lastVx: Math.cos(self.angle),
          lastVy: Math.sin(self.angle),
          weapon: 'normal',
        };
      }
    }
    return null;
  }

  private isSafeToPin(
    self: Readonly<Tank>,
    duration: number,
    hazards: readonly HazardSeg[],
    beams: readonly BeamThreat[],
  ): boolean {
    if ((self.aegis ?? 0) > duration + 0.08) return true;
    const pose: Pose = { x: self.x, y: self.y, angle: self.angle };
    for (let i = 0; i < hazards.length; i++) {
      const seg = hazards[i];
      if (seg.t0 > duration + 0.28) continue;
      if (segmentHitsMovingTank(seg, 0, duration + 0.25, pose, pose, 3.0) >= 0) return false;
      if (!seg.isVirtual && segmentClearanceToTank(seg, 0, duration + 0.18, pose, pose) < 11) return false;
    }
    for (let i = 0; i < beams.length; i++) {
      const bm = beams[i];
      if (bm.left <= duration + 0.25 && tankHitsBeam(pose, bm.points, bm.radius + 4)) return false;
    }
    return true;
  }

  private findRailShot(
    world: BotContext,
    smap: SpatialMap,
    hazards: readonly HazardSeg[],
    beams: readonly BeamThreat[],
  ): ShotCandidate | null {
    const { self, tanks, enemies } = world;
    if (!this.isSafeToPin(self, WEAPONS.rail.windup, hazards, beams)) return null;

    let best: ShotCandidate | null = null;
    const windup = WEAPONS.rail.windup;
    const rad = WEAPONS.rail.radius;

    for (const e of enemies) {
      if (e.camo || (e.aegis ?? 0) > windup + 0.05) continue;
      const predT = e.charging ? 0 : windup * 0.72;
      let px = e.x + e.vx * predT;
      let py = e.y + e.vy * predT;
      const wt = smap.firstWallT(e.x, e.y, px - e.x, py - e.y, 14);
      if (wt >= 0) {
        px = e.x + (px - e.x) * Math.max(0, wt - 0.05);
        py = e.y + (py - e.y) * Math.max(0, wt - 0.05);
      }

      const rawAng = Math.atan2(py - self.y, px - self.x);
      const rawPerpX = -Math.sin(rawAng);
      const rawPerpY = Math.cos(rawAng);
      const leftBlocked = smap.firstWallT(px, py, rawPerpX * 42, rawPerpY * 42, 13) >= 0;
      const rightBlocked = smap.firstWallT(px, py, -rawPerpX * 42, -rawPerpY * 42, 13) >= 0;

      // Shift railgun line +9px toward the open side when 1 wall blocks -> traps BOTH hull AND their only escape!
      let aimX = px;
      let aimY = py;
      if (leftBlocked && !rightBlocked) {
        aimX -= rawPerpX * 9;
        aimY -= rawPerpY * 9;
      } else if (rightBlocked && !leftBlocked) {
        aimX += rawPerpX * 9;
        aimY += rawPerpY * 9;
      }
      const ang = Math.atan2(aimY - self.y, aimX - self.x);
      const muzzle = muzzlePosition(self, ang);
      const dx = Math.cos(ang) * 1600;
      const dy = Math.sin(ang) * 1600;

      let hitsMate = false;
      for (const m of tanks) {
        if (!m.alive || m.id === self.id || m.team !== self.team) continue;
        for (const err of [-AIM_ERR * 1.4, 0, AIM_ERR * 1.4]) {
          const a2 = ang + err;
          const m2 = muzzlePosition(self, a2);
          const ca = Math.cos(a2) * 1600;
          const sa = Math.sin(a2) * 1600;
          if (
            fastSweepTank(m2.x, m2.y, ca, sa, m.x, m.y, m.angle, rad + 6) >= 0 ||
            fastSweepTank(m2.x, m2.y, ca, sa, m.x + m.vx * windup * 0.6, m.y + m.vy * windup * 0.6, m.angle, rad + 6) >= 0
          ) {
            hitsMate = true;
            break;
          }
        }
        if (hitsMate) break;
      }
      if (hitsMate) continue;

      let hitCount = 0;
      const dist = Math.hypot(aimX - muzzle.x, aimY - muzzle.y);
      for (const oe of enemies) {
        if (oe.camo || (oe.aegis ?? 0) > windup + 0.05) continue;
        const ox = oe.x + oe.vx * (oe.charging ? 0 : windup * 0.5);
        const oy = oe.y + oe.vy * (oe.charging ? 0 : windup * 0.5);
        if (fastSweepTank(muzzle.x, muzzle.y, dx, dy, ox, oy, oe.angle, rad) >= 0) hitCount++;
      }
      if (hitCount === 0) continue;

      const alignedWithBeam = Math.abs(Math.cos(e.angle - ang)) > 0.72;
      const enemyTrapped =
        (leftBlocked && rightBlocked) ||
        Boolean(e.charging) ||
        hitCount >= 2 ||
        alignedWithBeam ||
        (dist < 260 && (leftBlocked || rightBlocked));
      const enemyBusy = world.bullets.some((b) => Math.hypot(b.x - e.x, b.y - e.y) < 105);
      // Hold railgun for genuinely trapped / hull-aligned / corridor-locked targets unless expiring!
      if (self.powerTime > 2.6 && !enemyTrapped && !(dist < 180 && enemyBusy)) continue;

      const turnTicks = Math.ceil(Math.abs(angleDiff(ang, self.angle)) / STEP_TURN);
      let score =
        hitCount * 10 +
        (e.charging ? 14 : 0) +
        (alignedWithBeam ? 9 : 0) +
        (leftBlocked && rightBlocked ? 12 : leftBlocked || rightBlocked ? 6 : 0) +
        (enemyBusy ? 4 : 0);
      score -= dist * 0.006 + turnTicks * 0.2;
      if (e.shield) score -= 2.5;
      const minThreshold = self.powerTime < 2.6 ? 4.0 : 12.0;
      if (score >= minThreshold && (!best || score > best.score)) {
        best = {
          angle: ang,
          targetId: e.id,
          bounces: 0,
          travelTime: windup,
          distance: dist,
          margin: 0.05,
          score,
          turnTicks,
          lastVx: Math.cos(ang),
          lastVy: Math.sin(ang),
          weapon: 'rail',
        };
      }
    }
    return best;
  }

  private findLaserShot(
    world: BotContext,
    smap: SpatialMap,
    hazards: readonly HazardSeg[],
    beams: readonly BeamThreat[],
  ): ShotCandidate | null {
    const { self, tanks, enemies } = world;
    if (!this.isSafeToPin(self, WEAPONS.laser.windup, hazards, beams)) return null;

    const windup = WEAPONS.laser.windup;
    const candAngles: number[] = [];

    for (const e of enemies) {
      if (e.camo || (e.aegis ?? 0) > windup + 0.05) continue;
      const pt = e.charging ? 0 : windup * 0.6;
      candAngles.push(Math.atan2(e.y + e.vy * pt - self.y, e.x + e.vx * pt - self.x));
      candAngles.push(Math.atan2(e.y - self.y, e.x - self.x));
    }
    for (let i = 0; i < 64; i++) candAngles.push(-Math.PI + (i / 64) * TWO_PI);

    let best: ShotCandidate | null = null;
    for (let i = 0; i < candAngles.length; i++) {
      const ang = candAngles[i];
      const res = this.traceBeamHit(self, ang, WEAPONS.laser.range, WEAPONS.laser.bounces, smap, tanks, windup * 0.5);
      if (!res || res.target.team === self.team) continue;
      const target = res.target;
      if (target.camo || (target.aegis ?? 0) > windup + 0.05) continue;

      let safe = true;
      let errHits = 1;
      for (const err of [-AIM_ERR, AIM_ERR]) {
        const er = this.traceBeamHit(self, ang + err, WEAPONS.laser.range, WEAPONS.laser.bounces, smap, tanks, windup * 0.5);
        if (er && er.target.team === self.team) {
          safe = false;
          break;
        }
        if (er && er.target.id === target.id) errHits++;
      }
      if (!safe) continue;

      const perpX = -res.lastVy;
      const perpY = res.lastVx;
      const blk1 = smap.firstWallT(target.x, target.y, perpX * 36, perpY * 36, 13) >= 0;
      const blk2 = smap.firstWallT(target.x, target.y, -perpX * 36, -perpY * 36, 13) >= 0;
      const lastBeamAng = Math.atan2(res.lastVy, res.lastVx);
      const alignedWithLaser = Math.abs(Math.cos(target.angle - lastBeamAng)) > 0.78;
      const turnTicks = Math.ceil(Math.abs(angleDiff(ang, self.angle)) / STEP_TURN);

      let score =
        errHits * 4.0 +
        (target.charging ? 12 : 0) +
        (alignedWithLaser ? 5.5 : 0) +
        (blk1 ? 3.5 : 0) +
        (blk2 ? 3.5 : 0) -
        res.bounces * 0.55 -
        res.distance * 0.004 -
        turnTicks * 0.2;
      if (target.shield) score -= 2.5;

      const minScore = self.powerTime < 2.2 ? 4.0 : 9.0;
      if (score >= minScore && (!best || score > best.score)) {
        best = {
          angle: ang,
          targetId: target.id,
          bounces: res.bounces,
          travelTime: windup,
          distance: res.distance,
          margin: errHits === 3 ? 0.025 : 0.01,
          score,
          turnTicks,
          lastVx: res.lastVx,
          lastVy: res.lastVy,
          weapon: 'laser',
        };
      }
    }
    return best;
  }

  private traceBeamHit(
    self: Readonly<Tank>,
    angle: number,
    maxRange: number,
    maxBounces: number,
    smap: SpatialMap,
    tanks: readonly Tank[],
    leadSec: number,
  ): { target: Tank; bounces: number; distance: number; lastVx: number; lastVy: number } | null {
    const muzzle = muzzlePosition(self, angle);
    if (smap.firstWallT(self.x, self.y, muzzle.x - self.x, muzzle.y - self.y, SHELL_RADIUS) >= 0) return null;
    let x = muzzle.x;
    let y = muzzle.y;
    let vx = Math.cos(angle);
    let vy = Math.sin(angle);
    let remaining = maxRange;
    let traveled = 0;

    for (let bounce = 0; bounce <= maxBounces && remaining > 1; bounce++) {
      const dx = vx * remaining;
      const dy = vy * remaining;
      const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
      const nx = gHitNx;
      const ny = gHitNy;
      let first = hitT >= 0 ? hitT : 1;
      let hitTank: Tank | null = null;
      for (let ti = 0; ti < tanks.length; ti++) {
        const other = tanks[ti];
        if (!other.alive || (other.id === self.id && bounce === 0)) continue;
        const ox = other.id === self.id || other.charging || other.camo ? other.x : other.x + other.vx * leadSec;
        const oy = other.id === self.id || other.charging || other.camo ? other.y : other.y + other.vy * leadSec;
        const ht = fastSweepTank(x, y, dx, dy, ox, oy, other.angle, SHELL_RADIUS);
        if (ht >= 0 && ht < first) {
          first = ht;
          hitTank = other;
        }
      }
      traveled += first * remaining;
      if (hitTank) return { target: hitTank, bounces: bounce, distance: traveled, lastVx: vx, lastVy: vy };
      if (hitT < 0) break;
      x += dx * hitT + nx * 0.03;
      y += dy * hitT + ny * 0.03;
      const ns = vx * nx + vy * ny;
      vx -= 2 * ns * nx;
      vy -= 2 * ns * ny;
      remaining *= 1 - hitT;
    }
    return null;
  }

  private findHomingShot(world: BotContext, smap: SpatialMap): ShotCandidate | null {
    const { self, tanks, enemies } = world;
    const validEnemies = enemies.filter((e) => !e.camo);
    if (validEnemies.length === 0) return null;

    const myCell = smap.cellAt(self.x, self.y);
    let target = validEnemies[0];
    let bestD = Infinity;
    for (const e of validEnemies) {
      const d = smap.cellDist(myCell, smap.cellAt(e.x, e.y));
      if (d < bestD) {
        bestD = d;
        target = e;
      }
    }

    const nextC = smap.nextCell(myCell, smap.cellAt(target.x, target.y));
    const baseAngles: number[] = [
      Math.atan2(target.y - self.y, target.x - self.x),
      nextC >= 0 ? Math.atan2(smap.cellCenterY[nextC] - self.y, smap.cellCenterX[nextC] - self.x) : self.angle,
      self.angle,
    ];
    for (let i = 0; i < 16; i++) baseAngles.push(-Math.PI + (i / 16) * TWO_PI);

    let best: ShotCandidate | null = null;
    for (const ang of baseAngles) {
      const muzzle = muzzlePosition(self, ang);
      if (smap.firstWallT(self.x, self.y, muzzle.x - self.x, muzzle.y - self.y, SHELL_RADIUS) >= 0) continue;
      const check = this.checkShotSafetyAndHit(self, ang, 1.3, 3, smap, tanks, WEAPONS.homing.speed, false);
      if (check.hitsSelf || check.hitsMate) continue;
      const firstHit = smap.firstWallT(muzzle.x, muzzle.y, Math.cos(ang) * 180, Math.sin(ang) * 180, SHELL_RADIUS);
      const clearDist = firstHit >= 0 ? firstHit * 180 : 180;
      const alignToNext =
        nextC >= 0
          ? Math.cos(angleDiff(ang, Math.atan2(smap.cellCenterY[nextC] - self.y, smap.cellCenterX[nextC] - self.x)))
          : 0;
      const turnTicks = Math.ceil(Math.abs(angleDiff(ang, self.angle)) / STEP_TURN);
      const sc = (check.directEnemyHit ? 10 : 0) + clearDist * 0.04 + alignToNext * 4.5 - turnTicks * 0.15;
      if (clearDist > 30 && (!best || sc > best.score)) {
        best = {
          angle: ang,
          targetId: target.id,
          bounces: 0,
          travelTime: 1.5,
          distance: clearDist,
          margin: 0.1,
          score: sc,
          turnTicks,
          lastVx: Math.cos(ang),
          lastVy: Math.sin(ang),
          weapon: 'homing',
        };
      }
    }
    return best;
  }

  private findFragShot(world: BotContext, smap: SpatialMap): ShotCandidate | null {
    const { self, tanks, enemies } = world;
    let best: ShotCandidate | null = null;
    const candAngles: number[] = [];
    for (const e of enemies) {
      if (e.camo) continue;
      candAngles.push(Math.atan2(e.y - self.y, e.x - self.x));
      this.collectLocalReflections(self, e.x, e.y, smap, candAngles);
    }
    for (let i = 0; i < 48; i++) candAngles.push(-Math.PI + (i / 48) * TWO_PI);

    for (const ang of candAngles) {
      const muzzle = muzzlePosition(self, ang);
      if (smap.firstWallT(self.x, self.y, muzzle.x - self.x, muzzle.y - self.y, SHELL_RADIUS) >= 0) continue;

      let x = muzzle.x;
      let y = muzzle.y;
      let vx = Math.cos(ang) * SHELL_SPEED;
      let vy = Math.sin(ang) * SHELL_SPEED;
      let t = 0;
      let bad = false;
      let bestProx = Infinity;
      let bestTargetId = -1;
      let bestTime = 0;
      let bestBounces = 0;

      for (let b = 0; b <= 4 && t < 2.7; b++) {
        const rem = 2.7 - t;
        const dx = vx * rem;
        const dy = vy * rem;
        const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
        const nx = gHitNx;
        const ny = gHitNy;
        const frac = hitT >= 0 ? hitT : 1;
        const segDt = rem * frac;
        const ex = x + dx * frac;
        const ey = y + dy * frac;

        for (let ti = 0; ti < tanks.length; ti++) {
          const tk = tanks[ti];
          if (!tk.alive || (tk.id === self.id && b === 0)) continue;
          if (tk.team === self.team && fastSweepTank(x, y, ex - x, ey - y, tk.x, tk.y, tk.angle, SHELL_RADIUS + 4) >= 0) {
            bad = true;
            break;
          }
        }
        if (bad) break;

        for (const e of enemies) {
          if (e.camo || (e.aegis ?? 0) > t + 0.5 || (e.magnet ?? 0) > t + 0.5) continue;
          const d = Math.sqrt(pointSegDistSq(e.x, e.y, x, y, ex, ey));
          if (d < bestProx) {
            const lenSq = (ex - x) ** 2 + (ey - y) ** 2;
            const u = lenSq > EPS ? clamp(((e.x - x) * (ex - x) + (e.y - y) * (ey - y)) / lenSq, 0, 1) : 0;
            const cx = x + (ex - x) * u;
            const cy = y + (ey - y) * u;
            if (Math.hypot(cx - self.x, cy - self.y) > 135 || self.aegis) {
              bestProx = d;
              bestTargetId = e.id;
              bestTime = t + segDt * u;
              bestBounces = b;
            }
          }
        }

        if (hitT < 0) break;
        x = ex + nx * 0.02;
        y = ey + ny * 0.02;
        const ns = vx * nx + vy * ny;
        vx -= 2 * ns * nx;
        vy -= 2 * ns * ny;
        t += segDt;
      }

      if (bad || bestTargetId === -1 || bestProx > 68) continue;
      const turnTicks = Math.ceil(Math.abs(angleDiff(ang, self.angle)) / STEP_TURN);
      const sc = 14.5 - bestProx * 0.14 - bestBounces * 1.0 - bestTime * 1.4 - turnTicks * 0.18;
      if (sc > 4.5 && (!best || sc > best.score)) {
        best = {
          angle: ang,
          targetId: bestTargetId,
          bounces: bestBounces,
          travelTime: bestTime,
          distance: bestTime * SHELL_SPEED,
          margin: 0.04,
          score: sc,
          turnTicks,
          lastVx: Math.cos(ang),
          lastVy: Math.sin(ang),
          weapon: 'frag',
        };
      }
    }
    return best;
  }

  /**
   * Upgraded Ballistic Solver:
   * - Massive bonus for lethal mid-close (0-1 bounce, <0.65s) intercept kills!
   * - 1-bounce + corner 2-bounce analytic reflections for close enemies
   * - Corridor Checkmate Suppression: when ammo >= 6 and no direct hit, floods enemy escape doorways!
   */
  private findBallisticShot(world: BotContext, smap: SpatialMap, tick: number, tDecideStart = performance.now()): ShotCandidate | null {
    const { self, tanks, enemies, match, rules } = world;
    const isScatter = self.power === 'scatter';
    const isRapid = self.power === 'rapid';
    const infAmmo = match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration;
    const scatterSingleOffset = isScatter && !infAmmo && self.ammo === 1 ? -0.17 : 0;
    const myCell = smap.cellAt(self.x, self.y);
    const inDeadEnd = smap.cellDeg[myCell] <= 1;

    const targets: { tank: Tank; leadX: number; leadY: number; predAngle: number; dodgeX?: number; dodgeY?: number }[] = [];
    for (const e of enemies) {
      if (e.camo) continue;
      const d = distance(self, e);
      const tEst = Math.min(0.7, d / SHELL_SPEED);
      if ((e.magnet ?? 0) > tEst + 0.25) continue;
      if ((e.aegis ?? 0) > tEst + 0.2) continue;

      const tInt = solveInterceptTime(self.x, self.y, e.x, e.y, e.vx, e.vy, SHELL_SPEED);
      const leadScale = e.charging
        ? 0
        : tInt !== null && tInt < 0.85
          ? tInt * 0.92
          : tInt !== null && tInt < 1.4
            ? tInt * 0.8
            : Math.min(0.65, d / (SHELL_SPEED * 1.25));
      let lx = e.x + e.vx * leadScale;
      let ly = e.y + e.vy * leadScale;
      const wt = smap.firstWallT(e.x, e.y, lx - e.x, ly - e.y, 13);
      if (wt >= 0) {
        lx = e.x + (lx - e.x) * Math.max(0, wt - 0.05);
        ly = e.y + (ly - e.y) * Math.max(0, wt - 0.05);
      }

      // FORCED-ESCAPE BRACKET TARGETING: predict exact dodge lane of enemy `e` from any incoming bullet or our recent shot!
      let dodgeX: number | undefined;
      let dodgeY: number | undefined;
      if (d < 260 && !e.charging) {
        let threatVx = 0;
        let threatVy = 0;
        let bestThreatD = 195;
        for (let bi = 0; bi < world.bullets.length; bi++) {
          const b = world.bullets[bi];
          if (b.owner === e.id && b.bounces === 0) continue;
          const bd = Math.hypot(e.x - b.x, e.y - b.y);
          if (bd > bestThreatD || bd < 10) continue;
          const bSpd = Math.hypot(b.vx, b.vy) || 1;
          const ux = b.vx / bSpd;
          const uy = b.vy / bSpd;
          const rx = e.x - b.x;
          const ry = e.y - b.y;
          const along = rx * ux + ry * uy;
          const perp = Math.abs(rx * -uy + ry * ux);
          if (along > 0 && perp < 28) {
            bestThreatD = bd;
            threatVx = ux;
            threatVy = uy;
          }
        }
        if (threatVx === 0 && threatVy === 0) {
          const rec = this.mem.recentShotOnEnemy.get(e.id);
          if (rec && tick - rec.tick < 85) {
            threatVx = rec.vx;
            threatVy = rec.vy;
          }
        }
        if (threatVx !== 0 || threatVy !== 0) {
          const px = -threatVy;
          const py = threatVx;
          const clrPos = smap.firstWallT(e.x, e.y, px * 42, py * 42, 14);
          const clrNeg = smap.firstWallT(e.x, e.y, -px * 42, -py * 42, 14);
          const freePos = clrPos < 0 ? 42 : clrPos * 42;
          const freeNeg = clrNeg < 0 ? 42 : clrNeg * 42;
          const velDot = e.vx * px + e.vy * py;
          const scorePos = freePos + (velDot > 10 ? 18 : velDot < -10 ? -10 : 0);
          const scoreNeg = freeNeg + (velDot < -10 ? 18 : velDot > 10 ? -10 : 0);
          const dir = scorePos >= scoreNeg ? 1 : -1;
          const step = Math.min(30, (dir > 0 ? freePos : freeNeg) - 4);
          if (step >= 16) {
            dodgeX = e.x + px * dir * step;
            dodgeY = e.y + py * dir * step;
          }
        }
      }

      targets.push({ tank: e, leadX: lx, leadY: ly, predAngle: e.angle, dodgeX, dodgeY });
    }
    if (targets.length === 0) return null;

    const seeds: number[] = [self.angle - scatterSingleOffset];
    for (let i = 0; i < this.mem.lastKnownGoodAngles.length; i++) {
      seeds.push(this.mem.lastKnownGoodAngles[i]);
    }
    for (const tg of targets) {
      const e = tg.tank;
      const d = distance(self, e);
      seeds.push(Math.atan2(e.y - self.y, e.x - self.x));
      seeds.push(Math.atan2(tg.leadY - self.y, tg.leadX - self.x));
      if (tg.dodgeX !== undefined && tg.dodgeY !== undefined) {
        seeds.push(Math.atan2(tg.dodgeY - self.y, tg.dodgeX - self.x));
        this.collectLocalReflections(self, tg.dodgeX, tg.dodgeY, smap, seeds);
      }
      const tInt = solveInterceptTime(self.x, self.y, e.x, e.y, e.vx, e.vy, SHELL_SPEED);
      if (tInt !== null && tInt < 2.2) {
        for (const mult of [0.5, 1.0]) {
          let ix = e.x + e.vx * tInt * mult;
          let iy = e.y + e.vy * tInt * mult;
          const wt = smap.firstWallT(e.x, e.y, ix - e.x, iy - e.y, 13);
          if (wt >= 0) {
            ix = e.x + (ix - e.x) * Math.max(0, wt - 0.05);
            iy = e.y + (iy - e.y) * Math.max(0, wt - 0.05);
          }
          seeds.push(Math.atan2(iy - self.y, ix - self.x));
        }
      }
      if (d < 460) {
        this.collectLocalReflections(self, tg.leadX, tg.leadY, smap, seeds);
      }
    }

    const SWEEP_N = self.cooldown <= 0.16 ? 96 : 48;
    const sweepStep = TWO_PI / SWEEP_N;
    const plentifulAmmo = infAmmo || self.ammo >= 6;
    const maxBounces = infAmmo ? 6 : plentifulAmmo ? 6 : 4;
    const maxTraceDist = infAmmo ? 1150 : plentifulAmmo ? 980 : 720;

    let bestNearSuppressAng = 0;
    let bestNearSuppressTarget = -1;
    let bestNearSuppressMiss = 999;
    let bestNearSuppressBounces = 0;
    let bestNearSuppressDist = 999;

    for (let i = 0; i < SWEEP_N; i++) {
      const ang = -Math.PI + i * sweepStep;
      const probe = this.probeBallisticRay(self, ang, maxBounces, maxTraceDist, smap, tanks, targets);
      if (probe.hitEnemyId !== -1) {
        seeds.push(ang);
      } else if (probe.nearEnemyMiss < 48) {
        seeds.push(ang - sweepStep * 0.38);
        seeds.push(ang + sweepStep * 0.38);
        if (probe.nearEnemyMiss < bestNearSuppressMiss && probe.nearEnemyId !== -1) {
          bestNearSuppressMiss = probe.nearEnemyMiss;
          bestNearSuppressAng = ang;
          bestNearSuppressTarget = probe.nearEnemyId;
          bestNearSuppressBounces = probe.bounces;
          bestNearSuppressDist = probe.distance;
        }
      }
    }

    seeds.sort((a, b) => a - b);
    const uniqueSeeds: number[] = [];
    for (let i = 0; i < seeds.length; i++) {
      const a = angleDiff(seeds[i], 0);
      if (uniqueSeeds.length === 0 || Math.abs(angleDiff(a, uniqueSeeds[uniqueSeeds.length - 1])) > 0.015) {
        uniqueSeeds.push(a);
      }
    }

    // TIME-ON-TARGET (TOT) SIMULTANEOUS-ARRIVAL TRACKER:
    // Trace our own live bullets up to 2.0s to find exact arrival time & angle at each enemy!
    const incomingToEnemy = new Map<number, { tArr: number; vx: number; vy: number }[]>();
    for (let bi = 0; bi < world.bullets.length; bi++) {
      const b = world.bullets[bi];
      if (b.owner !== self.id || b.kind === 'homing') continue;
      let bx = b.x;
      let by = b.y;
      let bvx = b.vx;
      let bvy = b.vy;
      let bt = 0;
      const bSpd = Math.hypot(bvx, bvy) || SHELL_SPEED;
      const maxBt = Math.min(2.0, b.life);
      for (let seg = 0; seg < 4 && bt < maxBt - 1e-4; seg++) {
        const rem = maxBt - bt;
        const dx = bvx * rem;
        const dy = bvy * rem;
        const hitT = smap.firstWallT(bx, by, dx, dy, SHELL_RADIUS);
        const nx = gHitNx;
        const ny = gHitNy;
        const frac = hitT >= 0 ? hitT : 1;
        const ex = bx + dx * frac;
        const ey = by + dy * frac;
        const segDt = rem * frac;
        for (let ti = 0; ti < targets.length; ti++) {
          const e = targets[ti].tank;
          const dSq = pointSegDistSq(e.x, e.y, bx, by, ex, ey);
          if (dSq < 68 * 68) {
            const lenSq = (ex - bx) ** 2 + (ey - by) ** 2;
            const u = lenSq > EPS ? clamp(((e.x - bx) * (ex - bx) + (e.y - by) * (ey - by)) / lenSq, 0, 1) : 0;
            const tArr = bt + segDt * u;
            let list = incomingToEnemy.get(e.id);
            if (!list) {
              list = [];
              incomingToEnemy.set(e.id, list);
            }
            list.push({ tArr, vx: bvx / bSpd, vy: bvy / bSpd });
          }
        }
        if (hitT < 0) break;
        bx = ex + nx * 0.02;
        by = ey + ny * 0.02;
        const ns = bvx * nx + bvy * ny;
        bvx -= 2 * ns * nx;
        bvy -= 2 * ns * ny;
        bt += segDt;
      }
    }

    const endgameUrgent = infAmmo && enemies.length <= 2 && rules.roundDuration - match.elapsed < 44;
    const minThreshold = endgameUrgent ? 1.2 : infAmmo ? 2.0 : self.ammo >= 8 ? 6.2 : self.ammo >= 5 ? 8.8 : self.ammo >= 3 ? 12.6 : 15.5;
    let nearestTargetPx = Infinity;
    for (let i = 0; i < targets.length; i++) {
      const d = distance(self, targets[i].tank);
      if (d < nearestTargetPx) nearestTargetPx = d;
    }
    const prevShot = this.mem.cachedShot && tick - this.mem.cachedShotTick <= 14 ? this.mem.cachedShot : null;
    const offsets =
      isScatter && (infAmmo || self.ammo >= 3)
        ? [-0.17, 0, 0.17]
        : isScatter && !infAmmo && self.ammo === 2
          ? [-0.17, 0]
          : [scatterSingleOffset];

    interface PrelimHit {
      aimAngle: number;
      hitEnemyId: number;
      bounces: number;
      distance: number;
      travelTime: number;
      margin: number;
      score: number;
      turnTicks: number;
      lastVx: number;
      lastVy: number;
    }
    const prelims: PrelimHit[] = [];

    for (let i = 0; i < uniqueSeeds.length; i++) {
      if ((i & 7) === 7 && performance.now() - tDecideStart > 3.2) break;
      const rawAng = uniqueSeeds[i];
      const hit0 = this.probeBallisticRay(self, rawAng, maxBounces, maxTraceDist, smap, tanks, targets);
      if (hit0.hitEnemyId === -1) continue;

      let leftEdge = rawAng;
      let rightEdge = rawAng;
      for (const step of [0.014, 0.028, 0.044]) {
        if (this.probeBallisticRay(self, rawAng - step, maxBounces, maxTraceDist, smap, tanks, targets).hitEnemyId === hit0.hitEnemyId) {
          leftEdge = rawAng - step;
        } else break;
      }
      for (const step of [0.014, 0.028, 0.044]) {
        if (this.probeBallisticRay(self, rawAng + step, maxBounces, maxTraceDist, smap, tanks, targets).hitEnemyId === hit0.hitEnemyId) {
          rightEdge = rawAng + step;
        } else break;
      }

      const centerShellAng = leftEdge + angleDiff(rightEdge, leftEdge) * 0.5;
      const aimAngle = angleDiff(centerShellAng - scatterSingleOffset, 0);
      const margin = Math.abs(angleDiff(rightEdge, leftEdge)) * 0.5 + 0.008;

      const targetTank = tanks[hit0.hitEnemyId];
      const travelTime = hit0.distance / SHELL_SPEED;
      if ((targetTank.aegis ?? 0) > travelTime + 0.1) continue;
      if ((targetTank.magnet ?? 0) > travelTime + 0.1) continue;

      const turnTicks = Math.ceil(Math.abs(angleDiff(aimAngle, self.angle)) / STEP_TURN);
      const maxTurnCap = travelTime < 0.78 || distance(self, targetTank) < 165 ? 98 : 64;
      if (turnTicks > maxTurnCap && !targetTank.charging) continue;

      const perpX = -hit0.lastVy;
      const perpY = hit0.lastVx;
      const blkL = smap.firstWallT(targetTank.x, targetTank.y, perpX * 38, perpY * 38, 13) >= 0;
      const blkR = smap.firstWallT(targetTank.x, targetTank.y, -perpX * 38, -perpY * 38, 13) >= 0;
      const trapBonus = blkL && blkR ? 6.2 : blkL || blkR ? 2.6 : 0;
      const ambushBonus =
        hit0.bounces >= 1 && hit0.lastSegLen < 95 ? ((95 - hit0.lastSegLen) / 95) * 4.0 : 0;

      // ESCAPE-ENVELOPE CHECK: how many of enemy's 3 natural moves [keep, stop, reverse] does this shot + our live bullets trap?
      const envT = Math.min(0.5, travelTime);
      const tDirX = Math.cos(targetTank.angle);
      const tDirY = Math.sin(targetTank.angle);
      const exFwd = targetTank.x + tDirX * SPEED * envT * 0.85;
      const eyFwd = targetTank.y + tDirY * SPEED * envT * 0.85;
      const exRev = targetTank.x - tDirX * SPEED * envT * 0.85;
      const eyRev = targetTank.y - tDirY * SPEED * envT * 0.85;
      // Ray passes near targetTank along (lastVx, lastVy): perpendicular distance to bullet line at impact
      const impactX = hit0.hitPredicted ? targetTank.x + targetTank.vx * Math.min(0.5, travelTime * 0.9) : targetTank.x;
      const impactY = hit0.hitPredicted ? targetTank.y + targetTank.vy * Math.min(0.5, travelTime * 0.9) : targetTank.y;
      const perpDist = (px: number, py: number) =>
        Math.abs((px - impactX) * perpX + (py - impactY) * perpY);
      let trappedOptions = 0;
      if (perpDist(targetTank.x, targetTank.y) < 22) trappedOptions++;
      if (perpDist(exFwd, eyFwd) < 22 || smap.firstWallT(targetTank.x, targetTank.y, exFwd - targetTank.x, eyFwd - targetTank.y, 13) >= 0) {
        trappedOptions++;
      }
      if (perpDist(exRev, eyRev) < 22 || smap.firstWallT(targetTank.x, targetTank.y, exRev - targetTank.x, eyRev - targetTank.y, 13) >= 0) {
        trappedOptions++;
      }
      const escapeTrapBonus = trappedOptions >= 3 ? 8.0 : trappedOptions === 2 ? 4.2 : 0;

      // STRICT AMMO ECONOMY IN 1v1 + ASTRA-CLASS BEHIND-COVER RICOCHET PRESSURE IN MULTI-PLAYER FFA!
      const behindCover = hit0.bounces >= 1 && !smap.hasLOS(self.x, self.y, targetTank.x, targetTank.y, 4);
      const targetDistCells = distance(self, targetTank) / CELL;
      const isMultiEnemy = enemies.length >= 2;
      // Third-party kill-steal detector: is targetTank distracted fighting another enemy or dodging bullets right now?
      let targetDistracted = false;
      if (isMultiEnemy) {
        let bulletsNearE = 0;
        for (let bi = 0; bi < world.bullets.length; bi++) {
          const b = world.bullets[bi];
          if (b.owner !== targetTank.id && Math.hypot(b.x - targetTank.x, b.y - targetTank.y) < 130) bulletsNearE++;
        }
        const foeNearE = enemies.some((oe) => oe.id !== targetTank.id && oe.team !== targetTank.team && distance(oe, targetTank) < 210);
        if (bulletsNearE >= 2 || foeNearE) targetDistracted = true;
      }

      if (!targetTank.charging && !isRapid && !infAmmo) {
        if (self.ammo <= 2 && travelTime > 0.62 && !(trappedOptions >= 3 && travelTime < 0.92)) continue;
        if (self.ammo <= 4 && travelTime > 0.92 && !(trappedOptions >= 2 && travelTime < 1.2)) {
          continue;
        }
        if (self.ammo <= 6 && travelTime > 1.38 && trappedOptions < 2 && ambushBonus < 1.5 && !(behindCover && isMultiEnemy && targetDistracted)) {
          continue;
        }
        if (enemies.length <= 2 && targetDistCells > 2.55 && travelTime > 1.05 && trappedOptions < 2 && ambushBonus < 1.8) {
          continue;
        }
        if (nearestTargetPx < 200 && hit0.bounces >= 2 && travelTime > 0.92 && trappedOptions < 2) continue;
      }

      const thirdPartyBonus = targetDistracted ? 4.8 : 0;

      // HUGE BONUS for fast undodgeable mid-close kill shots & point-blank direct quick-draw!
      const fastKillBonus =
        travelTime < 0.55 ? (0.55 - travelTime) * 18.0 : travelTime < 0.95 ? (0.95 - travelTime) * 6.0 : 0;
      const pointBlankDirectBonus =
        hit0.bounces === 0 && targetDistCells < 2.25 && travelTime < 0.72 ? 7.5 : 0;

      // Enemy charging right toward our bullet (reverse-kite headshot!)
      const closingSpeed = -(targetTank.vx * hit0.lastVx + targetTank.vy * hit0.lastVy);
      const headOnBonus = closingSpeed > 45 && travelTime < 1.1 ? 4.5 : 0;

      // Punish enemy cooldown window (just like Opus 5.6's 44% targetOnCd!)
      const punishCdBonus = targetTank.cooldown > 0.14 && targetDistCells < 2.6 ? 3.5 : 0;

      // Dodge-intercept & crossfire bonus: reward shooting where a moving enemy is going, not where they were!
      const enemySpeed = Math.hypot(targetTank.vx, targetTank.vy);
      let leadBonus = 0;
      if (hit0.hitPredicted) leadBonus += enemySpeed > 45 ? 4.8 : 2.6;
      if (hit0.hitStatic) leadBonus += enemySpeed > 45 && !hit0.hitPredicted && travelTime > 0.25 ? -3.0 : 1.4;

      let crossfireBonus = 0;
      const recent = this.mem.recentShotOnEnemy.get(hit0.hitEnemyId);
      if (recent && tick - recent.tick < 220) {
        const dot = Math.abs(recent.vx * hit0.lastVx + recent.vy * hit0.lastVy);
        if (dot < 0.8) crossfireBonus = 5.2;
        else if (tick - recent.tick < 60 && hit0.bounces === 0 && travelTime > 0.75) crossfireBonus = -1.2;
      }
      // TIME-ON-TARGET (TOT) LONG-THEN-SHORT SALVO SEQUENCER!
      const incList = incomingToEnemy.get(hit0.hitEnemyId);
      const ownNearBullets = incList ? incList.length : 0;
      let redundantSameLine = false;
      let totCheckmateBonus = 0;
      const directFlightEst = (targetDistCells * CELL) / SHELL_SPEED;
      if (incList && ownNearBullets > 0) {
        // Case B: Already have a bullet incoming -> synchronize arrival within ±0.35s from different angle or dodge lane!
        for (let ii = 0; ii < incList.length; ii++) {
          const inc = incList[ii];
          const dtArr = Math.abs(travelTime - inc.tArr);
          const bDot = Math.abs(inc.vx * hit0.lastVx + inc.vy * hit0.lastVy);
          if (dtArr < 0.36 && (bDot < 0.88 || hit0.hitDodge)) {
            const syncVal = (0.36 - dtArr) / 0.36;
            const cand = 11.5 + syncVal * 8.5 + (1 - bDot) * 5.0;
            if (cand > totCheckmateBonus) totCheckmateBonus = cand;
          } else if (bDot < 0.85 && inc.tArr < 1.25) {
            crossfireBonus += 4.8;
          } else if (bDot > 0.94 && dtArr > 0.3 && !hit0.hitDodge) {
            redundantSameLine = true;
          }
        }
      } else if (
        (infAmmo || self.ammo >= 5) &&
        targetDistCells >= 1.5 &&
        targetDistCells <= 4.3 &&
        hit0.bounces >= 1 &&
        hit0.bounces <= 2 &&
        travelTime >= directFlightEst + 0.28 &&
        travelTime <= directFlightEst + 0.82 &&
        !targetTank.charging
      ) {
        // Case A: Salvo Setup! Lead with a 1-2 bounce curved bank shot so our direct shot 0.46s later arrives SIMULTANEOUSLY!
        totCheckmateBonus = 6.8;
      }
      crossfireBonus += totCheckmateBonus;
      if (ownNearBullets >= 1 && targetDistCells < 3.0) {
        crossfireBonus += hit0.hitDodge ? 9.0 : redundantSameLine ? -5.0 : 2.2;
      } else if (hit0.hitDodge) {
        crossfireBonus += 4.8;
      }

      // Aim-angle commitment hysteresis (prevents 3-tick bounce-angle flip-flopping!)
      const commitBonus =
        prevShot && prevShot.targetId === hit0.hitEnemyId && Math.abs(angleDiff(aimAngle, prevShot.angle)) < 0.22
          ? 3.0
          : 0;

      const teamFocusBonus = tanks.some(
        (m) => m.alive && m.id !== self.id && m.team === self.team && distance(m, targetTank) < 220,
      )
        ? 1.8
        : 0;
      let score =
        13.5 -
        travelTime * 2.2 -
        hit0.bounces * (behindCover && isMultiEnemy ? 0.55 : 0.95) +
        Math.min(0.04, margin) * 125 -
        turnTicks * 0.16 +
        trapBonus +
        escapeTrapBonus +
        ambushBonus +
        fastKillBonus +
        pointBlankDirectBonus +
        headOnBonus +
        punishCdBonus +
        thirdPartyBonus +
        teamFocusBonus +
        leadBonus +
        crossfireBonus +
        commitBonus;

      if (targetTank.charging) score += 11.0;
      if (behindCover) score += 3.2;
      if (targetTank.shield) score -= 0.6;
      if (isScatter && hit0.bounces === 0 && targetDistCells < 2.35) score += 8.5;
      else if (isRapid || isScatter) score += 3.2;
      if (infAmmo || self.ammo >= 8) score += 1.4;

      if (score < minThreshold) continue;
      prelims.push({
        aimAngle,
        hitEnemyId: hit0.hitEnemyId,
        bounces: hit0.bounces,
        distance: hit0.distance,
        travelTime,
        margin,
        score,
        turnTicks,
        lastVx: hit0.lastVx,
        lastVy: hit0.lastVy,
      });
    }

    if (prelims.length > 0) {
      prelims.sort((a, b) => b.score - a.score);
      const maxCheck = Math.min(prelims.length, 6);
      for (let pi = 0; pi < maxCheck; pi++) {
        const p = prelims[pi];
        let safe = true;
        for (let oi = 0; oi < offsets.length; oi++) {
          const basePellet = p.aimAngle + offsets[oi];
          const safeHorizon = inDeadEnd ? 3.2 : p.bounces >= 2 ? 2.6 : 2.2;
          for (const err of [-AIM_ERR * 1.25, 0, AIM_ERR * 1.25]) {
            const chk = this.checkShotSafetyAndHit(self, basePellet + err, safeHorizon, 6, smap, tanks, SHELL_SPEED, inDeadEnd);
            if (chk.hitsMate || chk.hitsSelf) {
              safe = false;
              break;
            }
          }
          if (!safe) break;
        }
        if (safe) {
          return {
            angle: p.aimAngle,
            targetId: p.hitEnemyId,
            bounces: p.bounces,
            travelTime: p.travelTime,
            distance: p.distance,
            margin: p.margin,
            score: p.score,
            turnTicks: p.turnTicks,
            lastVx: p.lastVx,
            lastVy: p.lastVy,
            weapon: isScatter ? 'scatter' : isRapid ? 'rapid' : 'normal',
          };
        }
      }
    }

    // Fallback: Endgame / Overflow Corridor Checkmate Flooding!
    const suppressMissLim = infAmmo ? 48 : 42;
    const suppressTurnLim = infAmmo ? 24 : 8;
    if ((infAmmo || (self.ammo >= 8 && enemies.length >= 2)) && bestNearSuppressTarget !== -1 && bestNearSuppressMiss < suppressMissLim) {
      const aimAngle = angleDiff(bestNearSuppressAng - scatterSingleOffset, 0);
      const turnTicks = Math.ceil(Math.abs(angleDiff(aimAngle, self.angle)) / STEP_TURN);
      if (turnTicks <= suppressTurnLim) {
        let safe = true;
        for (const err of [-AIM_ERR * 1.3, 0, AIM_ERR * 1.3]) {
          const chk = this.checkShotSafetyAndHit(self, aimAngle + err, 2.5, 6, smap, tanks, SHELL_SPEED, inDeadEnd);
          if (chk.hitsMate || chk.hitsSelf) {
            safe = false;
            break;
          }
        }
        if (safe) {
          return {
            angle: aimAngle,
            targetId: bestNearSuppressTarget,
            bounces: bestNearSuppressBounces,
            travelTime: bestNearSuppressDist / SHELL_SPEED,
            distance: bestNearSuppressDist,
            margin: 0.02,
            score: 5.5,
            turnTicks,
            lastVx: Math.cos(aimAngle),
            lastVy: Math.sin(aimAngle),
            weapon: isScatter ? 'scatter' : isRapid ? 'rapid' : 'normal',
          };
        }
      }
    }

    return null;
  }

  private collectLocalReflections(
    self: Readonly<Tank>,
    tx: number,
    ty: number,
    smap: SpatialMap,
    out: number[],
  ): void {
    const cx = Math.floor(self.x / CELL);
    const cy = Math.floor(self.y / CELL);
    const pad = WALL_RADIUS + SHELL_RADIUS;
    for (let dy = -1; dy <= 2; dy++) {
      const gy = cy + dy;
      if (gy < 0 || gy > smap.rows) continue;
      const wy = gy * CELL;
      const sideY = self.y < wy ? wy - pad : wy + pad;
      const my = 2 * sideY - ty;
      out.push(Math.atan2(my - self.y, tx - self.x));
      // 2-bounce corner reflection (horizontal + vertical) for close enemies!
      if (Math.hypot(tx - self.x, ty - self.y) < 280) {
        for (let dx = 0; dx <= 1; dx++) {
          const gx = cx + dx;
          if (gx < 0 || gx > smap.cols) continue;
          const wx = gx * CELL;
          const sideX = self.x < wx ? wx - pad : wx + pad;
          out.push(Math.atan2(my - self.y, 2 * sideX - tx - self.x));
        }
      }
    }
    for (let dx = -1; dx <= 2; dx++) {
      const gx = cx + dx;
      if (gx < 0 || gx > smap.cols) continue;
      const wx = gx * CELL;
      const sideX = self.x < wx ? wx - pad : wx + pad;
      out.push(Math.atan2(ty - self.y, 2 * sideX - tx - self.x));
    }
  }

  private probeBallisticRay(
    self: Readonly<Tank>,
    angle: number,
    maxBounces: number,
    maxDist: number,
    smap: SpatialMap,
    tanks: readonly Tank[],
    targets: readonly { tank: Tank; leadX: number; leadY: number; predAngle: number; dodgeX?: number; dodgeY?: number }[],
  ): {
    hitEnemyId: number;
    bounces: number;
    distance: number;
    nearEnemyMiss: number;
    nearEnemyId: number;
    hitStatic: boolean;
    hitPredicted: boolean;
    hitDodge: boolean;
    lastSegLen: number;
    lastVx: number;
    lastVy: number;
  } {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const mx = self.x + cos * MUZZLE_LEN;
    const my = self.y + sin * MUZZLE_LEN;
    if (smap.firstWallT(self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS) >= 0) {
      return { hitEnemyId: -1, bounces: 0, distance: 0, nearEnemyMiss: 999, nearEnemyId: -1, hitStatic: false, hitPredicted: false, hitDodge: false, lastSegLen: 0, lastVx: cos, lastVy: sin };
    }
    let x = mx;
    let y = my;
    let vx = cos;
    let vy = sin;
    let traveled = 0;
    let nearMiss = 999;
    let nearEnemyId = -1;

    for (let bounce = 0; bounce <= maxBounces && traveled < maxDist; bounce++) {
      const rem = maxDist - traveled;
      const dx = vx * rem;
      const dy = vy * rem;
      const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
      const nx = gHitNx;
      const ny = gHitNy;
      let first = hitT >= 0 ? hitT : 1;
      let hitId = -1;
      let hitStatic = false;
      let hitPredicted = false;
      let hitDodge = false;
      let hitFriendly = false;

      const ex = x + dx * first;
      const ey = y + dy * first;

      for (let i = 0; i < tanks.length; i++) {
        const tk = tanks[i];
        if (!tk.alive || tk.team !== self.team) continue;
        if (tk.id === self.id && bounce === 0) continue;
        const ht = fastSweepTank(x, y, dx, dy, tk.x, tk.y, tk.angle, SHELL_RADIUS + 2.5);
        if (ht >= 0 && ht < first) {
          first = ht;
          hitFriendly = true;
          hitId = -1;
        }
      }

      for (let i = 0; i < targets.length; i++) {
        const tg = targets[i];
        const e = tg.tank;
        const missSq = pointSegDistSq(tg.leadX, tg.leadY, x, y, ex, ey);
        if (missSq < nearMiss * nearMiss) {
          nearMiss = Math.sqrt(missSq);
          nearEnemyId = e.id;
        }
        const hasDodge = tg.dodgeX !== undefined && tg.dodgeY !== undefined;
        const dodgeClose = hasDodge && pointSegDistSq(tg.dodgeX!, tg.dodgeY!, x, y, ex, ey) <= 1800;
        if (missSq > 1800 && pointSegDistSq(e.x, e.y, x, y, ex, ey) > 1800 && !dodgeClose) continue;

        const htPred = fastSweepTank(x, y, dx, dy, tg.leadX, tg.leadY, tg.predAngle, SHELL_RADIUS);
        const htStat = fastSweepTank(x, y, dx, dy, e.x, e.y, e.angle, SHELL_RADIUS);
        const htDodge = dodgeClose ? fastSweepTank(x, y, dx, dy, tg.dodgeX!, tg.dodgeY!, e.angle, SHELL_RADIUS) : -1;
        let bestHt = -1;
        if (htPred >= 0) bestHt = htPred;
        if (htStat >= 0 && (bestHt < 0 || htStat < bestHt)) bestHt = htStat;
        if (htDodge >= 0 && (bestHt < 0 || htDodge < bestHt)) bestHt = htDodge;
        if (bestHt >= 0 && bestHt < first) {
          first = bestHt;
          hitId = e.id;
          hitFriendly = false;
          hitPredicted = htPred >= 0;
          hitStatic = htStat >= 0;
          hitDodge = htDodge >= 0;
        }
      }

      const segLen = first * rem;
      traveled += segLen;
      if (hitFriendly) {
        return { hitEnemyId: -1, bounces: bounce, distance: traveled, nearEnemyMiss: 999, nearEnemyId: -1, hitStatic: false, hitPredicted: false, hitDodge: false, lastSegLen: segLen, lastVx: vx, lastVy: vy };
      }
      if (hitId !== -1) {
        return { hitEnemyId: hitId, bounces: bounce, distance: traveled, nearEnemyMiss: 0, nearEnemyId: hitId, hitStatic, hitPredicted, hitDodge, lastSegLen: segLen, lastVx: vx, lastVy: vy };
      }
      if (hitT < 0 || segLen < 1) break;
      x += dx * hitT + nx * 0.03;
      y += dy * hitT + ny * 0.03;
      const ns = vx * nx + vy * ny;
      vx -= 2 * ns * nx;
      vy -= 2 * ns * ny;
    }

    return { hitEnemyId: -1, bounces: maxBounces, distance: traveled, nearEnemyMiss: nearMiss, nearEnemyId, hitStatic: false, hitPredicted: false, hitDodge: false, lastSegLen: 0, lastVx: vx, lastVy: vy };
  }

  private checkShotSafetyAndHit(
    self: Readonly<Tank>,
    angle: number,
    horizonSec: number,
    maxBounces: number,
    smap: SpatialMap,
    tanks: readonly Tank[],
    speed: number,
    strictSelf: boolean,
  ): { hitsSelf: boolean; hitsMate: boolean; directEnemyHit: boolean } {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const mx = self.x + cos * MUZZLE_LEN;
    const my = self.y + sin * MUZZLE_LEN;
    if (smap.firstWallT(self.x, self.y, mx - self.x, my - self.y, SHELL_RADIUS) >= 0) {
      return { hitsSelf: true, hitsMate: false, directEnemyHit: false };
    }
    let x = mx;
    let y = my;
    let vx = cos;
    let vy = sin;
    let t = 0;
    const maxDist = speed * horizonSec;
    let traveled = 0;
    const selfMoving = Math.hypot(self.vx, self.vy) > 15;

    for (let bounce = 0; bounce <= maxBounces && traveled < maxDist; bounce++) {
      const rem = maxDist - traveled;
      const dx = vx * rem;
      const dy = vy * rem;
      const hitT = smap.firstWallT(x, y, dx, dy, SHELL_RADIUS);
      const nx = gHitNx;
      const ny = gHitNy;
      const first = hitT >= 0 ? hitT : 1;
      const segDt = (first * rem) / speed;

      let enemyStop = first;
      for (let ti = 0; ti < tanks.length; ti++) {
        const tk = tanks[ti];
        if (!tk.alive || tk.team === self.team || tk.camo) continue;
        const ht = fastSweepTank(x, y, dx, dy, tk.x, tk.y, tk.angle, SHELL_RADIUS);
        if (ht >= 0 && ht < enemyStop) enemyStop = ht;
      }

      if (bounce >= 1 && !self.aegis) {
        const checkSelfTime = strictSelf ? 3.2 : 1.9;
        if (t < checkSelfTime) {
          const selfPad = t < 0.9 ? 7.5 : t < 1.6 ? 4.2 : 1.8;
          const htSelf = fastSweepTank(x, y, dx, dy, self.x, self.y, self.angle, SHELL_RADIUS + selfPad);
          if (htSelf >= 0 && htSelf < enemyStop) {
            return { hitsSelf: true, hitsMate: false, directEnemyHit: false };
          }
          if (selfMoving && t < 1.35) {
            const pt1 = Math.min(0.45, t + segDt * 0.5);
            const sx1 = self.x + self.vx * pt1;
            const sy1 = self.y + self.vy * pt1;
            const htMove1 = fastSweepTank(x, y, dx, dy, sx1, sy1, self.angle, SHELL_RADIUS + 5.5);
            if (htMove1 >= 0 && htMove1 < enemyStop) {
              return { hitsSelf: true, hitsMate: false, directEnemyHit: false };
            }
            if (t > 0.35) {
              const pt2 = Math.min(0.95, t + segDt * 0.5);
              const wt2 = smap.firstWallT(self.x, self.y, self.vx * pt2, self.vy * pt2, 15);
              const f2 = wt2 >= 0 ? Math.max(0, wt2 - 0.05) : 1;
              const sx2 = self.x + self.vx * pt2 * f2;
              const sy2 = self.y + self.vy * pt2 * f2;
              const htMove2 = fastSweepTank(x, y, dx, dy, sx2, sy2, self.angle, SHELL_RADIUS + 4.5);
              if (htMove2 >= 0 && htMove2 < enemyStop) {
                return { hitsSelf: true, hitsMate: false, directEnemyHit: false };
              }
            }
          }
        }
      }

      for (let ti = 0; ti < tanks.length; ti++) {
        const tk = tanks[ti];
        if (!tk.alive || tk.id === self.id || tk.team !== self.team) continue;
        const predT = Math.min(0.65, t + segDt * 0.5);
        const ht1 = fastSweepTank(x, y, dx, dy, tk.x, tk.y, tk.angle, SHELL_RADIUS + 4.5);
        const ht2 = fastSweepTank(x, y, dx, dy, tk.x + tk.vx * predT, tk.y + tk.vy * predT, tk.angle, SHELL_RADIUS + 3.5);
        if ((ht1 >= 0 && ht1 < enemyStop) || (ht2 >= 0 && ht2 < enemyStop)) {
          return { hitsSelf: false, hitsMate: true, directEnemyHit: false };
        }
      }

      if (enemyStop < first) return { hitsSelf: false, hitsMate: false, directEnemyHit: true };
      if (hitT < 0) break;
      traveled += first * rem;
      t += segDt;
      x += dx * hitT + nx * 0.03;
      y += dy * hitT + ny * 0.03;
      const ns = vx * nx + vy * ny;
      vx -= 2 * ns * nx;
      vy -= 2 * ns * ny;
    }

    return { hitsSelf: false, hitsMate: false, directEnemyHit: false };
  }

  /**
   * Reverse-Kite Combat Stance + 2-Ply Survival Tree + Move-While-Sniping Multi-Segment Execution!
   */
  private planMovementAndCombat(
    world: BotContext,
    smap: SpatialMap,
    tick: number,
    hazards: readonly HazardSeg[],
    beams: readonly BeamThreat[],
    fragThreats: readonly FragBurstThreat[],
    dangerousBulletNear: boolean,
    chasingHoming: BulletObservation | null,
    navGoal: NavGoal,
    bestShot: ShotCandidate | null,
    fragDetonate: boolean,
    hasMyFragInFlight: boolean,
    tDecideStart = performance.now(),
  ): Decision {
    const tPlanStart = performance.now();
    const { self, tanks, enemies, mines, powerups } = world;
    const myCell = smap.cellAt(self.x, self.y);
    const hasAegis = (self.aegis ?? 0) > 0.45;
    const nearTanks = tanks.filter(
      (t) => t.alive && t.id !== self.id && Math.hypot(t.x - self.x, t.y - self.y) < 230,
    );

    const waypoint = this.computeWaypoint(self, navGoal, smap);
    const wpAngle = Math.atan2(waypoint.y - self.y, waypoint.x - self.x);
    const preferFace = bestShot ? bestShot.angle : navGoal.combatFaceAngle;

    let nearestEnemy: Tank | null = null;
    let nearestEnemyPx = Infinity;
    for (let i = 0; i < enemies.length; i++) {
      if (enemies[i].camo) continue;
      const d = Math.hypot(enemies[i].x - self.x, enemies[i].y - self.y);
      if (d < nearestEnemyPx) {
        nearestEnemyPx = d;
        nearestEnemy = enemies[i];
      }
    }

    const reachPad = 215;
    const localHazards: HazardSeg[] = [];
    let urgentThreat: HazardSeg | null = null;
    let urgentThreatTime = Infinity;
    const curPose: Pose = { x: self.x, y: self.y, angle: self.angle };

    for (let i = 0; i < hazards.length; i++) {
      const seg = hazards[i];
      if (
        seg.maxX >= self.x - reachPad &&
        seg.minX <= self.x + reachPad &&
        seg.maxY >= self.y - reachPad &&
        seg.minY <= self.y + reachPad
      ) {
        localHazards.push(seg);
        if (!seg.isVirtual) {
          const ht = segmentHitsMovingTank(seg, 0, 1.5, curPose, curPose, 4.5);
          if (ht >= 0 && ht < urgentThreatTime) {
            urgentThreatTime = ht;
            urgentThreat = seg;
          }
        }
      }
    }

    let beamDangerNear = false;
    for (let bi = 0; bi < beams.length; bi++) {
      if (beams[bi].points.length >= 2 && distToBeam(self, beams[bi].points) < beams[bi].radius + 45) {
        beamDangerNear = true;
        break;
      }
    }

    const hasLocalDanger =
      localHazards.length > 0 || beams.length > 0 || Boolean(chasingHoming) || mines.length > 0;

    interface Policy {
      mode: 'heading' | 'fixed' | 'point' | 'aim' | 'burst';
      angle: number;
      tx: number;
      ty: number;
      steer: number;
      throttle: number;
      forceDir: -1 | 0 | 1;
      straightenInStage2: boolean;
      useFaceBias: boolean;
      stopTurnThresh: number;
      tag: 'nav' | 'aim' | 'dodge' | 'hold' | 'door' | 'unstuck';
    }

    const policies: Policy[] = [];

    // 1. Beam emergency escape FIRST (never sit spinning with throttle=0 on a railgun!)
    if (beamDangerNear) {
      for (const bm of beams) {
        if (bm.points.length >= 2 && distToBeam(self, bm.points) < bm.radius + 45) {
          let bestSegIdx = 0;
          let bestD = Infinity;
          for (let si = 0; si < bm.points.length - 1; si++) {
            const d = pointSegDistSq(self.x, self.y, bm.points[si].x, bm.points[si].y, bm.points[si + 1].x, bm.points[si + 1].y);
            if (d < bestD) {
              bestD = d;
              bestSegIdx = si;
            }
          }
          const p0 = bm.points[bestSegIdx];
          const p1 = bm.points[bestSegIdx + 1];
          const bAng = Math.atan2(p1.y - p0.y, p1.x - p0.x);
          // All 4 full-speed forward & reverse arcs perpendicular to the laser/railgun beam!
          policies.push({ mode: 'heading', angle: bAng + Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 2.4, tag: 'dodge' });
          policies.push({ mode: 'heading', angle: bAng + Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: -1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 2.4, tag: 'dodge' });
          policies.push({ mode: 'heading', angle: bAng - Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 2.4, tag: 'dodge' });
          policies.push({ mode: 'heading', angle: bAng - Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: -1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 2.4, tag: 'dodge' });
        }
      }
    }

    // 2. Combat-stance navigation (NEVER force forward ass-first retreat!)
    if (navGoal.holdPosition && !chasingHoming) {
      policies.push({ mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'hold' });
      policies.push({ mode: 'point', angle: wpAngle, tx: waypoint.x, ty: waypoint.y, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: true, stopTurnThresh: 1.05, tag: 'nav' });
    } else {
      policies.push({ mode: 'point', angle: wpAngle, tx: waypoint.x, ty: waypoint.y, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: true, stopTurnThresh: 1.05, tag: 'nav' });
      policies.push({ mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'hold' });
    }

    // 3. TRUE closed-loop aiming policies (ZERO overshoot! Always keep barrel turning onto close threats!)
    if (bestShot) {
      policies.push({ mode: 'aim', angle: bestShot.angle, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
      policies.push({ mode: 'aim', angle: bestShot.angle, tx: 0, ty: 0, steer: 0, throttle: -1, forceDir: -1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
      policies.push({ mode: 'aim', angle: bestShot.angle, tx: 0, ty: 0, steer: 0, throttle: 1, forceDir: 1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
    } else if (preferFace !== null && !chasingHoming) {
      policies.push({ mode: 'aim', angle: preferFace, tx: 0, ty: 0, steer: 0, throttle: -1, forceDir: -1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
      policies.push({ mode: 'aim', angle: preferFace, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
      if (nearestEnemyPx < 220) {
        policies.push({ mode: 'aim', angle: preferFace, tx: 0, ty: 0, steer: 0, throttle: 1, forceDir: 1, straightenInStage2: false, useFaceBias: false, stopTurnThresh: 1.05, tag: 'aim' });
      }
    }

    // 4. Perpendicular escape from urgent bullet
    if (urgentThreat) {
      const bAng = Math.atan2(urgentThreat.vy, urgentThreat.vx);
      policies.push({ mode: 'heading', angle: bAng + Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: true, stopTurnThresh: 1.25, tag: 'dodge' });
      policies.push({ mode: 'heading', angle: bAng - Math.PI / 2, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: true, stopTurnThresh: 1.25, tag: 'dodge' });
    }

    // 5. Complete 9-action discrete space (including pure in-place barrel-tuck turns!) + 0.12s micro-bursts!
    policies.push(
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: 1, forceDir: 1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: -1, forceDir: -1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 1, throttle: 1, forceDir: 1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: -1, throttle: 1, forceDir: 1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 1, throttle: -1, forceDir: -1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: -1, throttle: -1, forceDir: -1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: 1, throttle: 0, forceDir: 0, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      { mode: 'fixed', angle: self.angle, tx: 0, ty: 0, steer: -1, throttle: 0, forceDir: 0, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
    );
    if (hasLocalDanger) {
      policies.push(
        { mode: 'burst', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: 1, forceDir: 1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
        { mode: 'burst', angle: self.angle, tx: 0, ty: 0, steer: 0, throttle: -1, forceDir: -1, straightenInStage2: true, useFaceBias: false, stopTurnThresh: 1.05, tag: 'dodge' },
      );
    }

    // 6. Previous-tick continuation
    if (hasLocalDanger && tick - this.mem.lastDecisionTick <= 6 && (this.mem.lastThrottle !== 0 || this.mem.lastSteer !== 0)) {
      policies.push({
        mode: 'fixed',
        angle: self.angle,
        tx: 0,
        ty: 0,
        steer: this.mem.lastSteer,
        throttle: this.mem.lastThrottle,
        forceDir: 0,
        straightenInStage2: true,
        useFaceBias: false,
        stopTurnThresh: 1.05,
        tag: 'dodge',
      });
    }

    // 7. Doorway escapes (with combat-facing bias so we back around corners gun-first!)
    if (hasLocalDanger) {
      const nbs = smap.adj[myCell];
      for (let i = 0; i < nbs.length; i++) {
        const nb = nbs[i];
        policies.push({
          mode: 'point',
          angle: 0,
          tx: smap.cellCenterX[nb],
          ty: smap.cellCenterY[nb],
          steer: 0,
          throttle: 0,
          forceDir: 0,
          straightenInStage2: false,
          useFaceBias: true,
          stopTurnThresh: 1.15,
          tag: 'door',
        });
      }
      for (let k = 0; k < 4; k++) {
        const ang = (k * Math.PI) / 2;
        policies.push({ mode: 'heading', angle: ang, tx: 0, ty: 0, steer: 0, throttle: 0, forceDir: 0, straightenInStage2: false, useFaceBias: true, stopTurnThresh: 1.15, tag: 'dodge' });
      }
    }

    if (tick < this.mem.stuckUntil) {
      policies.push({
        mode: 'fixed',
        angle: self.angle,
        tx: 0,
        ty: 0,
        steer: this.mem.stuckTurnDir,
        throttle: -1,
        forceDir: -1,
        straightenInStage2: true,
        useFaceBias: false,
        stopTurnThresh: 1.05,
        tag: 'unstuck',
      });
    }

    // Repel gently from close loaded enemies WITHOUT fleeing backwards into corners (disabled during final anti-draw closeout or active magnet!)
    const { match: matchM, rules: rulesM } = world;
    const timeLeftM = Math.max(0, rulesM.roundDuration - matchM.elapsed);
    const infAmmoM = matchM.elapsed + 1e-9 >= rulesM.roundDuration - rulesM.infiniteAmmoDuration;
    const endgameCloseM = infAmmoM && ((enemies.length === 1 && timeLeftM < 36) || (enemies.length === 2 && timeLeftM < 22));
    const hasMagnetM = (self.magnet ?? 0) > 0.7;
    const dangerousCloseEnemies: Tank[] = [];
    if (!endgameCloseM && !hasMagnetM) {
      for (const e of enemies) {
        if (e.camo || hasAegis || e.charging) continue;
        if (e.ammo <= 0 && e.powerShots <= 0) continue;
        const d = distance(self, e);
        if (d < 120 && e.cooldown < 0.2) {
          const toSelf = Math.atan2(self.y - e.y, self.x - e.x);
          if (Math.abs(angleDiff(e.angle, toSelf)) < 0.72) {
            dangerousCloseEnemies.push(e);
          }
        }
      }
    }

    const S1_DT = 0.05;
    const S1_STEPS = 4; // 0.20s ultra-crisp Ply 1!
    const S2_DT = 0.15;
    const S2_STEPS = 5;
    void S2_DT;
    void S2_STEPS;

    let bestSteer = 0;
    let bestThrottle = 0;
    let bestTag: Policy['tag'] = 'nav';
    let bestScore = -Infinity;
    let bestHitTime = -1;
    let bestMinClr = 0;
    let bestNearMinClr = 65;
    let bestDirX = 0;
    let bestDirY = 0;

    let nearestEnemyHasLOS = false;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (!e.camo && Math.hypot(e.x - self.x, e.y - self.y) < 260 && smap.hasLOS(self.x, self.y, e.x, e.y, 4)) {
        nearestEnemyHasLOS = true;
        break;
      }
    }

    const evalStepHazards = (
      t: number,
      tNext: number,
      prev: Readonly<Pose>,
      pose: Readonly<Pose>,
      state: { hitTime: number; bufHitTime: number; virtHitTime: number; minClr: number; nearMinClr: number; beamRisk: number; mineRisk: number; fragRisk: number },
    ) => {
      const pMinX = (prev.x < pose.x ? prev.x : pose.x) - 52;
      const pMaxX = (prev.x > pose.x ? prev.x : pose.x) + 52;
      const pMinY = (prev.y < pose.y ? prev.y : pose.y) - 52;
      const pMaxY = (prev.y > pose.y ? prev.y : pose.y) + 52;
      const isNearWindow = t < 0.42;
      for (let hi = 0; hi < localHazards.length; hi++) {
        const seg = localHazards[hi];
        if (seg.t1 < t || seg.t0 > tNext) continue;
        if (seg.maxX < pMinX || seg.minX > pMaxX || seg.maxY < pMinY || seg.minY > pMaxY) continue;
        if (seg.isVirtual) {
          const vh = segmentHitsMovingTank(seg, t, tNext, prev, pose, 0);
          if (vh >= 0 && vh < state.virtHitTime) state.virtHitTime = vh;
          continue;
        }
        const bh = segmentHitsMovingTank(seg, t, tNext, prev, pose, 2.5);
        if (bh >= 0) {
          const ht = segmentHitsMovingTank(seg, t, tNext, prev, pose, 0);
          if (ht >= 0) {
            const effT = seg.weight < 0.5 ? ht + 0.5 : ht;
            if (effT < state.hitTime) state.hitTime = effT;
            if (effT < state.bufHitTime) state.bufHitTime = effT;
            state.minClr = 0;
            if (isNearWindow) state.nearMinClr = 0;
          } else {
            if (bh < state.bufHitTime) state.bufHitTime = bh;
            if (state.minClr > 1.5) state.minClr = 1.5;
            if (isNearWindow && state.nearMinClr > 1.5) state.nearMinClr = 1.5;
          }
        } else if (state.minClr > 2.5 || (isNearWindow && state.nearMinClr > 2.5)) {
          const clr = segmentClearanceToTank(seg, t, tNext, prev, pose);
          if (clr < state.minClr) state.minClr = clr;
          if (isNearWindow && clr < state.nearMinClr) state.nearMinClr = clr;
        }
      }
      for (let bi = 0; bi < beams.length; bi++) {
        const bm = beams[bi];
        if ((bm.left >= t && bm.left <= tNext) || (t === 0 && bm.left < 0)) {
          const frac = tNext > t ? clamp((bm.left - t) / (tNext - t), 0, 1) : 1;
          const bPose: Pose = {
            x: prev.x + (pose.x - prev.x) * frac,
            y: prev.y + (pose.y - prev.y) * frac,
            angle: prev.angle + angleDiff(pose.angle, prev.angle) * frac,
          };
          const db = distToBeam(bPose, bm.points);
          if (tankHitsBeam(bPose, bm.points, bm.radius + 0.8)) {
            if (bm.left < state.hitTime) state.hitTime = Math.max(0.01, bm.left);
            state.bufHitTime = Math.min(state.bufHitTime, Math.max(0.01, bm.left));
            state.beamRisk += 140 + Math.max(0, bm.radius + 36 - db) * 4.0;
          } else if (tankHitsBeam(bPose, bm.points, bm.radius + 4.5)) {
            state.bufHitTime = Math.min(state.bufHitTime, Math.max(0.01, bm.left));
            state.beamRisk += 40 + Math.max(0, bm.radius + 36 - db) * 2.5;
          } else if (db < bm.radius + 38) {
            state.beamRisk += (bm.radius + 38 - db) * 1.8;
          }
        }
      }
      for (let mi = 0; mi < mines.length; mi++) {
        const mn = mines[mi];
        if (mn.armIn > tNext + 0.15) continue;
        const md = Math.hypot(pose.x - mn.x, pose.y - mn.y);
        if (md < WEAPONS.mine.trigger + 5) {
          if ((self.aegis ?? 0) <= tNext + 0.05) {
            if (tNext < state.hitTime) state.hitTime = tNext;
            state.mineRisk += 140;
          }
        } else if (md < WEAPONS.mine.radius + 6) {
          state.mineRisk += (WEAPONS.mine.radius + 6 - md) * 0.9;
        }
      }
      for (let fi = 0; fi < fragThreats.length; fi++) {
        const ft = fragThreats[fi];
        if (Math.abs(tNext - ft.time) < 0.3) {
          const fd = Math.hypot(pose.x - ft.x, pose.y - ft.y);
          if (fd < 145 && smap.hasLOS(pose.x, pose.y, ft.x, ft.y, 2.7)) {
            state.fragRisk += ((145 - fd) / 145) * (ft.primed ? 24 : 13);
          }
        }
      }
    };

    const stepControl = (pol: Policy, pose: Readonly<Pose>, dt: number, faceTarget: number | null, inStage2: boolean, s1Idx = 0): { st: number; th: number } => {
      if (pol.mode === 'burst') {
        return !inStage2 && s1Idx < 2 ? { st: pol.steer, th: pol.throttle } : { st: 0, th: 0 };
      }
      if (pol.mode === 'heading') {
        const ctrl = closedLoopHeadingControls(pose.angle, pol.angle, true, dt, pol.forceDir, faceTarget, pol.stopTurnThresh);
        return { st: ctrl.steer, th: ctrl.throttle };
      }
      if (pol.mode === 'point') {
        const pd = Math.hypot(pol.tx - pose.x, pol.ty - pose.y);
        if (pd < 8) return { st: 0, th: 0 };
        const pAng = Math.atan2(pol.ty - pose.y, pol.tx - pose.x);
        const ctrl = closedLoopHeadingControls(pose.angle, pAng, true, dt, pol.forceDir, faceTarget, pol.stopTurnThresh);
        return { st: ctrl.steer, th: ctrl.throttle };
      }
      if (pol.mode === 'aim') {
        const diff = angleDiff(pol.angle, pose.angle);
        const st = clamp(diff / Math.max(TURN * dt, STEP_TURN * 1.5), -1, 1);
        return { st, th: pol.throttle };
      }
      return { st: inStage2 && pol.straightenInStage2 ? 0 : pol.steer, th: pol.throttle };
    };

    // 2-PASS FULL-HORIZON SURVIVAL PLANNER (ZERO STAGE-1 BLIND PRUNING!):
    // Pass 1 evaluates EVERY policy across full 1.10s (S1: 5x0.06s + S2: 8x0.10s) so 0.35s-1.10s bullets are NEVER missed!
    // Pass 2 branches the top 6 distinct Stage-1 survivors into [brake, rev, veerL, veerR] to find fwd->rev & S-curve rescues!
    const S2_FINE_DT = 0.10;
    const S2_FINE_STEPS = 8; // 0.30s + 0.80s = 1.10s total horizon at crisp 0.10s resolution!

    interface S1Node {
      pol: Policy;
      pose: Pose;
      firstSteer: number;
      firstThrottle: number;
      lastS1Throttle: number;
      faceTarget: number | null;
      st1: { hitTime: number; bufHitTime: number; virtHitTime: number; minClr: number; nearMinClr: number; beamRisk: number; mineRisk: number; fragRisk: number };
      t: number;
      pass1Score: number;
      pass1Hit: number;
      pass1MinClr: number;
      pass1EndPose: Pose;
    }

    const startDistToGoal = Math.hypot(self.x - waypoint.x, self.y - waypoint.y);
    const navWeight =
      navGoal.kind === 'kite'
        ? 3.8
        : navGoal.kind === 'powerup'
          ? 4.0
          : navGoal.holdPosition
            ? 0.45
            : 1.65;

    const shotReadySoon = bestShot !== null && self.cooldown <= 0.14 && bestShot.turnTicks <= 98;
    const isCloseQuickDraw =
      nearestEnemyPx < 155 &&
      nearestEnemyHasLOS &&
      bestShot !== null &&
      bestShot.bounces === 0 &&
      self.cooldown <= 0.12 &&
      this.canConsiderFiring(world);
    const hasGunForClose = this.canConsiderFiring(world);

    const scoreTerminalBranch = (
      bst: { hitTime: number; bufHitTime: number; virtHitTime: number; minClr: number; nearMinClr: number; beamRisk: number; mineRisk: number; fragRisk: number },
      bp: Readonly<Pose>,
      bt: number,
    ): number => {
      let termRisk = 0;
      let endCrowding = 0;
      if (localHazards.length > 0) {
        for (let hi = 0; hi < localHazards.length; hi++) {
          const seg = localHazards[hi];
          if (seg.isVirtual) continue;
          if (bst.hitTime === Infinity && seg.t1 >= bt) {
            if (segmentHitsMovingTank(seg, bt, 1.85, bp, bp, 2.5) >= 0) termRisk += 650;
          }
          if (seg.t0 < 1.3 && bp.x >= seg.minX - 64 && bp.x <= seg.maxX + 64 && bp.y >= seg.minY - 64 && bp.y <= seg.maxY + 64) {
            endCrowding++;
          }
        }
      }

      let sc = bst.hitTime < Infinity ? -(12000 - bst.hitTime * 4500) : 3000;
      if (bst.bufHitTime < Infinity && bst.hitTime === Infinity) {
        sc -= 4500 - bst.bufHitTime * 1800;
      }
      if (bst.virtHitTime < Infinity) {
        sc -= 2400 - bst.virtHitTime * 700;
      }
      const bpCell = smap.cellAt(bp.x, bp.y);
      const crowdPenalty = endCrowding >= 3 ? endCrowding * (smap.cellDeg[bpCell] <= 2 ? 42 : 30) : endCrowding * 18;
      sc -= termRisk + crowdPenalty + bst.beamRisk * 32 + bst.mineRisk * 24 + bst.fragRisk * 11;
      // CAP minClr reward at 9px (126 max, NOT 448!) so we take razor-sharp safe sidesteps FORWARD instead of fleeing into walls!
      sc += Math.min(9, bst.minClr) * 14;

      for (let ei = 0; ei < dangerousCloseEnemies.length; ei++) {
        const ce = dangerousCloseEnemies[ei];
        const cd = Math.hypot(bp.x - ce.x, bp.y - ce.y);
        if (cd < 102 && smap.hasLOS(bp.x, bp.y, ce.x, ce.y, 4)) {
          sc -= (102 - cd) * 4.5;
        }
      }

      // Gentle guard against literally reversing ass-first into a close enemy!
      if (nearestEnemy && nearestEnemyPx < 190 && !chasingHoming && hasGunForClose) {
        const endDistE = Math.hypot(bp.x - nearestEnemy.x, bp.y - nearestEnemy.y);
        if (endDistE < nearestEnemyPx - 14 && endDistE < 150) {
          const angToE = Math.atan2(nearestEnemy.y - bp.y, nearestEnemy.x - bp.x);
          const endFaceErr = Math.abs(angleDiff(angToE, bp.angle));
          if (endFaceErr > 2.25) sc -= 180;
        }
      }

      if (localHazards.length > 0 || nearestEnemyPx < 320) {
        sc -= smap.wallHugPenalty(bp.x, bp.y) * 6.2;
        const bcx = Math.floor(bp.x / CELL);
        const bcy = Math.floor(bp.y / CELL);
        if (bcx <= 0 || bcx >= smap.cols - 1 || bcy <= 0 || bcy >= smap.rows - 1) {
          sc -= 18;
        }
      }
      return sc;
    };

    const scoreFinalPolicy = (
      branchScore: number,
      branchHit: number,
      branchMinClr: number,
      endPose: Readonly<Pose>,
      pol: Policy,
      firstSteer: number,
      firstThrottle: number,
    ): { total: number; ux: number; uy: number } => {
      let score = branchScore;
      const finalCell = smap.cellAt(endPose.x, endPose.y);

      if (chasingHoming) {
        const dNow = Math.hypot(self.x - chasingHoming.x, self.y - chasingHoming.y);
        const dEnd = Math.hypot(endPose.x - chasingHoming.x, endPose.y - chasingHoming.y);
        score += (dEnd - dNow) * (dNow < 260 ? 6.5 : 3.2);
        if (!smap.hasLOS(endPose.x, endPose.y, chasingHoming.x, chasingHoming.y, 4)) score += dNow < 260 ? 120 : 55;
      }

      const endDistToGoal = Math.hypot(endPose.x - waypoint.x, endPose.y - waypoint.y);
      score += (startDistToGoal - endDistToGoal) * navWeight;

      score += smap.cellOpen[finalCell] * 7.5;
      if (smap.cellDeg[finalCell] === 1 && navGoal.cell !== finalCell) score -= 110;

      if (navGoal.holdPosition && pol.tag === 'hold' && branchMinClr > 16) score += 20;

      if (preferFace !== null && !chasingHoming && (navGoal.kind !== 'powerup' || isCloseQuickDraw)) {
        const faceErr = Math.abs(angleDiff(preferFace, endPose.angle));
        const faceWeight = isCloseQuickDraw
          ? 240
          : shotReadySoon
            ? bestShot!.score > 16
              ? 125
              : 80
            : nearestEnemyPx < 240
              ? 68
              : 24;
        score += (Math.PI - faceErr) * faceWeight * 0.5;
        if (pol.tag === 'aim' && branchMinClr > 7) {
          if (firstThrottle === 0) {
            if (isCloseQuickDraw || (shotReadySoon && (!nearestEnemyHasLOS || bestShot!.weapon === 'rail' || bestShot!.weapon === 'laser'))) {
              score += isCloseQuickDraw ? 65 : 36;
            } else {
              score -= 34;
            }
          } else {
            score += isCloseQuickDraw ? 95 : shotReadySoon ? 48 : 20;
          }
        }
      }

      if (branchMinClr > 24 && pol.tag === 'nav' && !navGoal.holdPosition) score += 14;

      const dX = endPose.x - self.x;
      const dY = endPose.y - self.y;
      const dLen = Math.hypot(dX, dY);
      const ux = dLen > 1 ? dX / dLen : 0;
      const uy = dLen > 1 ? dY / dLen : 0;
      if (tick - this.mem.lastDecisionTick <= 6 && branchHit === Infinity) {
        if (this.mem.lastMoveDirX !== 0 || this.mem.lastMoveDirY !== 0) {
          const dot = ux * this.mem.lastMoveDirX + uy * this.mem.lastMoveDirY;
          if (dot > 0.4) score += 34 * dot;
          else if (dot < -0.4 && branchMinClr > 10) score -= 18;
        }
        if (firstThrottle !== 0 && Math.sign(firstThrottle) === Math.sign(this.mem.lastThrottle)) {
          score += 18;
          if (Math.sign(firstSteer) === Math.sign(this.mem.lastSteer)) score += 10;
        }
      }

      for (const p of powerups) {
        if (this.powerupValue(world, p.type) > 0 && Math.hypot(endPose.x - p.x, endPose.y - p.y) < 30) {
          score += 120;
        }
      }
      return { total: score, ux, uy };
    };

    const s1Nodes: S1Node[] = [];

    // PASS 1: Full-horizon continuation on EVERY policy (NEVER blind-prunes 0.35s-1.10s dodges!)
    for (let pi = 0; pi < policies.length; pi++) {
      if (pi >= 14 && (pi & 1) === 0 && (performance.now() - tPlanStart > 2.4 || performance.now() - tDecideStart > 5.4)) break;
      const pol = policies[pi];
      const pose: Pose = { x: self.x, y: self.y, angle: self.angle };
      let firstSteer = 0;
      let firstThrottle = 0;
      let lastS1Throttle = pol.throttle;
      const st1 = { hitTime: Infinity, bufHitTime: Infinity, virtHitTime: Infinity, minClr: 65, nearMinClr: 65, beamRisk: 0, mineRisk: 0, fragRisk: 0 };
      let t = 0;
      const faceTarget = pol.useFaceBias ? preferFace : null;

      for (let si = 0; si < S1_STEPS; si++) {
        const { st, th } = stepControl(pol, pose, S1_DT, faceTarget, false, si);
        if (si === 0) {
          firstSteer = st;
          firstThrottle = th;
        }
        lastS1Throttle = th;
        const prev: Pose = { x: pose.x, y: pose.y, angle: pose.angle };
        if (st !== 0 || th !== 0) smap.stepTankFast(pose, st, th, S1_DT, self.id, nearTanks, 3.5);
        const tNext = t + S1_DT;
        evalStepHazards(t, tNext, prev, pose, st1);
        t = tNext;
      }

      // Immediately evaluate Stage-2 continuation to 1.10s!
      const bp: Pose = { x: pose.x, y: pose.y, angle: pose.angle };
      const bst = { ...st1 };
      let bt = t;
      for (let s2 = 0; s2 < S2_FINE_STEPS; s2++) {
        const ctrl = stepControl(pol, bp, S2_FINE_DT, faceTarget, true);
        const prev: Pose = { x: bp.x, y: bp.y, angle: bp.angle };
        if (ctrl.st !== 0 || ctrl.th !== 0) smap.stepTankFast(bp, ctrl.st, ctrl.th, S2_FINE_DT, self.id, nearTanks, 6.5);
        const btNext = bt + S2_FINE_DT;
        evalStepHazards(bt, btNext, prev, bp, bst);
        bt = btNext;
      }

      const bScore = scoreTerminalBranch(bst, bp, bt);
      const { total, ux, uy } = scoreFinalPolicy(bScore, bst.hitTime, bst.minClr, bp, pol, firstSteer, firstThrottle);

      if (total > bestScore) {
        bestScore = total;
        bestSteer = firstSteer;
        bestThrottle = firstThrottle;
        bestTag = pol.tag;
        bestHitTime = bst.hitTime;
        bestMinClr = bst.minClr;
        bestNearMinClr = bst.nearMinClr;
        bestDirX = ux;
        bestDirY = uy;
      }

      s1Nodes.push({
        pol,
        pose,
        firstSteer,
        firstThrottle,
        lastS1Throttle,
        faceTarget,
        st1,
        t,
        pass1Score: total,
        pass1Hit: bst.hitTime,
        pass1MinClr: bst.minClr,
        pass1EndPose: bp,
      });
    }

    // PASS 2: TRUE 4-PLY SPACE-TIME MATRIX BEAM SEARCH (0.20 -> 0.48 -> 0.84 -> 1.24s) when danger is present!
    // Explores multi-step maneuvers (fwd->rev->veerL->brake, pause->sprint->S-curve) through 5-bullet checkmate boxes!
    if (hasLocalDanger && performance.now() - tPlanStart < 2.8 && performance.now() - tDecideStart < 6.2) {
      interface BeamState {
        rootPol: Policy;
        firstSteer: number;
        firstThrottle: number;
        lastThrottle: number;
        pose: Pose;
        st: { hitTime: number; bufHitTime: number; virtHitTime: number; minClr: number; nearMinClr: number; beamRisk: number; mineRisk: number; fragRisk: number };
        t: number;
        rank: number;
      }

      s1Nodes.sort((a, b) => {
        const aSafe = a.st1.bufHitTime === Infinity ? 1 : 0;
        const bSafe = b.st1.bufHitTime === Infinity ? 1 : 0;
        if (aSafe !== bSafe) return bSafe - aSafe;
        return b.pass1Score - a.pass1Score;
      });

      const dedupKeep = (list: BeamState[], maxKeep: number): BeamState[] => {
        list.sort((a, b) => b.rank - a.rank);
        const out: BeamState[] = [];
        for (let i = 0; i < list.length && out.length < maxKeep; i++) {
          const c = list[i];
          let dup = false;
          for (let j = 0; j < out.length; j++) {
            const o = out[j];
            if (Math.hypot(c.pose.x - o.pose.x, c.pose.y - o.pose.y) < 8 && Math.abs(angleDiff(c.pose.angle, o.pose.angle)) < 0.35) {
              dup = true;
              break;
            }
          }
          if (!dup) out.push(c);
        }
        return out;
      };

      const expandPly = (
        parents: BeamState[],
        actions: readonly ('brake' | 'fwd' | 'rev' | 'veerL' | 'veerR')[],
        stepDt: number,
        stepCnt: number,
        isLeaf: boolean,
        maxNext: number,
      ): BeamState[] => {
        const next: BeamState[] = [];
        for (let pi = 0; pi < parents.length; pi++) {
          if (performance.now() - tPlanStart > 3.4 || performance.now() - tDecideStart > 6.8) break;
          const par = parents[pi];
          for (let ai = 0; ai < actions.length; ai++) {
            if (performance.now() - tPlanStart > 3.6 || performance.now() - tDecideStart > 7.1) break;
            const act = actions[ai];
            let st = 0;
            let th = 0;
            if (act === 'fwd') {
              th = par.lastThrottle !== 0 ? par.lastThrottle : 1;
            } else if (act === 'rev') {
              th = par.lastThrottle !== 0 ? -par.lastThrottle : -1;
            } else if (act === 'veerL') {
              st = -1;
              th = par.lastThrottle !== 0 ? par.lastThrottle : 1;
            } else if (act === 'veerR') {
              st = 1;
              th = par.lastThrottle !== 0 ? par.lastThrottle : -1;
            }
            const bp: Pose = { x: par.pose.x, y: par.pose.y, angle: par.pose.angle };
            const bst = { ...par.st };
            let bt = par.t;
            for (let k = 0; k < stepCnt; k++) {
              const prev: Pose = { x: bp.x, y: bp.y, angle: bp.angle };
              const curSt = k < 2 ? st : 0;
              if (curSt !== 0 || th !== 0) smap.stepTankFast(bp, curSt, th, stepDt, self.id, nearTanks, 6.5);
              const btNext = bt + stepDt;
              evalStepHazards(bt, btNext, prev, bp, bst);
              bt = btNext;
            }
            if (isLeaf) {
              const bScore = scoreTerminalBranch(bst, bp, bt);
              const { total, ux, uy } = scoreFinalPolicy(bScore, bst.hitTime, bst.minClr, bp, par.rootPol, par.firstSteer, par.firstThrottle);
              if (total > bestScore) {
                bestScore = total;
                bestSteer = par.firstSteer;
                bestThrottle = par.firstThrottle;
                bestTag = par.rootPol.tag;
                bestHitTime = bst.hitTime;
                bestMinClr = bst.minClr;
                bestNearMinClr = bst.nearMinClr;
                bestDirX = ux;
                bestDirY = uy;
              }
            } else {
              let rank = bst.hitTime < Infinity ? -(12000 - bst.hitTime * 4500) : 3000;
              if (bst.bufHitTime < Infinity && bst.hitTime === Infinity) rank -= 4500 - bst.bufHitTime * 1800;
              if (bst.virtHitTime < Infinity) rank -= 2200 - bst.virtHitTime * 650;
              rank -= bst.beamRisk * 32 + bst.mineRisk * 24 + bst.fragRisk * 11;
              rank += Math.min(9, bst.minClr) * 14 - smap.wallHugPenalty(bp.x, bp.y) * 5.0;
              rank += (startDistToGoal - Math.hypot(bp.x - waypoint.x, bp.y - waypoint.y)) * navWeight * 0.5;
              next.push({
                rootPol: par.rootPol,
                firstSteer: par.firstSteer,
                firstThrottle: par.firstThrottle,
                lastThrottle: th,
                pose: bp,
                st: bst,
                t: bt,
                rank,
              });
            }
          }
        }
        return isLeaf ? [] : dedupKeep(next, maxNext);
      };

      // V12 PROVEN top-5 distinct Ply-1 seeds!
      const ply1Seeds = dedupKeep(
        s1Nodes.map((n) => ({
          rootPol: n.pol,
          firstSteer: n.firstSteer,
          firstThrottle: n.firstThrottle,
          lastThrottle: n.lastS1Throttle,
          pose: n.pose,
          st: n.st1,
          t: n.t,
          rank: (n.st1.bufHitTime === Infinity ? 10000 : 0) + n.pass1Score,
        })),
        5,
      );

      // Ply 2: 0.20 -> 0.48s (4 x 0.07s)
      const ply2 = expandPly(ply1Seeds, ['brake', 'fwd', 'rev', 'veerL', 'veerR'], 0.07, 4, false, 6);
      // Ply 3: 0.48 -> 0.84s (4 x 0.09s)
      const ply3 = ply2.length > 0 ? expandPly(ply2, ['brake', 'fwd', 'rev', 'veerL', 'veerR'], 0.09, 4, false, 5) : [];
      // Ply 4 (Leaf): 0.84 -> 1.24s (4 x 0.10s)
      if (ply3.length > 0) {
        expandPly(ply3, ['brake', 'fwd', 'rev'], 0.10, 4, true, 0);
      }
    }

    this.mem.lastSteer = bestSteer;
    this.mem.lastThrottle = bestThrottle;
    this.mem.lastMoveDirX = bestDirX;
    this.mem.lastMoveDirY = bestDirY;
    this.mem.lastDecisionTick = tick;

    const useKit = this.decideKitUse(
      world,
      smap,
      bestHitTime,
      bestMinClr,
      beams,
      dangerousBulletNear,
      chasingHoming,
      powerups,
    );

    const homingTooClose = chasingHoming !== null && distance(chasingHoming, self) < 300;
    const beamImminent = beams.some((b) => b.left < 0.48 && tankHitsBeam(self, b.points, b.radius + 5));

    if (fragDetonate) {
      return {
        segments: [
          {
            ticks: 1,
            steer: bestSteer,
            throttle: bestThrottle,
            fire: 'once',
            ...(useKit ? { use: 'once' as const } : {}),
          },
          { ticks: 2, steer: bestSteer, throttle: bestThrottle },
        ],
      };
    }

    // Precision multi-segment sniping (with exact on-the-move firing pose & aggressive close-kill gate!)
    if (
      bestShot &&
      !hasMyFragInFlight &&
      !homingTooClose &&
      !beamImminent &&
      (!self.camo || (bestShot.score > 16.5 && bestShot.travelTime < 0.78) || self.camo.left < 0.5)
    ) {
      const cdTicks = Math.max(0, Math.ceil(self.cooldown * TICK_RATE - 1e-6));
      const isPinWeapon = bestShot.weapon === 'laser' || bestShot.weapon === 'rail';
      const isLethalClose = !isPinWeapon && (bestShot.travelTime < 0.78 || bestShot.weapon === 'rapid' || bestShot.weapon === 'scatter');

      // Gate snipe window on NEAR-TERM clearance (0..0.42s), NOT a harmless 0.95s future graze!
      const maxAllowedFireTick =
        bestHitTime > 0.38 && (bestNearMinClr > 5.0 || hasAegis)
          ? 5
          : bestHitTime > 0.2 && (isLethalClose || bestNearMinClr > 2.8) && !isPinWeapon
            ? 3
            : bestHitTime > 0.08 && !isPinWeapon
              ? 1
              : 0;

      // Decide firing throttle: keep dodge throttle on direct/close snap shots; brake on delicate bounce shots
      const aimThrottle = isPinWeapon
        ? 0
        : bestShot.bounces === 0
          ? bestThrottle
          : bestShot.margin > 0.032
            ? bestThrottle * 0.5
            : 0;

      const fireAngle = bestShot.angle;
      const dAng = angleDiff(fireAngle, self.angle);
      const absD = Math.abs(dAng);
      const fullTurnTicks = Math.floor(absD / STEP_TURN);
      const remAng = dAng - Math.sign(dAng) * fullTurnTicks * STEP_TURN;
      const needTicks = fullTurnTicks + (Math.abs(remAng) > 1e-4 ? 1 : 0);
      const fireTick = Math.max(1, needTicks, cdTicks + 1);

      if (fireTick <= maxAllowedFireTick) {
        // Simulate ACTUAL tank wall-sliding pose at fireTick; verify safety against BOTH walls/self AND live bullets!
        let finalAimThrottle = aimThrottle;
        const simPose: Pose = { x: self.x, y: self.y, angle: self.angle };
        let aimWalksIntoBullet = false;
        if (fireTick > 1 && localHazards.length > 0 && !hasAegis) {
          const checkPose: Pose = { x: self.x, y: self.y, angle: self.angle };
          const aimSt = Math.sign(dAng);
          const dtStep = fireTick * TICK_DT;
          smap.stepTankFast(checkPose, aimSt, finalAimThrottle, dtStep, self.id, nearTanks, 3.0);
          for (let hi = 0; hi < localHazards.length; hi++) {
            const seg = localHazards[hi];
            if (seg.isVirtual || seg.t0 > dtStep + 0.25 || seg.t1 < 0) continue;
            if (segmentHitsMovingTank(seg, 0, dtStep, curPose, checkPose, 1.5) >= 0) {
              aimWalksIntoBullet = true;
              break;
            }
          }
          simPose.x = checkPose.x;
          simPose.y = checkPose.y;
          simPose.angle = checkPose.angle;
        } else if (finalAimThrottle !== 0) {
          smap.stepTankFast(simPose, Math.sign(dAng), finalAimThrottle, fireTick * TICK_DT, self.id, nearTanks, 3.0);
        }
        const simTank = { ...self, x: simPose.x, y: simPose.y, angle: fireAngle };
        const mx1 = simPose.x + Math.cos(fireAngle) * MUZZLE_LEN;
        const my1 = simPose.y + Math.sin(fireAngle) * MUZZLE_LEN;
        let muzzleClear =
          !aimWalksIntoBullet &&
          (bestShot.weapon === 'rail' ||
            (smap.firstWallT(simPose.x, simPose.y, mx1 - simPose.x, my1 - simPose.y, SHELL_RADIUS) < 0 &&
              (finalAimThrottle === 0 ||
                (!this.checkShotSafetyAndHit(simTank, fireAngle - AIM_ERR, 2.0, 5, smap, tanks, SHELL_SPEED, false).hitsSelf &&
                  !this.checkShotSafetyAndHit(simTank, fireAngle, 2.0, 5, smap, tanks, SHELL_SPEED, false).hitsSelf &&
                  !this.checkShotSafetyAndHit(simTank, fireAngle + AIM_ERR, 2.0, 5, smap, tanks, SHELL_SPEED, false).hitsSelf))));

        if (!muzzleClear && finalAimThrottle !== 0) {
          finalAimThrottle = 0;
          const mx0 = self.x + Math.cos(fireAngle) * MUZZLE_LEN;
          const my0 = self.y + Math.sin(fireAngle) * MUZZLE_LEN;
          muzzleClear = smap.firstWallT(self.x, self.y, mx0 - self.x, my0 - self.y, SHELL_RADIUS) < 0;
        }

        if (muzzleClear) {
          if (bestShot.targetId >= 0) {
            this.mem.recentShotOnEnemy.set(bestShot.targetId, {
              vx: Math.cos(fireAngle),
              vy: Math.sin(fireAngle),
              tick: tick + fireTick,
            });
          }

          const segs: DecisionSegment[] = [];
          if (fullTurnTicks > 0) {
            segs.push({
              ticks: fullTurnTicks,
              steer: Math.sign(dAng),
              throttle: finalAimThrottle,
              ...(useKit ? { use: 'once' as const } : {}),
            });
          }
          const ticksLeftBeforeFire = fireTick - fullTurnTicks;
          if (ticksLeftBeforeFire > 1) {
            if (Math.abs(remAng) > 1e-4) {
              segs.push({
                ticks: 1,
                steer: clamp(remAng / STEP_TURN, -1, 1),
                throttle: finalAimThrottle,
                ...(useKit && segs.length === 0 ? { use: 'once' as const } : {}),
              });
              if (ticksLeftBeforeFire - 2 > 0) {
                segs.push({ ticks: ticksLeftBeforeFire - 2, steer: 0, throttle: finalAimThrottle });
              }
              segs.push({ ticks: 1, steer: 0, throttle: finalAimThrottle, fire: 'once' });
            } else {
              segs.push({
                ticks: ticksLeftBeforeFire - 1,
                steer: 0,
                throttle: finalAimThrottle,
                ...(useKit && segs.length === 0 ? { use: 'once' as const } : {}),
              });
              segs.push({ ticks: 1, steer: 0, throttle: finalAimThrottle, fire: 'once' });
            }
          } else {
            segs.push({
              ticks: 1,
              steer: clamp(remAng / STEP_TURN, -1, 1),
              throttle: finalAimThrottle,
              fire: 'once',
              ...(useKit && segs.length === 0 ? { use: 'once' as const } : {}),
            });
          }

          if (!isPinWeapon) {
            const followTicks = Math.max(1, 4 - fireTick);
            segs.push({ ticks: followTicks, steer: bestSteer, throttle: bestThrottle });
          }
          return { segments: segs };
        }
      }
    }

    // Zero-cost opportunistic fire while moving/dodging (ONLY when off cooldown, NEVER steals cooldown from bestShot!)
    const ticks = bestHitTime < 1.2 || bestMinClr < 20 || chasingHoming || bestTag === 'aim' ? 3 : 4;
    let oppFire = false;
    if (
      !hasMyFragInFlight &&
      !homingTooClose &&
      !beamImminent &&
      self.cooldown <= 1e-5 &&
      self.power !== 'laser' &&
      self.power !== 'rail' &&
      self.power !== 'mine' &&
      self.power !== 'homing' &&
      self.power !== 'frag' &&
      !self.camo &&
      this.canConsiderFiring(world)
    ) {
      const nextAngle = self.angle + bestSteer * STEP_TURN;
      if (this.checkOpportunisticFire(world, smap, nextAngle)) oppFire = true;
    }

    return {
      segments: [
        {
          ticks,
          steer: bestSteer,
          throttle: bestThrottle,
          ...(oppFire ? { fire: 'once' as const } : {}),
          ...(useKit ? { use: 'once' as const } : {}),
        },
      ],
    };
  }

  private checkOpportunisticFire(world: BotContext, smap: SpatialMap, angle: number): boolean {
    const { self, tanks, enemies, match, rules } = world;
    const infAmmo = match.elapsed + 1e-9 >= rules.roundDuration - rules.infiniteAmmoDuration;
    if (!infAmmo && self.ammo <= 5) {
      const near = enemies.some((e) => !e.camo && !e.aegis && !e.magnet && distance(self, e) < 145);
      if (!near || self.ammo <= 0) return false;
    }
    const isScatter = self.power === 'scatter';
    const offsets = isScatter && (infAmmo || self.ammo >= 3) ? [-0.17, 0, 0.17] : [0];

    const targets = enemies
      .filter((e) => !e.camo && !e.aegis && !e.magnet)
      .map((e) => ({ tank: e, leadX: e.x + e.vx * 0.18, leadY: e.y + e.vy * 0.18, predAngle: e.angle }));
    if (targets.length === 0) return false;

    const maxD = !infAmmo && self.ammo <= 5 ? 145 : infAmmo ? 460 : 340;
    const maxB = !infAmmo && self.ammo <= 5 ? 0 : 2;
    const probe = this.probeBallisticRay(self, angle, maxB, maxD, smap, tanks, targets);
    if (probe.hitEnemyId === -1) return false;
    if (probe.distance > 140 && !infAmmo) {
      const pL = this.probeBallisticRay(self, angle - 0.012, maxB, maxD, smap, tanks, targets);
      const pR = this.probeBallisticRay(self, angle + 0.012, maxB, maxD, smap, tanks, targets);
      if (pL.hitEnemyId !== probe.hitEnemyId && pR.hitEnemyId !== probe.hitEnemyId) return false;
    }

    const strictSelf = smap.cellDeg[smap.cellAt(self.x, self.y)] <= 1;
    for (const off of offsets) {
      for (const err of [-AIM_ERR * 1.25, 0, AIM_ERR * 1.25]) {
        const chk = this.checkShotSafetyAndHit(self, angle + off + err, strictSelf ? 3.0 : 2.2, 5, smap, tanks, SHELL_SPEED, strictSelf);
        if (chk.hitsSelf || chk.hitsMate) return false;
      }
    }
    return true;
  }

  private shouldUseKitWhileCharging(world: BotContext, smap: SpatialMap): boolean {
    const { self, bullets } = world;
    if (!self.kit) return false;
    if (self.kit.type === 'aegis') {
      for (const b of bullets) {
        if (b.owner === self.id && b.bounces === 0) continue;
        if (distance(b, self) < 62) return true;
      }
    } else if (self.kit.type === 'magnet') {
      for (const b of bullets) {
        if (b.owner === self.id && b.bounces === 0) continue;
        if (
          distance(b, self) < DEFENCES.magnet.reach - 4 &&
          smap.firstWallT(self.x, self.y, b.x - self.x, b.y - self.y, 0) < 0
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private decideKitUse(
    world: BotContext,
    smap: SpatialMap,
    bestHitTime: number,
    bestMinClr: number,
    beams: readonly BeamThreat[],
    dangerousBulletNear: boolean,
    chasingHoming: BulletObservation | null,
    powerups: BotContext['powerups'],
  ): boolean {
    const { self, bullets, enemies } = world;
    if (!self.kit) return false;
    const kt = self.kit.type;

    for (const p of powerups) {
      if ((p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo') && distance(self, p) < 42) {
        return true;
      }
    }

    if (kt === 'aegis') {
      if (bestHitTime < 0.28 && !self.aegis) return true;
      for (const bm of beams) {
        if (bm.left < 0.2 && tankHitsBeam(self, bm.points, bm.radius + 4)) return true;
      }
      // Proactively pop Aegis in a close point-blank duel to win invincibly!
      if (enemies.some((e) => !e.camo && !e.aegis && distance(self, e) < 130 && e.cooldown < 0.2 && smap.hasLOS(self.x, self.y, e.x, e.y, 4))) {
        return true;
      }
      if (self.kit.left < 1.0 && enemies.some((e) => !e.camo && distance(self, e) < 250)) return true;
      return false;
    }

    if (kt === 'magnet') {
      if (dangerousBulletNear) return true;
      if (bestHitTime < 0.28) return true;
      for (const b of bullets) {
        if (
          b.kind === 'homing' &&
          b.owner !== self.id &&
          distance(b, self) < DEFENCES.magnet.reach + 12 &&
          smap.firstWallT(self.x, self.y, b.x - self.x, b.y - self.y, 0) < 0
        ) {
          return true;
        }
      }
      return false;
    }

    if (kt === 'camo') {
      if (chasingHoming && distance(chasingHoming, self) < 310) return true;
      if (bestMinClr < 10 && bestHitTime > 0.35 && enemies.length >= 2) return true;
      if (self.ammo <= 1 && self.powerShots === 0 && enemies.some((e) => !e.camo && distance(self, e) < 230)) return true;
      if (self.kit.left < 0.45) return true;
      return false;
    }

    return false;
  }

  private computeWaypoint(self: Readonly<Tank>, goal: NavGoal, smap: SpatialMap): Point {
    const startCell = smap.cellAt(self.x, self.y);
    if (startCell === goal.cell) return { x: goal.x, y: goal.y };
    if (smap.hasLOS(self.x, self.y, goal.x, goal.y, 17)) return { x: goal.x, y: goal.y };

    let cur = startCell;
    let bestPt: Point = { x: smap.cellCenterX[startCell], y: smap.cellCenterY[startCell] };
    for (let step = 0; step < 5; step++) {
      const nxt = smap.nextCell(cur, goal.cell);
      if (nxt < 0 || nxt === cur) break;
      const nx = nxt === goal.cell ? goal.x : smap.cellCenterX[nxt];
      const ny = nxt === goal.cell ? goal.y : smap.cellCenterY[nxt];
      if (step === 0 || smap.hasLOS(self.x, self.y, nx, ny, 16)) {
        bestPt = { x: nx, y: ny };
      } else {
        break;
      }
      cur = nxt;
      if (cur === goal.cell) break;
    }
    return bestPt;
  }
}
