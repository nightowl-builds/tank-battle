// 参赛程序（Claude Opus 5.6，从零重写）。
//
// 做法：每 4 帧重新想一次。
//   1. 把天上每一颗子弹的路线（含反弹）按引擎的几何精确算出来；
//   2. 给自己试一百多种开法，逐步检查会不会被打中、会不会站进敌人的枪口；
//   3. 给每个敌人也推演几十种躲法，一枪能堵死其中多少种，就是这一枪值多少；
//   4. 把“活命、少冒险、往目标走、开枪收益”加起来，挑最好的一种，只执行开头 4 帧。
import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE, DEFENCES, SHELL_LIFETIME, SHELL_SPEED, WEAPONS } from '../rules.ts';
import { magnetSteer } from '../magnet.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';

/** 可调的数。 */
const P = {
  budget: 4.2,
  death: 3.2,
  deathDecay: 0.985,
  near: 0.18,
  risk: 1.1,
  goal: 0.1,
  engage: 190,
  lowAmmo: 330,
  pickup: 0.16,
  hitPow: 2,
  hitTop: 0.9,
  ammoCost: 1,
  keep: 0.012,
  deadEnd: 0.05,
  aimDecay: 0.985,
  plans: 110,
};

// ───────────────────────── 常数 ─────────────────────────
const TICKS = 4; // 一步 4 帧
const SDT = TICKS / 120;
const K = 72; // 推演 72 步 = 2.4 秒
const W = K + 1;
const TURN = CONTEST_PROFILE.turn / 120;
const MOVE = CONTEST_PROFILE.speed / 120;
const MUZZLE = 27.75; // 炮口（子弹中心）离车中心
const BR = 5.7 - 1e-9; // 墙半厚 3 + 子弹半径 2.7
const CELL = 64;
const C4 = Math.cos(4 * TURN),
  S4 = Math.sin(4 * TURN);
const CM = Math.cos(2.5 * TURN),
  SM = Math.sin(2.5 * TURN);
const ARC = Math.sin(2 * TURN) / Math.sin(TURN / 2);
const MAXB = 200;
const MAXP = 200;
const M = 44; // 每个敌人的推演条数
const MAXE = 5;

const wrap = (a: number): number => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

// ───────────────────────── 迷宫 ─────────────────────────
class Maze {
  readonly cols: number;
  readonly rows: number;
  readonly n: number;
  /** 每格四面墙：1 北 2 东 4 南 8 西。 */
  readonly cell: Uint8Array;
  /** 每个格点伸出去的墙：1 北 2 东 4 南 8 西。 */
  readonly node: Uint8Array;
  readonly dist: Uint8Array;
  readonly next: Int16Array;
  readonly exits: Uint8Array;
  /** 往死胡同里走多深（0 = 不在死胡同里）。 */
  readonly trap: Uint8Array;

  constructor(map: BotContext['map']) {
    const { cols, rows } = map;
    const n = cols * rows;
    this.cols = cols;
    this.rows = rows;
    this.n = n;
    this.cell = new Uint8Array(n);
    this.node = new Uint8Array((cols + 1) * (rows + 1));
    this.exits = new Uint8Array(n);
    this.trap = new Uint8Array(n);
    const NC1 = cols + 1;
    for (let id = 0; id < n; id++) {
      const w = map.cells[id].walls;
      const x = id % cols,
        y = (id / cols) | 0;
      let bits = 0;
      const a = y * NC1 + x,
        b = a + 1,
        c = a + NC1,
        d = c + 1;
      if (w[0]) (bits |= 1), (this.node[a] |= 2), (this.node[b] |= 8);
      if (w[1]) (bits |= 2), (this.node[b] |= 4), (this.node[d] |= 1);
      if (w[2]) (bits |= 4), (this.node[c] |= 2), (this.node[d] |= 8);
      if (w[3]) (bits |= 8), (this.node[a] |= 4), (this.node[c] |= 1);
      this.cell[id] = bits;
      this.exits[id] = 4 - ((bits & 1) + ((bits >> 1) & 1) + ((bits >> 2) & 1) + (bits >> 3));
    }
    this.dist = new Uint8Array(n * n).fill(255);
    this.next = new Int16Array(n * n).fill(-1);
    const queue = new Int16Array(n);
    for (let goal = 0; goal < n; goal++) {
      const base = goal * n;
      let head = 0,
        tail = 0;
      queue[tail++] = goal;
      this.dist[base + goal] = 0;
      this.next[base + goal] = goal;
      while (head < tail) {
        const at = queue[head++];
        const w = this.cell[at];
        const d = this.dist[base + at] + 1;
        for (let k = 0; k < 4; k++) {
          if (w & (1 << k)) continue;
          const to = k === 0 ? at - cols : k === 1 ? at + 1 : k === 2 ? at + cols : at - 1;
          if (to < 0 || to >= n || this.dist[base + to] !== 255) continue;
          this.dist[base + to] = d;
          this.next[base + to] = at;
          queue[tail++] = to;
        }
      }
    }
    // 死胡同深度：反复剥掉只剩一个出口的格子。
    const left = Uint8Array.from(this.exits);
    let layer = 1;
    let peel: number[] = [];
    for (let id = 0; id < n; id++) if (left[id] === 1) peel.push(id);
    const order: number[] = [];
    while (peel.length && layer < 20) {
      const following: number[] = [];
      for (const id of peel) {
        if (this.trap[id]) continue;
        this.trap[id] = 1;
        order.push(id);
        for (let k = 0; k < 4; k++) {
          if (this.cell[id] & (1 << k)) continue;
          const to = k === 0 ? id - cols : k === 1 ? id + 1 : k === 2 ? id + cols : id - 1;
          if (this.trap[to]) continue;
          if (--left[to] === 1) following.push(to);
        }
      }
      peel = following;
      layer++;
    }
    // 从出口往里数：越深越危险。
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i];
      let depth = 1;
      for (let k = 0; k < 4; k++) {
        if (this.cell[id] & (1 << k)) continue;
        const to = k === 0 ? id - cols : k === 1 ? id + 1 : k === 2 ? id + cols : id - 1;
        if (order.indexOf(to) > i || !this.trap[to]) depth = this.trap[to] ? this.trap[to] + 1 : 1;
      }
      this.trap[id] = depth;
    }
  }
}

// 当前这盘的迷宫（每次决策开头绑定）。
let CELLS: Uint8Array = new Uint8Array(1);
let NODE: Uint8Array = new Uint8Array(1);
let DIST: Uint8Array = new Uint8Array(1);
let NEXT: Int16Array = new Int16Array(1);
let COLS = 20,
  ROWS = 10,
  NC = 21,
  NN = 200;

function cellOf(x: number, y: number): number {
  const cx = clamp((x / CELL) | 0, 0, COLS - 1),
    cy = clamp((y / CELL) | 0, 0, ROWS - 1);
  return cy * COLS + cx;
}
/** 从 (x,y) 开到 goal 格的路程（像素）。 */
function pathLength(x: number, y: number, goal: number, gx: number, gy: number): number {
  const at = cellOf(x, y);
  if (at === goal) return Math.hypot(gx - x, gy - y);
  const nx = NEXT[goal * NN + at];
  if (nx < 0) return 9999;
  if (nx === goal) return Math.hypot(gx - x, gy - y);
  const px = ((nx % COLS) + 0.5) * CELL,
    py = (((nx / COLS) | 0) + 0.5) * CELL;
  return DIST[goal * NN + nx] * CELL + Math.hypot(px - x, py - y);
}

// ───────────────────────── 车和墙 ─────────────────────────
const RT = 5 - 0.02,
  RB = 4.3 - 0.02;
let gu = 0,
  gv = 0,
  oH = 0,
  oV = 0,
  xH = 0,
  xV = 0;
