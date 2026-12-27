// 比赛提交文件：Claude Fable 5.2，第六轮从零重写。
// 思路：每 3 帧决策一次。先把所有子弹（含反弹）往后推 1.4 秒，再把自己的二三十种走法
// 逐个往后模拟，挑不挨打、又能往目标走或能瞄上敌人的那一种；开火前用同一套射线算好弹道。
import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import { magnetSteer } from '../magnet.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';

type World = BotContext;
type TankT = World['tanks'][number];
type BulletT = World['bullets'][number];

const CS = 64;
const DT = 1 / 120;
const SPD = 108;
const TRN = 3.9;
const BSP = 140;
const STEP = 3;
const SDT = STEP * DT;
const NS = 56;
const HORIZON = NS * SDT;
const MAXB = 128;
const FAR = 1e9;
const MUZ = 27.75;
const PI = Math.PI;
const TAU = PI * 2;
const HITM = 2.6;
const TURN_STEP = TRN * SDT;
const MOVE_STEP = SPD * SDT;

function adiff(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d > PI) d -= TAU;
  else if (d < -PI) d += TAU;
  return d;
}
function clamp1(v: number): number {
  return v > 1 ? 1 : v < -1 ? -1 : v;
}
/** Squared distance between a segment and an axis-aligned box. */
function segBoxD2(
  ax: number, ay: number, bx: number, by: number,
  x0: number, y0: number, x1: number, y1: number,
): number {
  if (ax >= x0 && ax <= x1 && ay >= y0 && ay <= y1) return 0;
  const dx = bx - ax, dy = by - ay;
  let t0 = 0, t1 = 1, ok = true;
  if (dx > -1e-9 && dx < 1e-9) {
    if (ax < x0 || ax > x1) ok = false;
  } else {
    let a = (x0 - ax) / dx, b = (x1 - ax) / dx;
    if (a > b) { const q = a; a = b; b = q; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
  }
  if (ok) {
    if (dy > -1e-9 && dy < 1e-9) {
      if (ay < y0 || ay > y1) ok = false;
    } else {
      let a = (y0 - ay) / dy, b = (y1 - ay) / dy;
      if (a > b) { const q = a; a = b; b = q; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    }
  }
  if (ok && t0 <= t1) return 0;
  let ex = ax < x0 ? x0 - ax : ax > x1 ? ax - x1 : 0;
  let ey = ay < y0 ? y0 - ay : ay > y1 ? ay - y1 : 0;
  let best = ex * ex + ey * ey;
  ex = bx < x0 ? x0 - bx : bx > x1 ? bx - x1 : 0;
  ey = by < y0 ? y0 - by : by > y1 ? by - y1 : 0;
  let d = ex * ex + ey * ey;
  if (d < best) best = d;
  const l2 = dx * dx + dy * dy || 1;
  for (let k = 0; k < 4; k++) {
    const cx = k === 0 || k === 3 ? x0 : x1;
    const cy = k < 2 ? y0 : y1;
    let t = ((cx - ax) * dx + (cy - ay) * dy) / l2;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const qx = cx - ax - t * dx, qy = cy - ay - t * dy;
    d = qx * qx + qy * qy;
    if (d < best) best = d;
  }
  return best;
}
// Tank parts as the game collides them: inset boxes (left track, right track, hull, barrel) and their radii.
const PX0 = [-14, -14, -10, 1.3];
const PY0 = [-12, 9, -6, -1.7];
const PX1 = [13, 13, 10, 23.7];
const PY1 = [-9, 12, 6, 1.7];
const PR = [2, 2, 3, 1.3];
const CK = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 18, 22, 26, 31];
let qD = 0, qWX = 0, qWY = 0, qBX = 0, qBY = 0;
/** Closest points between a segment and a box, picked in the same order as the game's contact solver. */
function closestSB(
  ax: number, ay: number, bx: number, by: number,
  x0: number, y0: number, x1: number, y1: number,
): void {
  if (segBoxD2(ax, ay, bx, by, x0, y0, x1, y1) === 0) { qD = 0; return; }
  let cx = ax < x0 ? x0 : ax > x1 ? x1 : ax, cy = ay < y0 ? y0 : ay > y1 ? y1 : ay;
  qWX = ax; qWY = ay; qBX = cx; qBY = cy; qD = Math.hypot(cx - ax, cy - ay);
  cx = bx < x0 ? x0 : bx > x1 ? x1 : bx; cy = by < y0 ? y0 : by > y1 ? y1 : by;
  let d = Math.hypot(cx - bx, cy - by);
  if (d < qD) { qD = d; qWX = bx; qWY = by; qBX = cx; qBY = cy; }
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
  for (let k = 0; k < 4; k++) {
    const px = k === 0 || k === 3 ? x0 : x1, py = k < 2 ? y0 : y1;
    let t = ((px - ax) * dx + (py - ay) * dy) / l2;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const wx = ax + t * dx, wy = ay + t * dy;
    d = Math.hypot(px - wx, py - wy);
    if (d < qD) { qD = d; qWX = wx; qWY = wy; qBX = px; qBY = py; }
  }
}
/** Entry distance of a ray into a box, 0 when it starts inside, Infinity when it misses. */
function slab(
  ox: number, oy: number, dx: number, dy: number,
  x0: number, y0: number, x1: number, y1: number, maxT: number,
): number {
  let t0 = 0, t1 = maxT;
  if (dx > -1e-9 && dx < 1e-9) {
    if (ox < x0 || ox > x1) return Infinity;
  } else {
    let a = (x0 - ox) / dx, b = (x1 - ox) / dx;
    if (a > b) { const q = a; a = b; b = q; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return Infinity;
  }
  if (dy > -1e-9 && dy < 1e-9) {
    if (oy < y0 || oy > y1) return Infinity;
  } else {
    let a = (y0 - oy) / dy, b = (y1 - oy) / dy;
    if (a > b) { const q = a; a = b; b = q; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return Infinity;
  }
  return t0;
}

export class ContestantBot extends AbstractPlayer {
  // ---- map ----
  private ready = false;
  private cols = 20;
  private rows = 10;
  private ncell = 200;
  private nw = 0;
  private wx1 = new Float64Array(0);
  private wy1 = new Float64Array(0);
  private wx2 = new Float64Array(0);
  private wy2 = new Float64Array(0);
  private wh = new Uint8Array(0);
  private cellW: Int16Array[] = [];
  private open = new Uint8Array(0);
  private nbr = [0, 0, 0, 0];
  private fields = new Map<number, Int16Array>();
  private bfsQ = new Int16Array(0);
  private hnx = 0;
  private hny = 0;
  // ---- tanks ----
  private me = 0;
  private mx = 0;
  private my = 0;
  private ma = 0;
  private mShield = false;
  private mAegis = 0;
  private mMagnet = 0;
  private nT = 0;
  private tX = new Float64Array(8);
  private tY = new Float64Array(8);
  private qX = new Float64Array(8);
  private qY = new Float64Array(8);
  private qC = new Float64Array(8);
  private qS = new Float64Array(8);
  private qE = new Float64Array(8);
  private tVX = new Float64Array(8);
  private tVY = new Float64Array(8);
  private tAlive = new Uint8Array(8);
  private tFoe = new Uint8Array(8);
  private tProt = new Uint8Array(8);
  private tBlock = new Uint8Array(8);
  private tD0 = new Float64Array(8);
  private spd = new Float64Array(8);
  // ---- threats ----
  private nB = 0;
  private bpx = new Float32Array(MAXB * NS);
  private bpy = new Float32Array(MAXB * NS);
  private bKind = new Uint8Array(MAXB);
  private endX = 0;
  private endY = 0;
  private nBeam = 0;
  private beamStep = new Int16Array(8);
  private beamRad = new Float64Array(8);
  private beamN = new Int16Array(8);
  private beamP = new Float64Array(8 * 20);
  private nMine = 0;
  private mineX = new Float64Array(32);
  private mineY = new Float64Array(32);
  private mineArm = new Float64Array(32);
  // ---- goal ----
  private gf = new Int16Array(0);
  private gx = 0;
  private gy = 0;
  private goalD = 0;
  private goalW = 0;
  private pot0 = 0;
  private nWp = 0;
  private wpX = new Float64Array(12);
  private wpY = new Float64Array(12);
  private myCell = 0;
  private myField = new Int16Array(0);
  private lastTarget = -1;
  private minRange = 110;
  // ---- shots ----
  private trHit = -1;
  private trLen = 0;
  private trNb = 0;
  private nSol = 0;
  private solFoe = new Int16Array(32);
  private solNb = new Int16Array(32);
  private solA1 = new Float64Array(32);
  private solA2 = new Float64Array(32);
  private solL = new Float64Array(32);
  private scanPhase = 0;
  private aimB = 0;
  // ---- rollout results ----
  private rS0 = 0;
  private rT0 = 0;
  private rHit = -1;
  private rV = -1;
  private rAlign = -1;
  private rHitB = -1;
  private rStop = -1;
  // ---- my simulated tank ----
  private mc = 1;
  private ms = 0;
  private free0 = 0;
  private sX = 0;
  private sY = 0;
  private sA = 0;
  private sC = 1;
  private sS = 0;
  private sFree = 0;
  private sepX = 0;
  private sepY = 0;
  private ctD = 0;
  private ctNx = 0;
  private ctNy = 0;
  private trX = new Float64Array(NS);
  private trY = new Float64Array(NS);
  private trC = new Float64Array(NS);
  private trS = new Float64Array(NS);
  private b0x = new Float32Array(MAXB);
  private b0y = new Float32Array(MAXB);
  private opx = new Float64Array(6 * (NS + 1));
  private opy = new Float64Array(6 * (NS + 1));
  private nOwn = 0;
  private bOwner = new Int8Array(MAXB);
  private bNoB = new Uint8Array(MAXB);
  private tCombo = 1;
  private tPick = 40;
  private tAmb = 110;
  private ambW = 0;
  private ambA = 0;
  private ambX = 0;
  private ambY = 0;
  private ambRun = -1;
  private tAmbV = 0;
  private tLate = 0;
  private vulF = -1;
  private vulK = 6;
  private vulF2 = -1;
  private vulK2 = 6;
  private tVul = 450;
  private cT = new Int8Array(256);
  private cG = new Int8Array(256);
  private cV = new Uint8Array(256);
  private cH = new Int16Array(256);
  private cA = new Float64Array(256);
  private cC = new Float64Array(256);
  private cS0 = new Float64Array(256);
  private cT0 = new Float64Array(256);
  private dbgVul = 0;
  private dbgFire = 0;
  private dbgSure = 0;
  private dbgVulHit = 0;
  private trapLv = new Uint8Array(0);
  private trapFree = -1;
  private tTrap1 = 150;
  private tTrap2 = 35;
  private tNear = 0.35;
  private sw = -1;
  private ang2 = 0;
  private gear2 = 0;
  private planSw = -1;
  private planLife = 0;
  private planT1 = 0;
  private planA1 = 0;
  private planG1 = 0;
  private planA2 = 0;
  private planG2 = 0;
  private dbgEsc = 0;
  private dbgEscOk = 0;
  private tD1 = 240;
  private tD2 = 80;
  private tFace = 150;
  private shotsAt = new Float64Array(8);
  private eVX = new Float64Array(8);
  private eVY = new Float64Array(8);
  private tAng = new Float64Array(8);
  private spx = new Float64Array(NS + 1);
  private spy = new Float64Array(NS + 1);
  private catchCont = 0;
  private shotFoe = -1;
  private shotSure = false;
  private shotCentred = false;
  private faceW = 0;
  private faceX = 0;
  private faceY = 0;
  private cdStep = 0;
  private nLane = 0;
  private laneX1 = new Float32Array(256);
  private laneY1 = new Float32Array(256);
  private laneX2 = new Float32Array(256);
  private laneY2 = new Float32Array(256);
  private stopShield = false;
  private predX = 0;
  private predY = 0;
  private predA = 0;
  private predTick = -1;
  private dbgCmp = 0;
  private dbgBad = 0;
  private dbgErr = 0;
  // ---- memory ----
  private lastType = -1;
  private lastAng = 0;
  private lastGear = 0;
  private lastS = 0;
  private lastT = 0;
  private escape = 0;
  private escS = 1;
  private escT = -1;
  dbg: string[] | null = null;
  private dbgOn = false;
  private dbgN = 0;
  private dbgSum = 0;
  private dbgMax = 0;
  private dbgSlow = 0;

  constructor() {
    super(CONTEST_PROFILE);
    try {
      this.warm();
    } catch {
      // warming up is only for speed
    }
    this.reset();
  }

  /** Forget everything a round (or the warm-up) left behind. */
  private reset(): void {
    this.ready = false;
    this.fields.clear();
    this.spd.fill(0);
    this.eVX.fill(0);
    this.eVY.fill(0);
    this.shotsAt.fill(0);
    this.shotFoe = -1;
    this.sw = -1;
    this.planSw = -1;
    this.planLife = 0;
    this.dbgEsc = 0;
    this.dbgEscOk = 0;
    this.lastTarget = -1;
    this.scanPhase = 0;
    this.lastType = -1;
    this.lastAng = 0;
    this.lastGear = 0;
    this.lastS = 0;
    this.lastT = 0;
    this.escape = 0;
    this.predTick = -1;
    this.dbgN = 0; this.dbgSum = 0; this.dbgMax = 0; this.dbgSlow = 0;
    this.dbgCmp = 0; this.dbgBad = 0; this.dbgErr = 0;
  }

  /**
   * Run the whole decision a few hundred times on a made-up battlefield before the round starts, so the
   * JavaScript engine has compiled the hot loops and the first real decisions are already fast.
   */
  private warm(): void {
    const t0 = this.clock();
    let seed = 20261227;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const cols = 20, rows = 10;
    const cells: { walls: boolean[] }[] = [];
    for (let i = 0; i < cols * rows; i++) cells.push({ walls: [false, false, false, false] });
    const walls: { x1: number; y1: number; x2: number; y2: number }[] = [];
    for (let cy = 0; cy <= rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        if (cy !== 0 && cy !== rows && rnd() > 0.3) continue;
        walls.push({ x1: cx * CS, y1: cy * CS, x2: (cx + 1) * CS, y2: cy * CS });
        if (cy > 0) cells[(cy - 1) * cols + cx].walls[2] = true;
        if (cy < rows) cells[cy * cols + cx].walls[0] = true;
      }
    }
    for (let cx = 0; cx <= cols; cx++) {
      for (let cy = 0; cy < rows; cy++) {
        if (cx !== 0 && cx !== cols && rnd() > 0.3) continue;
        walls.push({ x1: cx * CS, y1: cy * CS, x2: cx * CS, y2: (cy + 1) * CS });
        if (cx > 0) cells[cy * cols + cx - 1].walls[1] = true;
        if (cx < cols) cells[cy * cols + cx].walls[3] = true;
      }
    }
    const map = { cols, rows, width: cols * CS, height: rows * CS, cells, walls };
    const tank = (id: number): Record<string, unknown> => ({
      id, team: id, alive: true, x: 0, y: 0, angle: 0, vx: 0, vy: 0, cooldown: 0, ammo: 6, shield: false,
      power: null, powerShots: 0, powerTime: 0, stuck: 0,
    });
    const tanks = [tank(0), tank(1), tank(2), tank(3)];
    const world: Record<string, unknown> = {
      self: tanks[0], tanks, enemies: tanks.slice(1), bullets: [], powerups: [], mines: [], map,
      match: { elapsed: 20 }, random: rnd,
    };
    const ctx = { tick: 0, tickRate: 120, input: {}, observe: () => world } as unknown as PlayerContext;
    for (let it = 0; it < 240; it++) {
      if (it > 40 && this.clock() - t0 > 160) break;
      const mcx = 2 + Math.floor(rnd() * (cols - 4)), mcy = 2 + Math.floor(rnd() * (rows - 4));
      for (let j = 0; j < 4; j++) {
        const t = tanks[j];
        const cx = j === 0 ? mcx : Math.max(0, Math.min(cols - 1, mcx + Math.floor(rnd() * 9) - 4));
        const cy = j === 0 ? mcy : Math.max(0, Math.min(rows - 1, mcy + Math.floor(rnd() * 7) - 3));
        t.x = (cx + 0.5) * CS + (j === 0 ? rnd() * 8 - 4 : 0);
        t.y = (cy + 0.5) * CS + (j === 0 ? rnd() * 8 - 4 : 0);
        t.angle = rnd() * TAU;
        t.vx = j > 0 && rnd() < 0.5 ? rnd() * 200 - 100 : 0;
        t.vy = j > 0 && rnd() < 0.5 ? rnd() * 200 - 100 : 0;
        t.cooldown = rnd() < 0.5 ? 0 : 0.3;
      }
      const me = tanks[0];
      me.power = it % 7 === 3 ? 'laser' : it % 7 === 5 ? 'scatter' : null;
      me.powerShots = it % 7 === 3 ? 1 : 0;
      me.shield = it % 5 === 4;
      const bullets: Record<string, unknown>[] = [];
      const nb = it % 4 === 0 ? 0 : 3 + Math.floor(rnd() * 10);
      for (let k = 0; k < nb; k++) {
        const a = rnd() * TAU;
        bullets.push({
          x: (mcx + Math.floor(rnd() * 5) - 2 + 0.5) * CS + rnd() * 30 - 15,
          y: (mcy + Math.floor(rnd() * 5) - 2 + 0.5) * CS + rnd() * 30 - 15,
          vx: Math.cos(a) * BSP, vy: Math.sin(a) * BSP, owner: k % 4, life: 2 + rnd() * 5, age: 1, bounces: k % 2,
        });
      }
      world.bullets = bullets;
      world.powerups = it % 3 === 0 ? [{ x: (mcx + 2.5) * CS, y: (mcy + 0.5) * CS, type: 'shield', life: 9 }] : [];
      (world.match as { elapsed: number }).elapsed = it % 6 === 5 ? 80 : 20;
      this.think(ctx);
    }
  }

  override decide(context: PlayerContext): Decision {
    try {
      if (!this.dbgOn) return this.think(context);
      const t0 = this.clock();
      const out = this.think(context);
      const dt = this.clock() - t0;
      this.dbgN++;
      this.dbgSum += dt;
      if (dt > this.dbgMax) this.dbgMax = dt;
      if (dt > 3) this.dbgSlow++;
      return out;
    } catch (error) {
      if (this.dbgOn) throw error;
      return { segments: [{ ticks: STEP }] };
    }
  }

  private clock(): number {
    return typeof performance !== 'undefined' ? performance.now() : 0;
  }

  // ------------------------------------------------------------------ map
  private init(w: World): void {
    const m = w.map;
    this.cols = m.cols;
    this.rows = m.rows;
    this.ncell = m.cols * m.rows;
    const n = m.walls.length;
    this.nw = n;
    this.wx1 = new Float64Array(n);
    this.wy1 = new Float64Array(n);
    this.wx2 = new Float64Array(n);
    this.wy2 = new Float64Array(n);
    this.wh = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const q = m.walls[i];
      this.wx1[i] = Math.min(q.x1, q.x2);
      this.wx2[i] = Math.max(q.x1, q.x2);
      this.wy1[i] = Math.min(q.y1, q.y2);
      this.wy2[i] = Math.max(q.y1, q.y2);
      this.wh[i] = q.y1 === q.y2 ? 1 : 0;
    }
    this.cellW = [];
    for (let c = 0; c < this.ncell; c++) {
      const cx = c % this.cols, cy = (c - cx) / this.cols;
      const x0 = cx * CS - 0.5, x1 = (cx + 1) * CS + 0.5, y0 = cy * CS - 0.5, y1 = (cy + 1) * CS + 0.5;
      const list: number[] = [];
      for (let i = 0; i < n; i++) {
        if (this.wx2[i] < x0 || this.wx1[i] > x1 || this.wy2[i] < y0 || this.wy1[i] > y1) continue;
        list.push(i);
      }
      this.cellW.push(Int16Array.from(list));
    }
    this.open = new Uint8Array(this.ncell * 4);
    this.nbr = [-this.cols, 1, this.cols, -1];
    for (let c = 0; c < this.ncell; c++) {
      const cell = m.cells[c];
      const cx = c % this.cols, cy = (c - cx) / this.cols;
      for (let k = 0; k < 4; k++) {
        const inside = k === 0 ? cy > 0 : k === 1 ? cx < this.cols - 1 : k === 2 ? cy < this.rows - 1 : cx > 0;
        this.open[c * 4 + k] = inside && !cell.walls[k] ? 1 : 0;
      }
    }
    // Dead ends (2) and plain corridors (1): places where a shell coming down the passage cannot be sidestepped.
    this.trapLv = new Uint8Array(this.ncell);
    for (let c = 0; c < this.ncell; c++) {
      const deg = this.open[c * 4] + this.open[c * 4 + 1] + this.open[c * 4 + 2] + this.open[c * 4 + 3];
      this.trapLv[c] = deg <= 1 ? 2 : deg === 2 ? 1 : 0;
    }
    this.bfsQ = new Int16Array(this.ncell);
    this.ready = true;
  }

  private cellOf(x: number, y: number): number {
    let cx = Math.floor(x / CS), cy = Math.floor(y / CS);
    if (cx < 0) cx = 0; else if (cx >= this.cols) cx = this.cols - 1;
    if (cy < 0) cy = 0; else if (cy >= this.rows) cy = this.rows - 1;
    return cy * this.cols + cx;
  }

  private field(goal: number): Int16Array {
    let f = this.fields.get(goal);
    if (f) return f;
    f = new Int16Array(this.ncell).fill(-1);
    const q = this.bfsQ;
    let h = 0, t = 0;
    q[t++] = goal;
    f[goal] = 0;
    while (h < t) {
      const c = q[h++];
      const d = f[c] + 1;
      for (let k = 0; k < 4; k++) {
        if (!this.open[c * 4 + k]) continue;
        const nn = c + this.nbr[k];
        if (f[nn] < 0) { f[nn] = d; q[t++] = nn; }
      }
    }
    this.fields.set(goal, f);
    return f;
  }

  /** First wall hit of a ray (unit direction) within maxT, for a circle of radius rad; Infinity if none. */
  private ray(ox: number, oy: number, dx: number, dy: number, maxT: number, rad: number): number {
    const R = 3 + rad, R2 = R * R;
    const cols = this.cols, rows = this.rows;
    const wx1 = this.wx1, wy1 = this.wy1, wx2 = this.wx2, wy2 = this.wy2, wh = this.wh;
    let cx = Math.floor(ox / CS), cy = Math.floor(oy / CS);
    if (cx < 0) cx = 0; else if (cx >= cols) cx = cols - 1;
    if (cy < 0) cy = 0; else if (cy >= rows) cy = rows - 1;
    const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
    const adx = dx > 0 ? dx : -dx, ady = dy > 0 ? dy : -dy;
    const fx = adx > 1e-9, fy = ady > 1e-9;
    let tMX = fx ? (dx > 0 ? (cx + 1) * CS - ox : ox - cx * CS) / adx : Infinity;
    let tMY = fy ? (dy > 0 ? (cy + 1) * CS - oy : oy - cy * CS) / ady : Infinity;
    const tDX = fx ? CS / adx : Infinity, tDY = fy ? CS / ady : Infinity;
    let best = Infinity, bnx = 0, bny = 0;
    for (let it = 0; it < 80; it++) {
      const tExit = tMX < tMY ? tMX : tMY;
      const list = this.cellW[cy * cols + cx];
      for (let k = 0; k < list.length; k++) {
        const wi = list[k];
        const x1 = wx1[wi], y1 = wy1[wi], x2 = wx2[wi], y2 = wy2[wi];
        let bx0: number, bx1: number, by0: number, by1: number;
        if (wh[wi]) { bx0 = x1; bx1 = x2; by0 = y1 - R; by1 = y1 + R; }
        else { bx0 = x1 - R; bx1 = x1 + R; by0 = y1; by1 = y2; }
        let enter = -Infinity, leave = Infinity, nx = 0, ny = 0, ok = true;
        if (!fx) { if (ox < bx0 || ox > bx1) ok = false; }
        else {
          const a = (bx0 - ox) / dx, b = (bx1 - ox) / dx;
          const near = a < b ? a : b, far = a < b ? b : a;
          enter = near; nx = -sx; leave = far;
        }
        if (ok) {
          if (!fy) { if (oy < by0 || oy > by1) ok = false; }
          else {
            const a = (by0 - oy) / dy, b = (by1 - oy) / dy;
            const near = a < b ? a : b, far = a < b ? b : a;
            if (near > enter) { enter = near; nx = 0; ny = -sy; }
            if (far < leave) leave = far;
          }
        }
        if (ok && enter <= leave && enter >= -1e-7 && enter < best) {
          best = enter < 0 ? 0 : enter; bnx = nx; bny = ny;
        }
        let ocx = ox - x1, ocy = oy - y1;
        let b = ocx * dx + ocy * dy, c = ocx * ocx + ocy * ocy - R2;
        if (c > 0 && b < 0) {
          const disc = b * b - c;
          if (disc >= 0) {
            const t = -b - Math.sqrt(disc);
            if (t >= 0 && t < best) { best = t; bnx = (ocx + dx * t) / R; bny = (ocy + dy * t) / R; }
          }
        }
        ocx = ox - x2; ocy = oy - y2;
        b = ocx * dx + ocy * dy; c = ocx * ocx + ocy * ocy - R2;
        if (c > 0 && b < 0) {
          const disc = b * b - c;
          if (disc >= 0) {
            const t = -b - Math.sqrt(disc);
            if (t >= 0 && t < best) { best = t; bnx = (ocx + dx * t) / R; bny = (ocy + dy * t) / R; }
          }
        }
      }
      if (best <= tExit + 1e-6) break;
      if (tExit >= maxT) break;
      if (tMX < tMY) { cx += sx; tMX += tDX; if (cx < 0 || cx >= cols) break; }
      else { cy += sy; tMY += tDY; if (cy < 0 || cy >= rows) break; }
    }
    if (best > maxT) return Infinity;
    this.hnx = bnx;
    this.hny = bny;
    return best;
  }

  private los(ax: number, ay: number, bx: number, by: number, rad: number): boolean {
    const dx = bx - ax, dy = by - ay;
    const d = Math.hypot(dx, dy);
    if (d < 1e-6) return true;
    return this.ray(ax, ay, dx / d, dy / d, d, rad) === Infinity;
  }

  /** Would my tank overlap a wall or another tank at this pose? */
  private collide(x: number, y: number, c: number, s: number): boolean {
    const cols = this.cols;
    let cx = (x / CS) | 0, cy = (y / CS) | 0;
    if (cx < 0) cx = 0; else if (cx >= cols) cx = cols - 1;
    if (cy < 0) cy = 0; else if (cy >= this.rows) cy = this.rows - 1;
    const list = this.cellW[cy * cols + cx];
    const wx1 = this.wx1, wy1 = this.wy1, wx2 = this.wx2, wy2 = this.wy2;
    for (let k = 0; k < list.length; k++) {
      const wi = list[k];
      const x1 = wx1[wi], y1 = wy1[wi], x2 = wx2[wi], y2 = wy2[wi];
      const ddx = x < x1 ? x1 - x : x > x2 ? x - x2 : 0;
      const ddy = y < y1 ? y1 - y : y > y2 ? y - y2 : 0;
      if (ddx * ddx + ddy * ddy > 841) continue;
      const ux = x1 - x, uy = y1 - y, vx = x2 - x, vy = y2 - y;
      const ax = ux * c + uy * s, ay = uy * c - ux * s, bx = vx * c + vy * s, by = vy * c - vx * s;
      if (segBoxD2(ax, ay, bx, by, 1.3, -1.7, 23.7, 1.7) < 18.49 - 1e-8) return true;
      if (segBoxD2(ax, ay, bx, by, -14, -12, 13, 12) < 25) {
        if (segBoxD2(ax, ay, bx, by, -14, -12, 13, -9) < 25 - 1e-8) return true;
        if (segBoxD2(ax, ay, bx, by, -14, 9, 13, 12) < 25 - 1e-8) return true;
        if (segBoxD2(ax, ay, bx, by, -10, -6, 10, 6) < 36 - 1e-8) return true;
      }
    }
    for (let j = 0; j < this.nT; j++) {
      if (!this.tBlock[j]) continue;
      const dx = x - this.tX[j], dy = y - this.tY[j];
      const d2 = dx * dx + dy * dy;
      if (d2 < 1225 && d2 < this.tD0[j] - 0.5) return true;
    }
    return false;
  }

  /** How far I can drive from here before any wall or tank could possibly touch me. */
  private clearance(x: number, y: number): number {
    const list = this.cellW[this.cellOf(x, y)];
    const wx1 = this.wx1, wy1 = this.wy1, wx2 = this.wx2, wy2 = this.wy2;
    let best = 3969;
    for (let k = 0; k < list.length; k++) {
      const wi = list[k];
      const ddx = x < wx1[wi] ? wx1[wi] - x : x > wx2[wi] ? x - wx2[wi] : 0;
      const ddy = y < wy1[wi] ? wy1[wi] - y : y > wy2[wi] ? y - wy2[wi] : 0;
      const d2 = ddx * ddx + ddy * ddy;
      if (d2 < best) best = d2;
    }
    let free = Math.sqrt(best) - 29;
    for (let j = 0; j < this.nT; j++) {
      if (!this.tBlock[j]) continue;
      const d = Math.hypot(x - this.tX[j], y - this.tY[j]) - 37;
      if (d < free) free = d;
    }
    return free;
  }

  /** Deepest contact between wall wi and my tank at this pose, as the game resolves a blocked turn. */
  private contact(wi: number, x: number, y: number, c: number, s: number): boolean {
    const x1 = this.wx1[wi], y1 = this.wy1[wi], x2 = this.wx2[wi], y2 = this.wy2[wi];
    const ddx = x < x1 ? x1 - x : x > x2 ? x - x2 : 0;
    const ddy = y < y1 ? y1 - y : y > y2 ? y - y2 : 0;
    if (ddx * ddx + ddy * ddy > 841) return false;
    const ux = x1 - x, uy = y1 - y, vx = x2 - x, vy = y2 - y;
    const ax = ux * c + uy * s, ay = uy * c - ux * s, bx = vx * c + vy * s, by = vy * c - vx * s;
    let best = 1e-8, found = false;
    for (let p = 0; p < 4; p++) {
      closestSB(ax, ay, bx, by, PX0[p], PY0[p], PX1[p], PY1[p]);
      if (qD <= 1e-8) continue;
      const depth = 3 + PR[p] - qD;
      if (depth <= best) continue;
      best = depth;
      found = true;
      const nx = (qBX - qWX) / qD, ny = (qBY - qWY) / qD;
      this.ctD = depth;
      this.ctNx = nx * c - ny * s;
      this.ctNy = nx * s + ny * c;
    }
    return found;
  }

  /** Push a pose out of the walls it overlaps by at most maxShift; false when that is not enough. */
  private separate(x: number, y: number, c: number, s: number, maxShift: number): boolean {
    const list = this.cellW[this.cellOf(x, y)];
    let px = x, py = y;
    const m2 = maxShift * maxShift;
    for (let pass = 0; pass < 6; pass++) {
      let corrected = false;
      for (let k = 0; k < list.length; k++) {
        if (!this.contact(list[k], px, py, c, s)) continue;
        px += this.ctNx * (this.ctD + 0.001);
        py += this.ctNy * (this.ctD + 0.001);
        corrected = true;
        if ((px - x) * (px - x) + (py - y) * (py - y) > m2) return false;
      }
      if (!corrected) break;
    }
    if (this.collide(px, py, c, s)) return false;
    this.sepX = px;
    this.sepY = py;
    return true;
  }

  /** One track caught on a wall while driving: the tank swings round the contact point. */
  private pivot(x: number, y: number, bx: number, by: number, travel: number): boolean {
    const c = this.sC, s = this.sS;
    const list = this.cellW[this.cellOf(bx, by)];
    let left = false, right = false, lpx = 0, lpy = 0, rpx = 0, rpy = 0;
    // The hull or the barrel touching anything rules a pivot out: test those first, cheaply.
    for (let k = 0; k < list.length; k++) {
      const wi = list[k];
      const x1 = this.wx1[wi], y1 = this.wy1[wi], x2 = this.wx2[wi], y2 = this.wy2[wi];
      const ddx = bx < x1 ? x1 - bx : bx > x2 ? bx - x2 : 0;
      const ddy = by < y1 ? y1 - by : by > y2 ? by - y2 : 0;
      if (ddx * ddx + ddy * ddy > 841) continue;
      const ux = x1 - bx, uy = y1 - by, vx = x2 - bx, vy = y2 - by;
      const ax = ux * c + uy * s, ay = uy * c - ux * s, ex = vx * c + vy * s, ey = vy * c - vx * s;
      let d2 = segBoxD2(ax, ay, ex, ey, 1.3, -1.7, 23.7, 1.7);
      if (d2 > 1e-16 && d2 < 18.4899) return false;
      d2 = segBoxD2(ax, ay, ex, ey, -10, -6, 10, 6);
      if (d2 > 1e-16 && d2 < 35.9999) return false;
    }
    for (let k = 0; k < list.length; k++) {
      const wi = list[k];
      const x1 = this.wx1[wi], y1 = this.wy1[wi], x2 = this.wx2[wi], y2 = this.wy2[wi];
      const ddx = bx < x1 ? x1 - bx : bx > x2 ? bx - x2 : 0;
      const ddy = by < y1 ? y1 - by : by > y2 ? by - y2 : 0;
      if (ddx * ddx + ddy * ddy > 841) continue;
      const ux = x1 - bx, uy = y1 - by, vx = x2 - bx, vy = y2 - by;
      const ax = ux * c + uy * s, ay = uy * c - ux * s, ex = vx * c + vy * s, ey = vy * c - vx * s;
      for (let p = 0; p < 2; p++) {
        closestSB(ax, ay, ex, ey, PX0[p], PY0[p], PX1[p], PY1[p]);
        if (qD <= 1e-8 || 3 + PR[p] - qD <= 1e-8) continue;
        const nx = (qBX - qWX) / qD, ny = (qBY - qWY) / qD;
        const lx = qWX + nx * 3, ly = qWY + ny * 3;
        const wx = bx + lx * c - ly * s, wy = by + lx * s + ly * c;
        if (p === 0) { if (!left) { left = true; lpx = wx; lpy = wy; } }
        else if (!right) { right = true; rpx = wx; rpy = wy; }
      }
    }
    if (left === right) return false;
    const turn = ((left ? -1 : 1) * travel) / 21;
    const cx = left ? lpx : rpx, cy = left ? lpy : rpy;
    const ct = Math.cos(turn), st = Math.sin(turn);
    const rx = x - cx, ry = y - cy;
    let nx = cx + rx * ct - ry * st, ny = cy + rx * st + ry * ct;
    const na = this.sA + turn, nc = Math.cos(na), ns = Math.sin(na);
    if (this.collide(nx, ny, nc, ns)) {
      if (!this.separate(nx, ny, nc, ns, Math.abs(travel) * 0.5 + 0.001)) return false;
      nx = this.sepX;
      ny = this.sepY;
    }
    this.sX = nx; this.sY = ny; this.sA = na; this.sC = nc; this.sS = ns;
    return true;
  }

  /** Advance my simulated tank by one decision step (3 frames) of steering and throttle, as the game would. */
  private adv(st: number, th: number, exact: boolean): void {
    const dA = st * TRN * DT, drive = th * SPD * DT;
    const adr = drive < 0 ? -drive : drive;
    if (this.sFree < 3) this.sFree = this.clearance(this.sX, this.sY);
    const cd = dA !== 0 ? Math.cos(dA) : 1, sd = dA !== 0 ? Math.sin(dA) : 0;
    if (this.sFree >= 3 || !exact) {
      let x = this.sX, y = this.sY, c = this.sC, s = this.sS;
      if (dA !== 0) {
        for (let t = 0; t < STEP; t++) {
          const nc = c * cd - s * sd;
          s = s * cd + c * sd;
          c = nc;
          x += c * drive;
          y += s * drive;
        }
      } else {
        x += c * drive * STEP;
        y += s * drive * STEP;
      }
      if (this.sFree >= 3 || !this.collide(x, y, c, s)) {
        this.sX = x; this.sY = y; this.sA += dA * STEP; this.sC = c; this.sS = s;
        this.sFree -= adr * STEP;
        return;
      }
      // Far-future steps: a coarse answer is enough. Turn if there is room, then slide along what blocks.
      if (dA !== 0 && !this.collide(this.sX, this.sY, c, s)) { this.sA += dA * STEP; this.sC = c; this.sS = s; }
      if (drive !== 0) {
        const mx = this.sC * drive * STEP, my = this.sS * drive * STEP;
        if (!this.collide(this.sX + mx, this.sY + my, this.sC, this.sS)) { this.sX += mx; this.sY += my; }
        else {
          if (!this.collide(this.sX + mx, this.sY, this.sC, this.sS)) this.sX += mx;
          if (!this.collide(this.sX, this.sY + my, this.sC, this.sS)) this.sY += my;
        }
      }
      this.sFree = 0;
      return;
    }
    // Close to something, and soon: follow the game's own rules frame by frame.
    const n = adr > 0.8 ? 2 : 1;
    const d = drive / n;
    const maxShift = 52 * (dA < 0 ? -dA : dA) + 0.01;
    for (let t = 0; t < STEP; t++) {
      const c0 = this.sC, s0 = this.sS;
      const nc = c0 * cd - s0 * sd, ns = s0 * cd + c0 * sd;
      const fx = this.sX + nc * drive, fy = this.sY + ns * drive;
      if (!this.collide(fx, fy, nc, ns)) {
        this.sX = fx; this.sY = fy; this.sA += dA; this.sC = nc; this.sS = ns;
        continue;
      }
      const ox = this.sX, oy = this.sY, oa = this.sA;
      if (dA !== 0) {
        if (!this.collide(this.sX, this.sY, nc, ns)) { this.sA += dA; this.sC = nc; this.sS = ns; }
        else if (this.separate(this.sX, this.sY, nc, ns, maxShift)) {
          this.sX = this.sepX; this.sY = this.sepY; this.sA += dA; this.sC = nc; this.sS = ns;
        }
      }
      if (drive !== 0) {
        for (let q = 0; q < n; q++) {
          const cc = this.sC, ss = this.sS;
          const nx = this.sX + cc * d, ny = this.sY + ss * d;
          if (!this.collide(nx, ny, cc, ss)) { this.sX = nx; this.sY = ny; continue; }
          if (this.pivot(this.sX, this.sY, nx, ny, d)) continue;
          if (!this.collide(nx, this.sY, cc, ss)) this.sX = nx;
          if (!this.collide(this.sX, ny, cc, ss)) this.sY = ny;
        }
      }
      // Nothing moved this frame: the rest of the step would be the same.
      if (this.sX === ox && this.sY === oy && this.sA === oa) break;
    }
    this.sFree = 0;
  }

  // ------------------------------------------------------------------ shots
  private rayTank(ox: number, oy: number, dx: number, dy: number, maxT: number, j: number): number {
    const e = this.qE[j];
    const rx = ox - this.qX[j], ry = oy - this.qY[j];
    const along = -(rx * dx + ry * dy);
    if (along < -32 - e || along > maxT + 32 + e) return Infinity;
    const perp = rx * dy - ry * dx;
    if (perp > 30 + e || perp < -30 - e) return Infinity;
    const c = this.qC[j], s = this.qS[j];
    const lx = rx * c + ry * s, ly = ry * c - rx * s;
    const ldx = dx * c + dy * s, ldy = dy * c - dx * s;
    const t = slab(lx, ly, ldx, ldy, -16 - e, -14 - e, 15 + e, 14 + e, maxT);
    const t2 = slab(lx, ly, ldx, ldy, 0, -3 - e, 25 + e, 3 + e, maxT);
    return t < t2 ? t : t2;
  }

  /** Follow a shell from (sx,sy): first tank it meets (trHit), path length (trLen), bounces (trNb). */
  private trace(sx: number, sy: number, ang: number, maxB: number, maxLen: number): void {
    let x = sx, y = sy, dx = Math.cos(ang), dy = Math.sin(ang), left = maxLen, total = 0;
    this.trHit = -1;
    this.trNb = 0;
    for (let nb = 0; nb <= maxB; nb++) {
      const tw = this.ray(x, y, dx, dy, left, 2.7);
      const nx = this.hnx, ny = this.hny;
      let bt = tw < left ? tw : left, bi = -1;
      for (let j = 0; j < this.nT; j++) {
        if (!this.tAlive[j]) continue;
        if (j === this.me && nb === 0) continue;
        const t = this.rayTank(x, y, dx, dy, bt, j);
        if (t < bt) { bt = t; bi = j; }
      }
      if (bi >= 0) { this.trHit = bi; this.trLen = total + bt; this.trNb = nb; return; }
      if (tw === Infinity) { total += left; break; }
      total += tw;
      left -= tw;
      x += dx * tw + nx * 0.02;
      y += dy * tw + ny * 0.02;
      const dot = dx * nx + dy * ny;
      dx -= 2 * dot * nx;
      dy -= 2 * dot * ny;
    }
    this.trLen = total;
  }

  /** Path length after which a shell fired this way comes back to where I am now; Infinity if it does not. */
  private selfReturn(sx: number, sy: number, ang: number, maxLen: number): number {
    let x = sx, y = sy, dx = Math.cos(ang), dy = Math.sin(ang), left = maxLen, total = 0;
    const me = this.me;
    const keep = this.qE[me];
    this.qE[me] = 8;
    let out = Infinity;
    for (let nb = 0; nb <= 9; nb++) {
      const tw = this.ray(x, y, dx, dy, left, 2.7);
      const lim = tw < left ? tw : left;
      if (nb > 0) {
        const t = this.rayTank(x, y, dx, dy, lim, me);
        if (t < lim) { out = total + t; break; }
      }
      if (tw === Infinity) break;
      total += tw;
      left -= tw;
      x += dx * tw + this.hnx * 0.02;
      y += dy * tw + this.hny * 0.02;
      const dot = dx * this.hnx + dy * this.hny;
      dx -= 2 * dot * this.hnx;
      dy -= 2 * dot * this.hny;
    }
    this.qE[me] = keep;
    return out;
  }

  private pHit(f: number, len: number, nb: number): number {
    const fl = len / BSP;
    // How far it really travels, not how fast it shuffles: a tank rocking on the spot is a standing target.
    const se = Math.hypot(this.eVX[f], this.eVY[f]);
    const k = se < 20 ? 4 : se > 90 ? 0.9 : 4 - (3.1 * (se - 20)) / 70;
    let p = (se < 20 ? 0.9 : 0.8) * Math.exp(-fl / k);
    if (nb === 1) p *= 0.85;
    else if (nb >= 2) p *= 0.7;
    return p;
  }

  /** Put every foe where it will be after about `fixed` seconds (or its own flight time when fixed < 0). */
  private setLead(fixed: number): void {
    for (let j = 0; j < this.nT; j++) {
      this.qX[j] = this.tX[j];
      this.qY[j] = this.tY[j];
      if (!this.tFoe[j] || !this.tAlive[j]) continue;
      let tau = fixed;
      if (tau < 0) {
        // When a shell fired now straight at it would meet it, if it keeps its course.
        const dx = this.tX[j] - this.mx, dy = this.tY[j] - this.my;
        const vx = this.eVX[j], vy = this.eVY[j];
        const a = vx * vx + vy * vy - BSP * BSP;
        const b = 2 * (dx * vx + dy * vy - MUZ * BSP);
        const c = dx * dx + dy * dy - MUZ * MUZ;
        const disc = b * b - 4 * a * c;
        tau = disc > 0 && c > 0 ? (-b - Math.sqrt(disc)) / (2 * a) : 0;
        if (tau > 1.3) tau = 1.3;
      }
      this.leadOne(j, tau);
    }
  }
  /** Lead by the velocity averaged over the last third of a second, so that jitter cancels out. */
  private leadOne(j: number, tau: number): void {
    this.leadV(j, this.eVX[j], this.eVY[j], tau);
  }
  private leadV(j: number, vx: number, vy: number, tau: number): void {
    const sp = Math.hypot(vx, vy);
    this.qX[j] = this.tX[j];
    this.qY[j] = this.tY[j];
    if (sp < 6) return;
    let len = sp * tau;
    const ux = vx / sp, uy = vy / sp;
    const h = this.ray(this.tX[j], this.tY[j], ux, uy, len + 14, 9);
    if (h < len + 14) len = Math.max(0, h - 14);
    this.qX[j] = this.tX[j] + ux * len;
    this.qY[j] = this.tY[j] + uy * len;
  }

  /** Sample the flight of a shell fired from the muzzle at heading h: (spx,spy)[i] is where it is at i*SDT. */
  private shotPath(sx: number, sy: number, h: number, maxB: number): void {
    this.pathInto(sx, sy, Math.cos(h), Math.sin(h), BSP, maxB, this.spx, this.spy, 0);
  }

  /** Sample a shell's path (with bounces) every step into ox/oy from index off; FAR once it is spent. */
  private pathInto(sx: number, sy: number, dx: number, dy: number, speed: number, maxB: number,
    ox: Float64Array, oy: Float64Array, off: number): void {
    let x = sx, y = sy, t = 0, i = 0, nb = 0;
    while (i <= NS) {
      const hd = this.ray(x, y, dx, dy, (HORIZON - t) * speed + 2, 2.7);
      const tSeg = hd < Infinity ? t + hd / speed : 1e9;
      while (i <= NS && i * SDT <= tSeg) {
        const u = (i * SDT - t) * speed;
        ox[off + i] = x + dx * u;
        oy[off + i] = y + dy * u;
        i++;
      }
      if (hd === Infinity || nb >= maxB) break;
      x += dx * hd + this.hnx * 0.02;
      y += dy * hd + this.hny * 0.02;
      const dot = dx * this.hnx + dy * this.hny;
      dx -= 2 * dot * this.hnx;
      dy -= 2 * dot * this.hny;
      t = tSeg;
      nb++;
    }
    while (i <= NS) ox[off + i++] = FAR;
  }

  /**
   * Can foe f get out of the way of the shell sampled by shotPath? Tries its simple moves (carry on, stop,
   * forward, back, the four arcs) and returns the share of them that still end in a hit; catchCont says
   * whether just carrying on is one of those.
   */
  private catchFrac(f: number, len: number): number {
    const spx = this.spx, spy = this.spy;
    const steps = Math.min(NS, Math.ceil((len + 34) / BSP / SDT) + 1);
    const keep = this.tBlock[f];
    this.tBlock[f] = 0;
    const fx = this.tX[f], fy = this.tY[f], fa = this.tAng[f], fc = this.qC[f], fs = this.qS[f];
    const along = this.tVX[f] * fc + this.tVY[f] * fs;
    const g0 = along > 25 ? 1 : along < -25 ? -1 : 0;
    let caught = 0, free = 0;
    this.catchCont = 0;
    const nOwn = this.tCombo > 0 ? this.nOwn : 0, opx = this.opx, opy = this.opy, W1 = NS + 1;
    const nB = this.tCombo > 0 ? this.nB : 0, bpx = this.bpx, bpy = this.bpy, bKind = this.bKind;
    const bOwner = this.bOwner, bNoB = this.bNoB;
    for (let k = 0; k < 8; k++) {
      const st = k < 4 ? 0 : k === 4 || k === 6 ? 1 : -1;
      const th = k === 0 ? g0 : k === 1 ? 0 : k === 2 || k === 4 || k === 5 ? 1 : -1;
      this.sX = fx; this.sY = fy; this.sA = fa; this.sC = fc; this.sS = fs; this.sFree = 0;
      let hit = false, old = false;
      for (let i = 0; i < steps; i++) {
        // It needs a moment to notice: until then it keeps doing what it was doing.
        const s1 = i < 2 ? 0 : st, t1 = i < 2 ? g0 : th;
        if (s1 !== 0 || t1 !== 0) this.adv(s1, t1, false);
        const x = this.sX, y = this.sY, c = this.sC, s = this.sS;
        // Shells already in the air close some of its ways out: a way that runs into one is no way.
        for (let o = 0; o < nOwn; o++) {
          const px = opx[o * W1 + i + 1];
          if (px > 1e8) continue;
          const ex = px - x, ey = opy[o * W1 + i + 1] - y;
          if (ex > 22 || ex < -22 || ey > 22 || ey < -22) continue;
          const lx = ex * c + ey * s, ly = ey * c - ex * s;
          if (lx > -17 && lx < 16 && ly > -15 && ly < 15) { old = true; break; }
        }
        if (!old && i < NS) {
          for (let b = 0; b < nB; b++) {
            if (bKind[b] !== 0 || (bOwner[b] === f && bNoB[b] === 1)) continue;
            const px = bpx[b * NS + i];
            if (px > 1e8) continue;
            const ex = px - x, ey = bpy[b * NS + i] - y;
            if (ex > 22 || ex < -22 || ey > 22 || ey < -22) continue;
            const lx = ex * c + ey * s, ly = ey * c - ex * s;
            if (lx > -17 && lx < 16 && ly > -15 && ly < 15) { old = true; break; }
          }
        }
        if (old) break;
        const qx = spx[i + 1];
        if (qx > 1e8) break;
        const dx = qx - x, dy = spy[i + 1] - y;
        if (dx > 50 || dx < -50 || dy > 50 || dy < -50) continue;
        const ex = spx[i] - x, ey = spy[i] - y;
        const ax = ex * c + ey * s, ay = ey * c - ex * s, bx = dx * c + dy * s, by = dy * c - dx * s;
        // inside the hull by a margin that grows with the range, to allow for the gun's wobble
        const m = 4.7 - 0.8 - 0.012 * BSP * (i + 1) * SDT;
        const m2 = m > 0.5 ? m * m : 0.25;
        if (segBoxD2(ax, ay, bx, by, -14, -12, 13, 12) < m2 ||
          ((ax > 6 || bx > 6) && segBoxD2(ax, ay, bx, by, 1.3, -1.7, 23.7, 1.7) < m2 * 0.6)) { hit = true; break; }
      }
      if (old) continue;
      free++;
      if (hit) { caught++; if (k === 0) this.catchCont = 1; }
    }
    this.tBlock[f] = keep;
    return free > 0 ? caught / free : 1;
  }

  private hitsFoe(ang: number, foe: number, maxB: number, maxLen: number): boolean {
    const c = Math.cos(ang), s = Math.sin(ang);
    if (this.ray(this.mx, this.my, c, s, MUZ, 2.7) < Infinity) return false;
    this.trace(this.mx + c * MUZ, this.my + s * MUZ, ang, maxB, maxLen);
    return this.trHit === foe;
  }

  /** Sweep all headings; keep each run of neighbouring headings that reach the same foe. */
  private scan(maxB: number, maxLen: number, N: number): void {
    this.nSol = 0;
    const step = TAU / N;
    const base = this.ma + PI + ((this.scanPhase++ % 3) * step) / 3;
    let cur = -1, curNb = 0, a1 = 0, a2 = 0, sumL = 0, cnt = 0;
    for (let k = 0; k <= N; k++) {
      const ang = base + k * step;
      let hit = -1, nb = 0, len = 0;
      if (k < N) {
        const c = Math.cos(ang), s = Math.sin(ang);
        if (this.ray(this.mx, this.my, c, s, MUZ, 2.7) === Infinity) {
          this.trace(this.mx + c * MUZ, this.my + s * MUZ, ang, maxB, maxLen);
          const f = this.trHit;
          if (f >= 0 && this.tFoe[f] && !this.tProt[f]) { hit = f; nb = this.trNb; len = this.trLen; }
        }
      }
      if (hit !== cur || nb !== curNb) {
        if (cur >= 0 && this.nSol < 32) {
          const i = this.nSol++;
          this.solFoe[i] = cur; this.solNb[i] = curNb; this.solA1[i] = a1; this.solA2[i] = a2;
          this.solL[i] = sumL / cnt;
        }
        cur = hit; curNb = nb; a1 = ang; sumL = 0; cnt = 0;
      }
      if (hit >= 0) { a2 = ang; sumL += len; cnt++; }
    }
  }

  // ------------------------------------------------------------------ threats
  private addPath(
    x: number, y: number, vx: number, vy: number,
    t0: number, life: number, fresh: boolean, grace: number, kind: number,
  ): void {
    this.endX = x;
    this.endY = y;
    if (this.nB >= MAXB) return;
    const speed = Math.hypot(vx, vy);
    if (speed < 1) return;
    const b = this.nB, base = b * NS;
    const bpx = this.bpx, bpy = this.bpy;
    let dx = vx / speed, dy = vy / speed;
    // A shell is still deadly during the frame in which its life runs out: keep it one sample longer.
    const tEnd = Math.min(HORIZON + 0.001, t0 + life + SDT + 0.001);
    let t = t0, i = 0, active = !fresh, near = false, nb = 0;
    this.b0x[b] = t0 <= 0 && active && grace <= 0 ? x : FAR;
    this.b0y[b] = y;
    while (i < NS && (i + 1) * SDT <= t0) bpx[base + i++] = FAR;
    while (t < tEnd && nb < 16) {
      const maxD = (tEnd - t) * speed;
      const h = this.ray(x, y, dx, dy, maxD, 2.7);
      const tSeg = t + (h < Infinity ? h / speed : tEnd - t);
      while (i < NS) {
        const ti = (i + 1) * SDT;
        if (ti > tSeg) break;
        if (active && ti >= grace) {
          const px = x + dx * speed * (ti - t), py = y + dy * speed * (ti - t);
          bpx[base + i] = px;
          bpy[base + i] = py;
          const ex = px - this.mx, ey = py - this.my, reach = 48 + SPD * ti;
          if (ex * ex + ey * ey < reach * reach) near = true;
        } else bpx[base + i] = FAR;
        i++;
      }
      if (h === Infinity) {
        x += dx * maxD;
        y += dy * maxD;
        break;
      }
      x += dx * h + this.hnx * 0.02;
      y += dy * h + this.hny * 0.02;
      const dot = dx * this.hnx + dy * this.hny;
      dx -= 2 * dot * this.hnx;
      dy -= 2 * dot * this.hny;
      t = tSeg;
      nb++;
      active = true;
    }
    this.endX = x;
    this.endY = y;
    while (i < NS) bpx[base + i++] = FAR;
    if (near) { this.bKind[b] = kind; this.bOwner[b] = -1; this.bNoB[b] = 0; this.nB++; }
    if (kind === 0 && life > HORIZON) {
      // Where the shell goes in the seconds after the look-ahead: lanes I should not park in.
      let rem = Math.min(life - HORIZON, 2.6) * speed;
      for (let k = 0; k < 8 && rem > 1 && this.nLane < 250; k++) {
        const h = this.ray(x, y, dx, dy, rem, 2.7);
        const seg = h < rem ? h : rem;
        const ex = x + dx * seg, ey = y + dy * seg;
        if (active) {
          const rx = this.mx - x, ry = this.my - y;
          let u = rx * dx + ry * dy;
          if (u < 0) u = 0; else if (u > seg) u = seg;
          const qx = rx - dx * u, qy = ry - dy * u;
          if (qx * qx + qy * qy < 48400) {
            const n = this.nLane++;
            this.laneX1[n] = x; this.laneY1[n] = y; this.laneX2[n] = ex; this.laneY2[n] = ey;
          }
        }
        if (h >= rem) break;
        x = ex + this.hnx * 0.02;
        y = ey + this.hny * 0.02;
        const dot = dx * this.hnx + dy * this.hny;
        dx -= 2 * dot * this.hnx;
        dy -= 2 * dot * this.hny;
        rem -= seg;
        active = true;
      }
    }
  }

  /**
   * What a shell fired this way does if it misses: 2 = it comes back through where I am (or through a
   * teammate), 1 = it will be bouncing around close to me, 0 = it goes away.
   */
  private selfDanger(sx: number, sy: number, ang: number): number {
    let x = sx, y = sy, dx = Math.cos(ang), dy = Math.sin(ang), left = 1040, total = 0, danger = 0;
    for (let nb = 0; nb <= 24 && left > 1; nb++) {
      const tw = this.ray(x, y, dx, dy, left, 2.7);
      const seg = tw < left ? tw : left;
      for (let j = 0; j < this.nT; j++) {
        if (j === this.me ? nb === 0 : !this.tBlock[j] || this.tFoe[j]) continue;
        const rx = this.tX[j] - x, ry = this.tY[j] - y;
        let u = rx * dx + ry * dy;
        if (u < 0) u = 0; else if (u > seg) u = seg;
        const d = Math.hypot(rx - dx * u, ry - dy * u);
        const tt = (total + u) / BSP;
        if (j !== this.me) { if (d < 40) return 2; continue; }
        if (d < 30 || (d < 40 && tt < 3.4)) return 2;
        if (d < 75 && tt < 5) danger = 1;
      }
      if (tw >= left) break;
      total += tw;
      left -= tw;
      x += dx * tw + this.hnx * 0.02;
      y += dy * tw + this.hny * 0.02;
      const dot = dx * this.hnx + dy * this.hny;
      dx -= 2 * dot * this.hnx;
      dy -= 2 * dot * this.hny;
    }
    return danger;
  }

  /** A shell circling another tank's magnetic field. */
  private addHeld(b: BulletT, holder: TankT): void {
    if (this.nB >= MAXB || !holder) return;
    if (Math.hypot(holder.x - this.mx, holder.y - this.my) > 260) return;
    const base = this.nB * NS;
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    const spin = b.spin ?? 1, tm = holder.magnet ?? 0;
    this.b0x[this.nB] = x;
    this.b0y[this.nB] = y;
    for (let i = 0; i < NS; i++) {
      const ti = (i + 1) * SDT;
      if (ti < tm) {
        const v = magnetSteer({ x, y, vx, vy }, holder, spin, SDT);
        vx = v.vx; vy = v.vy;
      }
      x += vx * SDT; y += vy * SDT;
      this.bpx[base + i] = x; this.bpy[base + i] = y;
    }
    this.bKind[this.nB++] = 0;
  }

  /** A homing shell: flies straight for its delay, then turns along the maze toward its target. */
  private addHoming(b: BulletT, w: World): void {
    if (this.nB >= MAXB) return;
    const owner = w.tanks[b.owner];
    const team = owner ? owner.team : -1;
    let tgt: TankT | null = null, bd = Infinity;
    for (const t of w.tanks) {
      if (!t.alive || t.id === b.owner || t.team === team || t.camo) continue;
      const d = Math.hypot(t.x - b.x, t.y - b.y);
      if (d < bd) { bd = d; tgt = t; }
    }
    const base = this.nB * NS;
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    const speed = Math.hypot(vx, vy) || 161;
    let delay = Math.max(0, 0.9 - b.age);
    const fresh = b.owner === this.me && b.bounces === 0;
    let active = !fresh, near = false;
    this.b0x[this.nB] = active ? x : FAR;
    this.b0y[this.nB] = y;
    const tf = tgt ? this.field(this.cellOf(tgt.x, tgt.y)) : null;
    for (let i = 0; i < NS; i++) {
      const ti = (i + 1) * SDT;
      if (ti > b.life) { this.bpx[base + i] = FAR; continue; }
      if (ti > delay && tgt && tf) {
        const sc = this.cellOf(x, y);
        let wx = tgt.x, wy = tgt.y;
        if (tf[sc] >= 2) {
          for (let k = 0; k < 4; k++) {
            if (!this.open[sc * 4 + k]) continue;
            const nn = sc + this.nbr[k];
            if (tf[nn] === tf[sc] - 1) {
              wx = ((nn % this.cols) + 0.5) * CS;
              wy = (Math.floor(nn / this.cols) + 0.5) * CS;
              break;
            }
          }
        }
        const heading = Math.atan2(vy, vx);
        let turn = adiff(Math.atan2(wy - y, wx - x), heading);
        const lim = 3.5 * SDT;
        if (turn > lim) turn = lim; else if (turn < -lim) turn = -lim;
        vx = Math.cos(heading + turn) * speed;
        vy = Math.sin(heading + turn) * speed;
      }
      let left = speed * SDT;
      for (let q = 0; q < 3 && left > 1e-6; q++) {
        const dx = vx / speed, dy = vy / speed;
        const h = this.ray(x, y, dx, dy, left, 2.7);
        if (h === Infinity) { x += dx * left; y += dy * left; break; }
        x += dx * h + this.hnx * 0.02;
        y += dy * h + this.hny * 0.02;
        const dot = vx * this.hnx + vy * this.hny;
        vx -= 2 * dot * this.hnx;
        vy -= 2 * dot * this.hny;
        left -= h;
        active = true;
      }
      if (active) {
        this.bpx[base + i] = x; this.bpy[base + i] = y;
        const ex = x - this.mx, ey = y - this.my, reach = 60 + SPD * ti;
        if (ex * ex + ey * ey < reach * reach) near = true;
      } else this.bpx[base + i] = FAR;
    }
    if (near) this.bKind[this.nB++] = tgt && tgt.id === this.me ? 2 : 0;
  }

  private loadTanks(w: World): void {
    const me = w.self;
    this.me = me.id;
    this.mx = me.x;
    this.my = me.y;
    this.ma = me.angle;
    this.mShield = me.shield;
    this.mAegis = me.aegis ?? 0;
    this.mMagnet = me.magnet ?? 0;
    this.nT = Math.min(8, w.tanks.length);
    for (const t of w.tanks) {
      const j = t.id;
      if (j >= 8) continue;
      this.tX[j] = t.x; this.tY[j] = t.y;
      this.qX[j] = t.x; this.qY[j] = t.y;
      this.qC[j] = Math.cos(t.angle); this.qS[j] = Math.sin(t.angle);
      this.tAng[j] = t.angle;
      this.tVX[j] = t.vx; this.tVY[j] = t.vy;
      const foe = t.alive && t.team !== me.team;
      this.tAlive[j] = t.alive && !(foe && t.camo) ? 1 : 0;
      this.tFoe[j] = foe ? 1 : 0;
      this.tProt[j] = (t.aegis ?? 0) > 0.25 || t.magnet !== undefined ? 1 : 0;
      this.tBlock[j] = t.alive && j !== me.id && !(foe && t.camo) ? 1 : 0;
      const dx = t.x - me.x, dy = t.y - me.y;
      this.tD0[j] = dx * dx + dy * dy;
      this.qE[j] = foe ? 1.2 : 9;
      this.spd[j] = this.spd[j] * 0.85 + Math.hypot(t.vx, t.vy) * 0.15;
      this.eVX[j] += (t.vx - this.eVX[j]) * 0.08;
      this.eVY[j] += (t.vy - this.eVY[j]) * 0.08;
    }
  }

  private loadThreats(w: World): void {
    const me = w.self;
    this.nB = 0;
    this.nLane = 0;
    this.nOwn = 0;
    for (const b of w.bullets) {
      if (b.held !== undefined) {
        if (b.held !== me.id) this.addHeld(b, w.tanks[b.held]);
        continue;
      }
      if (b.kind === 'homing') { this.addHoming(b, w); continue; }
      const own = b.owner === me.id;
      const fuse = b.kind === 'frag' ? (b.fuse ?? 0) : Infinity;
      const nb0 = this.nB;
      this.addPath(b.x, b.y, b.vx, b.vy, 0, Math.min(b.life, fuse), own && b.bounces === 0,
        own && b.grace !== undefined ? b.grace : 0, 0);
      if (this.nB > nb0) { this.bOwner[nb0] = b.owner; this.bNoB[nb0] = b.bounces === 0 ? 1 : 0; }
      if (own && b.bounces === 0 && b.kind !== 'frag' && this.nOwn < 6) {
        const sp = Math.hypot(b.vx, b.vy);
        if (sp > 1) this.pathInto(b.x, b.y, b.vx / sp, b.vy / sp, sp, 2, this.opx, this.opy, this.nOwn++ * (NS + 1));
      }
      if (fuse < HORIZON - 0.06) {
        const ex = this.endX, ey = this.endY;
        if (Math.hypot(ex - me.x, ey - me.y) < 270) {
          for (let k = 0; k < 12; k++) {
            const a = (k / 12) * TAU;
            this.addPath(ex, ey, Math.cos(a) * 190, Math.sin(a) * 190, fuse, 0.9, false, 0, 0);
          }
        }
      }
    }
    // Shots the foes could take next: along their barrel now, and straight at me once they have turned.
    const el = w.match.elapsed;
    for (const f of w.enemies) {
      if (f.camo || f.charging || f.cooldown > 0.4) continue;
      if (!(f.ammo > 0 || el >= 69.9 || f.powerShots > 0)) continue;
      const dx = me.x - f.x, dy = me.y - f.y;
      const d = Math.hypot(dx, dy);
      if (d > 520 || d < 1) continue;
      const c = Math.cos(f.angle), s = Math.sin(f.angle);
      if (this.ray(f.x, f.y, c, s, MUZ, 2.7) === Infinity)
        this.addPath(f.x + c * MUZ, f.y + s * MUZ, c * BSP, s * BSP, Math.max(f.cooldown, 0.03), HORIZON, false, 0, 1);
      if (d > 45 && this.ray(f.x, f.y, dx / d, dy / d, d, 2.7) === Infinity) {
        const tt = Math.max(f.cooldown, Math.abs(adiff(Math.atan2(dy, dx), f.angle)) / TRN) + 0.06;
        if (tt < 0.9)
          this.addPath(f.x + (dx / d) * MUZ, f.y + (dy / d) * MUZ, (dx / d) * BSP, (dy / d) * BSP, tt, HORIZON, false, 0, 1);
      }
    }
    this.nBeam = 0;
    for (const t of w.tanks) {
      const ch = t.charging;
      if (!t.alive || t.id === me.id || !ch || this.nBeam >= 8) continue;
      const i = this.nBeam++;
      const n = Math.min(10, ch.path.length);
      this.beamN[i] = n;
      this.beamRad[i] = ch.radius ?? 2.7;
      this.beamStep[i] = Math.max(0, Math.ceil(Math.ceil(ch.left * 120 - 1e-6) / STEP) - 1);
      for (let k = 0; k < n; k++) {
        this.beamP[i * 20 + k * 2] = ch.path[k].x;
        this.beamP[i * 20 + k * 2 + 1] = ch.path[k].y;
      }
    }
    this.nMine = 0;
    for (const m of w.mines) {
      if (this.nMine >= 32) break;
      this.mineX[this.nMine] = m.x;
      this.mineY[this.nMine] = m.y;
      this.mineArm[this.nMine++] = m.armIn;
    }
  }

  private beamHits(i: number, x: number, y: number, c: number, s: number): boolean {
    const n = this.beamN[i], r = this.beamRad[i] + 1.5, r2 = r * r, P = this.beamP, o = i * 20;
    for (let k = 0; k + 1 < n; k++) {
      const ux = P[o + k * 2] - x, uy = P[o + k * 2 + 1] - y;
      const vx = P[o + k * 2 + 2] - x, vy = P[o + k * 2 + 3] - y;
      const ax = ux * c + uy * s, ay = uy * c - ux * s, bx = vx * c + vy * s, by = vy * c - vx * s;
      if (segBoxD2(ax, ay, bx, by, -16, -14, 15, 14) < r2) return true;
      if (segBoxD2(ax, ay, bx, by, 0, -3, 25, 3) < r2) return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ goal
  private pot(x: number, y: number): number {
    const c = this.cellOf(x, y);
    const d = this.gf[c];
    if (d <= 0) return Math.hypot(x - this.gx, y - this.gy);
    let best = 90;
    for (let k = 0; k < 4; k++) {
      if (!this.open[c * 4 + k]) continue;
      const nn = c + this.nbr[k];
      if (this.gf[nn] !== d - 1) continue;
      const dd = Math.hypot(x - ((nn % this.cols) + 0.5) * CS, y - (Math.floor(nn / this.cols) + 0.5) * CS);
      if (dd < best) best = dd;
    }
    return (d - 1) * CS + best;
  }

  private puValue(type: string, me: TankT, infinite: boolean): number {
    if (type === 'shield') return me.shield ? 0 : 10;
    if (type === 'aegis') return me.kit || me.aegis ? 0 : 8;
    if (type === 'magnet') return me.kit || me.magnet ? 0 : 6;
    if (type === 'camo') return me.kit || me.camo ? 0 : 3.5;
    if (me.powerShots > 0 && me.power !== 'mine') return 0;
    if (type === 'rail') return 8;
    if (type === 'laser' || type === 'homing') return 7;
    if (type === 'frag') return 5;
    if (type === 'rapid') return infinite || me.ammo >= 4 ? 5 : 2;
    if (type === 'scatter') return infinite || me.ammo >= 5 ? 5 : 2;
    return 1.2;
  }

  private chooseGoal(w: World, el: number, infinite: boolean): void {
    const me = w.self;
    let tgt: TankT | null = null, bestD = Infinity;
    for (const f of w.enemies) {
      // Nearest first; one that has already slipped several of my shells counts as farther away,
      // so that with a choice I go for somebody easier.
      const v = this.myField[this.cellOf(f.x, f.y)] * CS + (f.id === this.lastTarget ? -50 : 0) + (f.camo ? 250 : 0) +
        this.tPick * Math.min(8, this.shotsAt[f.id]);
      if (v < bestD) { bestD = v; tgt = f; }
    }
    this.lastTarget = tgt ? tgt.id : -1;
    let pu: World['powerups'][number] | null = null, puScore = 0.45;
    for (const p of w.powerups) {
      const val = this.puValue(p.type, me, infinite);
      if (val <= 0) continue;
      const pc = this.cellOf(p.x, p.y);
      const pd = this.myField[pc];
      if (pd < 0 || p.life < (pd * CS) / SPD * 1.3 + 0.4) continue;
      const pf = this.field(pc);
      let foeD = 99;
      for (const f of w.enemies) {
        const d = pf[this.cellOf(f.x, f.y)];
        if (d < foeD) foeD = d;
      }
      if (foeD + 1 < pd) continue;
      const sc = val / (pd + 2.5);
      if (sc > puScore) { puScore = sc; pu = p; }
    }
    this.goalW = 0;
    this.nWp = 0;
    let D = 0;
    if (pu) {
      this.gx = pu.x; this.gy = pu.y;
    } else if (tgt) {
      this.gx = tgt.x; this.gy = tgt.y;
      D = this.tD1;
      if (me.shield || this.mAegis > 0.5) D = Math.min(D, 170);
      if (w.enemies.length === 1) D = el > 60 ? Math.min(130, this.tD2) : this.tD2;
      if (this.tLate > 0) {
        // With the clock running out, staying alive is worth nothing by itself: close in.
        if (el > 100) D = Math.min(D, 90);
        else if (el > 85) D = Math.min(D, 130);
        else if (el > 70) D = Math.min(D, 170);
      } else if (el > 95) D = Math.min(D, 120);
      if (!infinite && me.ammo <= 1 && me.powerShots <= 0) D = 380;
      // Somebody under a force field or a magnet cannot be hurt for now: keep well away from it.
      if (this.tProt[tgt.id]) D = 420;
    } else return;
    const gc = this.cellOf(this.gx, this.gy);
    this.gf = this.field(gc);
    this.goalD = D;
    this.goalW = 1;
    this.trapFree = pu ? gc : -1;
    const p0 = this.pot(me.x, me.y) - D;
    this.pot0 = p0 > 0 ? p0 : -p0 * this.tNear;
    // Waypoints: cell centres down the distance field, stopping where the hold distance begins.
    let c = this.myCell;
    const ccx = ((c % this.cols) + 0.5) * CS, ccy = (Math.floor(c / this.cols) + 0.5) * CS;
    if (Math.hypot(me.x - ccx, me.y - ccy) > 18 && this.gf[c] * CS >= D) {
      this.wpX[0] = ccx; this.wpY[0] = ccy; this.nWp = 1;
    }
    for (let it = 0; it < 6 && this.gf[c] > 0; it++) {
      let nx = -1;
      for (let k = 0; k < 4; k++) {
        if (!this.open[c * 4 + k]) continue;
        const nn = c + this.nbr[k];
        if (this.gf[nn] === this.gf[c] - 1) { nx = nn; break; }
      }
      if (nx < 0 || this.gf[nx] * CS < D) break;
      c = nx;
      this.wpX[this.nWp] = ((c % this.cols) + 0.5) * CS;
      this.wpY[this.nWp] = (Math.floor(c / this.cols) + 0.5) * CS;
      this.nWp++;
    }
    if (D === 0 && c === gc) {
      this.wpX[this.nWp] = this.gx; this.wpY[this.nWp] = this.gy; this.nWp++;
    }
  }

  // ------------------------------------------------------------------ rollout
  /** Simulate one way of driving for the whole horizon and return its cost (lower is better). */
  private roll(type: number, ang: number, gear: number): number {
    this.sX = this.mx; this.sY = this.my; this.sA = this.ma; this.sC = this.mc; this.sS = this.ms;
    this.sFree = this.free0;
    let cost = 0, hitStep = -1, vStep = -1, nearMin = 99, align = -1, wp = 0, skipB = -1, shieldStep = -1;
    let shield = this.mShield, shCost = 0;
    const nB = this.nB, bpx = this.bpx, bpy = this.bpy, bKind = this.bKind;
    const aegis = this.mAegis - 0.04, magnet = this.mMagnet - 0.04;
    const trX = this.trX, trY = this.trY, trC = this.trC, trS = this.trS;
    let pX = this.mx, pY = this.my, pC = this.mc, pS = this.ms;
    let lastSt = 9, lastTh = 9, frozen = false;
    const sw = this.sw;
    for (let i = 0; i < NS; i++) {
      // Two-step plans: from this step on, drive the second way.
      if (i === sw) { type = 1; ang = this.ang2; gear = this.gear2; }
      let st = 0, th = 0;
      const a = this.sA;
      if (type === 1 || type === 3) {
        let dir = ang, go = true;
        if (type === 3) {
          let ddx = this.wpX[wp] - this.sX, ddy = this.wpY[wp] - this.sY;
          if (wp < this.nWp - 1 && ddx * ddx + ddy * ddy < 200) {
            wp++;
            ddx = this.wpX[wp] - this.sX; ddy = this.wpY[wp] - this.sY;
          }
          if (ddx * ddx + ddy * ddy < 30) go = false;
          dir = Math.atan2(ddy, ddx);
        }
        if (go) {
          const d = adiff(gear > 0 ? dir : dir + PI, a);
          st = clamp1(d / TURN_STEP);
          const ad = d < 0 ? -d : d;
          th = gear * (ad < 0.5 ? 1 : ad < 1.45 ? Math.cos(ad) : 0);
        }
      } else if (type === 2) {
        const d = adiff(ang, a);
        st = clamp1(d / TURN_STEP);
        th = gear;
        if (align < 0 && d <= TURN_STEP && d >= -TURN_STEP) align = i;
      } else if (type === 4) {
        st = ang;
        th = gear;
      }
      if (i === 0) { this.rS0 = st; this.rT0 = th; }
      if ((st !== 0 || th !== 0) && !(frozen && st === lastSt && th === lastTh)) {
        const ox = this.sX, oy = this.sY, oa = this.sA;
        this.adv(st, th, i < 10);
        frozen = this.sX === ox && this.sY === oy && this.sA === oa;
      }
      lastSt = st; lastTh = th;
      const x = this.sX, y = this.sY, c = this.sC, s = this.sS;
      trX[i] = x; trY[i] = y; trC[i] = c; trS[i] = s;
      const ti = (i + 1) * SDT;
      const safe = ti < aegis;
      for (let b = 0; b < nB; b++) {
        if (b === skipB) continue;
        const o = b * NS + i;
        const qx = bpx[o];
        if (qx > 1e8) continue;
        const dx = qx - x, dy = bpy[o] - y;
        if (dx > 46 || dx < -46 || dy > 46 || dy < -46) continue;
        const bx = dx * c + dy * s, by = dy * c - dx * s;
        let ax = bx, ay = by;
        const rx = i > 0 ? bpx[o - 1] : this.b0x[b];
        if (rx < 1e8) {
          const ex = rx - pX, ey = (i > 0 ? bpy[o - 1] : this.b0y[b]) - pY;
          ax = ex * pC + ey * pS; ay = ey * pC - ex * pS;
        }
        const d2 = segBoxD2(ax, ay, bx, by, -14, -12, 13, 12);
        let d = d2 < 324 ? Math.sqrt(d2) - 4.7 : 99;
        if (ax > 6 || bx > 6) {
          const e2 = segBoxD2(ax, ay, bx, by, 1.3, -1.7, 23.7, 1.7);
          if (e2 < 324) { const e = Math.sqrt(e2) - 4; if (e < d) d = e; }
        }
        if (d > 12) continue;
        const kind = bKind[b];
        if (kind === 1) {
          if (vStep < 0 && d < HITM + 1) vStep = i;
          continue;
        }
        if (safe || ti < magnet) continue;
        if (d < (kind === 2 ? HITM + 7 : HITM)) {
          if (shield) { shield = false; skipB = b; shieldStep = i; shCost = 600; continue; }
          hitStep = i;
          this.rHitB = b;
          break;
        }
        if (d < nearMin) nearMin = d;
      }
      if (hitStep < 0 && !safe) {
        for (let m = 0; m < this.nMine; m++) {
          const dx = x - this.mineX[m], dy = y - this.mineY[m];
          if (dx * dx + dy * dy < 784 && this.mineArm[m] < ti + 0.1) { hitStep = i; this.rHitB = 200 + m; break; }
        }
        if (hitStep < 0) {
          for (let q = 0; q < this.nBeam; q++) {
            const bs = this.beamStep[q];
            if ((i === bs || i === bs - 1) && this.beamHits(q, x, y, c, s)) {
              if (shield && i === bs) { shield = false; shieldStep = i; shCost = 600; }
              else { hitStep = i; this.rHitB = 300 + q; break; }
            }
          }
        }
      }
      if (hitStep >= 0) break;
      pX = x; pY = y; pC = c; pS = s;
    }
    let endI = NS - 1;
    this.rStop = -1;
    if (hitStep >= 0) {
      endI = hitStep;
      // Would driving this way for a moment and then standing still be safer?
      let bestK = -1, bestH = hitStep, bestSh = false;
      for (let q = 0; q < CK.length; q++) {
        const k = CK[q];
        if (k >= hitStep || (shieldStep >= 0 && k >= shieldStep)) break;
        const h = this.stopHit(k);
        if (h < 0) { bestK = k; bestH = -1; bestSh = this.stopShield; break; }
        if (h > bestH) { bestH = h; bestK = k; bestSh = this.stopShield; }
      }
      if (bestK >= 0) {
        hitStep = bestH;
        endI = bestK;
        this.rStop = bestK;
        shCost = bestSh ? 600 : 0;
        if (hitStep < 0) cost += 6;
      }
    }
    cost += shCost;
    const x = trX[endI], y = trY[endI];
    if (hitStep >= 0) {
      const u = 1 - hitStep / NS;
      cost += 3000 + 7000 * u * u;
    }
    if (vStep >= 0) cost += 140 * (1 - vStep / NS);
    if (nearMin < HITM + 6) cost += 40 * (1 - (nearMin - HITM) / 6);
    if (this.goalW > 0) {
      // Being nearer than the hold distance costs much less than being farther: backing off from
      // somebody who keeps coming only ends in a corner.
      const pd = this.pot(x, y) - this.goalD;
      cost += this.goalW * ((pd > 0 ? pd : -pd * this.tNear) - this.pot0);
    }
    for (let j = 0; j < this.nT; j++) {
      if (!this.tFoe[j] || !this.tAlive[j]) continue;
      const d = Math.hypot(x - this.tX[j], y - this.tY[j]);
      if (d < this.minRange) cost += (this.minRange - d) * 1.5;
    }
    {
      const tc = this.cellOf(x, y);
      const lv = this.trapLv[tc];
      if (lv > 0 && tc !== this.trapFree) cost += lv === 2 ? this.tTrap1 : this.tTrap2;
    }
    for (let m = 0; m < this.nMine; m++) {
      const dx = x - this.mineX[m], dy = y - this.mineY[m];
      if (dx * dx + dy * dy < 3200) cost += 25;
    }
    for (let n = 0; n < this.nLane; n++) {
      const x1 = this.laneX1[n], y1 = this.laneY1[n];
      const ux = this.laneX2[n] - x1, uy = this.laneY2[n] - y1;
      let u = ((x - x1) * ux + (y - y1) * uy) / (ux * ux + uy * uy || 1);
      if (u < 0) u = 0; else if (u > 1) u = 1;
      const qx = x - x1 - ux * u, qy = y - y1 - uy * u;
      if (qx * qx + qy * qy < 676) { cost += 30; break; }
    }
    if (this.faceW > 0) {
      // Keep the gun towards the nearest foe that can see me: whoever is lined up first shoots first.
      const fx = this.faceX - x, fy = this.faceY - y;
      const c = trC[endI], s = trS[endI];
      const e = Math.atan2(fy * c - fx * s, fx * c + fy * s);
      cost += this.faceW * (e < 0 ? -e : e);
    }
    if (type === 2 && align >= 0) {
      if (hitStep < 0 || hitStep > align + 6) cost -= this.aimB * (1 - align / NS);
      else if (hitStep > (align > this.cdStep ? align : this.cdStep)) cost -= this.aimB * 3; // going down: shoot first
    }
    this.rHit = hitStep;
    this.rV = vStep;
    this.rAlign = align;
    return cost;
  }

  /**
   * After the rollout just made: if the foe `vulF` fires at step `vulK`, leading me as I drive this way,
   * is every way of getting out of that shell's path closed? Walls and the shells already flying count.
   */
  private exposed(type: number, ang: number, gear: number, T0: number, f: number, ks: number): boolean {
    const last = this.rStop >= 0 ? this.rStop : NS - 1;
    if (ks + 4 >= last) return false;
    const trX = this.trX, trY = this.trY;
    const tf = ks * SDT;
    let fx = this.ambX, fy = this.ambY;
    if (f >= 0) {
      fx = this.tX[f] + this.eVX[f] * tf; fy = this.tY[f] + this.eVY[f] * tf;
      if (!this.los(this.tX[f], this.tY[f], fx, fy, 10)) { fx = this.tX[f]; fy = this.tY[f]; }
    }
    let ax = trX[ks], ay = trY[ks], d = 0;
    for (let it = 0; it < 2; it++) {
      d = Math.hypot(ax - fx, ay - fy);
      let ki = ks + Math.ceil((d - MUZ) / BSP / SDT);
      if (ki > last) ki = last;
      ax = trX[ki]; ay = trY[ki];
    }
    d = Math.hypot(ax - fx, ay - fy);
    if (d < MUZ + 10) return false;
    const ux = (ax - fx) / d, uy = (ay - fy) / d;
    if (this.ray(fx, fy, ux, uy, d - 12, 2.7) < Infinity) return false;
    const nb0 = this.nB;
    this.addPath(fx + ux * MUZ, fy + uy * MUZ, ux * BSP, uy * BSP, tf, HORIZON, false, 0, 0);
    if (this.nB === nb0) return false;
    // Carrying straight on may already be enough if the lead was off.
    this.roll(type, ang, gear);
    let out = this.rHit < 0;
    const sw = ks + 2;
    for (let q = 0; q < 17 && !out; q++) {
      this.sw = sw;
      this.ang2 = this.ma + (q >> 1) * (TAU / 8);
      this.gear2 = q === 16 ? 0 : (q & 1) ? -1 : 1;
      this.roll(type, ang, gear);
      if (this.rHit < 0 || this.clock() - T0 > 5.2) out = true;
    }
    this.sw = -1;
    this.nB = nb0;
    return !out;
  }

  /** First step at which I would be hit if I stood still from step k of the last rollout on; -1 if never. */
  private stopHit(k: number): number {
    const x = this.trX[k], y = this.trY[k], c = this.trC[k], s = this.trS[k];
    const nB = this.nB, bpx = this.bpx, bpy = this.bpy, bKind = this.bKind;
    const aegis = this.mAegis - 0.04, magnet = this.mMagnet - 0.04;
    const tSafe = aegis > magnet ? aegis : magnet;
    let h1 = NS, h2 = NS;
    for (let b = 0; b < nB; b++) {
      const kind = bKind[b];
      if (kind === 1) continue;
      const lim = kind === 2 ? HITM + 7 : HITM;
      const l1 = (4.7 + lim) * (4.7 + lim), l2 = (4 + lim) * (4 + lim);
      const base = b * NS;
      for (let i = k + 1; i < h2; i++) {
        const qx = bpx[base + i];
        if (qx > 1e8) continue;
        const dx = qx - x, dy = bpy[base + i] - y;
        if (dx > 46 || dx < -46 || dy > 46 || dy < -46) continue;
        if ((i + 1) * SDT < tSafe) continue;
        const bx = dx * c + dy * s, by = dy * c - dx * s;
        let ax = bx, ay = by;
        const rx = bpx[base + i - 1];
        if (rx < 1e8) {
          const ex = rx - x, ey = bpy[base + i - 1] - y;
          ax = ex * c + ey * s; ay = ey * c - ex * s;
        }
        if (segBoxD2(ax, ay, bx, by, -14, -12, 13, 12) < l1 ||
          ((ax > 6 || bx > 6) && segBoxD2(ax, ay, bx, by, 1.3, -1.7, 23.7, 1.7) < l2)) {
          if (i < h1) { h2 = h1; h1 = i; } else h2 = i;
          break;
        }
      }
    }
    for (let q = 0; q < this.nBeam; q++) {
      const bs = this.beamStep[q];
      if (bs > k && bs < h2 && (bs + 1) * SDT >= aegis && this.beamHits(q, x, y, c, s)) {
        if (bs < h1) { h2 = h1; h1 = bs; } else h2 = bs;
      }
    }
    this.stopShield = false;
    if (this.mShield) {
      if (h1 < NS) this.stopShield = true;
      return h2 < NS ? h2 : -1;
    }
    return h1 < NS ? h1 : -1;
  }

  // ------------------------------------------------------------------ firing checks
  /** Worth of pulling the trigger with the barrel at heading h (0 = do not). */
  private shotValue(h: number, maxB: number, maxLen: number, scatter: boolean): number {
    const c = Math.cos(h), s = Math.sin(h);
    if (this.ray(this.mx, this.my, c, s, MUZ, 2.7) < Infinity) return 0;
    const sx = this.mx + c * MUZ, sy = this.my + s * MUZ;
    this.shotSure = false;
    this.shotCentred = false;
    this.trace(sx, sy, h, maxB, maxLen);
    const f = this.trHit;
    if (f < 0 || !this.tFoe[f] || this.tProt[f]) return 0;
    const len = this.trLen, nb = this.trNb;
    const kx = this.qX[f], ky = this.qY[f];
    const tau = Math.min(1.5, len / BSP);
    if ((len + 34) / BSP < HORIZON - 0.05) {
      // Near enough to play the whole flight through: can the target still get out of the way?
      if (this.selfReturn(sx, sy, h, 340) < 340) return 0;
      if (scatter) {
        for (let k = -1; k <= 1; k += 2) {
          const a = h + k * 0.17;
          this.trace(sx, sy, a, 1, 300);
          if (this.trHit >= 0 && !this.tFoe[this.trHit]) return 0;
          if (this.selfReturn(sx, sy, a, 300) < 300) return 0;
        }
      }
      this.shotPath(sx, sy, h, maxB);
      const frac = this.catchFrac(f, len);
      this.shotSure = frac > 0.99;
      this.shotCentred = this.shotSure;
      this.shotFoe = f;
      // The more shells this one has already slipped, the less a plain "if it carries on" shot is worth.
      const wasted = this.shotsAt[f] > 2 ? 1 / (1 + 0.4 * (this.shotsAt[f] - 2)) : 1;
      let p = 0.3 * wasted * this.catchCont * Math.exp(-len / BSP / 1.2) + 0.7 * frac * frac;
      if (nb === 1) p *= 0.9;
      else if (nb >= 2) p *= 0.8;
      return p;
    }
    if (nb > 0 && this.spd[f] > 12) {
      // A bank shot takes longer than the straight line the lead was worked out for.
      this.leadOne(f, tau);
      this.trace(sx, sy, h, maxB, maxLen);
      if (this.trHit !== f) { this.qX[f] = kx; this.qY[f] = ky; return 0; }
    }
    // Does it still connect if the target brakes this instant, or if it keeps its present speed?
    let sure = 0;
    const lx = this.qX[f], ly = this.qY[f];
    this.qX[f] = this.tX[f]; this.qY[f] = this.tY[f];
    this.trace(sx, sy, h, maxB, maxLen);
    if (this.trHit === f) sure++;
    this.leadV(f, this.tVX[f], this.tVY[f], tau);
    this.trace(sx, sy, h, maxB, maxLen);
    if (this.trHit === f) sure++;
    this.qX[f] = lx; this.qY[f] = ly;
    // The aim wobbles by 0.012 rad, and the target will not hold perfectly still either:
    // the shot has to work a little to each side as well.
    let n = 0, m = 0;
    this.trace(sx, sy, h - 0.011, maxB, maxLen);
    if (this.trHit === f) n++;
    this.trace(sx, sy, h + 0.011, maxB, maxLen);
    if (this.trHit === f) n++;
    const wide = Math.min(0.09, 6.5 / (len + 20));
    if (wide > 0.014 && n === 2) {
      this.trace(sx, sy, h - wide, maxB, maxLen);
      if (this.trHit === f) m++;
      this.trace(sx, sy, h + wide, maxB, maxLen);
      if (this.trHit === f) m++;
    } else m = n;
    this.qX[f] = kx; this.qY[f] = ky;
    this.shotCentred = n === 2 && m === 2;
    this.shotFoe = f;
    if (this.selfReturn(sx, sy, h, 340) < 340) return 0;
    if (scatter) {
      for (let k = -1; k <= 1; k += 2) {
        const a = h + k * 0.17;
        this.trace(sx, sy, a, 1, 300);
        if (this.trHit >= 0 && !this.tFoe[this.trHit]) return 0;
        if (this.selfReturn(sx, sy, a, 300) < 300) return 0;
      }
    }
    return this.pHit(f, len, nb) * (n === 2 ? (m === 2 ? 1 : m === 1 ? 0.5 : 0.3) : n === 1 ? 0.2 : 0.1) *
      (sure === 2 ? 1 : sure === 1 ? 0.65 : 0.4);
  }

  /** Does a railgun line at heading h take a foe (and no friend)? */
  private railValue(h: number): number {
    const c = Math.cos(h), s = Math.sin(h);
    const sx = this.mx + c * MUZ, sy = this.my + s * MUZ;
    let hits = 0;
    for (let j = 0; j < this.nT; j++) {
      if (!this.tAlive[j] || j === this.me) continue;
      const keep = this.qE[j];
      this.qE[j] = this.tFoe[j] ? 6 : 22;
      const t = this.rayTank(sx, sy, c, s, 2000, j);
      this.qE[j] = keep;
      if (t === Infinity) continue;
      if (!this.tFoe[j]) return 0;
      hits++;
    }
    return hits;
  }

  // ------------------------------------------------------------------ main
  private think(ctx: PlayerContext): Decision {
    const w = ctx.observe();
    const me = w.self;
    if (!this.ready) this.init(w);
    const T0 = this.clock();
    const el = w.match.elapsed;
    const infinite = el >= 69.99;
    this.loadTanks(w);
    this.mc = Math.cos(me.angle);
    this.ms = Math.sin(me.angle);
    this.free0 = this.clearance(me.x, me.y);
    if (this.dbgOn && ctx.tick === this.predTick) {
      const err = Math.hypot(me.x - this.predX, me.y - this.predY) + 20 * Math.abs(adiff(me.angle, this.predA));
      this.dbgCmp++;
      this.dbgErr += err;
      if (err > 0.3) this.dbgBad++;
    }
    this.myCell = this.cellOf(me.x, me.y);
    this.myField = this.field(this.myCell);
    this.loadThreats(w);
    const pinned = !!me.charging;
    const pw = me.power;
    const special = me.powerShots > 0;
    const cdOK = me.cooldown <= DT + 1e-6;
    let myFrag: BulletT | null = null;
    for (const b of w.bullets) if (b.kind === 'frag' && b.owner === me.id && b.held === undefined) { myFrag = b; break; }
    this.chooseGoal(w, el, infinite);
    this.cdStep = Math.ceil(me.cooldown / SDT);
    this.faceW = 0;
    if (special || infinite || me.ammo > 0) {
      let fd = 430;
      for (const f of w.enemies) {
        if (f.camo) continue;
        const d = Math.hypot(f.x - me.x, f.y - me.y);
        if (d < fd && this.los(me.x, me.y, f.x, f.y, 2.7)) { fd = d; this.faceX = f.x; this.faceY = f.y; }
      }
      // Up close it matters far more: never show a near foe my back, back-pedal instead.
      if (fd < 430) this.faceW = 28 * Math.min(1, (430 - fd) / 180) +
        (this.tFace - 28) * Math.max(0, Math.min(1, (175 - fd) / 70));
    }
    // A foe coming for me that I cannot see yet: have the gun on the spot where it will come into view,
    // so that the first shot there is mine.
    this.ambW = 0;
    this.ambRun = -1;
    if (this.tAmb > 0 && !pinned && (special || infinite || me.ammo > 0)) {
      let bestPd = 7, bf: TankT | null = null;
      for (const f of w.enemies) {
        if (f.camo) continue;
        const pd = this.myField[this.cellOf(f.x, f.y)];
        if (pd < 0 || pd >= bestPd || this.los(me.x, me.y, f.x, f.y, 2.7)) continue;
        bestPd = pd; bf = f;
      }
      if (bf) {
        let px = bf.x, py = bf.y, c = this.cellOf(px, py), run = 0, found = false, ax = 0, ay = 0, closing = 0;
        for (let it = 0; it < 8 && !found; it++) {
          let nx = me.x, ny = me.y;
          if (c !== this.myCell) {
            let nn = -1;
            for (let k = 0; k < 4; k++) {
              if (!this.open[c * 4 + k]) continue;
              const q = c + this.nbr[k];
              if (this.myField[q] === this.myField[c] - 1) { nn = q; break; }
            }
            if (nn < 0) break;
            c = nn;
            if (c !== this.myCell) { nx = ((c % this.cols) + 0.5) * CS; ny = (Math.floor(c / this.cols) + 0.5) * CS; }
          }
          const dx = nx - px, dy = ny - py, L = Math.hypot(dx, dy);
          if (it === 0 && L > 1) closing = (this.eVX[bf.id] * dx + this.eVY[bf.id] * dy) / L;
          const n = Math.max(1, Math.ceil(L / 8));
          for (let q = 1; q <= n; q++) {
            const sx = px + (dx * q) / n, sy = py + (dy * q) / n;
            if (this.los(me.x, me.y, sx, sy, 2.7)) { ax = sx; ay = sy; run += (L * q) / n; found = true; break; }
          }
          if (!found) {
            run += L; px = nx; py = ny;
            if (c === this.myCell) break;
          }
        }
        if (found) {
          const dA = Math.hypot(ax - me.x, ay - me.y);
          const eta = run / SPD + dA / BSP;
          if (closing > 25 && run < SPD && dA < 235 && dA > 40) { this.ambX = ax; this.ambY = ay; this.ambRun = run; }
          const wA = this.tAmb * Math.max(0, Math.min(1, (2.4 - eta) / 1.2)) * (closing > 25 ? 1 : 0.35);
          // Only if nobody in plain view is the more pressing business.
          if (wA > this.faceW && dA > 30) {
            this.faceW = wA; this.faceX = ax; this.faceY = ay;
            this.ambW = wA; this.ambA = Math.atan2(ay - me.y, ax - me.x);
          }
        }
      }
    }
    // The foe whose next shot I have to be able to get away from: the nearest one that sees me,
    // has a shell and can have its gun on me shortly.
    this.vulF = -1;
    this.vulF2 = -1;
    if (this.tVul > 0 && this.mAegis < 0.3 && this.mMagnet < 0.3 && !me.shield) {
      let vd = 235, vd2 = 235;
      for (const f of w.enemies) {
        if (f.camo || f.charging || !(f.ammo > 0 || infinite || f.powerShots > 0)) continue;
        const dx = me.x - f.x, dy = me.y - f.y;
        const d = Math.hypot(dx, dy);
        if (d >= vd2 || d < 30) continue;
        const turn = Math.abs(adiff(Math.atan2(dy, dx), f.angle)) / TRN;
        if (turn > 0.45 || !this.los(me.x, me.y, f.x, f.y, 2.7)) continue;
        let k = Math.ceil(Math.max(f.cooldown, turn) / SDT) + 1;
        if (k < 6) k = 6;
        if (d < vd) {
          vd2 = vd; this.vulF2 = this.vulF; this.vulK2 = this.vulK;
          vd = d; this.vulF = f.id; this.vulK = k;
        } else { vd2 = d; this.vulF2 = f.id; this.vulK2 = k; }
      }
      // ...and the one about to come round a corner at me, firing from where it first sees me.
      if (this.ambRun >= 0 && this.vulF2 < 0 && this.tAmbV > 0) {
        let k = Math.ceil(this.ambRun / SPD / SDT) + 2;
        if (k < 6) k = 6;
        if (this.vulF < 0) { this.vulF = -2; this.vulK = k; } else { this.vulF2 = -2; this.vulK2 = k; }
      }
    }

    // ---- where could I shoot from here?
    const laser = special && pw === 'laser';
    const rail = special && pw === 'rail';
    const maxB = laser ? 6 : 2, maxLen = laser ? 1400 : 760;
    let aim1 = NaN, aim2 = NaN, val1 = 0, val2 = 0, sure1 = false, sure2 = false;
    const armed = !pinned && !myFrag && !(special && (pw === 'mine' || pw === 'homing')) &&
      (special || infinite || me.ammo > 0);
    if (armed && rail) {
      this.setLead(0.47);
      let bs = 0;
      for (let j = 0; j < this.nT; j++) {
        if (!this.tFoe[j] || !this.tAlive[j]) continue;
        const a = Math.atan2(this.qY[j] - this.my, this.qX[j] - this.mx);
        const sc = Math.exp(-Math.abs(adiff(a, this.ma)) / TRN / 0.7);
        if (sc > bs) { bs = sc; aim1 = a; val1 = 0.8; }
      }
    } else if (armed) {
      this.setLead(laser ? 0.37 : -1);
      this.scan(maxB, maxLen, 120);
      let s1 = 0, s2 = 0, i1 = -1, i2 = -1;
      for (let i = 0; i < this.nSol; i++) {
        const mid = (this.solA1[i] + this.solA2[i]) / 2;
        const wd = (this.solA2[i] - this.solA1[i]) / 2 + 0.013;
        const p = (laser ? 0.8 : this.pHit(this.solFoe[i], this.solL[i], this.solNb[i])) * Math.min(1, wd / 0.02);
        const sc = p * Math.exp(-Math.abs(adiff(mid, this.ma)) / TRN / 0.7);
        if (sc > s1) { s2 = s1; i2 = i1; s1 = sc; i1 = i; }
        else if (sc > s2) { s2 = sc; i2 = i; }
      }
      const step = TAU / 120;
      for (let q = 0; q < 2; q++) {
        const i = q === 0 ? i1 : i2;
        if (i < 0) continue;
        const f = this.solFoe[i];
        let lo = this.solA1[i], hi = this.solA2[i], out = lo - step;
        for (let it = 0; it < 3; it++) {
          const mid = (lo + out) / 2;
          if (this.hitsFoe(mid, f, maxB, maxLen)) lo = mid; else out = mid;
        }
        out = hi + step;
        for (let it = 0; it < 3; it++) {
          const mid = (hi + out) / 2;
          if (this.hitsFoe(mid, f, maxB, maxLen)) hi = mid; else out = mid;
        }
        const p = (laser ? 0.8 : this.pHit(f, this.solL[i], this.solNb[i])) * Math.min(1, ((hi - lo) / 2 + 0.004) / 0.016);
        if (q === 0) { aim1 = (lo + hi) / 2; val1 = p; } else { aim2 = (lo + hi) / 2; val2 = p; }
      }
      if (!laser) {
        // Is either of them a shot the target cannot get away from? Those are worth turning for.
        if (val1 > 0) { const v = this.shotValue(aim1, maxB, maxLen, false); sure1 = this.shotSure; if (sure1) val1 = v; }
        if (val2 > 0) { const v = this.shotValue(aim2, maxB, maxLen, false); sure2 = this.shotSure; if (sure2) val2 = v; }
      }
    }

    // ---- try the ways of driving
    let best = Infinity, bS = 0, bT = 0, bType = 0, bAng = 0, bGear = 0, bHit = -1;
    let stopHit = -1;
    let nC = 0, bI = -1;
    const cT = this.cT, cG = this.cG, cV = this.cV, cH = this.cH, cA = this.cA, cC = this.cC, cS0 = this.cS0, cT0 = this.cT0;
    const consider = (type: number, ang: number, gear: number): void => {
      let c = this.roll(type, ang, gear);
      if (type === this.lastType && gear === this.lastGear && Math.abs(adiff(ang, this.lastAng)) < 0.3) c -= 8;
      if (Math.sign(this.rS0) === this.lastS && Math.sign(this.rT0) === this.lastT) c -= 6;
      if (type === 0) stopHit = this.rHit;
      if (nC < 256) {
        cT[nC] = type; cG[nC] = gear; cA[nC] = ang; cC[nC] = c; cS0[nC] = this.rS0; cT0[nC] = this.rT0;
        cH[nC] = this.rHit; cV[nC] = 0;
        if (c < best) bI = nC;
        nC++;
      } else if (c < best) bI = -1;
      if (this.dbg) this.dbg.push(`cand type=${type} ang=${ang.toFixed(2)} gear=${gear} cost=${c.toFixed(0)} hit=${this.rHit} by=${this.rHit >= 0 ? this.rHitB : -1} v=${this.rV} s0=${this.rS0.toFixed(2)} t0=${this.rT0.toFixed(2)}`);
      if (c < best) {
        best = c; bS = this.rS0; bT = this.rT0; bType = type; bAng = ang; bGear = gear; bHit = this.rHit;
        pSw = -1;
      }
    };
    // The same, but switching after `sw` steps to driving towards a2 in gear g2.
    let pSw = -1, pA2 = 0, pG2 = 0;
    const consider2 = (type: number, ang: number, gear: number, sw: number, a2: number, g2: number, bonus: number): void => {
      this.sw = sw; this.ang2 = a2; this.gear2 = g2;
      const c = this.roll(type, ang, gear) - bonus;
      this.sw = -1;
      if (this.dbg) this.dbg.push(`cand2 type=${type} ang=${ang.toFixed(2)} gear=${gear} sw=${sw} a2=${a2.toFixed(2)} g2=${g2} cost=${c.toFixed(0)} hit=${this.rHit} by=${this.rHit >= 0 ? this.rHitB : -1} v=${this.rV} s0=${this.rS0.toFixed(2)} t0=${this.rT0.toFixed(2)}`);
      if (c < best) {
        best = c; bS = this.rS0; bT = this.rT0; bType = type; bAng = ang; bGear = gear; bHit = this.rHit;
        pSw = sw; pA2 = a2; pG2 = g2;
        bI = -1;
      }
    };
    consider(0, 0, 0);
    if (!pinned) {
      if (this.nWp > 0) { consider(3, 0, 1); consider(3, 0, -1); }
      const slow = me.cooldown > 0.3 ? 0.5 : 1;
      if (val1 > 0) {
        this.aimB = sure1 ? 700 : (rail || laser ? 260 : 170) * Math.min(1, val1 * 1.5 + 0.15) * slow;
        consider(2, aim1, 0); consider(2, aim1, 1); consider(2, aim1, -1);
      }
      if (val2 > 0) {
        this.aimB = sure2 ? 700 : (laser ? 260 : 170) * Math.min(1, val2 * 1.5 + 0.15) * slow;
        consider(2, aim2, 0); consider(2, aim2, 1); consider(2, aim2, -1);
      }
      if (this.ambW > 20) {
        this.aimB = this.ambW * 0.5;
        consider(2, this.ambA, 0); consider(2, this.ambA, -1);
      }
      let real = false;
      for (let b = 0; b < this.nB; b++) if (this.bKind[b] !== 1) { real = true; break; }
      const nDir = real || this.nBeam > 0 ? 16 : 10;
      if (real) { consider(4, 1, 1); consider(4, -1, 1); consider(4, 1, -1); consider(4, -1, -1); }
      for (let k = 0; k < nDir; k++) {
        const a = this.ma + (k * TAU) / nDir;
        consider(1, a, 1);
        consider(1, a, -1);
        if ((k & 1) === 1 && this.clock() - T0 > 5.0) break;
      }
      // An escape worked out earlier: keep following it.
      if (this.planLife > 0) {
        this.planLife--;
        if (this.planSw > 0) consider2(this.planT1, this.planA1, this.planG1, this.planSw, this.planA2, this.planG2, 8);
        else consider(1, this.planA2, this.planG2);
      }
      // Every single way of driving ends in a hit: look for a two-step way out, such as letting a shell
      // go by first, or backing off a little and then turning aside.
      if (bHit >= 0) {
        if (this.dbgOn) this.dbgEsc++;
        const b1T = bType, b1A = bAng, b1G = bGear, b1Hit = bHit;
        search:
        for (let q = 0; q < 5; q++) {
          const s = q === 0 ? 3 : q === 1 ? 6 : q === 2 ? 10 : q === 3 ? 15 : 21;
          for (let p = 0; p < 2; p++) {
            if (p === 0 ? stopHit >= 0 && stopHit <= s : b1T === 0 || b1Hit <= s) continue;
            for (let k = 0; k < 12; k++) {
              const a = this.ma + (k * TAU) / 12;
              if (p === 0) { consider2(0, 0, 0, s, a, 1, 0); consider2(0, 0, 0, s, a, -1, 0); }
              else { consider2(b1T, b1A, b1G, s, a, 1, 0); consider2(b1T, b1A, b1G, s, a, -1, 0); }
              if (bHit < 0 || this.clock() - T0 > 5.2) break search;
            }
          }
        }
        if (this.dbgOn && bHit < 0) this.dbgEscOk++;
      }
      // The way I like best is no good if the foe's next shell, led at it, leaves me no way out:
      // then take the next best that does (this is what keeps me from backing straight down a gun line).
      if (bI >= 0 && bHit < 0 && this.vulF !== -1 && this.clock() - T0 < 3.8) {
        let tested = 0;
        for (;;) {
          this.roll(cT[bI], cA[bI], cG[bI]);
          if (this.rHit >= 0) break;
          let ex = this.exposed(cT[bI], cA[bI], cG[bI], T0, this.vulF, this.vulK);
          if (!ex && this.vulF2 !== -1 && this.clock() - T0 < 4.2) {
            this.roll(cT[bI], cA[bI], cG[bI]);
            ex = this.rHit < 0 && this.exposed(cT[bI], cA[bI], cG[bI], T0, this.vulF2, this.vulK2);
          }
          if (!ex) break;
          cC[bI] += this.tVul; cV[bI] = 1; tested++;
          let k = 0;
          for (let q = 1; q < nC; q++) if (cC[q] < cC[k]) k = q;
          bI = k;
          if (cV[k] || tested >= 4 || this.clock() - T0 > 4.2) break;
        }
        if (this.dbgOn) { this.dbgVul++; if (tested > 0) this.dbgVulHit++; }
        best = cC[bI]; bS = cS0[bI]; bT = cT0[bI]; bType = cT[bI]; bAng = cA[bI]; bGear = cG[bI]; bHit = cH[bI];
        if (this.dbg) this.dbg.push(`vul tested=${tested} -> type=${bType} ang=${bAng.toFixed(2)} gear=${bGear} cost=${best.toFixed(0)} hit=${bHit}`);
      }
    }
    if (pSw >= 0) {
      this.planT1 = bType; this.planA1 = bAng; this.planG1 = bGear; this.planA2 = pA2; this.planG2 = pG2;
      this.planSw = pSw - 1;
      this.planLife = pSw + 40;
    } else if (this.planSw > 0) this.planSw--;
    this.lastType = bType; this.lastAng = bAng; this.lastGear = bGear;
    this.lastS = Math.sign(bS); this.lastT = Math.sign(bT);

    // ---- stuck against something the model did not see
    if (!pinned && bHit < 0) {
      if (this.escape > 0) { this.escape--; bS = this.escS; bT = this.escT; }
      else if (me.stuck > 0.3) {
        this.escape = 10;
        this.escS = w.random() < 0.5 ? -1 : 1;
        this.escT = bT > 0 ? -1 : 1;
      }
    } else this.escape = 0;

    // ---- trigger
    let fire = false, s1 = bS;
    const calm = bHit < 0 || bHit * SDT > 0.6;
    if (!pinned && cdOK) {
      let h = me.angle + bS * TRN * DT;
      if (bType === 2) {
        const d = adiff(bAng, me.angle);
        if (Math.abs(d) <= TRN * DT) { s1 = d / (TRN * DT); h = bAng; }
      }
      if (myFrag) {
        const dMe = Math.hypot(myFrag.x - me.x, myFrag.y - me.y);
        const safeMe = dMe > 185 || this.mAegis > 0.95 || !this.los(myFrag.x, myFrag.y, me.x, me.y, 0);
        let foeNear = false;
        for (const f of w.enemies) {
          if (Math.hypot(f.x - myFrag.x, f.y - myFrag.y) < 52 && this.los(myFrag.x, myFrag.y, f.x, f.y, 0)) foeNear = true;
        }
        if (myFrag.primed && safeMe && (foeNear || myFrag.bounces >= 1)) fire = true;
      } else if (special && pw === 'mine') {
        const px = me.x - Math.cos(me.angle) * 22, py = me.y - Math.sin(me.angle) * 22;
        let near = Infinity;
        for (const m of w.mines) near = Math.min(near, Math.hypot(m.x - px, m.y - py));
        if (near > 85 && bT > 0.6 && bHit < 0) fire = true;
      } else if (special && pw === 'homing') {
        const c = Math.cos(h), s = Math.sin(h);
        let any = false;
        for (const f of w.enemies) if (!f.camo) any = true;
        if (any && this.ray(me.x, me.y, c, s, 150, 2.7) === Infinity) fire = true;
      } else if (rail) {
        this.setLead(0.47);
        if (calm && (stopHit < 0 || stopHit * SDT > 0.55) && this.railValue(h) > 0) fire = true;
      } else if (laser) {
        this.setLead(0.37);
        if (calm && (stopHit < 0 || stopHit * SDT > 0.5)) {
          const c = Math.cos(h), s = Math.sin(h);
          if (this.ray(me.x, me.y, c, s, MUZ, 2.7) === Infinity) {
            const sx = me.x + c * MUZ, sy = me.y + s * MUZ;
            this.trace(sx, sy, h, 6, 1400);
            const f = this.trHit;
            if (f >= 0 && this.tFoe[f] && (w.tanks[f].aegis ?? 0) < 0.3) {
              let n = 0;
              this.trace(sx, sy, h - 0.011, 6, 1400); if (this.trHit === f) n++;
              this.trace(sx, sy, h + 0.011, 6, 1400); if (this.trHit === f) n++;
              if (n >= 1) fire = true;
            }
          }
        }
      } else if (special || infinite || me.ammo > 0) {
        this.setLead(-1);
        const scatter = pw === 'scatter';
        if (!(scatter && !infinite && me.ammo < 3)) {
          const v = this.shotValue(h, 2, 760, scatter);
          let thr = infinite ? 0.04 : me.ammo >= 10 ? 0.05 : me.ammo >= 8 ? 0.08 : me.ammo >= 6 ? 0.12
            : me.ammo >= 4 ? 0.2 : me.ammo >= 2 ? 0.3 : 0.45;
          if (special && pw === 'frag') thr = 0.1;
          const doomed = bHit >= 0 && bHit < 22;
          if (doomed) {
            // About to be hit whatever I do: any shot that can connect is worth taking first.
            fire = v >= 0.03;
          } else if (v >= thr) {
            // Still swinging on to the target: wait for the middle of it rather than clip its edge.
            const swinging = bType === 2 && !this.shotCentred && v < 0.5 && Math.abs(adiff(bAng, h)) > 0.015;
            // A miss keeps bouncing for seven seconds: do not fill my own corner with shells.
            const c = Math.cos(h), s = Math.sin(h);
            const risk = swinging ? 3 : this.selfDanger(me.x + c * MUZ, me.y + s * MUZ, h);
            if (risk === 3) fire = false;
            else if (risk === 2) fire = v >= 0.6;
            else if (risk === 1) fire = v >= thr + 0.12;
            else fire = true;
          }
        }
      }
    }

    // ---- carried pickup
    let use = false;
    if (me.kit) {
      const soon = bHit >= 0 && bHit * SDT < 0.3;
      if (me.kit.type === 'camo') {
        let seen = false;
        for (const f of w.enemies) {
          if (Math.hypot(f.x - me.x, f.y - me.y) < 330 && this.los(f.x, f.y, me.x, me.y, 2.7)) seen = true;
        }
        use = soon || seen;
      } else use = soon;
    }

    const segs: DecisionSegment[] = [];
    const u = use ? { use: 'once' as const } : {};
    if (pinned) segs.push({ ticks: 2, ...u });
    else if (fire) {
      if (this.shotFoe >= 0 && !special && !myFrag) this.shotsAt[this.shotFoe]++;
      if (this.dbgOn) { this.dbgFire++; if (this.shotSure) this.dbgSure++; }
      segs.push({ ticks: 1, steer: s1, throttle: bT, fire: 'once', ...u });
      segs.push({ ticks: STEP - 1, steer: s1 === bS ? bS : 0, throttle: bT });
    } else if (s1 !== bS) {
      segs.push({ ticks: 1, steer: s1, throttle: bT, ...u });
      segs.push({ ticks: STEP - 1, steer: 0, throttle: bT });
    } else segs.push({ ticks: STEP, steer: bS, throttle: bT, ...u });
    if (this.dbgOn) {
      this.predTick = -1;
      if (!pinned && s1 === bS) {
        this.sX = me.x; this.sY = me.y; this.sA = me.angle; this.sC = this.mc; this.sS = this.ms;
        this.sFree = this.free0;
        if (bS !== 0 || bT !== 0) this.adv(bS, bT, true);
        this.predX = this.sX; this.predY = this.sY; this.predA = this.sA;
        this.predTick = ctx.tick + STEP;
      }
    }
    return { segments: segs };
  }
}