function badPoint(px: number, py: number, r: number): boolean {
  if (px >= 0) {
    if (py >= 0) return (oH !== 0 && py < r) || (oV !== 0 && px < r);
    return oH !== 0 || (xV !== 0 && px < r);
  }
  if (py >= 0) return oV !== 0 || (xH !== 0 && py < r);
  const at = gv + (py - gv) * (gu / (gu - px));
  if (at < 0) return oH !== 0 || xV !== 0 || (xH !== 0 && py > -r);
  return oV !== 0 || xH !== 0 || (xV !== 0 && px > -r);
}
/** 车停在 (x,y)、朝 (c,s) 会不会碰墙。只看所在四分之一格的那个格点。 */
function blocked(x: number, y: number, c: number, s: number): boolean {
  let i = (x / CELL) | 0,
    j = (y / CELL) | 0;
  let u = x - i * CELL,
    v = y - j * CELL;
  let right = false,
    down = false;
  if (u > 32) {
    u = CELL - u;
    c = -c;
    i++;
    right = true;
  }
  if (v > 32) {
    v = CELL - v;
    s = -s;
    j++;
    down = true;
  }
  if (u > 28.1 && v > 28.1) return false;
  const e = NODE[j * NC + i];
  if (e === 0) return false;
  const ac = c < 0 ? -c : c,
    as = s < 0 ? -s : s;
  const yBad = v - 12 * ac + (s < 0 ? 13 * s : -14 * s) < RT || v + 23.7 * s - 1.7 * ac < RB;
  const xBad = u - 12 * as + (c < 0 ? 13 * c : -14 * c) < RT || u + 23.7 * c - 1.7 * as < RB;
  if (!yBad && !xBad) return false;
  oH = right ? e & 8 : e & 2;
  oV = down ? e & 1 : e & 4;
  if (!yBad) return oV !== 0;
  if (!xBad) return oH !== 0;
  xH = right ? e & 2 : e & 8;
  xV = down ? e & 4 : e & 1;
  gu = u;
  gv = v;
  const fx = u + 13 * c,
    fy = v + 13 * s,
    bx = u - 14 * c,
    by = v - 14 * s,
    tx = u + 23.7 * c,
    ty = v + 23.7 * s,
    wx = -12 * s,
    wy = 12 * c;
  if (badPoint(fx + wx, fy + wy, RT) || badPoint(fx - wx, fy - wy, RT)) return true;
  if (badPoint(bx + wx, by + wy, RT) || badPoint(bx - wx, by - wy, RT)) return true;
  if (badPoint(tx - 1.7 * s, ty + 1.7 * c, RB) || badPoint(tx + 1.7 * s, ty - 1.7 * c, RB)) return true;
  // 墙头（圆角）顶到车身。
  const lx = -(u * c + v * s);
  let ly = u * s - v * c;
  if (ly < 0) ly = -ly;
  let dx = lx < -14 ? -14 - lx : lx > 13 ? lx - 13 : 0,
    dy = ly < 9 ? 9 - ly : ly > 12 ? ly - 12 : 0;
  if (dx * dx + dy * dy < 24.8) return true;
  dx = lx < -10 ? -10 - lx : lx > 10 ? lx - 10 : 0;
  dy = ly > 6 ? ly - 6 : 0;
  if (dx * dx + dy * dy < 35.8) return true;
  dx = lx < 1.3 ? 1.3 - lx : lx > 23.7 ? lx - 23.7 : 0;
  dy = ly > 1.7 ? ly - 1.7 : 0;
  return dx * dx + dy * dy < 18.3;
}

// 正在推演的那辆车。
let px = 0,
  py = 0,
  pc = 1,
  ps = 0;

/** 转身时蹭到墙：像引擎那样把车往外推一点。推不开就转不动。 */
function pushOut(c: number, s: number, limit: number): boolean {
  let x = px,
    y = py;
  for (let pass = 0; pass < 5; pass++) {
    if (!blocked(x, y, c, s)) {
      if (Math.abs(x - px) + Math.abs(y - py) > limit) return false;
      px = x;
      py = y;
      pc = c;
      ps = s;
      return true;
    }
    let i = (x / CELL) | 0,
      j = (y / CELL) | 0;
    let u = x - i * CELL,
      v = y - j * CELL,
      sx = 1,
      sy = 1,
      cc = c,
      ss = s;
    if (u > 32) (u = CELL - u), (cc = -c), i++, (sx = -1);
    if (v > 32) (v = CELL - v), (ss = -s), j++, (sy = -1);
    const e = NODE[j * NC + i];
    const ownH = sx < 0 ? e & 8 : e & 2,
      ownV = sy < 0 ? e & 1 : e & 4;
    const ac = Math.abs(cc),
      as = Math.abs(ss);
    const deepY = Math.max(5 - (v - 12 * ac + (ss < 0 ? 13 * ss : -14 * ss)), 4.3 - (v + 23.7 * ss - 1.7 * ac));
    const deepX = Math.max(5 - (u - 12 * as + (cc < 0 ? 13 * cc : -14 * cc)), 4.3 - (u + 23.7 * cc - 1.7 * as));
    let moved = false;
    if (ownH && deepY > 0) {
      y += sy * (deepY + 0.01);
      moved = true;
    }
    if (ownV && deepX > 0) {
      x += sx * (deepX + 0.01);
      moved = true;
    }
    if (!moved) {
      // 只碰到墙头：沿墙头指向车心的方向退。
      const d = Math.hypot(u, v) || 1;
      x += (sx * u * 0.8) / d;
      y += (sy * v * 0.8) / d;
    }
  }
  return false;
}
function halfStep(steer: number, thr: number): void {
  if (steer !== 0) {
    const a = steer * TURN * 2,
      ca = Math.cos(a),
      sa = Math.sin(a);
    const nc = pc * ca - ps * sa,
      ns = ps * ca + pc * sa;
    if (!blocked(px, py, nc, ns)) {
      pc = nc;
      ps = ns;
    } else pushOut(nc, ns, 3.6);
  }
  if (thr !== 0) {
    const mx = pc * MOVE * 2 * thr,
      my = ps * MOVE * 2 * thr;
    if (!blocked(px + mx, py + my, pc, ps)) {
      px += mx;
      py += my;
    } else {
      if (!blocked(px + mx, py, pc, ps)) px += mx;
      if (!blocked(px, py + my, pc, ps)) py += my;
    }
  }
}
/** 往前推演 4 帧。没碰墙走快路，碰墙了细算。 */
function advance(steer: number, thr: number): void {
  let nc = pc,
    ns = ps,
    nx = px,
    ny = py;
  if (steer === 0) {
    if (thr === 0) return;
    const d = MOVE * TICKS * thr;
    nx += pc * d;
    ny += ps * d;
  } else if (steer === 1 || steer === -1) {
    const s4 = steer * S4,
      sm = steer * SM;
    nc = pc * C4 - ps * s4;
    ns = ps * C4 + pc * s4;
    if (thr !== 0) {
      const d = MOVE * ARC * thr;
      nx += (pc * CM - ps * sm) * d;
      ny += (ps * CM + pc * sm) * d;
    }
  } else {
    const a = steer * TURN;
    const c4 = Math.cos(4 * a),
      s4 = Math.sin(4 * a);
    nc = pc * c4 - ps * s4;
    ns = ps * c4 + pc * s4;
    if (thr !== 0) {
      const cm = Math.cos(2.5 * a),
        sm = Math.sin(2.5 * a);
      const d = MOVE * TICKS * thr;
      nx += (pc * cm - ps * sm) * d;
      ny += (ps * cm + pc * sm) * d;
    }
  }
  if (!blocked(nx, ny, nc, ns)) {
    px = nx;
    py = ny;
    pc = nc;
    ps = ns;
    return;
  }
  halfStep(steer, thr);
  halfStep(steer, thr);
}

// ───────────────────────── 子弹路线 ─────────────────────────
const VMAX = 64;
const TX = new Float64Array(VMAX),
  TY = new Float64Array(VMAX),
  UX = new Float64Array(VMAX),
  UY = new Float64Array(VMAX),
  TS = new Float64Array(VMAX + 1);
let TN = 0; // 折线段数；第 i 段从 TS[i] 到 TS[i+1]
/** 从 (x,y) 沿 (dx,dy) 飞 len 像素，碰墙反弹，把折线写进 TX…。 */
function trace(x: number, y: number, dx: number, dy: number, len: number, maxBounce: number): void {
  let cx = clamp((x / CELL) | 0, 0, COLS - 1),
    cy = clamp((y / CELL) | 0, 0, ROWS - 1);
  let s = 0;
  TN = 0;
  TX[0] = x;
  TY[0] = y;
  UX[0] = dx;
  UY[0] = dy;
  TS[0] = 0;
  for (let guard = 0; guard < 400; guard++) {
    const lx = x - cx * CELL,
      ly = y - cy * CELL;
    const w = CELLS[cy * COLS + cx];
    const ex = dx > 1e-12 ? (CELL - lx) / dx : dx < -1e-12 ? -lx / dx : 1e9;
    const ey = dy > 1e-12 ? (CELL - ly) / dy : dy < -1e-12 ? -ly / dy : 1e9;
    const exit = ex < ey ? ex : ey;
    let best = 1e9,
      nx = 0,
      ny = 0;
    if (dx > 0) {
      if (w & 2) {
        const t = (CELL - BR - lx) / dx;
        if (t >= -1e-7 && t <= ey) (best = t), (nx = -1), (ny = 0);
      }
    } else if (dx < 0 && w & 8) {
      const t = (BR - lx) / dx;
      if (t >= -1e-7 && t <= ey) (best = t), (nx = 1), (ny = 0);
    }
    if (dy > 0) {
      if (w & 4) {
        const t = (CELL - BR - ly) / dy;
        if (t >= -1e-7 && t <= ex && t < best) (best = t), (nx = 0), (ny = -1);
      }
    } else if (dy < 0 && w & 1) {
      const t = (BR - ly) / dy;
      if (t >= -1e-7 && t <= ex && t < best) (best = t), (nx = 0), (ny = 1);
    }
    // 四个格点上的圆角墙头。
    const base = cy * NC + cx;
    for (let k = 0; k < 4; k++) {
      const gx = k & 1,
        gy = k >> 1;
      if (NODE[base + gx + gy * NC] === 0) continue;
      const ox = lx - gx * CELL,
        oy = ly - gy * CELL;
      const b = ox * dx + oy * dy;
      if (b >= 0) continue;
      const cc = ox * ox + oy * oy - BR * BR;
      const disc = b * b - cc;
      if (disc <= 0) continue;
      const t = -b - Math.sqrt(disc);
      if (t >= -1e-7 && t < best && t <= exit + 1e-9) {
        best = t;
        nx = (ox + dx * t) / BR;
        ny = (oy + dy * t) / BR;
      }
    }
    if (best <= exit + 1e-9 && best < 1e8) {
      if (best < 0) best = 0;
      if (s + best >= len || TN + 1 >= VMAX - 1 || TN >= maxBounce) {
        s = Math.min(len, s + best);
        break;
      }
      s += best;
      x += dx * best + nx * 0.02;
      y += dy * best + ny * 0.02;
      const m = 2 * (dx * nx + dy * ny);
      dx -= m * nx;
      dy -= m * ny;
      TN++;
      TX[TN] = x;
      TY[TN] = y;
      UX[TN] = dx;
      UY[TN] = dy;
      TS[TN] = s;
      // 反弹点可能刚好在格线另一侧（墙头），重新定格。
      cx = clamp((x / CELL) | 0, 0, COLS - 1);
      cy = clamp((y / CELL) | 0, 0, ROWS - 1);
      continue;
    }
    if (s + exit >= len) {
      s = len;
      break;
    }
    s += exit;
    x += dx * exit;
    y += dy * exit;
    if (ex < ey) {
      cx += dx > 0 ? 1 : -1;
      x = dx > 0 ? cx * CELL : (cx + 1) * CELL;
      if (dx < 0) x -= 1e-9;
    } else {
      cy += dy > 0 ? 1 : -1;
      y = dy > 0 ? cy * CELL : (cy + 1) * CELL;
      if (dy < 0) y -= 1e-9;
    }
    if (cx < 0 || cy < 0 || cx >= COLS || cy >= ROWS) break;
  }
  TN++;
  TS[TN] = s;
}

// ───────────────────────── 推演用的大数组 ─────────────────────────
/** 天上的子弹：每步的位置，对别人从哪一步起有杀伤，对主人从哪一步起有杀伤，到哪一步为止。 */
const BX = new Float32Array(MAXB * W),
  BY = new Float32Array(MAXB * W);
const B_FROM = new Int16Array(MAXB),
  B_OWN = new Int16Array(MAXB),
  B_TO = new Int16Array(MAXB),
  B_OWNER = new Int16Array(MAXB),
  B_KIND = new Uint8Array(MAXB);
let NB = 0;
/** 敌人可能打出来的子弹（虚拟）。 */
const MAXV = 90;
const VX = new Float32Array(MAXV * W),
  VY = new Float32Array(MAXV * W);
const V_FROM = new Int16Array(MAXV),
  V_TO = new Int16Array(MAXV),
  V_E = new Int16Array(MAXV);
const V_W = new Float32Array(MAXV);
let NV = 0;
/** 自己的开法。 */
const PX = new Float32Array(MAXP * W),
  PY = new Float32Array(MAXP * W),
  PC = new Float32Array(MAXP * W),
  PS = new Float32Array(MAXP * W);
const ST = new Float32Array(MAXP * K),
  TH = new Float32Array(MAXP * K);
/** 别的车的推演。 */
const EX = new Float32Array(MAXE * M * W),
  EY = new Float32Array(MAXE * M * W),
  EC = new Float32Array(MAXE * M * W),
  ES = new Float32Array(MAXE * M * W);
const E_N = new Int16Array(MAXE);
const E_DEAD = new Int16Array(MAXE * M); // 已有子弹在第几步打中这条推演
const E_HIT = new Int32Array(MAXE * M); // 这一枪打中的记号
const E_HITK = new Int16Array(MAXE * M);
const E_X0 = new Float32Array(MAXE * W),
  E_X1 = new Float32Array(MAXE * W),
  E_Y0 = new Float32Array(MAXE * W),
  E_Y1 = new Float32Array(MAXE * W);
let stamp = 1;

/** 子弹中心相对车心 (dx,dy)，车朝 (c,s)：离打中还差多少（负数 = 打中）。粗略到 1 像素。 */
function touches(dx: number, dy: number, c: number, s: number, margin: number): boolean {
  const lx = dx * c + dy * s;
  let ly = dy * c - dx * s;
  if (ly < 0) ly = -ly;
  if (ly > 16.7 + margin || lx > 27.7 + margin || lx < -18.7 - margin) return false;
  let ex = lx < -14 ? -14 - lx : lx > 13 ? lx - 13 : 0,
    ey = ly > 12 ? ly - 12 : 0;
  const r = 4.7 + margin;
  if (ex * ex + ey * ey < r * r) return true;
  ex = lx < 1.3 ? 1.3 - lx : lx > 23.7 ? lx - 23.7 : 0;
  ey = ly > 1.7 ? ly - 1.7 : 0;
  const q = 4 + margin;
  return ex * ex + ey * ey < q * q;
}
/** 光束折线（半宽 r）扫不扫得到车。from 是从第几段开始算。 */
function beamTouches(points: ArrayLike<{ x: number; y: number }>, r: number, from: number, x: number, y: number, c: number, s: number): boolean {
  const n = points.length - 1;
  for (let i = from; i < n; i++) {
    const a = points[i],
      b = points[i + 1];
    if (segmentTouches(a.x - x, a.y - y, b.x - x, b.y - y, r, c, s)) return true;
  }
  return false;
}
function segmentTouches(ax: number, ay: number, bx: number, by: number, r: number, c: number, s: number): boolean {
  // 先看离车心多远。
  const dx = bx - ax,
    dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  const t = clamp(-(ax * dx + ay * dy) / l2, 0, 1);
  const qx = ax + dx * t,
    qy = ay + dy * t;
  const far = 26 + r;
  if (qx * qx + qy * qy > far * far) return false;
  const lx = ax * c + ay * s,
    ly = ay * c - ax * s,
    vx = dx * c + dy * s,
    vy = dy * c - dx * s;
  return slab(lx, ly, vx, vy, -16 - r, 15 + r, 14 + r) || slab(lx, ly, vx, vy, 0, 25 + r, 3 + r);
}
function slab(x: number, y: number, dx: number, dy: number, x0: number, x1: number, h: number): boolean {
  let lo = 0,
    hi = 1;
  if (Math.abs(dx) < 1e-9) {
    if (x < x0 || x > x1) return false;
  } else {
    const a = (x0 - x) / dx,
      b = (x1 - x) / dx;
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
  }
  if (Math.abs(dy) < 1e-9) {
    if (y < -h || y > h) return false;
  } else {
    const a = (-h - y) / dy,
      b = (h - y) / dy;
    lo = Math.max(lo, Math.min(a, b));
    hi = Math.min(hi, Math.max(a, b));
  }
  return lo <= hi;
}

/** 按当前折线，把速度 speed、从第 t0 帧起飞的子弹逐步位置写进 (ax, ay) 的第 row 行。返回最后一步。 */
function sampleInto(ax: Float32Array, ay: Float32Array, row: number, speed: number, t0: number, s0: number): number {
  let seg = 0;
  const base = row * W;
  const end = TS[TN];
  const first = Math.max(0, Math.ceil(t0 / TICKS));
  for (let k = first; k <= K; k++) {
    const s = s0 + (speed * (k * TICKS - t0)) / 120;
    if (s > end) return k - 1;
    while (seg < TN - 1 && TS[seg + 1] <= s) seg++;
    const d = s - TS[seg];
    ax[base + k] = TX[seg] + UX[seg] * d;
    ay[base + k] = TY[seg] + UY[seg] * d;
  }
  return K;
}

// 敌人的躲法表：第一段（转、走、几步），第二段（转、走）。
const MOVES: readonly (readonly number[])[] = (() => {
  const list: number[][] = [];
  for (const t of [1, -1])
    for (const s of [-1, 0, 1])
      for (const d of s === 0 ? [72] : [5, 9, 14]) list.push([s, t, d, 0, t]);
  for (const t of [1, -1]) for (const s of [-1, 1]) for (const d of [7, 12]) list.push([s, 0, d, 0, t]);
  for (const t of [1, -1]) for (const s of [-1, 1]) list.push([s, t, 8, -s, t]);
  list.push([0, 0, 72, 0, 0]);
  return list;
})();

interface Foe {
  id: number;
  team: number;
  x: number;
  y: number;
  a: number;
  c: number;
  s: number;
  steer: number;
  throttle: number;
  cooldown: number;
  ammo: number;
  shield: boolean;
  aegis: number;
  magnet: number;
  camo: boolean;
  power: string | null;
  shots: number;
  pinned: number;
  cell: number;
  path: number;
  friend: boolean;
  worth: number;
  doomed: number;
}
interface Shot {
  angle: number;
  ticks: number;
  value: number;
}

export class ContestantBot extends AbstractPlayer {
  private maze: Maze | null = null;
  private foes: Foe[] = [];
  private relevant = new Int16Array(MAXB);
  private relevantCount = 0;
  private keepSteer = new Float32Array(K);
  private keepThrottle = new Float32Array(K);
  private hasKeep = false;
  private targetId = -1;
  private goalCell = -1;
  private goalX = 0;
  private goalY = 0;
  private goalWant = 0;
  private goalWeight = 0;
  private seq = 1;
  private lastTick = 0;

  constructor() {
    super(CONTEST_PROFILE);
  }

  // 自己的随机数，和引擎无关，够散就行。
  private rand(): number {
    this.seq = (Math.imul(this.seq, 1664525) + 1013904223) | 0;
    return (this.seq >>> 8) / 16777216;
  }

  override decide(context: PlayerContext): Decision {
    const begun = performance.now();
    const o = context.observe();
    if (!this.maze) {
      this.maze = new Maze(o.map);
      this.seq = (o.self.id * 7919 + o.map.cells.length * 104729 + Math.floor(o.random() * 1e9)) | 0;
    }
    const z = this.maze;
    CELLS = z.cell;
    NODE = z.node;
    DIST = z.dist;
    NEXT = z.next;
    COLS = z.cols;
    ROWS = z.rows;
    NC = z.cols + 1;
    NN = z.n;
    const elapsedTicks = this.lastTick ? context.tick - this.lastTick : 0;
    this.lastTick = context.tick;
    return this.think(o, begun, elapsedTicks);
  }

  private think(o: BotContext, begun: number, elapsedTicks: number): Decision {
    const me = o.self;
    const myCell = cellOf(me.x, me.y);
    const c0 = Math.cos(me.angle),
      s0 = Math.sin(me.angle);
    if (me.charging) return { segments: [{ ticks: Math.max(1, Math.ceil(me.charging.left * 120 - 1e-6)) }] };

    this.loadBullets(o);
    this.loadFoes(o, myCell);
    this.selectBullets(me.x, me.y, me.id, me.magnet ?? 0);
    this.loadThreats(o);
    this.pickGoal(o, myCell);

    const cool = Math.max(0, Math.ceil(me.cooldown * 120 - 1e-6));
    const armed = me.powerShots > 0 || me.ammo > 0;
    const infinite = o.match.elapsed >= 70;
    const shots = armed && this.foes.some((f) => !f.friend) ? this.scanShots(o, c0, s0, cool, infinite) : [];

    // ── 逐条推演自己的开法 ──
    let best = -1e9,
      bestPlan = 0,
      bestShot: Shot | null = null,
      bestFireNow = 0,
      bestDead = 999,
      count = 0;
    const consider = (plan: number, shot: Shot | null, fireValue: number, bonus: number) => {
      const dead = this.roll(plan, me.x, me.y, c0, s0, o);
      const score = this.judge(plan, dead, o) + bonus + (shot ? shot.value * Math.pow(P.aimDecay, shot.ticks / TICKS) : 0) + fireValue;
      if (score > best) {
        best = score;
        bestPlan = plan;
        bestShot = shot;
        bestFireNow = fireValue;
        bestDead = dead;
      }
      count++;
    };
    // 第一步就能打的枪：按开头的转向和油门分别算好。
    const quick = new Float64Array(9);
    if (armed && cool <= TICKS && !me.charging) this.quickShots(o, c0, s0, quick, infinite);

    let plan = 0;
    const quickOf = (p: number) => {
      const a = ST[p * K],
        b = TH[p * K];
      if ((a !== 0 && a !== 1 && a !== -1) || (b !== 0 && b !== 1 && b !== -1)) return 0;
      return quick[(a + 1) * 3 + b + 1];
    };
    // 停住
    this.fill(plan, 0, 0, K, 0, 0, 0, 0, 0);
    consider(plan, null, quickOf(plan), 0);
    plan++;
    // 接着上次的走
    if (this.hasKeep) {
      const shift = Math.round(elapsedTicks / TICKS);
      for (let k = 0; k < K; k++) {
        const from = Math.min(K - 1, k + shift);
        ST[plan * K + k] = this.keepSteer[from];
        TH[plan * K + k] = this.keepThrottle[from];
      }
      consider(plan, null, quickOf(plan), P.keep);
      plan++;
    }
    // 去目标
    for (const gear of [1, -1]) {
      this.drive(plan, me.x, me.y, c0, s0, this.goalCell, this.goalX, this.goalY, gear);
      consider(plan, null, quickOf(plan), 0);
      plan++;
    }
    // 瞄准开枪
    for (const shot of shots) {
      for (let v = 0; v < 3; v++) {
        this.aim(plan, me.angle, shot, v);
        consider(plan, shot, 0, 0);
        plan++;
      }
    }
    // 去附近的格子
    const near = this.nearCells(myCell);
    for (const id of near) {
      const gx = ((id % COLS) + 0.5) * CELL,
        gy = (((id / COLS) | 0) + 0.5) * CELL;
      for (const gear of [1, -1]) {
        this.drive(plan, me.x, me.y, c0, s0, id, gx, gy, gear);
        consider(plan, null, quickOf(plan), 0);
        plan++;
      }
    }
    // 随机开法；都会死就多试一些
    while (plan < MAXP - 1 && (count < P.plans || bestDead < K)) {
      if ((plan & 3) === 0 && performance.now() - begun > P.budget) break;
      if (this.rand() < 0.35 && best > -1e8) this.mutate(plan, bestPlan);
      else this.randomPlan(plan);
      consider(plan, null, quickOf(plan), 0);
      plan++;
    }

    for (let k = 0; k < K; k++) {
      this.keepSteer[k] = ST[bestPlan * K + k];
      this.keepThrottle[k] = TH[bestPlan * K + k];
    }
    this.hasKeep = true;
    return this.emit(o, bestPlan, bestShot, bestFireNow, bestDead, cool);
  }

  // ───────────── 输出 ─────────────
  private emit(o: BotContext, plan: number, shot: Shot | null, fireNow: number, dead: number, cool: number): Decision {
    const me = o.self;
    const segments: DecisionSegment[] = [];
    let use = false;
    if (me.kit) {
      if (me.kit.type === 'aegis') use = dead <= 4;
      else if (me.kit.type === 'magnet') use = dead <= 14 || this.foes.some((f) => !f.friend && f.path < 170);
      else use = dead <= 20 || this.foes.some((f) => !f.friend && f.path < 260);
    }
    if (shot) {
      const n = shot.ticks;
      const turn = wrap(shot.angle - me.angle);
      const turnTicks = Math.ceil(Math.abs(turn) / TURN - 1e-6);
      if (n <= TICKS) {
        // 这一步里转到位并开火：前面的帧转满，最后一帧补齐零头。
        const rate = n > 0 ? clamp(turn / (n * TURN), -1, 1) : 0;
        if (n > 1) segments.push({ ticks: n - 1, steer: rate });
        segments.push({ ticks: 1, steer: rate, fire: 'once' });
      } else {
        const ticks = Math.min(TICKS, Math.max(1, turnTicks));
        segments.push({ ticks, steer: turnTicks > 0 ? clamp(turn / (Math.max(turnTicks, 1) * TURN), -1, 1) : 0 });
      }
    } else {
      const steer = ST[plan * K],
        throttle = TH[plan * K];
      if (fireNow > 0 && cool <= TICKS) {
        if (TICKS > 1) segments.push({ ticks: TICKS - 1, steer, throttle });
        segments.push({ ticks: 1, steer, throttle, fire: 'once' });
      } else segments.push({ ticks: TICKS, steer, throttle });
    }
    if (use) segments[0] = { ...segments[0], use: 'once' };
    return { segments };
  }

  // ───────────── 读入 ─────────────
  private loadBullets(o: BotContext): void {
    NB = 0;
    const add = (x: number, y: number, vx: number, vy: number, speed: number, seconds: number, owner: number, fresh: boolean, grace: number, kind: number, t0: number) => {
      if (NB >= MAXB) return;
      const horizon = Math.min(seconds, K * SDT);
      trace(x, y, vx / speed, vy / speed, speed * horizon + 0.01, 60);
      const last = sampleInto(BX, BY, NB, speed, t0, 0);
      B_FROM[NB] = Math.ceil(t0 / TICKS);
      let own = fresh ? (TN > 1 ? Math.floor(TS[1] / (speed * SDT)) : 999) : 0;
      if (grace > 0) own = Math.max(own, Math.floor(grace / SDT));
      B_OWN[NB] = own;
      B_TO[NB] = last;
      B_OWNER[NB] = owner;
      B_KIND[NB] = kind;
      NB++;
    };
    for (const b of o.bullets) {
      const speed = Math.hypot(b.vx, b.vy) || 1;
      let { x, y, vx, vy } = b;
      let left = b.life;
      if (b.held !== undefined) {
        // 被磁场吸着：粗略当它从现在的方向飞出去。
        const holder = o.tanks[b.held];
        if (holder) {
          let hx = x,
            hy = y;
          for (let i = 0; i < 4; i++) {
            const v = magnetSteer({ x: hx, y: hy, vx, vy }, holder, b.spin ?? 1, 1 / 30);
            vx = v.vx;
            vy = v.vy;
            hx += vx / 120;
            hy += vy / 120;
          }
        }
        left = SHELL_LIFETIME;
        add(x, y, vx, vy, speed, left, b.held, true, DEFENCES.magnet.grace, 0, 0);
        continue;
      }
      if (b.kind === 'frag') {
        const fuse = b.fuse ?? 0;
        add(x, y, vx, vy, speed, Math.min(left, fuse), b.owner, b.bounces === 0, b.grace ?? 0, 2, 0);
        // 到点炸开的碎片
        if (fuse < K * SDT - 0.2) {
          trace(x, y, vx / speed, vy / speed, speed * fuse, 60);
          const e = TN - 1;
          const d = TS[TN] - TS[e];
          const bx = TX[e] + UX[e] * d,
            by = TY[e] + UY[e] * d;
          for (let i = 0; i < WEAPONS.frag.shards; i++) {
            const a = (i / WEAPONS.frag.shards) * Math.PI * 2;
            this.addLate(bx, by, Math.cos(a), Math.sin(a), WEAPONS.frag.shardSpeed, WEAPONS.frag.shardLife, fuse, b.owner);
          }
        }
        continue;
      }
      add(x, y, vx, vy, speed, left, b.owner, b.bounces === 0, b.grace ?? 0, b.kind === 'homing' ? 1 : 0, 0);
    }
  }
  private addLate(x: number, y: number, ux: number, uy: number, speed: number, life: number, delay: number, owner: number): void {
    if (NB >= MAXB) return;
    trace(x, y, ux, uy, speed * life, 60);
    const t0 = delay * 120;
    B_TO[NB] = sampleInto(BX, BY, NB, speed, t0, 0);
    B_FROM[NB] = Math.ceil(t0 / TICKS);
    B_OWN[NB] = B_FROM[NB];
    B_OWNER[NB] = owner;
    B_KIND[NB] = 3;
    NB++;
  }

  private loadFoes(o: BotContext, myCell: number): void {
    const me = o.self;
    this.foes = [];
    for (const t of o.tanks) {
      if (!t.alive || t.id === me.id || this.foes.length >= MAXE) continue;
      const cell = cellOf(t.x, t.y);
      this.foes.push({
        id: t.id,
        team: t.team,
        x: t.x,
        y: t.y,
        a: t.angle,
        c: Math.cos(t.angle),
        s: Math.sin(t.angle),
        steer: t.steer,
        throttle: t.throttle,
        cooldown: t.cooldown,
        ammo: t.ammo,
        shield: t.shield,
        aegis: t.aegis ?? 0,
        magnet: t.magnet ?? 0,
        camo: t.camo !== undefined,
        power: t.power,
        shots: t.powerShots,
        pinned: t.charging ? t.charging.left : 0,
        cell,
        path: pathLength(me.x, me.y, cell, t.x, t.y),
        friend: t.team === me.team,
        worth: 1,
        doomed: 0,
      });
    }
    const rivals = this.foes.filter((f) => !f.friend).length;
    for (let e = 0; e < this.foes.length; e++) {
      const f = this.foes[e];
      f.worth = f.friend ? -1.6 : 1 + 0.6 / Math.max(1, rivals);
      if (f.shield) f.worth *= 0.35;
      if (f.camo) f.worth *= 0.15;
      this.rollFoe(e, f);
    }
    void myCell;
  }

  private rollFoe(e: number, f: Foe): void {
    let row = 0;
    const begin = () => {
      px = f.x;
      py = f.y;
      pc = f.c;
      ps = f.s;
      const at = (e * M + row) * W;
      EX[at] = px;
      EY[at] = py;
      EC[at] = pc;
      ES[at] = ps;
      return at;
    };
    const pin = Math.ceil(f.pinned / SDT);
    const run = (s1: number, t1: number, d1: number, s2: number, t2: number) => {
      if (row >= M) return;
      const at = begin();
      for (let k = 1; k <= K; k++) {
        if (k > pin) {
          if (k <= d1) advance(s1, t1);
          else advance(s2, t2);
        }
        EX[at + k] = px;
        EY[at + k] = py;
        EC[at + k] = pc;
        ES[at + k] = ps;
      }
      row++;
    };
    // 照现在的操作继续
    run(f.steer, f.throttle, 5, 0, f.throttle);
    run(f.steer, f.throttle, 12, 0, f.throttle);
    run(f.steer, f.throttle, 4, 0, 0);
    for (const m of MOVES) run(m[0], m[1], m[2], m[3], m[4]);
    // 去附近的格子
    const w = CELLS[f.cell];
    for (let k = 0; k < 4 && row < M; k++) {
      if (w & (1 << k)) continue;
      const to = k === 0 ? f.cell - COLS : k === 1 ? f.cell + 1 : k === 2 ? f.cell + COLS : f.cell - 1;
      for (let q = 0; q < 4 && row < M; q++) {
        if (CELLS[to] & (1 << q)) continue;
        const far = q === 0 ? to - COLS : q === 1 ? to + 1 : q === 2 ? to + COLS : to - 1;
        if (far === f.cell) continue;
        const gx = ((far % COLS) + 0.5) * CELL,
          gy = (((far / COLS) | 0) + 0.5) * CELL;
        // 省转身的那个挡位
        const first = ((to % COLS) + 0.5) * CELL - f.x,
          second = (((to / COLS) | 0) + 0.5) * CELL - f.y;
        const gear = first * f.c + second * f.s >= 0 ? 1 : -1;
        const at = begin();
        this.driveRow = -1;
        for (let k2 = 1; k2 <= K; k2++) {
          if (k2 > pin) this.driveStep(far, gx, gy, gear, -1, 0);
          EX[at + k2] = px;
          EY[at + k2] = py;
          EC[at + k2] = pc;
          ES[at + k2] = ps;
        }
        row++;
      }
    }
    E_N[e] = row;
    // 每一步所有推演的外框，用来快速排除
    for (let k = 0; k <= K; k++) {
      let x0 = 1e9,
        x1 = -1e9,
        y0 = 1e9,
        y1 = -1e9;
      for (let r = 0; r < row; r++) {
        const i = (e * M + r) * W + k;
        const x = EX[i],
          y = EY[i];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      E_X0[e * W + k] = x0 - 28;
      E_X1[e * W + k] = x1 + 28;
      E_Y0[e * W + k] = y0 - 28;
      E_Y1[e * W + k] = y1 + 28;
    }
    // 天上已有的子弹会堵死哪些推演
    let doomed = 0;
    for (let r = 0; r < row; r++) E_DEAD[e * M + r] = 999;
    for (let b = 0; b < NB; b++) {
      const from = B_OWNER[b] === f.id ? Math.max(B_OWN[b], B_FROM[b]) : B_FROM[b];
      this.sweepFoe(e, BX, BY, b, Math.max(1, from), B_TO[b], false);
    }
    for (let r = 0; r < row; r++) if (E_DEAD[e * M + r] < 999) doomed++;
    f.doomed = row ? doomed / row : 0;
  }

  /** 一颗子弹（第 row 行）扫过敌人 e 的所有推演。mark=true 时只记这一枪的记号。 */
  private sweepFoe(e: number, ax: Float32Array, ay: Float32Array, line: number, from: number, to: number, mark: boolean): void {
    const n = E_N[e];
    const base = line * W;
    for (let k = from; k <= to; k++) {
      const x = ax[base + k],
        y = ay[base + k];
      const g = e * W + k;
      if (x < E_X0[g] || x > E_X1[g] || y < E_Y0[g] || y > E_Y1[g]) continue;
      for (let r = 0; r < n; r++) {
        const id = e * M + r;
        if (E_DEAD[id] < k) continue;
        if (mark && E_HIT[id] === stamp) continue;
        const i = id * W + k;
        const dx = x - EX[i],
          dy = y - EY[i];
        if (dx > 28 || dx < -28 || dy > 28 || dy < -28) continue;
        if (touches(dx, dy, EC[i], ES[i], 0.3)) {
          if (mark) {
            E_HIT[id] = stamp;
            E_HITK[id] = k;
          } else E_DEAD[id] = k;
        }
      }
    }
  }

  private selectBullets(x: number, y: number, id: number, magnet: number): void {
    let n = 0;
    const immune = Math.floor(magnet / SDT);
    for (let b = 0; b < NB; b++) {
      const from = Math.max(1, B_OWNER[b] === id ? Math.max(B_OWN[b], B_FROM[b]) : B_FROM[b], immune);
      const base = b * W;
      const to = B_TO[b];
      for (let k = from; k <= to; k += 2) {
        const dx = BX[base + k] - x,
          dy = BY[base + k] - y;
        const reach = 108 * k * SDT + 36;
        if (dx * dx + dy * dy < reach * reach) {
          this.relevant[n++] = b;
          break;
        }
      }
    }
    this.relevantCount = n;
  }

  /** 敌人接下来半秒内可能打过来的子弹。 */
  private loadThreats(o: BotContext): void {
    NV = 0;
    const me = o.self;
    for (let e = 0; e < this.foes.length; e++) {
      const f = this.foes[e];
      if (f.friend || f.camo) continue;
      const dx = me.x - f.x,
        dy = me.y - f.y;
      const d = Math.hypot(dx, dy);
      if (d > 330 || (f.ammo <= 0 && f.shots <= 0)) continue;
      const bearing = Math.atan2(dy, dx);
      const spacing = clamp(17 / Math.max(d - 20, 30), 0.07, 0.3);
      const cool = f.cooldown * 120;
      for (let i = -6; i <= 6 && NV < MAXV; i++) {
        const angle = bearing + i * spacing;
        const turn = Math.abs(wrap(angle - f.a)) / TURN;
        const t0 = Math.max(turn, cool, 1);
        if (t0 > 66) continue;
        trace(f.x, f.y, Math.cos(angle), Math.sin(angle), MUZZLE + 150, 2);
        if (TN > 1 && TS[1] < MUZZLE) continue;
        const last = sampleInto(VX, VY, NV, SHELL_SPEED, t0, MUZZLE);
        V_FROM[NV] = Math.max(1, Math.ceil(t0 / TICKS));
        V_TO[NV] = last;
        V_E[NV] = e;
        // 越晚才能打出来，越不用现在就躲
        V_W[NV] = 1 - (0.6 * t0) / 66;
        if (V_TO[NV] >= V_FROM[NV]) NV++;
      }
    }
  }

  private pickGoal(o: BotContext, myCell: number): void {
    const me = o.self;
    const time = o.match.elapsed;
    let target: Foe | null = null,
      best = 1e9;
    for (const f of this.foes) {
      if (f.friend) continue;
      let cost = f.path + (f.id === this.targetId ? -60 : 0);
      if (f.shield) cost += 60;
      if (f.aegis > 0.5 || f.magnet > 0.5) cost += 250;
      if (f.camo) cost += 150;
      if (cost < best) {
        best = cost;
        target = f;
      }
    }
    if (target) {
      this.targetId = target.id;
      this.goalCell = target.cell;
      this.goalX = target.x;
      this.goalY = target.y;
      this.goalWant = me.ammo <= 2 && time < 70 ? P.lowAmmo : P.engage;
      this.goalWeight = P.goal;
    } else {
      this.goalCell = myCell;
      this.goalX = me.x;
      this.goalY = me.y;
      this.goalWant = 0;
      this.goalWeight = 0;
    }
    // 道具
    let bestGain = 0;
    for (const p of o.powerups) {
      const cell = cellOf(p.x, p.y);
      const mine = pathLength(me.x, me.y, cell, p.x, p.y);
      if (mine / 108 > p.life - 0.3) continue;
      let rival = 1e9;
      for (const f of this.foes) rival = Math.min(rival, pathLength(f.x, f.y, cell, p.x, p.y));
      const like =
        p.type === 'shield' ? (me.shield ? 0 : 1) : p.type === 'aegis' ? 0.8 : p.type === 'magnet' ? 0.7 : p.type === 'rapid' ? 0.9 : p.type === 'scatter' ? 0.8 : p.type === 'laser' ? 0.8 : p.type === 'rail' ? 0.9 : p.type === 'homing' ? 0.8 : p.type === 'frag' ? 0.6 : p.type === 'camo' ? 0.4 : 0.15;
      let gain = like * (1 - mine / 620);
      if (rival < mine - 40) gain *= 0.35;
      if (gain > bestGain) {
        bestGain = gain;
        this.goalCell = cell;
        this.goalX = p.x;
        this.goalY = p.y;
        this.goalWant = 0;
        this.goalWeight = P.pickup;
      }
    }
  }

  // ───────────── 自己的开法 ─────────────
  private fill(plan: number, s1: number, t1: number, d1: number, s2: number, t2: number, d2: number, s3: number, t3: number): void {
    const at = plan * K;
    for (let k = 0; k < K; k++) {
      if (k < d1) {
        ST[at + k] = s1;
        TH[at + k] = t1;
      } else if (k < d1 + d2) {
        ST[at + k] = s2;
        TH[at + k] = t2;
      } else {
        ST[at + k] = s3;
        TH[at + k] = t3;
      }
    }
  }
  private randomPlan(plan: number): void {
    const pick = () => Math.floor(this.rand() * 3) - 1;
    const gear = this.rand() < 0.5 ? 1 : -1;
    const t1 = this.rand() < 0.75 ? gear : pick();
    const t2 = this.rand() < 0.75 ? gear : pick();
    this.fill(plan, pick(), t1, 1 + Math.floor(this.rand() * 18), pick(), t2, 2 + Math.floor(this.rand() * 24), this.rand() < 0.7 ? 0 : pick(), this.rand() < 0.7 ? gear : pick());
  }
  private mutate(plan: number, from: number): void {
    const a = plan * K,
      b = from * K;
    for (let k = 0; k < K; k++) {
      ST[a + k] = ST[b + k];
      TH[a + k] = TH[b + k];
    }
    const start = Math.floor(this.rand() * this.rand() * 40),
      len = 2 + Math.floor(this.rand() * 14);
    const s = Math.floor(this.rand() * 3) - 1,
      t = Math.floor(this.rand() * 3) - 1;
    for (let k = start; k < Math.min(K, start + len); k++) {
      ST[a + k] = s;
      TH[a + k] = t;
    }
  }
  private driveRow = -1;
  /** 朝 goal 格开一步（正在推演的车），把用的操作写进第 row 行第 k 格。 */
  private driveStep(goal: number, gx: number, gy: number, gear: number, row: number, k: number): void {
    const at = cellOf(px, py);
    let wx = gx,
      wy = gy;
    if (at !== goal) {
      let n = NEXT[goal * NN + at];
      if (n < 0) n = goal;
      if (n !== goal) {
        wx = ((n % COLS) + 0.5) * CELL;
        wy = (((n / COLS) | 0) + 0.5) * CELL;
        // 快到这一格中心了就看下一格
        const dx = wx - px,
          dy = wy - py;
        if (dx * dx + dy * dy < 34 * 34) {
          const m = NEXT[goal * NN + n];
          if (m >= 0) {
            const qx = m === goal ? gx : ((m % COLS) + 0.5) * CELL,
              qy = m === goal ? gy : (((m / COLS) | 0) + 0.5) * CELL;
            wx = wx * 0.45 + qx * 0.55;
            wy = wy * 0.45 + qy * 0.55;
          }
        }
      }
    }
    const dx = wx - px,
      dy = wy - py;
    const d = Math.hypot(dx, dy);
    let steer = 0,
      thr = 0;
    if (d > 5) {
      const fx = pc * gear,
        fy = ps * gear;
      const err = Math.atan2(fx * dy - fy * dx, fx * dx + fy * dy);
      steer = clamp(err / (TURN * TICKS), -1, 1);
      if (steer > 0.97) steer = 1;
      else if (steer < -0.97) steer = -1;
      const ae = Math.abs(err);
      thr = ae < 0.55 ? 1 : ae < 1.1 ? 0.55 : 0;
      if (d < 14) thr *= 0.6;
      thr *= gear;
    }
    if (row >= 0) {
      ST[row * K + k] = steer;
      TH[row * K + k] = thr;
    }
    advance(steer, thr);
  }
  private drive(plan: number, x: number, y: number, c: number, s: number, goal: number, gx: number, gy: number, gear: number): void {
    px = x;
    py = y;
    pc = c;
    ps = s;
    for (let k = 0; k < K; k++) this.driveStep(goal, gx, gy, gear, plan, k);
  }
  private aim(plan: number, angle: number, shot: Shot, variant: number): void {
    const turn = wrap(shot.angle - angle);
    const steps = Math.ceil(shot.ticks / TICKS);
    const turnTicks = Math.abs(turn) / TURN;
    for (let k = 0; k < K; k++) {
      let s = 0,
        t = 0;
      if (k < steps) {
        const left = turnTicks - k * TICKS;
        s = left <= 0 ? 0 : Math.sign(turn) * Math.min(1, left / TICKS);
      } else if (variant === 1) t = 1;
      else if (variant === 2) t = -1;
      ST[plan * K + k] = s;
      TH[plan * K + k] = t;
    }
  }
  private nearCells(at: number): number[] {
    const out: number[] = [];
    for (let k = 0; k < 4; k++) {
      if (CELLS[at] & (1 << k)) continue;
      const a = k === 0 ? at - COLS : k === 1 ? at + 1 : k === 2 ? at + COLS : at - 1;
      out.push(a);
      for (let q = 0; q < 4; q++) {
        if (CELLS[a] & (1 << q)) continue;
        const b = q === 0 ? a - COLS : q === 1 ? a + 1 : q === 2 ? a + COLS : a - 1;
        if (b !== at && !out.includes(b)) out.push(b);
      }
    }
    return out.slice(0, 12);
  }

  private planNear = 0;
  private planRisk = 0;
  /** 推演第 plan 条开法，返回第几步被打中（没有就是 999）。 */
  private roll(plan: number, x: number, y: number, c: number, s: number, o: BotContext): number {
    px = x;
    py = y;
    pc = c;
    ps = s;
    const at = plan * W,
      ctl = plan * K;
    PX[at] = x;
    PY[at] = y;
    PC[at] = c;
    PS[at] = s;
    const me = o.self;
    const aegis = Math.floor((me.aegis ?? 0) / SDT);
    const immune = Math.floor((me.magnet ?? 0) / SDT);
    const myId = me.id;
    let near = 0;
    let dead = 999;
    const beams = this.beams;
    const n = this.relevantCount;
    for (let k = 1; k <= K; k++) {
      const ox = px,
        oy = py;
      advance(ST[ctl + k - 1], TH[ctl + k - 1]);
      PX[at + k] = px;
      PY[at + k] = py;
      PC[at + k] = pc;
      PS[at + k] = ps;
      if (k <= aegis) continue;
      if (k > immune)
        for (let q = 0; q < n; q++) {
          const b = this.relevant[q];
          if (k < B_FROM[b] || k > B_TO[b]) continue;
          if (B_OWNER[b] === myId && k <= B_OWN[b]) continue;
          const i = b * W + k;
          const dx = BX[i] - px,
            dy = BY[i] - py;
          const d2 = dx * dx + dy * dy;
          if (d2 > 1600) continue;
          if (touches(dx, dy, pc, ps, 0.9)) dead = k;
          else {
            // 半步处再查一次，别从车角漏过去
            const mx = (BX[i] + BX[i - 1]) * 0.5 - (px + ox) * 0.5,
              my = (BY[i] + BY[i - 1]) * 0.5 - (py + oy) * 0.5;
            if (k > B_FROM[b] + 1 && touches(mx, my, pc, ps, 0.9)) dead = k;
            else if (near < 1 && touches(dx, dy, pc, ps, 4.5)) near = Math.max(near, 1 - k / 90);
          }
        }
      for (let q = 0; q < beams.length; q++) {
        const h = beams[q];
        if (k >= h.step - 1 && k <= h.step + 1 && beamTouches(h.path, h.radius + 1.2, h.from, px, py, pc, ps)) dead = k;
      }
      for (let q = 0; q < o.mines.length; q++) {
        const m = o.mines[q];
        if (m.armIn > k * SDT || m.life < k * SDT) continue;
        const dx = m.x - px,
          dy = m.y - py;
        if (dx * dx + dy * dy < 25 * 25) dead = k;
      }
      if (dead < 999) break;
    }
    this.planNear = near;
    // 站进敌人枪口的风险
    let risk = 0;
    const until = Math.min(dead, 42);
    for (let v = 0; v < NV; v++) {
      const from = V_FROM[v],
        to = Math.min(V_TO[v], until);
      if (from <= aegis || from <= immune) continue;
      const base = v * W;
      for (let k = from; k <= to; k++) {
        const i = at + k;
        const dx = VX[base + k] - PX[i],
          dy = VY[base + k] - PY[i];
        if (dx > 28 || dx < -28 || dy > 28 || dy < -28) continue;
        if (touches(dx, dy, PC[i], PS[i], 0)) {
          const flight = (k - from) * SDT;
          const hard = flight < 0.25 ? 1 : flight > 1 ? 0 : (1 - flight) / 0.75;
          const r = V_W[v] * hard * hard;
          if (r > risk) risk = r;
          break;
        }
      }
    }
    this.planRisk = risk;
    return dead;
  }
  private beams: { step: number; path: { x: number; y: number }[]; radius: number; from: number }[] = [];

  private judge(plan: number, dead: number, o: BotContext): number {
    const me = o.self;
    let score = 0;
    if (dead < 999) score -= P.death * Math.pow(P.deathDecay, dead) * (me.shield ? 0.4 : 1);
    score -= P.near * this.planNear;
    score -= P.risk * this.planRisk;
    const end = plan * W + Math.min(K, dead);
    const mid = plan * W + Math.min(K >> 1, dead);
    score += this.goalWeight * (0.6 * this.potential(PX[end], PY[end]) + 0.4 * this.potential(PX[mid], PY[mid]));
    const trap = this.maze!.trap[cellOf(PX[end], PY[end])];
    if (trap && this.goalWant > 0) score -= P.deadEnd * Math.min(3, trap);
    return score;
  }
  private potential(x: number, y: number): number {
    const d = pathLength(x, y, this.goalCell, this.goalX, this.goalY);
    return -Math.abs(d - this.goalWant) / 108;
  }

  // ───────────── 开火 ─────────────
  private ammoPrice(o: BotContext, infinite: boolean): number {
    if (infinite) return 0.004;
    const me = o.self;
    if (me.powerShots > 0) return 0.12;
    const a = me.ammo;
    const base = a >= 10 ? 0.004 : a === 9 ? 0.012 : a === 8 ? 0.02 : a === 7 ? 0.03 : a === 6 ? 0.04 : a === 5 ? 0.055 : a === 4 ? 0.08 : a === 3 ? 0.12 : a === 2 ? 0.18 : 0.28;
    const refill = Math.max(0.5, 2 - Math.floor(o.match.elapsed / 20) * 0.5) / 2;
    return P.ammoCost * base * refill;
  }
  /** 当前折线当作一枪：从第 t0 帧飞出，扫过所有车的推演，做记号。 */
  private markPath(t0: number, speed: number): void {
    const last = sampleInto(SX, SY, 0, speed, t0, MUZZLE);
    const from = Math.max(1, Math.ceil(t0 / TICKS));
    for (let e = 0; e < this.foes.length; e++) this.sweepFoe(e, SX, SY, 0, from, last, true);
  }
  private worthOfMarks(): number {
    let total = 0;
    for (let e = 0; e < this.foes.length; e++) {
      const n = E_N[e];
      const f = this.foes[e];
      let hit = 0;
      for (let r = 0; r < n; r++) {
        const id = e * M + r;
        if (E_HIT[id] === stamp && (E_DEAD[id] === 999 || E_DEAD[id] > E_HITK[id])) {
          const t = E_HITK[id] * SDT;
          if (t < f.aegis) continue;
          hit++;
        }
      }
      if (!hit) continue;
      const h0 = f.doomed,
        h1 = Math.min(1, h0 + hit / n);
      let gain = P.hitTop * (Math.pow(h1, P.hitPow) - Math.pow(h0, P.hitPow));
      if (f.magnet > 0.3) gain = -0.05;
      total += gain * f.worth;
    }
    return total;
  }
  /** 自己这一枪弹回来打不打得到自己。 */
  private selfHarm(x: number, y: number): number {
    if (TN < 2) return 0;
    let harm = 0;
    for (let i = 1; i < TN; i++) {
      const s = TS[i];
      if (s > 260) break;
      const len = TS[i + 1] - s;
      const t = clamp((x - TX[i]) * UX[i] + (y - TY[i]) * UY[i], 0, len);
      const d = Math.hypot(TX[i] + UX[i] * t - x, TY[i] + UY[i] * t - y);
      if (d < 21) harm = Math.max(harm, s + t < 110 ? 0.6 : s + t < 190 ? 0.16 : 0.05);
    }
    return harm;
  }
  /** 从 (x,y) 朝 angle 开一枪值多少（不减弹药价）。 */
  private valueOf(o: BotContext, x: number, y: number, angle: number, t0: number): number {
    const power = o.self.power;
    stamp++;
    let harm = 0;
    if (power === 'scatter') {
      for (const off of [-0.17, 0, 0.17]) {
        trace(x, y, Math.cos(angle + off), Math.sin(angle + off), MUZZLE + 330, 6);
        if (TN > 1 && TS[1] < MUZZLE) return -1;
        harm = Math.max(harm, this.selfHarm(x, y));
        this.markPath(t0, SHELL_SPEED);
      }
    } else {
      trace(x, y, Math.cos(angle), Math.sin(angle), MUZZLE + 330, 6);
      if (TN > 1 && TS[1] < MUZZLE) return -1;
      harm = this.selfHarm(x, y);
      this.markPath(t0, SHELL_SPEED);
    }
    return this.worthOfMarks() - harm;
  }

  private scanShots(o: BotContext, c0: number, s0: number, cool: number, infinite: boolean): Shot[] {
    const me = o.self;
    const price = this.ammoPrice(o, infinite);
    const found: Shot[] = [];
    const test = (angle: number) => {
      const turn = Math.abs(wrap(angle - me.angle)) / TURN;
      const ticks = Math.max(1, Math.ceil(turn - 1e-6), cool);
      if (ticks > 110) return;
      const value = this.valueOf(o, me.x, me.y, angle, ticks) - price;
      if (value > 0) found.push({ angle: wrap(angle), ticks, value });
    };
    const N = 72;
    const offset = this.rand() * ((2 * Math.PI) / N);
    for (let i = 0; i < N; i++) test(offset + (i * 2 * Math.PI) / N);
    for (const f of this.foes) {
      if (f.friend) continue;
      const d = Math.hypot(f.x - me.x, f.y - me.y);
      if (d > 420) continue;
      const lead = Math.min(1.2, Math.max(0, d - 40) / SHELL_SPEED);
      const vx = f.throttle * 108 * f.c,
        vy = f.throttle * 108 * f.s;
      const b0 = Math.atan2(f.y - me.y, f.x - me.x),
        b1 = Math.atan2(f.y + vy * lead - me.y, f.x + vx * lead - me.x);
      test(b0);
      if (Math.abs(wrap(b1 - b0)) > 0.02) {
        test(b1);
        test(b0 + wrap(b1 - b0) * 0.5);
      }
      const g = 9 / Math.max(40, d);
      test(b0 + g);
      test(b0 - g);
    }
    found.sort((a, b) => b.value * Math.pow(P.aimDecay, b.ticks / TICKS) - a.value * Math.pow(P.aimDecay, a.ticks / TICKS));
    const out: Shot[] = [];
    for (const s of found) {
      if (out.some((q) => Math.abs(wrap(q.angle - s.angle)) < 0.06)) continue;
      out.push(s);
      if (out.length >= 5) break;
    }
    void c0;
    void s0;
    return out;
  }
  private quickShots(o: BotContext, c0: number, s0: number, out: Float64Array, infinite: boolean): void {
    const me = o.self;
    const price = this.ammoPrice(o, infinite);
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++) {
        px = me.x;
        py = me.y;
        pc = c0;
        ps = s0;
        advance(a, b);
        const value = this.valueOf(o, px, py, Math.atan2(ps, pc), TICKS) - price;
        out[(a + 1) * 3 + b + 1] = value > 0 ? value : 0;
      }
  }
}
const SX = new Float32Array(W),
  SY = new Float32Array(W);
