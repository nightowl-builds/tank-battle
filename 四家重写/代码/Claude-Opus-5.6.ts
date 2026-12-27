// 参赛程序（Claude Opus 5.6，从零重写）。
//
// 做法：每 4 帧重新想一次。
//   1. 把天上每一颗子弹的路线（含反弹）按引擎的几何精确算出来；
//   2. 给自己试一百多种开法，逐步检查会不会被打中、会不会站进敌人的枪口；
//   3. 给每个敌人也推演几十种躲法，一枪能堵死其中多少种，就是这一枪值多少；
//   4. 把“活命、少冒险、往目标走、开枪收益”加起来，挑最好的一种，只执行开头 4 帧。
import { AbstractPlayer } from '../players/abstract-player.ts';
import { ammoRefillInterval, CONTEST_PROFILE, DEFENCES, RULES, SHELL_LIFETIME, SHELL_SPEED, WEAPONS } from '../rules.ts';
import { magnetSteer } from '../magnet.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';

/** 可调的数。 */
const P = {
  budget: 4.6,
  death: 2.5,
  deathDecay: 0.985,
  near: 0.14,
  risk: 3.1,
  goal: 0.085,
  goalMany: 0.115,
  engage: 108,
  engageMany: 162,
  lowAmmo: 300,
  pickup: 0.076,
  trapTop: 0.055,
  quick: 1.1,
  room: 3.4,
  squeeze: 0.13,
  trapPow: 8,
  spray: 0.075,
  ammoCost: 0.5,
  keep: 0.011,
  aimDecay: 0.985,
  plans: 80,
  face: 0.085,
  tight: 0.17,
  flex: 0.19,
  escape: 40,
  late: 135,
  clutter: 0.001,
  duel: 0.8,
  duelLife: 1.25,
  charge: 0.3,
  corner: 0.12,
  look: 9,
  mate: 0.5,
  tau: 40,
  stance: 0.8,
  swarm: 0.007,
  slow: 2.8,
  race: 2,
  swing: 0.06,
  chase: 3,
  press: 1,
  turned: 1.1,
  ready: 0.3,
  few: 2,
  first: 3,
  taper: 0.66,
  exact: 12,
  beam: 0.8,
  back: 1,
  narrow: 2.2,
  hush: 0.8,
  ram: 1.3,
  prize: 0.6,
  cross: 0.28,
  probe: 10,
  wide: 18,
  extra: 2.4,
  reserve: 3,
  ally: 0.65,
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
const ROUND = RULES.roundDuration;
const MAXB = 200;
const MAXP = 200;
const M = 44; // 每个敌人的推演条数
const MAXE = 5;

/** 直射命中率：开火时两车相距多少像素 → 打中的把握。取自练习录像里几家强手互射的统计。 */
const HIT_AT = [
  [50, 1],
  [58, 0.9],
  [65, 0.7],
  [70, 0.38],
  [76, 0.24],
  [85, 0.15],
  [100, 0.08],
  [115, 0.045],
  [130, 0.03],
  [160, 0.015],
];
/** 同一张表换成“从出膛到打中有多少秒可以躲”。 */
const HURRY = [
  [0.1, 1],
  [0.15, 0.75],
  [0.2, 0.32],
  [0.25, 0.2],
  [0.32, 0.11],
  [0.5, 0.04],
  [0.7, 0.025],
  [1, 0.01],
  [1.6, 0.006],
  [2.4, 0.004],
];
function lookup(table: number[][], v: number): number {
  if (v <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++)
    if (v <= table[i][0]) {
      const a = table[i - 1],
        b = table[i];
      return a[1] + ((b[1] - a[1]) * (v - a[0])) / (b[0] - a[0]);
    }
  return table[table.length - 1][1];
}
const HIT_PX = Float32Array.from({ length: 161 }, (_, d) => lookup(HIT_AT, d));
/**
 * 同一份统计再按“挨打的人身后（顺着弹道）还有多少空地”分开：背后贴墙的，65～85 像素挨一枪死一半；
 * 身后有 80 像素以上空地、能一边退一边让的，只有一成。三行是 35、60、90 像素空地，列是距离。
 */
const BACK_AT = [50, 60, 75, 100, 135, 180, 260];
const BACK_HIT = [
  [1, 0.8, 0.5, 0.24, 0.17, 0.06, 0.02],
  [0.95, 0.6, 0.27, 0.08, 0.025, 0.02, 0.015],
  [0.9, 0.45, 0.13, 0.05, 0.02, 0.01, 0.01],
];
const BACK_PX = Float32Array.from({ length: 3 * 261 }, (_, i) =>
  lookup(
    BACK_AT.map((d, q) => [d, BACK_HIT[(i / 261) | 0][q]]),
    i % 261,
  ),
);
/** 每半帧步一格：第 i 格 = i 帧的反应时间。 */
const HURRY_TICK = Float32Array.from({ length: 301 }, (_, t) => lookup(HURRY, t / 120));

/** 敌人炮口离我还差几弧度 → 几秒内会朝我开出一枪直射的机会（录像里几千次照面的统计）。 */
const AIM_T = [0, 0.13, 0.27, 0.4, 0.6, 0.8, 1, 1.5];
const AIM_A = [0.1, 0.47, 1.05, 1.8, 2.7, 3.2];
const AIM_P = [
  [0.1, 0.42, 0.53, 0.57, 0.63, 0.68, 0.71, 0.73],
  [0.02, 0.12, 0.22, 0.28, 0.35, 0.4, 0.43, 0.48],
  [0, 0.01, 0.08, 0.14, 0.24, 0.31, 0.35, 0.41],
  [0, 0, 0, 0.01, 0.05, 0.1, 0.14, 0.2],
  [0, 0, 0, 0, 0.01, 0.03, 0.05, 0.1],
  [0, 0, 0, 0, 0, 0.02, 0.04, 0.08],
];
const AIM_COLS = 46;
/** 第 a 行（每行 0.1 弧度）第 k 步：到那时已经开过一枪的机会。 */
const AIM = Float32Array.from({ length: 33 * AIM_COLS }, (_, i) => {
  const a = ((i / AIM_COLS) | 0) / 10,
    t = (i % AIM_COLS) * SDT;
  let r = 0;
  while (r < AIM_A.length - 2 && a > AIM_A[r + 1]) r++;
  const u = Math.min(1, Math.max(0, (a - AIM_A[r]) / (AIM_A[r + 1] - AIM_A[r])));
  const row = (q: number) =>
    lookup(
      AIM_T.map((x, j) => [x, AIM_P[q][j]]),
      t,
    );
  return row(r) * (1 - u) + row(r + 1) * u;
});
/** 余弦 → 上表第几行的开头。 */
const AIM_ROW = Int32Array.from({ length: 202 }, (_, i) => Math.min(32, Math.round(Math.acos(Math.min(1, Math.max(-1, i / 100 - 1))) * 10)) * AIM_COLS);

const wrap = (a: number): number => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/**
 * 离敌人 d 像素时 2 秒内会死的机会，和站的地方宽窄把它放大几倍。
 * 从三万六千个瞬间里数出来的：两三步以内能走到的格子越少，越容易被几颗子弹一起堵死。
 */
const PERIL = Float32Array.from({ length: 421 }, (_, d) =>
  lookup(
    [
      [0, 0.14],
      [60, 0.125],
      [80, 0.105],
      [110, 0.05],
      [165, 0.0165],
      [250, 0.005],
      [350, 0.001],
      [420, 0],
    ],
    d,
  ),
);
const TIGHT2 = [10, 10, 10, 6.2, 2.3, 1.5, 1.13, 0.74, 0.66, 0.64, 0.56];
const TIGHT3 = [8, 8, 8, 8, 8, 4.3, 2.75, 2.5, 1.9, 1.48, 1.4, 1.09, 0.95, 0.83, 0.76, 0.74, 0.67, 0.65, 0.48];
/** 看路线上的哪几步、各占多重。 */
const TERRAIN_AT = [10, 22, 36, 54, 72];
const TERRAIN_W = [0.2, 0.25, 0.3, 0.35, 0.6];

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
  /** 站在这一格，比同样距离下的平均容易死几倍：看两步、三步以内能走到多少格。 */
  readonly tight: Float32Array;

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
    this.tight = new Float32Array(n);
    for (let id = 0; id < n; id++) {
      let two = 0,
        three = 0;
      for (let to = 0; to < n; to++) {
        const d = this.dist[id * n + to];
        if (d === 0 || d > 3) continue;
        three++;
        if (d < 3) two++;
      }
      this.tight[id] = Math.sqrt(TIGHT2[Math.min(two, TIGHT2.length - 1)] * TIGHT3[Math.min(three, TIGHT3.length - 1)]);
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
// 碰撞半径（墙半厚 3 + 圆角）。粗算时留一点余地，精算时按原样。
let RT = 4.98,
  RB = 4.28,
  R2T = 24.8,
  R2H = 35.8,
  R2B = 18.3;
function precise(on: boolean): void {
  if (on) {
    RT = 5 - 1e-7;
    RB = 4.3 - 1e-7;
    R2T = 25 - 1e-6;
    R2H = 36 - 1e-6;
    R2B = 18.49 - 1e-6;
  } else {
    RT = 4.98;
    RB = 4.28;
    R2T = 24.8;
    R2H = 35.8;
    R2B = 18.3;
  }
}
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
  if (dx * dx + dy * dy < R2T) return true;
  dx = lx < -10 ? -10 - lx : lx > 10 ? lx - 10 : 0;
  dy = ly > 6 ? ly - 6 : 0;
  if (dx * dx + dy * dy < R2H) return true;
  dx = lx < 1.3 ? 1.3 - lx : lx > 23.7 ? lx - 23.7 : 0;
  dy = ly > 1.7 ? ly - 1.7 : 0;
  return dx * dx + dy * dy < R2B;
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
let hitX = 0,
  hitY = 0;
/** 哪些部位顶着墙：1 左履带 2 右履带 4 炮管或车身。顺便记下履带顶着的那一点。 */
function contactParts(x: number, y: number, c: number, s: number): number {
  let i = (x / CELL) | 0,
    j = (y / CELL) | 0;
  let u = x - i * CELL,
    v = y - j * CELL,
    sx = 1,
    sy = 1;
  if (u > 32) (u = CELL - u), (c = -c), i++, (sx = -1);
  if (v > 32) (v = CELL - v), (s = -s), j++, (sy = -1);
  const e = NODE[j * NC + i];
  if (e === 0) return 0;
  const ownH = sx < 0 ? e & 8 : e & 2,
    ownV = sy < 0 ? e & 1 : e & 4,
    outH = sx < 0 ? e & 2 : e & 8,
    outV = sy < 0 ? e & 4 : e & 1;
  const flip = sx * sy; // 镜像一次，左右就对调
  const ox = i * CELL,
    oy = j * CELL;
  let mask = 0;
  const kx = -(u * c + v * s),
    ky = u * s - v * c;
  // 炮管
  for (let q = -1; q <= 1; q += 2) {
    const tx = u + 23.7 * c - 1.7 * q * s,
      ty = v + 23.7 * s + 1.7 * q * c;
    if ((ownH && tx >= 0 && ty < 4.3) || (ownV && ty >= 0 && tx < 4.3)) mask |= 4;
    if ((outH && tx < 0 && ty < 4.3 && ty > -4.3) || (outV && ty < 0 && tx < 4.3 && tx > -4.3)) mask |= 4;
  }
  let ax = kx < 1.3 ? 1.3 - kx : kx > 23.7 ? kx - 23.7 : 0,
    ay = Math.abs(ky) > 1.7 ? Math.abs(ky) - 1.7 : 0;
  if (ax * ax + ay * ay < 18.49) mask |= 4;
  ax = Math.abs(kx) > 10 ? Math.abs(kx) - 10 : 0;
  ay = Math.abs(ky) > 6 ? Math.abs(ky) - 6 : 0;
  if (ax * ax + ay * ay < 36) mask |= 4;
  if (mask) return mask;
  // 履带
  for (let q = -1; q <= 1; q += 2) {
    const bit = q * flip < 0 ? 1 : 2;
    let deep = 0;
    for (let g = 0; g < 2; g++) {
      const l = g ? -14 : 13;
      const tx = u + l * c - 12 * q * s,
        ty = v + l * s + 12 * q * c;
      if (ownH && tx >= 0 && 5 - ty > deep) (deep = 5 - ty), (hitX = ox + sx * tx), (hitY = oy + sy * 3);
      if (ownV && ty >= 0 && 5 - tx > deep) (deep = 5 - tx), (hitX = ox + sx * 3), (hitY = oy + sy * ty);
      if (outH && tx < 0 && 5 - Math.abs(ty) > deep) (deep = 5 - Math.abs(ty)), (hitX = ox + sx * tx), (hitY = oy + sy * (ty < 0 ? -3 : 3));
      if (outV && ty < 0 && 5 - Math.abs(tx) > deep) (deep = 5 - Math.abs(tx)), (hitX = ox + sx * (tx < 0 ? -3 : 3)), (hitY = oy + sy * ty);
    }
    const qx = clamp(kx, -14, 13),
      qy = q > 0 ? clamp(ky, 9, 12) : clamp(ky, -12, -9);
    const dx = qx - kx,
      dy = qy - ky;
    const d = Math.hypot(dx, dy);
    if (d > 1e-6 && 5 - d > deep) {
      deep = 5 - d;
      const wx = ((dx * c - dy * s) / d) * 3,
        wy = ((dx * s + dy * c) / d) * 3;
      hitX = ox + sx * wx;
      hitY = oy + sy * wy;
    }
    if (deep > 0) mask |= bit;
  }
  return mask;
}
/** 只有一侧履带顶墙时，另一侧还在走，车会绕着顶住的那一点拧过去。 */
function pivot(bx: number, by: number, travel: number): boolean {
  const mask = contactParts(bx, by, pc, ps);
  if (mask !== 1 && mask !== 2) return false;
  const turn = ((mask === 1 ? -1 : 1) * travel) / 21;
  const c = Math.cos(turn),
    s = Math.sin(turn);
  const rx = px - hitX,
    ry = py - hitY;
  const nx = hitX + rx * c - ry * s,
    ny = hitY + rx * s + ry * c;
  const nc = pc * c - ps * s,
    ns = ps * c + pc * s;
  if (!blocked(nx, ny, nc, ns)) {
    px = nx;
    py = ny;
    pc = nc;
    ps = ns;
    return true;
  }
  const kx = px,
    ky = py;
  px = nx;
  py = ny;
  if (pushOut(nc, ns, 1.1)) return true;
  px = kx;
  py = ky;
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
    } else if (!pivot(px + mx, py + my, MOVE * 2 * thr)) {
      if (!blocked(px + mx, py, pc, ps)) px += mx;
      if (!blocked(px, py + my, pc, ps)) py += my;
    }
  }
}
// ── 逐帧精算（只用来复核挑中的开法）──
let cDepth = 0,
  cNx = 0,
  cNy = 0,
  cPx = 0,
  cPy = 0;
/** 车的第 part 个部位和一面墙（两端 a、b，已换算到车身坐标）最近的地方。压得太深或没碰到返回 false。 */
function partContact(ax: number, ay: number, bx: number, by: number, part: number): boolean {
  const x0 = part < 2 ? -14 : part === 2 ? -10 : 1.3,
    x1 = part < 2 ? 13 : part === 2 ? 10 : 23.7,
    y0 = part === 0 ? -12 : part === 1 ? 9 : part === 2 ? -6 : -1.7,
    y1 = part === 0 ? -9 : part === 1 ? 12 : part === 2 ? 6 : 1.7,
    r = part < 2 ? 5 : part === 2 ? 6 : 4.3;
  if (Math.max(ax, bx) < x0 - r || Math.min(ax, bx) > x1 + r || Math.max(ay, by) < y0 - r || Math.min(ay, by) > y1 + r) return false;
  const dx = bx - ax,
    dy = by - ay;
  // 线段穿过方块：压得太深，引擎不处理。
  let lo = 0,
    hi = 1;
  if (Math.abs(dx) < 1e-8) {
    if (ax < x0 || ax > x1) hi = -1;
  } else {
    const p = (x0 - ax) / dx,
      q = (x1 - ax) / dx;
    lo = Math.max(lo, Math.min(p, q));
    hi = Math.min(hi, Math.max(p, q));
  }
  if (Math.abs(dy) < 1e-8) {
    if (ay < y0 || ay > y1) hi = -1;
  } else {
    const p = (y0 - ay) / dy,
      q = (y1 - ay) / dy;
    lo = Math.max(lo, Math.min(p, q));
    hi = Math.min(hi, Math.max(p, q));
  }
  if (lo <= hi) return false;
  let best = 1e18,
    wx = 0,
    wy = 0,
    qx = 0,
    qy = 0;
  for (let i = 0; i < 2; i++) {
    const x = i ? bx : ax,
      y = i ? by : ay;
    const cx = x < x0 ? x0 : x > x1 ? x1 : x,
      cy = y < y0 ? y0 : y > y1 ? y1 : y;
    const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
    if (d < best) (best = d), (wx = x), (wy = y), (qx = cx), (qy = cy);
  }
  const l2 = dx * dx + dy * dy || 1;
  for (let i = 0; i < 4; i++) {
    const x = i === 0 || i === 3 ? x0 : x1,
      y = i < 2 ? y0 : y1;
    let t = ((x - ax) * dx + (y - ay) * dy) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = ax + t * dx,
      ey = ay + t * dy;
    const d = (x - ex) * (x - ex) + (y - ey) * (y - ey);
    if (d < best) (best = d), (wx = ex), (wy = ey), (qx = x), (qy = y);
  }
  const d = Math.sqrt(best);
  cDepth = r - d;
  if (cDepth <= 1e-8 || d <= 1e-8) return false;
  cNx = (qx - wx) / d;
  cNy = (qy - wy) / d;
  cPx = wx + cNx * 3;
  cPy = wy + cNy * 3;
  return true;
}
/** 最近那个格点伸出去的墙，按引擎里的先后顺序。 */
const WA = new Float64Array(16);
let WN = 0;
function wallsNear(x: number, y: number): void {
  const i = Math.round(x / CELL),
    j = Math.round(y / CELL);
  const e = NODE[clamp(j, 0, ROWS) * NC + clamp(i, 0, COLS)];
  const gx = i * CELL,
    gy = j * CELL;
  WN = 0;
  if (j === ROWS && e & 8) putWall(gx - CELL, gy, gx, gy);
  if (e & 1) putWall(gx, gy - CELL, gx, gy);
  if (j !== ROWS && e & 8) putWall(gx - CELL, gy, gx, gy);
  if (e & 2) putWall(gx, gy, gx + CELL, gy);
  if (e & 4) putWall(gx, gy, gx, gy + CELL);
}
function putWall(x1: number, y1: number, x2: number, y2: number): void {
  const at = WN * 4;
  WA[at] = x1;
  WA[at + 1] = y1;
  WA[at + 2] = x2;
  WA[at + 3] = y2;
  WN++;
}
/** 从 (x,y) 朝 (c,s) 的姿势被墙顶出来，退到 limit 以内的空地。成功就改掉当前的车。 */
function separate(x: number, y: number, c: number, s: number, limit: number): boolean {
  const ox = x,
    oy = y;
  wallsNear(x, y);
  for (let pass = 0; pass < 6; pass++) {
    let moved = false;
    for (let w = 0; w < WN; w++) {
      const x1 = WA[w * 4] - x,
        y1 = WA[w * 4 + 1] - y,
        x2 = WA[w * 4 + 2] - x,
        y2 = WA[w * 4 + 3] - y;
      const ax = x1 * c + y1 * s,
        ay = y1 * c - x1 * s,
        bx = x2 * c + y2 * s,
        by = y2 * c - x2 * s;
      let deep = 0,
        nx = 0,
        ny = 0;
      for (let part = 0; part < 4; part++)
        if (partContact(ax, ay, bx, by, part) && cDepth > deep) (deep = cDepth), (nx = cNx), (ny = cNy);
      if (deep <= 0) continue;
      x += (nx * c - ny * s) * (deep + 0.001);
      y += (nx * s + ny * c) * (deep + 0.001);
      moved = true;
      if (Math.hypot(x - ox, y - oy) > limit) return false;
    }
    if (!moved) break;
  }
  if (blocked(x, y, c, s)) return false;
  px = x;
  py = y;
  pc = c;
  ps = s;
  return true;
}
function pivotExact(bx0: number, by0: number, travel: number): boolean {
  wallsNear(bx0, by0);
  let left = false,
    right = false,
    lx = 0,
    ly = 0,
    rx = 0,
    ry = 0;
  for (let w = 0; w < WN; w++) {
    const x1 = WA[w * 4] - bx0,
      y1 = WA[w * 4 + 1] - by0,
      x2 = WA[w * 4 + 2] - bx0,
      y2 = WA[w * 4 + 3] - by0;
    const ax = x1 * pc + y1 * ps,
      ay = y1 * pc - x1 * ps,
      bx = x2 * pc + y2 * ps,
      by = y2 * pc - x2 * ps;
    if (partContact(ax, ay, bx, by, 2) || partContact(ax, ay, bx, by, 3)) return false;
    if (partContact(ax, ay, bx, by, 0) && !left) (left = true), (lx = cPx), (ly = cPy);
    if (partContact(ax, ay, bx, by, 1) && !right) (right = true), (rx = cPx), (ry = cPy);
  }
  if (left === right) return false;
  const kx = left ? lx : rx,
    ky = left ? ly : ry;
  const hx = bx0 + kx * pc - ky * ps,
    hy = by0 + kx * ps + ky * pc;
  const turn = ((left ? -1 : 1) * travel) / 21;
  const c = Math.cos(turn),
    s = Math.sin(turn);
  const qx = px - hx,
    qy = py - hy;
  const nx = hx + qx * c - qy * s,
    ny = hy + qx * s + qy * c;
  const nc = pc * c - ps * s,
    ns = ps * c + pc * s;
  if (!blocked(nx, ny, nc, ns)) {
    px = nx;
    py = ny;
    pc = nc;
    ps = ns;
    return true;
  }
  return separate(nx, ny, nc, ns, Math.abs(travel) * 0.5 + 0.001);
}
/** 和引擎一样走一帧：先转，再分两小步开。 */
function tickExact(steer: number, thr: number): void {
  if (steer !== 0) {
    const a = steer * TURN;
    const ca = Math.cos(a),
      sa = Math.sin(a);
    const nc = pc * ca - ps * sa,
      ns = ps * ca + pc * sa;
    if (!blocked(px, py, nc, ns)) {
      pc = nc;
      ps = ns;
    } else separate(px, py, nc, ns, 52 * Math.abs(a) + 0.01);
  }
  if (thr === 0) return;
  const steps = Math.max(1, Math.ceil((MOVE * Math.abs(thr)) / 0.8));
  const d = (MOVE * thr) / steps;
  const c0 = pc,
    s0 = ps;
  void c0;
  void s0;
  for (let i = 0; i < steps; i++) {
    const mx = pc * d,
      my = ps * d;
    if (!blocked(px + mx, py + my, pc, ps)) {
      px += mx;
      py += my;
      continue;
    }
    if (pivotExact(px + mx, py + my, d)) continue;
    if (!blocked(px + mx, py, pc, ps)) px += mx;
    if (!blocked(px, py + my, pc, ps)) py += my;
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
  if (fine) {
    precise(true);
    for (let i = 0; i < TICKS; i++) tickExact(steer, thr);
    precise(false);
  } else {
    halfStep(steer, thr);
    halfStep(steer, thr);
  }
}
let fine = false;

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

/** 两点之间有没有墙挡着子弹（墙头附近也算挡）。只用在两三格以内，比 trace 省。 */
function clearLine(ax: number, ay: number, bx: number, by: number): boolean {
  let cx = clamp((ax / CELL) | 0, 0, COLS - 1),
    cy = clamp((ay / CELL) | 0, 0, ROWS - 1);
  const tx = clamp((bx / CELL) | 0, 0, COLS - 1),
    ty = clamp((by / CELL) | 0, 0, ROWS - 1);
  const dx = bx - ax,
    dy = by - ay;
  for (let guard = 0; guard < 12 && (cx !== tx || cy !== ty); guard++) {
    const gx = dx > 0 ? (cx + 1) * CELL : cx * CELL,
      gy = dy > 0 ? (cy + 1) * CELL : cy * CELL;
    const u = cx === tx ? 2 : (gx - ax) / dx,
      v = cy === ty ? 2 : (gy - ay) / dy;
    const w = CELLS[cy * COLS + cx];
    if (u <= v) {
      if (w & (dx > 0 ? 2 : 8)) return false;
      const y = ay + dy * u,
        o = y - cy * CELL;
      const col = dx > 0 ? cx + 1 : cx;
      if (o < BR && NODE[cy * NC + col]) return false;
      if (o > CELL - BR && NODE[(cy + 1) * NC + col]) return false;
      cx += dx > 0 ? 1 : -1;
    } else {
      if (w & (dy > 0 ? 4 : 1)) return false;
      const x = ax + dx * v,
        o = x - cx * CELL;
      const line = dy > 0 ? cy + 1 : cy;
      if (o < BR && NODE[line * NC + cx]) return false;
      if (o > CELL - BR && NODE[line * NC + cx + 1]) return false;
      cy += dy > 0 ? 1 : -1;
    }
  }
  return true;
}

/** 从 (x,y) 沿 (ux,uy) 走多远碰墙，最多看 limit。 */
function openRun(x: number, y: number, ux: number, uy: number, limit: number): number {
  let cx = clamp((x / CELL) | 0, 0, COLS - 1),
    cy = clamp((y / CELL) | 0, 0, ROWS - 1);
  let tx = ux > 1e-6 ? ((cx + 1) * CELL - x) / ux : ux < -1e-6 ? (cx * CELL - x) / ux : 1e9,
    ty = uy > 1e-6 ? ((cy + 1) * CELL - y) / uy : uy < -1e-6 ? (cy * CELL - y) / uy : 1e9;
  for (let guard = 0; guard < 8; guard++) {
    const w = CELLS[cy * COLS + cx];
    if (tx < ty) {
      if (tx >= limit) return limit;
      if (w & (ux > 0 ? 2 : 8)) return tx;
      cx += ux > 0 ? 1 : -1;
      tx += CELL / Math.abs(ux);
    } else {
      if (ty >= limit) return limit;
      if (w & (uy > 0 ? 4 : 1)) return ty;
      cy += uy > 0 ? 1 : -1;
      ty += CELL / Math.abs(uy);
    }
  }
  return limit;
}
/** 从 d 像素外沿 (ux,uy) 打 (x,y) 那辆车，打中的把握：看他身后和两边有没有空地。 */
function hitChance(x: number, y: number, ux: number, uy: number, d: number): number {
  const i = d < 260 ? d | 0 : 260;
  const back = openRun(x, y, ux, uy, 90);
  const row = back <= 60 ? 0 : 261;
  const u = back <= 35 ? 0 : back <= 60 ? (back - 35) / 25 : (back - 60) / 30;
  const p = BACK_PX[row + i] + (BACK_PX[row + 261 + i] - BACK_PX[row + i]) * u;
  // 夹在窄过道里，左右都让不开
  if (openRun(x, y, -uy, ux, 52) < 52 && openRun(x, y, uy, -ux, 52) < 52) return Math.min(0.9, p * P.narrow);
  return p;
}
/** 同样的距离，比平均好打几倍。 */
function softness(x: number, y: number, ux: number, uy: number, d: number): number {
  return clamp(1 + P.back * (hitChance(x, y, ux, uy, d) / HIT_PX[Math.min(160, d | 0)] - 1), 0.4, 2.6);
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
/** 前 FT 帧里每颗要紧的子弹每一帧的位置，复核时用。 */
const FT = 48;
const FX = new Float32Array(MAXB * (FT + 1)),
  FY = new Float32Array(MAXB * (FT + 1));
/** 自己这一枪的路线：前 QUICK 行是“这一步就开火”的几种操作，后面是瞄准后再打的。 */
const QUICK = 16;
const MAXQ = QUICK + 16;
const QX = new Float32Array(MAXQ * W),
  QY = new Float32Array(MAXQ * W);
const Q_FROM = new Int16Array(MAXQ),
  Q_TO = new Int16Array(MAXQ);
/** 每条开法的账。 */
const SCORE = new Float64Array(MAXP),
  FIRE = new Float32Array(MAXP),
  SHOT = new Int16Array(MAXP),
  BONUS = new Float32Array(MAXP),
  DEAD = new Int16Array(MAXP);
/** 敌人可能打出来的子弹（虚拟）。 */
const MAXV = 110;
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
/** 对枪判断用：每个敌人“朝我冲过来”的走法，前 DUEL 步。 */
const DUEL = 30;
const AX = new Float32Array(MAXE * (DUEL + 1)),
  AY = new Float32Array(MAXE * (DUEL + 1)),
  AC = new Float32Array(MAXE * (DUEL + 1)),
  AS = new Float32Array(MAXE * (DUEL + 1));
/** 照某条开法打，敌人 e 到第 k 步还活着的机会（他站着转过来的情形）。 */
const ALIVE = new Float32Array(MAXE * (DUEL + 1));
/** 正在推演的那条开法：站进敌人 e 的枪口有多险、那一枪第几步出膛。 */
const RISK_BY = new Float32Array(MAXE),
  RISK_AT = new Int16Array(MAXE);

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
/** 站在 (x,y) 朝 (c,s) 开激光，光走哪条折线；炮口顶着墙开不出来就是 null。 */
function laserPath(x: number, y: number, c: number, s: number): { x: number; y: number }[] | null {
  trace(x, y, c, s, MUZZLE + WEAPONS.laser.range, WEAPONS.laser.bounces);
  if (TN > 1 && TS[1] < MUZZLE) return null;
  const path = [{ x: x + c * MUZZLE, y: y + s * MUZZLE }];
  for (let i = 1; i < TN; i++) path.push({ x: TX[i], y: TY[i] });
  const e = TN - 1,
    d = TS[TN] - TS[e];
  path.push({ x: TX[e] + UX[e] * d, y: TY[e] + UY[e] * d });
  return path;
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

/** 当前折线逐帧取样（前 FT 帧），写进 FX、FY 第 row 行。 */
function sampleTicks(row: number, speed: number, t0: number): void {
  let seg = 0;
  const base = row * (FT + 1);
  const end = TS[TN];
  for (let t = Math.max(0, Math.ceil(t0)); t <= FT; t++) {
    const s = Math.min(end, (speed * (t - t0)) / 120);
    while (seg < TN - 1 && TS[seg + 1] <= s) seg++;
    const d = s - TS[seg];
    FX[base + t] = TX[seg] + UX[seg] * d;
    FY[base + t] = TY[seg] + UY[seg] * d;
  }
}

// 敌人的躲法表：第一段（转、走、几步），第二段（转、走）。前面的更常见。
const MOVES: readonly (readonly number[])[] = (() => {
  const list: number[][] = [];
  for (const t of [1, -1]) list.push([0, t, 72, 0, t]);
  for (const d of [9, 5, 14]) {
    for (const t of [1, -1]) for (const s of [-1, 1]) list.push([s, t, d, 0, t]);
    if (d === 9) list.push([0, 0, 72, 0, 0]);
  }
  for (const d of [12, 7]) for (const t of [1, -1]) for (const s of [-1, 1]) list.push([s, 0, d, 0, t]);
  for (const t of [1, -1]) for (const s of [-1, 1]) list.push([s, t, 8, -s, t]);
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
  /** 连发、散射在手：再开一枪快得多、更难躲。 */
  brisk: number;
  /** 开过一枪以后，每一步又开一枪的机会。 */
  again: number;
  pinned: number;
  cell: number;
  path: number;
  friend: boolean;
  worth: number;
  doomed: number;
  /** 正有子弹冲着他去：多半顾不上还手。 */
  busy: boolean;
}
interface Shot {
  angle: number;
  ticks: number;
  value: number;
  /** 边开边转的枪：转向和油门；停着瞄的是 0、0。 */
  s: number;
  t: number;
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
  private homers: Homer[] = [];
  private frags: { x: number; y: number; id: number; to: number; line: number }[] = [];
  private myFrag = -1;

  constructor() {
    super(CONTEST_PROFILE);
    this.warmUp();
  }

  /** 每局都是新开的线程，代码是“冷”的，头几次决策会慢好几倍。开打前先拿假局面跑热。 */
  private warmUp(): void {
    if (warmed) return;
    warmed = true;
    const begun = performance.now();
    try {
      for (let round = 0; round < 40 && performance.now() - begun < 260; round++) {
        const world = fakeWorld(round);
        this.maze = new Maze(world.map);
        setMaze(this.maze);
        for (let i = 0; i < 6 && performance.now() - begun < 260; i++) this.think(world, performance.now(), 4);
      }
    } catch {
      // 预热出什么事都不影响正式比赛
    }
    this.maze = null;
    this.hasKeep = false;
    this.targetId = -1;
    this.lastTick = 0;
    this.trim = 0;
  }
  /** 机器慢的时候自动少想一点：每次超过 7 毫秒就把预算收紧，之后慢慢放开。 */
  private trim = 0;
  private budget = P.budget;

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
    setMaze(this.maze);
    const elapsedTicks = this.lastTick ? context.tick - this.lastTick : 0;
    this.lastTick = context.tick;
    this.budget = P.budget - this.trim;
    let decision: Decision;
    try {
      decision = this.think(o, begun, elapsedTicks);
    } catch {
      // 万一哪里算崩了：照上次的打算接着开，别愣在原地
      decision = { segments: [{ ticks: TICKS, steer: this.keepSteer[1], throttle: this.keepThrottle[1] }] };
    }
    const took = performance.now() - begun;
    this.trim = took > 7 ? Math.min(2.4, this.trim + (took > 9 ? 0.6 : 0.25)) : Math.max(0, this.trim - 0.012);
    return decision;
  }

  private think(o: BotContext, begun: number, elapsedTicks: number): Decision {
    const me = o.self;
    const myCell = cellOf(me.x, me.y);
    const c0 = Math.cos(me.angle),
      s0 = Math.sin(me.angle);
    if (me.charging) return { segments: [{ ticks: Math.max(1, Math.ceil(me.charging.left * 120 - 1e-6)) }] };

    this.loadBullets(o);
    this.beams = [];
    for (const t of o.tanks)
      if (t.alive && t.charging && t.id !== me.id)
        this.beams.push({ step: Math.max(1, Math.ceil(t.charging.left / SDT)), path: t.charging.path as { x: number; y: number }[], radius: t.charging.radius ?? 2.7, from: 0 });
    this.selectBullets(me.x, me.y, me.id, me.magnet ?? 0);
    this.mines = o.mines;
    let nearest = 24.5;
    for (const m of o.mines) nearest = Math.min(nearest, Math.hypot(m.x - me.x, m.y - me.y));
    this.mineReach = Math.max(22.3, nearest - 0.5) ** 2;
    this.safeUntil = Math.floor(Math.max(me.aegis ?? 0, me.magnet ?? 0) / SDT);
    const danger = this.relevantCount + this.homers.length + this.beams.length > 0;
    // 上一次想完还是每条都会死，或者原来的打算现在会死：先花时间找活路，别的往后排
    let saved = 0;
    if (P.escape > 0 && danger) {
      let bad = this.doomed;
      if (!bad && this.hasKeep) {
        this.recall(0, elapsedTicks);
        bad = this.roll(0, me.x, me.y, c0, s0, o) < K;
      }
      if (bad) saved = this.rescue(0, me.x, me.y, c0, s0, begun + P.first);
    }
    this.loadFoes(o, begun);
    this.loadThreats(o);
    this.pickGoal(o, myCell);

    const cool = Math.max(0, Math.ceil(me.cooldown * 120 - 1e-6));
    const armed = me.powerShots > 0 || me.ammo > 0;
    const infinite = o.match.elapsed >= 70;
    const rivals = this.foes.some((f) => !f.friend);
    const boom = this.myFrag >= 0 && rivals;
    this.pinSteps = me.powerShots > 0 && me.power === 'laser' ? Math.ceil(WEAPONS.laser.windup / SDT) + 1 : me.powerShots > 0 && me.power === 'rail' ? Math.ceil(WEAPONS.rail.windup / SDT) + 1 : 0;
    this.price = this.ammoPrice(o, infinite) + P.clutter;
    this.quickN = 0;
    this.mateLeft = P.probe;
    this.quickMode = !rivals || cool > TICKS ? 0 : boom ? 2 : armed ? 1 : 0;
    this.burst = this.quickMode === 2 ? Math.max(0, this.burstValue(o)) : 0;
    this.readyAt = armed && !boom ? cool / TICKS : 999;
    this.gun = armed ? 1 : 0;
    this.punch = me.power === 'rapid' || me.power === 'scatter' ? 1.4 : 1;
    this.again = me.ammo + me.powerShots <= 1 && !infinite ? 14 + Math.ceil(ammoRefillInterval(o.match.elapsed) / SDT / 2) : me.power === 'rapid' ? 4 : 14;
    // 剩的时间越少，命越不值钱：到点还没分出胜负，活着也没有分
    const left = Math.max(1, ROUND - o.match.elapsed);
    const worth = (1 - Math.exp(-left / P.tau)) / (1 - Math.exp(-ROUND / P.tau));
    this.life = (me.shield ? 0.4 : 1) * worth * (this.foes.some((f) => f.friend) ? P.ally : 1);
    this.spray = P.spray * (0.25 + 0.75 * Math.exp(-o.match.elapsed / 35));
    const shots = armed && rivals && !boom ? this.scanShots(o, cool, begun) : [];
    this.shots = shots;

    // ── 逐条推演自己的开法 ──
    let best = -1e9,
      bestPlan = 0,
      count = 0;
    const consider = (plan: number, shot: number, bonus: number) => {
      const dead = this.roll(plan, me.x, me.y, c0, s0, o);
      SHOT[plan] = shot;
      BONUS[plan] = bonus;
      this.account(plan, dead, o);
      if (SCORE[plan] > best) {
        best = SCORE[plan];
        bestPlan = plan;
      }
      count++;
    };

    let plan = 0;
    for (; plan < saved; plan++) consider(plan, -1, 0);
    // 停住
    this.fill(plan, 0, 0, K, 0, 0, 0, 0, 0);
    consider(plan, -1, 0);
    plan++;
    // 接着上次的走
    if (this.hasKeep) {
      this.recall(plan, elapsedTicks);
      consider(plan, -1, P.keep);
      plan++;
    }
    // 去目标
    for (const gear of [1, -1]) {
      this.drive(plan, me.x, me.y, c0, s0, this.goalCell, this.goalX, this.goalY, gear);
      consider(plan, -1, 0);
      plan++;
    }
    // 瞄准开枪
    for (let i = 0; i < shots.length; i++) {
      for (let v = 0; v < 3; v++) {
        this.aim(plan, me.angle, shots[i], v);
        consider(plan, i, 0);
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
        consider(plan, -1, 0);
        plan++;
      }
    }
    // 炮口先转向近处的敌人（隔着弯就转向他要过来的口子）：站着等、往前压、往后退
    for (let q = 0; q < this.close.length && q < 2; q++) {
      const f = this.foes[this.close[q]];
      this.pointer.angle = this.bearing(me.x, me.y, f);
      this.pointer.ticks = Math.ceil(Math.abs(wrap(this.pointer.angle - me.angle)) / TURN);
      for (let v = 0; v < 3; v++) {
        this.aim(plan, me.angle, this.pointer, v);
        consider(plan, -1, 0);
        plan++;
      }
    }
    // 目前每条都会死（或者活路没剩几条）：系统地搜一遍逃生路线
    if (P.escape > 0 && danger) {
      let live = 0;
      for (let p = 0; p < plan; p++) if (DEAD[p] >= K) live++;
      if (live <= P.few) {
        const rows = this.rescue(plan, me.x, me.y, c0, s0, Math.max(begun + this.budget + (DEAD[bestPlan] < K ? P.extra : 0), performance.now() + 0.8));
        for (let q = 0; q < rows; q++) {
          consider(plan, -1, 0);
          plan++;
        }
      }
    }
    // 随机开法；都会死就多试一些
    const enough = Math.max(begun + this.budget, performance.now() + 0.35);
    while (plan < MAXP - 1 && (count < P.plans || DEAD[bestPlan] < K)) {
      if ((plan & 3) === 0 && performance.now() > enough) break;
      if (this.rand() < 0.35) this.mutate(plan, bestPlan);
      else this.randomPlan(plan);
      consider(plan, -1, 0);
      plan++;
    }
    const total = plan;
    // 分数靠前的几条，再看走到半路以后还剩多少活路
    if (P.flex > 0 && DEAD[bestPlan] >= K && (this.relevantCount > 0 || (P.corner > 0 && this.close.length > 0))) {
      this.flexStamp++;
      let top = -1e9,
        poses = 0,
        sum = 0;
      for (let guard = 0; guard < total; guard++) {
        let at = -1;
        for (let p = 0; p < total; p++) if (FLEXED[p] !== this.flexStamp && DEAD[p] >= K && (at < 0 || SCORE[p] > SCORE[at])) at = p;
        // 扣分只会让分数变低，剩下的原始分都不如现在最好的，就不用再查
        if (at < 0 || SCORE[at] <= top) break;
        FLEXED[at] = this.flexStamp;
        const i = at * W + FLEX_AT;
        const key = Math.round(PX[i] / 9) * 100003 + Math.round(PY[i] / 9) * 211 + Math.round((Math.atan2(PS[i], PC[i]) + 4) * 2.4);
        let loss = 1;
        for (let q = 0; q < poses; q++) if (POSE_KEY[q] === key) loss = POSE_LOSS[q];
        if (loss > 0) {
          if (poses >= P.look || (poses > 2 && performance.now() - begun > this.budget + 0.7)) {
            loss = poses ? Math.min(-0.3 * P.flex, sum / poses) : 0;
          } else {
            loss = (P.flex * (this.flexOf(at, FLEX_AT) - 1) - P.corner * this.corner) * this.life;
            POSE_KEY[poses] = key;
            POSE_LOSS[poses++] = loss;
            sum += loss;
          }
        }
        BONUS[at] += loss;
        SCORE[at] += loss;
        if (SCORE[at] > top) top = SCORE[at];
      }
      // 没查过的不许靠没扣分占便宜
      const rest = poses ? Math.min(-0.3 * P.flex, sum / poses) : -0.5 * P.flex;
      for (let p = 0; p < total; p++) if (FLEXED[p] !== this.flexStamp) (SCORE[p] += rest), (BONUS[p] += rest);
    }
    // 复核：挑中的那条按引擎逐帧再走一遍，不成立就换下一条。
    for (let pass = 0; pass < 7; pass++) {
      bestPlan = 0;
      for (let p = 1; p < total; p++) if (SCORE[p] > SCORE[bestPlan]) bestPlan = p;
      if (CHECKED[bestPlan] === this.checkStamp) break;
      if (pass > 1 && performance.now() - begun > this.budget + 1) break;
      CHECKED[bestPlan] = this.checkStamp;
      this.account(bestPlan, this.roll(bestPlan, me.x, me.y, c0, s0, o, true), o);
    }
    this.checkStamp++;
    best = SCORE[bestPlan];
    const bestShot = SHOT[bestPlan] >= 0 ? shots[SHOT[bestPlan]] : null,
      bestFireNow = FIRE[bestPlan],
      bestDead = DEAD[bestPlan];

    for (let k = 0; k < K; k++) {
      this.keepSteer[k] = ST[bestPlan * K + k];
      this.keepThrottle[k] = TH[bestPlan * K + k];
    }
    this.hasKeep = true;
    this.doomed = bestDead < K;
    return this.emit(o, bestPlan, bestShot, bestFireNow, bestDead, cool);
  }
  /** 上次挑的开法扣掉已经走过的那几步，写进第 plan 行。 */
  private recall(plan: number, elapsedTicks: number): void {
    const shift = Math.round(elapsedTicks / TICKS);
    for (let k = 0; k < K; k++) {
      const from = Math.min(K - 1, k + shift);
      ST[plan * K + k] = this.keepSteer[from];
      TH[plan * K + k] = this.keepThrottle[from];
    }
  }
  /** 上一次决策挑出来的开法也会死。 */
  private doomed = false;
  private flexStamp = 1;
  /** 第 k 步，正在推演的车会不会被子弹打中（ox、oy 是上一步的位置）。 */
  private struck(k: number, ox: number, oy: number): boolean {
    if (k <= this.safeUntil) return false;
    const first = k * MAXB;
    for (let i = first, end = first + NEAR_N[k]; i < end; i++) {
      const dx = NEAR_X[i] - px,
        dy = NEAR_Y[i] - py;
      if (dx * dx + dy * dy > 1100) continue;
      if (touches(dx, dy, pc, ps, 0.9)) return true;
      if (NEAR_PX[i] < 1e5 && touches((dx + NEAR_PX[i] - ox) * 0.5, (dy + NEAR_PY[i] - oy) * 0.5, pc, ps, 0.9)) return true;
    }
    return false;
  }
  /** 第 k 步，正在推演的车会不会被光束扫到、踩到地雷。 */
  private scorched(k: number): boolean {
    for (const h of this.beams) if (k >= h.step - 1 && k <= h.step + 1 && beamTouches(h.path, h.radius + 1.2, h.from, px, py, pc, ps)) return true;
    for (const m of this.mines) {
      if (m.armIn > k * SDT || m.life < k * SDT) continue;
      const dx = m.x - px,
        dy = m.y - py;
      if (dx * dx + dy * dy < this.mineReach) return true;
    }
    return false;
  }
  private mines: BotContext['mines'] = [];
  /** 离地雷多近算踩到（平方）：平时多留两像素，已经贴着雷了就只按规则的 22 像素算，不然会吓得不敢动。 */
  private mineReach = 576;
  private safeUntil = 0;
  /** 第 plan 条开法走到第 k0 步以后，随便换几种开法，有几成还能活到最后。 */
  private flexOf(plan: number, k0: number): number {
    const i = plan * W + k0;
    let alive = 0;
    for (let q = 0; q < FLEX.length; q++) {
      const m = FLEX[q];
      const row = q * W;
      px = PX[i];
      py = PY[i];
      pc = PC[i];
      ps = PS[i];
      let ok = true;
      let still = 0;
      for (let k = k0 + 1; k <= K; k++) {
        const ox = px,
          oy = py,
          oc = pc;
        const first = k - k0 <= m[2];
        if (still !== (first ? 1 : 2)) {
          advance(first ? m[0] : m[3], first ? m[1] : m[4]);
          still = px === ox && py === oy && pc === oc ? (first ? 1 : 2) : 0;
        }
        CX[row + k] = px;
        CY[row + k] = py;
        CC[row + k] = pc;
        CS[row + k] = ps;
        if (this.struck(k, ox, oy)) {
          ok = false;
          break;
        }
      }
      CLIVE[q] = ok ? 1 : 0;
      if (ok) alive++;
    }
    this.corner = P.corner > 0 && alive > 0 ? this.cornerOf(i, k0) : 0;
    return alive / FLEX.length;
  }
  private corner = 0;
  /**
   * 走到第 k0 步时，近处的敌人补上最刁的一枪，刚才那几种后续开法还剩几条活路。
   * 返回 0（怎么都躲得开）到 1（必死）。
   */
  private cornerOf(i: number, k0: number): number {
    let worst = 0;
    for (const e of this.close) {
      const f = this.foes[e];
      if (f.ammo <= 0 && f.shots <= 0) continue;
      const ready = Math.ceil(f.cooldown / SDT);
      if (ready > k0 + 8) continue;
      const from = Math.max(k0, ready);
      for (let h = 0; h < 2; h++) {
        const a0 = e * (DUEL + 1) + k0;
        const ex = h ? AX[a0] : f.x,
          ey = h ? AY[a0] : f.y;
        if (h && Math.abs(ex - f.x) + Math.abs(ey - f.y) < 12) continue;
        const dx = PX[i] - ex,
          dy = PY[i] - ey;
        const d = Math.hypot(dx, dy);
        if (d > 250 || d < 20) continue;
        const face = Math.atan2(dy, dx),
          gap = clamp(15 / Math.max(d - 20, 30), 0.06, 0.3);
        const weight = h ? 0.7 : 1;
        for (let q = -2; q <= 2; q++) {
          const a = face + q * gap;
          trace(ex, ey, Math.cos(a), Math.sin(a), MUZZLE + 240, 3);
          if (TN > 1 && TS[1] < MUZZLE) continue;
          const last = Math.min(K, sampleInto(SX, SY, 0, SHELL_SPEED, from * TICKS, MUZZLE));
          let left = 0;
          for (let m = 0; m < FLEX.length; m++) {
            if (!CLIVE[m]) continue;
            const row = m * W;
            let hit = false;
            for (let k = from + 1; k <= last; k++) {
              const ux = SX[k] - CX[row + k],
                uy = SY[k] - CY[row + k];
              if (ux > 28 || ux < -28 || uy > 28 || uy < -28) continue;
              if (touches(ux, uy, CC[row + k], CS[row + k], 0.5)) {
                hit = true;
                break;
              }
            }
            if (!hit) left++;
          }
          const bad = left === 0 ? 1 : left === 1 ? 0.55 : left === 2 ? 0.3 : left === 3 ? 0.12 : 0;
          if (bad * weight > worst) worst = bad * weight;
        }
      }
    }
    return worst;
  }
  /**
   * 敌人 e 面对天上的子弹、再加上 SX/SY 里的这一枪（第 from～last 步），逐层搜一遍还有没有活路。
   * 搜到第 until 步还活着就算有。返回 true = 走投无路。
   */
  private trapped(e: number, from: number, last: number, until: number): boolean {
    const f = this.foes[e];
    if (f.pinned > 0.3 || f.aegis > 0 || f.magnet > 0) return false;
    // 够得着他的子弹
    let near = 0;
    for (let b = 0; b < NB && near < NEARB.length; b++) {
      const start = Math.max(1, B_OWNER[b] === f.id ? Math.max(B_OWN[b], B_FROM[b]) : B_FROM[b]);
      const to = Math.min(B_TO[b], until);
      for (let k = start; k <= to; k += 2) {
        const dx = BX[b * W + k] - f.x,
          dy = BY[b * W + k] - f.y;
        const reach = 108 * k * SDT + 36;
        if (dx * dx + dy * dy < reach * reach) {
          NEARB[near++] = b;
          break;
        }
      }
    }
    const L = 6,
      layers = Math.ceil(until / L),
      cap = P.wide;
    let live = 1,
      total = 1,
      begin = 0;
    XX[0] = f.x;
    XY[0] = f.y;
    XC[0] = f.c;
    XS[0] = f.s;
    for (let layer = 0; layer < layers; layer++) {
      const start = total;
      const seen: number[] = [];
      for (let q = 0; q < 9; q++) {
        for (let n = begin; n < begin + live; n++) {
          if (total - start >= cap || total >= XMAX) break;
          const m = (q * 4 + n * 2 + layer) % 9;
          const st = (m % 3) - 1,
            th = ((m / 3) | 0) - 1;
          px = XX[n];
          py = XY[n];
          pc = XC[n];
          ps = XS[n];
          let ok = true;
          for (let k = layer * L + 1; k <= (layer + 1) * L && ok; k++) {
            advance(st, th);
            if (k >= from && k <= last) {
              const dx = SX[k] - px,
                dy = SY[k] - py;
              if (dx * dx + dy * dy < 1100 && touches(dx, dy, pc, ps, 0.2)) ok = false;
            }
            for (let g = 0; g < near && ok; g++) {
              const b = NEARB[g];
              if (k < B_FROM[b] || k > B_TO[b] || (B_OWNER[b] === f.id && k <= B_OWN[b])) continue;
              const dx = BX[b * W + k] - px,
                dy = BY[b * W + k] - py;
              if (dx * dx + dy * dy < 1100 && touches(dx, dy, pc, ps, 0.2)) ok = false;
            }
          }
          if (!ok) continue;
          const key = ((px / 5) | 0) * 40009 + ((py / 5) | 0) * 131 + Math.round((Math.atan2(ps, pc) + 4) * 4);
          if (seen.includes(key)) continue;
          seen.push(key);
          XX[total] = px;
          XY[total] = py;
          XC[total] = pc;
          XS[total] = ps;
          total++;
        }
      }
      begin = start;
      live = total - start;
      if (live === 0) return true;
    }
    return false;
  }
  private mateLeft = 0;
  /** 刚估完的这一枪（记号还在、路线还在 SX/SY）是不是真把谁堵死了。 */
  private mateBonus(t0: number): number {
    if (P.mate <= 0 || this.mateLeft <= 0) return 0;
    let bonus = 0;
    for (let e = 0; e < this.foes.length; e++) {
      const f = this.foes[e],
        n = E_N[e];
      if (f.friend || n < 20 || f.shield || f.doomed > 0.97) continue;
      let left = 0,
        hit = 0,
        far = 0;
      for (let r = 0; r < n; r++) {
        const id = e * M + r;
        if (E_HIT[id] === stamp && (E_DEAD[id] === 999 || E_DEAD[id] > E_HITK[id])) {
          hit++;
          if (E_HITK[id] > far) far = E_HITK[id];
        } else if (E_DEAD[id] === 999) left++;
      }
      if (left > 0 || hit < 2 || this.mateLeft <= 0) continue;
      this.mateLeft--;
      const from = Math.max(1, Math.ceil(t0 / TICKS));
      if (this.trapped(e, from, this.lastStep, Math.min(K, far + 8))) bonus += P.mate * f.worth * (1 - far / 110);
    }
    return bonus;
  }
  private lastStep = 0;
  /** 找活路：一遍没找到就换个次序、放宽名额再找，直到到点。路线写进第 plan 行起，返回写了几条。 */
  private rescue(plan: number, x: number, y: number, c: number, s: number, stop: number): number {
    let rows = 0;
    for (let go = 0; go < 5 && plan + rows < MAXP - 8; go++) {
      rows += this.escape(plan + rows, x, y, c, s, stop, Math.min(56, P.escape + go * 8));
      if (this.reached >= K || performance.now() > stop - 0.4) break;
    }
    return rows;
  }
  /** 刚才那遍逃生搜索最远活到第几步。 */
  private reached = 0;
  private seen = new Set<number>();
  /** 从第 n 个节点用第 m 种操作走 L 步（从第 step 步起），活着就记成新节点。返回新节点号，-1 = 会死或者重复。 */
  private branch(n: number, m: number, L: number, step: number, wide: number, hazards: boolean): number {
    const st = (m % 3) - 1,
      th = ((m / 3) | 0) - 1;
    px = XX[n];
    py = XY[n];
    pc = XC[n];
    ps = XS[n];
    // 追踪弹会跟着拐弯，每个节点各带一颗
    const chase = this.homers.length ? this.homers[0] : null;
    const h = this.scout;
    if (chase) {
      h.x = XH[n * 4];
      h.y = XH[n * 4 + 1];
      h.ux = XH[n * 4 + 2];
      h.uy = XH[n * 4 + 3];
      h.age = chase.age + step * SDT;
      h.life = chase.life - step * SDT;
      h.speed = chase.speed;
    }
    for (let k = 1; k <= L; k++) {
      const ox = px,
        oy = py;
      if (step + k <= P.exact) {
        // 眼前这一小段照引擎逐帧算：粗算差一两个像素，找到的缝可能是假的
        if (this.grazed(step + k, st, th)) return -1;
      } else {
        fine = step + k <= 14;
        advance(st, th);
        fine = false;
        if (this.struck(step + k, ox, oy)) return -1;
      }
      if (hazards && this.scorched(step + k)) return -1;
      if (chase && h.life > 0) {
        flyHomer(h, px, py);
        const dx = h.x - px,
          dy = h.y - py;
        if (step + k > this.safeUntil && dx * dx + dy * dy < 1100 && touches(dx, dy, pc, ps, 1.2)) return -1;
      }
    }
    if (wide > 0) {
      const key = ((px / wide) | 0) * 40009 + ((py / wide) | 0) * 131 + Math.round((Math.atan2(ps, pc) + 4) * 3);
      if (this.seen.has(key)) return -1;
      this.seen.add(key);
    }
    const id = this.nodes++;
    XX[id] = px;
    XY[id] = py;
    XC[id] = pc;
    XS[id] = ps;
    XP[id] = n;
    XM[id] = m;
    XL[id] = L;
    XR[id] = n === 0 ? m : XR[n];
    if (chase) {
      XH[id * 4] = h.x;
      XH[id * 4 + 1] = h.y;
      XH[id * 4 + 2] = h.ux;
      XH[id * 4 + 3] = h.uy;
    }
    return id;
  }
  /** 按引擎的算法逐帧走完第 k 步，中途有没有挨子弹。 */
  private grazed(k: number, st: number, th: number): boolean {
    const first = k * MAXB,
      end = k > this.safeUntil ? first + NEAR_N[k] : first;
    let hit = false;
    precise(true);
    for (let i = 1; i <= TICKS && !hit; i++) {
      tickExact(st, th);
      const t = (k - 1) * TICKS + i;
      for (let q = first; q < end; q++) {
        const b = NEAR_B[q];
        if (t <= B_FROM[b] * TICKS) continue;
        const j = b * (FT + 1) + t;
        const dx = FX[j] - px,
          dy = FY[j] - py;
        if (dx * dx + dy * dy > 1100) continue;
        if (touches(dx, dy, pc, ps, 0.35) || touches(FX[j - 1] - px, FY[j - 1] - py, pc, ps, 0.35)) {
          hit = true;
          break;
        }
      }
    }
    precise(false);
    return hit;
  }
  private nodes = 0;
  /**
   * 逐层搜索逃生路线：眼前的 0.4 秒每 0.1 秒换一次操作，往后放粗。每层留下几十个分得开的落点。
   * 把活到最后（或活得最久）的几条写进第 plan 行起，头一个动作各不相同。返回写了几条。
   */
  private escape(plan: number, x: number, y: number, c: number, s: number, stop: number, cap: number): number {
    const hazards = this.beams.length > 0 || this.mines.length > 0;
    this.reached = 0;
    this.nodes = 1;
    XX[0] = x;
    XY[0] = y;
    XC[0] = c;
    XS[0] = s;
    XP[0] = -1;
    const chase = this.homers.length ? this.homers[0] : null;
    if (chase) (XH[0] = chase.x), (XH[1] = chase.y), (XH[2] = chase.ux), (XH[3] = chase.uy);
    let front: number[] = [0];
    let step = 0,
      layer = 0,
      late = false;
    for (; step < K && !late; layer++) {
      const L = Math.min(K - step, layer < LAYER.length ? LAYER[layer] : 9);
      this.seen.clear();
      const turn = Math.floor(this.rand() * 9);
      const wide = step < 12 ? 4 : 8;
      const next: number[] = [];
      const room = step >= 45 ? cap * P.taper * P.taper : step >= 22 ? cap * P.taper : cap;
      for (let q = 0; q < 9 && !late; q++)
        for (let i = 0; i < front.length; i++) {
          if (next.length >= room || this.nodes >= XMAX) break;
          if ((i & 7) === 0 && performance.now() > stop) {
            late = true;
            break;
          }
          const id = this.branch(front[i], (q * 4 + i * 2 + turn) % 9, L, step, wide, hazards);
          if (id >= 0) next.push(id);
        }
      if (!next.length) break;
      front = next;
      step += L;
      this.reached = step;
    }
    if (!step) return 0;
    let rows = 0,
      used = 0;
    for (let i = front.length - 1; i >= 0 && rows < 5; i--) {
      const n = front[i];
      if (used & (1 << XR[n])) continue;
      used |= 1 << XR[n];
      const chain: number[] = [];
      for (let q = n; q > 0; q = XP[q]) chain.push(q);
      const row = (plan + rows) * K;
      let k = 0;
      for (let q = chain.length - 1; q >= 0; q--) {
        const id = chain[q];
        for (let j = 0; j < XL[id] && k < K; j++, k++) {
          ST[row + k] = (XM[id] % 3) - 1;
          TH[row + k] = ((XM[id] / 3) | 0) - 1;
        }
      }
      for (; k < K; k++) {
        ST[row + k] = 0;
        TH[row + k] = 0;
      }
      rows++;
    }
    return rows;
  }
  private scout: Homer = { x: 0, y: 0, ux: 0, uy: 0, age: 0, life: 0, speed: 0 };
  /** 激光、电磁炮扣下扳机后车会被钉住：钉住那一阵会不会挨打。返回第几步，999 = 没事。 */
  private pinnedHit(plan: number, at: number): number {
    if (!this.pinSteps) return 999;
    const i = plan * W + Math.min(K, at);
    px = PX[i];
    py = PY[i];
    pc = PC[i];
    ps = PS[i];
    for (let k = at + 1; k <= Math.min(K, at + this.pinSteps); k++) if (this.struck(k, px, py)) return k;
    // 钉住的时候站在敌人枪口里也不行
    for (let v = 0; v < NV; v++) {
      if (V_W[v] < 0.5) continue;
      for (let k = Math.max(V_FROM[v], at + 1); k <= Math.min(V_TO[v], at + this.pinSteps); k++) if (touches(VX[v * W + k] - px, VY[v * W + k] - py, pc, ps, 0)) return k + 6;
    }
    return 999;
  }
  private pinSteps = 0;
  private readyAt = 0;
  private checkStamp = 1;
  private shots: Shot[] = [];
  private price = 0;
  private burst = 0;
  /** 0 这一步打不了；1 能开枪；2 能引爆自己的破片弹。 */
  private quickMode = 0;
  private quickN = 0;
  private quickS = new Float64Array(QUICK);
  private quickT = new Float64Array(QUICK);
  private quickV = new Float64Array(QUICK);
  /** 开头这一步用 (s,t) 开、最后一帧开火，值多少；返回第几行，-1 = 不值得。 */
  private quickRow(o: BotContext, s: number, t: number): number {
    for (let i = 0; i < this.quickN; i++) if (Math.abs(this.quickS[i] - s) < 0.03 && Math.abs(this.quickT[i] - t) < 0.03) return this.quickV[i] > 0 ? i : -1;
    if (this.quickN >= QUICK) return -1;
    const i = this.quickN++;
    const me = o.self;
    this.quickS[i] = s;
    this.quickT[i] = t;
    if (this.quickMode === 2) {
      this.quickV[i] = this.burst;
      Q_FROM[i] = 999;
      return this.burst > 0 ? i : -1;
    }
    px = me.x;
    py = me.y;
    pc = Math.cos(me.angle);
    ps = Math.sin(me.angle);
    fine = true;
    advance(s, t);
    fine = false;
    const x = px,
      y = py,
      a = Math.atan2(ps, pc);
    let value = this.gainOf(o, x, y, a, TICKS) - this.price;
    if (value > 0) value += this.mateBonus(TICKS);
    this.quickV[i] = value;
    if (value <= 0) return -1;
    this.ownPath(o, i, x, y, a, TICKS);
    return i;
  }
  /** 把自己这一枪的弹道存进第 row 行，好查它会不会弹回来打到自己。 */
  private ownPath(o: BotContext, row: number, x: number, y: number, a: number, t0: number): void {
    const me = o.self;
    const special = me.powerShots > 0 ? me.power : null;
    Q_FROM[row] = 999;
    if (special && special !== 'scatter' && special !== 'rapid') return;
    trace(x, y, Math.cos(a), Math.sin(a), MUZZLE + SHELL_SPEED * K * SDT, 60);
    Q_TO[row] = sampleInto(QX, QY, row, SHELL_SPEED, t0, MUZZLE);
    if (TN > 1) Q_FROM[row] = Math.ceil((t0 + ((TS[1] - MUZZLE) * 120) / SHELL_SPEED) / TICKS);
  }
  /** 照第 plan 条开，自己第 row 行那一枪第几步弹回来打中自己。 */
  private ownHit(plan: number, row: number, until: number): number {
    const from = Q_FROM[row] + 1;
    if (from >= 999) return 999;
    const to = Math.min(until - 1, Q_TO[row], K);
    const a = row * W,
      b = plan * W;
    for (let k = from; k <= to; k++) {
      const dx = QX[a + k] - PX[b + k],
        dy = QY[a + k] - PY[b + k];
      if (dx * dx + dy * dy > 1600) continue;
      if (touches(dx, dy, PC[b + k], PS[b + k], 1.3)) return k;
      const mx = (dx + QX[a + k - 1] - PX[b + k - 1]) * 0.5,
        my = (dy + QY[a + k - 1] - PY[b + k - 1]) * 0.5;
      if (k > from && touches(mx, my, PC[b + k], PS[b + k], 1.3)) return k;
    }
    return 999;
  }
  private close: number[] = [];
  private life = 1;
  /** 自己手里是连发、散射时，近处更容易打中；开完一枪隔几步能再开。 */
  private punch = 1;
  private again = 14;
  /**
   * 照第 plan 条开，接下来 1 秒里和近处的敌人对枪，谁先对准、谁先进射程。
   * ready = 我第几步起能开火。返回预期得分：打中他的机会减去被他打中的机会。
   */
  private duel(plan: number, dead: number, ready: number, shotAt = 0): number {
    const b = plan * W;
    const last = Math.min(DUEL, dead - 1);
    let total = 0;
    for (const e of this.close) {
      const f = this.foes[e];
      const his = Math.max(1, Math.ceil(f.cooldown / SDT));
      const armed = f.ammo > 0 || f.shots > 0;
      const row = e * M * W,
        a0 = e * (DUEL + 1);
      const safe = Math.max(this.safeUntil, 0);
      const vulnerable = f.aegis > 0 || f.magnet > 0 ? Math.ceil(Math.max(f.aegis, f.magnet) / SDT) : 0;
      for (let h = 0; h < 3; h++) {
        // 他：站在原地；朝我冲过来；照现在的操作继续开。炮口什么时候转过来、开不开枪，按录像统计的机会算
        const weight = h === 0 ? 0.75 - P.charge : h === 1 ? P.charge : 0.25;
        let mineBest = 0,
          fired = 0,
          both = 1,
          value = 0,
          fade = 1,
          alive = 1;
        for (let k = 1; k <= last; k++) {
          fade *= 0.985;
          const x = PX[b + k],
            y = PY[b + k];
          let ex = f.x,
            ey = f.y;
          if (h === 1) (ex = AX[a0 + k]), (ey = AY[a0 + k]);
          else if (h === 2) (ex = EX[row + k]), (ey = EY[row + k]);
          else ALIVE[a0 + k] = alive;
          const dx = x - ex,
            dy = y - ey;
          const d2 = dx * dx + dy * dy;
          if (d2 > 155 * 155) continue;
          const d = Math.sqrt(d2);
          let mine = 0,
            theirs = 0,
            now = fired;
          if ((k >= ready || k === shotAt) && k > vulnerable) {
            const mc = PC[b + k],
              ms = PS[b + k];
            const along = -(dx * mc + dy * ms),
              side = dx * ms - dy * mc;
            if (along > 0 && side < 12 && side > -12) {
              mine = Math.min(1, this.punch * (P.back > 0 ? hitChance(ex, ey, -dx / d, -dy / d, d) : HIT_PX[d | 0]));
              if (mine <= mineBest && k !== shotAt) mine = 0;
            }
          }
          if (armed && k >= his && k > safe) {
            now = AIM[AIM_ROW[((1 + (dx * f.c + dy * f.s) / (d + 1e-6)) * 100) | 0] + k];
            if (h === 1) {
              // 冲过来的人炮口早就朝着前面了，一照面就能开火
              const met = 0.8 * AIM[AIM_ROW[((1 + (dx * AC[a0 + k] + dy * AS[a0 + k]) / (d + 1e-6)) * 100) | 0] + (k < 5 ? k : 5)];
              if (met > now) now = met;
            }
            // 他在躲子弹，或者我已经先开了一枪：炮口没对准的话，还手的机会要打折
            if ((f.busy || (shotAt > 0 && k > shotAt)) && dx * f.c + dy * f.s < 0.97 * d) now *= P.hush;
            theirs = Math.max(0, now - fired) + fired * f.again;
            if (theirs > 0.004) theirs *= Math.min(1, f.brisk * (P.back > 0 ? hitChance(x, y, dx / d, dy / d, d) : HIT_PX[d | 0]));
          }
          if (mine === 0 && theirs < 0.0015) continue;
          if (!clearLine(ex, ey, x, y)) continue;
          if (now > fired) fired = now;
          if (k === shotAt) {
            // 这一枪的好处别处算过了，这里只记他可能已经死了
            both *= 1 - mine;
            alive *= 1 - mine;
            mine = 0;
          }
          const da = mine > mineBest ? mine - mineBest : 0;
          if (da > 0) mineBest = mine;
          value += both * fade * (da * f.worth - theirs * P.duelLife * this.life);
          both *= (1 - da) * (1 - theirs);
          alive *= 1 - da;
        }
        if (h === 0) for (let k = last + 1; k <= DUEL; k++) ALIVE[a0 + k] = alive;
        total += weight * value;
      }
    }
    return total * P.duel;
  }
  /** 站进敌人枪口的险：要是我多半先把他打死，就不用那么怕。 */
  private danger(): number {
    let worst = 0,
      sum = 0;
    for (let e = 0; e < this.foes.length; e++) {
      let r = RISK_BY[e];
      if (r <= 0) continue;
      if (P.race > 0 && this.close.includes(e)) r *= 1 - P.race * (1 - ALIVE[e * (DUEL + 1) + Math.min(DUEL, RISK_AT[e])]);
      sum += r;
      if (r > worst) worst = r;
    }
    // 几个敌人的枪口同时罩着：最险的那个算足，其余打折加上
    return P.risk * Math.max(this.planRisk, worst + P.cross * (sum - worst)) * this.life;
  }
  /** 给第 plan 条开法记账：活命、风险、位置，再看要不要顺手开火。 */
  private account(plan: number, dead: number, o: BotContext): void {
    DEAD[plan] = dead;
    FIRE[plan] = 0;
    const base = this.judge(plan, dead) + BONUS[plan];
    const fight = this.close.length > 0 && P.duel > 0;
    const i = SHOT[plan];
    if (i >= 0) {
      const shot = this.shots[i];
      if (dead * TICKS <= shot.ticks) {
        ALIVE.fill(1);
        SCORE[plan] = base - this.danger();
        return;
      }
      const back = Math.min(this.ownHit(plan, QUICK + i, dead), this.pinnedHit(plan, Math.ceil(shot.ticks / TICKS)));
      const gain = shot.value * Math.pow(P.aimDecay, shot.ticks / TICKS);
      const after = (fight ? this.duel(plan, Math.min(dead, back), shot.ticks / TICKS + this.again, Math.max(1, Math.ceil(shot.ticks / TICKS))) : 0) - this.danger();
      if (back < dead) {
        DEAD[plan] = back;
        SCORE[plan] = this.judge(plan, back) + gain + after;
      } else SCORE[plan] = base + gain + after;
      return;
    }
    SCORE[plan] = base + (fight ? this.duel(plan, dead, this.readyAt) : 0) - this.danger();
    if (!this.quickMode) return;
    const row = this.quickRow(o, ST[plan * K], TH[plan * K]);
    if (row < 0) return;
    const back = Math.min(this.ownHit(plan, row, dead), this.pinnedHit(plan, 1));
    const with_ = (back < dead ? this.judge(plan, back) + BONUS[plan] : base) + this.quickV[row] + (fight ? this.duel(plan, Math.min(dead, back), 1 + this.again, 1) : 0) - this.danger();
    if (with_ > SCORE[plan]) {
      SCORE[plan] = with_;
      FIRE[plan] = this.quickV[row];
      if (back < dead) DEAD[plan] = back;
    }
  }

  // ───────────── 输出 ─────────────
  private emit(o: BotContext, plan: number, shot: Shot | null, fireNow: number, dead: number, cool: number): Decision {
    const me = o.self;
    const segments: DecisionSegment[] = [];
    let use = false;
    if (me.kit) {
      const prey = (reach: number) => this.foes.some((f) => !f.friend && !f.camo && f.aegis <= 0 && f.magnet <= 0 && f.path < reach);
      if (me.kit.type === 'aegis') use = dead <= 4 || (P.ram > 0 && this.gun > 0 && prey(200));
      else if (me.kit.type === 'magnet') use = dead <= 14 || prey(190);
      else use = dead <= 20 || this.foes.some((f) => !f.friend && f.path < 260);
    }
    if (shot) {
      const n = shot.ticks;
      const turn = wrap(shot.angle - me.angle);
      const turnTicks = Math.ceil(Math.abs(turn) / TURN - 1e-6);
      if (shot.t !== 0) {
        // 边开边转
        if (n <= TICKS) segments.push({ ticks: TICKS - 1, steer: shot.s, throttle: shot.t }, { ticks: 1, steer: shot.s, throttle: shot.t, fire: 'once' });
        else segments.push({ ticks: TICKS, steer: shot.s, throttle: shot.t });
      } else if (n <= TICKS) {
        // 这一步里转到位并开火：前面的帧转满，最后一帧补齐零头。
        const rate = n > 0 ? clamp(turn / (n * TURN), -1, 1) : 0;
        if (n > 1) segments.push({ ticks: n - 1, steer: rate });
        segments.push({ ticks: 1, steer: rate, fire: 'once' });
      } else {
        const ticks = Math.min(TICKS, Math.max(1, turnTicks > 0 ? turnTicks : n));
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
    const last = segments.length - 1;
    if (segments[last].fire && !this.clearToFire(o, segments, plan, dead)) segments[last] = { ticks: segments[last].ticks, steer: segments[last].steer, throttle: segments[last].throttle };
    if (use) segments[0] = { ...segments[0], use: 'once' };
    return { segments };
  }
  /** 扣扳机前最后一关：贴着墙转身会被墙推着走，所以逐帧算出那一刻车到底在哪、朝哪，会打到自己就先不开。 */
  private clearToFire(o: BotContext, segments: readonly DecisionSegment[], plan: number, dead: number): boolean {
    if (this.quickMode === 2) return true;
    const me = o.self;
    px = me.x;
    py = me.y;
    pc = Math.cos(me.angle);
    ps = Math.sin(me.angle);
    let ticks = 0;
    precise(true);
    for (const g of segments) for (let i = 0; i < g.ticks; i++, ticks++) tickExact(g.steer ?? 0, g.throttle ?? 0);
    precise(false);
    const x = px,
      y = py,
      c = pc,
      s = ps;
    const special = me.powerShots > 0 ? me.power : null;
    // 扣扳机前一瞬间捡到激光，打出去的就是激光
    if (special === 'laser' || o.powerups.some((p) => p.type === 'laser' && Math.hypot(p.x - x, p.y - y) < 32)) {
      // 每一炮都有一点随机偏角，弹六次以后差很远：偏角范围里都不许扫到自己
      for (const off of [0, 0.004, -0.004, 0.008, -0.008, 0.012, -0.012]) {
        const path = laserPath(x, y, c * Math.cos(off) - s * Math.sin(off), s * Math.cos(off) + c * Math.sin(off));
        if (!path || beamTouches(path, 4, 1, x, y, c, s)) return false;
      }
    }
    if (special) return true;
    const a = Math.atan2(s, c);
    trace(x, y, c, s, MUZZLE + 250, 6);
    if (this.selfHarm(x, y, a) >= 1) return false;
    if (dead < K) return true;
    this.ownPath(o, 0, x, y, a, ticks);
    return this.ownHit(plan, 0, K) >= K;
  }

  // ───────────── 读入 ─────────────
  private loadBullets(o: BotContext): void {
    NB = 0;
    this.homers = [];
    this.frags = [];
    this.myFrag = -1;
    const me = o.self;
    const add = (x: number, y: number, vx: number, vy: number, speed: number, seconds: number, owner: number, fresh: boolean, grace: number, kind: number, t0: number) => {
      if (NB >= MAXB) return;
      const horizon = Math.min(seconds, K * SDT);
      trace(x, y, vx / speed, vy / speed, speed * horizon + 0.01, 60);
      if (Math.abs(x - me.x) < 160 && Math.abs(y - me.y) < 160) sampleTicks(NB, speed, t0);
      else FX[NB * (FT + 1) + FT] = 1e6;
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
      if (b.kind === 'homing') {
        // 追着谁：离它最近的、主人的敌人（迷彩中的不算）
        const team = o.tanks[b.owner]?.team;
        let prey = -1,
          best = 1e9;
        for (const t of o.tanks) {
          if (!t.alive || t.id === b.owner || t.team === team || (t.camo && t.id !== me.id) || (t.id === me.id && me.camo)) continue;
          const d = Math.hypot(t.x - x, t.y - y);
          if (d < best) (best = d), (prey = t.id);
        }
        const homer: Homer = { x, y, ux: vx / speed, uy: vy / speed, age: b.age, life: left, speed };
        if (prey === me.id) this.homers.push(homer);
        else if (prey >= 0 && NB < MAXB) {
          const t = o.tanks[prey];
          const base = NB * W;
          BX[base] = x;
          BY[base] = y;
          let last = K;
          for (let k = 1; k <= K; k++) {
            if (homer.life <= 0) {
              last = k - 1;
              break;
            }
            flyHomer(homer, t.x, t.y);
            BX[base + k] = homer.x;
            BY[base + k] = homer.y;
          }
          B_FROM[NB] = 0;
          FX[NB * (FT + 1) + FT] = 1e6;
          B_OWN[NB] = b.bounces === 0 ? 24 : 0;
          B_TO[NB] = last;
          B_OWNER[NB] = b.owner;
          B_KIND[NB] = 1;
          NB++;
        } else add(x, y, vx, vy, speed, left, b.owner, b.bounces === 0, b.grace ?? 0, 0, 0);
        continue;
      }
      if (b.kind === 'frag') {
        const fuse = b.fuse ?? 0;
        if (b.owner === me.id) this.myFrag = o.bullets.indexOf(b);
        add(x, y, vx, vy, speed, Math.min(left, fuse), b.owner, b.bounces === 0, b.grace ?? 0, 2, 0);
        if (b.owner !== me.id && o.tanks[b.owner]?.alive && o.tanks[b.owner].team !== me.team) this.frags.push({ x, y, id: b.owner, to: B_TO[NB - 1], line: NB - 1 });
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
      add(x, y, vx, vy, speed, left, b.owner, b.bounces === 0, b.grace ?? 0, b.kind === 'shard' ? 3 : 0, 0);
    }
  }
  private addLate(x: number, y: number, ux: number, uy: number, speed: number, life: number, delay: number, owner: number): void {
    if (NB >= MAXB) return;
    trace(x, y, ux, uy, speed * life, 60);
    const t0 = delay * 120;
    sampleTicks(NB, speed, t0);
    B_TO[NB] = sampleInto(BX, BY, NB, speed, t0, 0);
    B_FROM[NB] = Math.ceil(t0 / TICKS);
    B_OWN[NB] = B_FROM[NB];
    B_OWNER[NB] = owner;
    B_KIND[NB] = 3;
    NB++;
  }

  private loadFoes(o: BotContext, begun: number): void {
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
        brisk: t.power === 'rapid' || t.power === 'scatter' ? 1.4 : 1,
        again: t.ammo + t.powerShots <= 1 && o.match.elapsed < 70 ? 0.01 : t.power === 'rapid' ? 0.2 : 0.06,
        pinned: t.charging ? t.charging.left : 0,
        cell,
        path: pathLength(me.x, me.y, cell, t.x, t.y),
        friend: t.team === me.team,
        worth: 1,
        doomed: 0,
        busy: o.bullets.some((b) => {
          if (b.owner === t.id && b.bounces === 0) return false;
          const dx = t.x - b.x,
            dy = t.y - b.y;
          if (dx * dx + dy * dy > 8600) return false;
          const l = Math.hypot(b.vx, b.vy) || 1;
          return (dx * b.vx + dy * b.vy) / l > 0 && Math.abs(dx * b.vy - dy * b.vx) / l < 22 && clearLine(b.x, b.y, t.x, t.y);
        }),
      });
    }
    const rivals = this.foes.filter((f) => !f.friend).length;
    const beam = me.power === 'laser' || me.power === 'rail';
    // 从近到远推演：最近的推满，排在后面的、离得远的少推几条，机器慢时更少
    const order = this.foes.map((_, e) => e).sort((a, b) => Math.hypot(this.foes[a].x - me.x, this.foes[a].y - me.y) - Math.hypot(this.foes[b].x - me.x, this.foes[b].y - me.y));
    for (let rank = 0; rank < order.length; rank++) {
      const e = order[rank];
      const f = this.foes[e];
      f.worth = f.friend ? -1.6 : 1 + P.prize / Math.max(1, rivals);
      if (f.shield) f.worth *= 0.35;
      if (f.camo) f.worth *= 0.15;
      const d = Math.hypot(f.x - me.x, f.y - me.y);
      let limit = d < 300 ? (rank === 0 ? M : rank === 1 ? 36 : 24) : d < 420 ? 20 : beam ? 8 : 0;
      if (rank > 0 && performance.now() - begun > 1.7) limit = Math.min(limit, 14);
      this.rollFoe(e, f, limit);
    }
  }

  private rollFoe(e: number, f: Foe, limit: number): void {
    let row = 0;
    if (limit === 0) {
      E_N[e] = 0;
      f.doomed = 0;
      return;
    }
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
      if (row >= limit) return;
      const at = begin();
      let still = 0; // 这一段操作下已经顶死不动了，后面不用再算
      for (let k = 1; k <= K; k++) {
        if (k > pin) {
          const part = k <= d1 ? 1 : 2;
          if (still !== part) {
            const ox = px,
              oy = py,
              oc = pc;
            if (part === 1) advance(s1, t1);
            else advance(s2, t2);
            still = Math.abs(px - ox) + Math.abs(py - oy) < 0.05 && Math.abs(pc - oc) < 0.002 ? part : 0;
          }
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
    // 去附近的格子
    const w = CELLS[f.cell];
    const nav = Math.min(limit >> 1, 12);
    for (let k = 0; k < 4 && row < nav; k++) {
      if (w & (1 << k)) continue;
      const to = k === 0 ? f.cell - COLS : k === 1 ? f.cell + 1 : k === 2 ? f.cell + COLS : f.cell - 1;
      for (let q = 0; q < 4 && row < nav; q++) {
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
    for (const m of MOVES) run(m[0], m[1], m[2], m[3], m[4]);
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
        // 按已有的子弹他早该死了：可他未必真死，近处补一枪照样算
        if (E_DEAD[id] < k && (!mark || k > 12)) continue;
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
    this.fillNear(x, y, id);
  }
  /** 把每一步够得着我的子弹排成一列，推演的时候只查这几颗。 */
  private fillNear(x: number, y: number, id: number): void {
    NEAR_N.fill(0);
    for (let q = 0; q < this.relevantCount; q++) {
      const b = this.relevant[q];
      const base = b * W;
      const from = Math.max(1, B_FROM[b], B_OWNER[b] === id ? Math.ceil(B_OWN[b] + 0.001) : 1),
        to = Math.min(K, B_TO[b]);
      for (let k = from; k <= to; k++) {
        const bx = BX[base + k],
          by = BY[base + k];
        const dx = bx - x,
          dy = by - y,
          reach = 3.6 * k + 44;
        if (dx * dx + dy * dy > reach * reach) continue;
        const i = k * MAXB + NEAR_N[k]++;
        NEAR_X[i] = bx;
        NEAR_Y[i] = by;
        // 上一步的位置；刚出现的子弹没有上一步
        NEAR_PX[i] = k > B_FROM[b] + 1 ? BX[base + k - 1] : 1e6;
        NEAR_PY[i] = BY[base + k - 1];
        NEAR_B[i] = b;
      }
    }
  }

  /** 敌人接下来半秒内可能打过来的子弹。 */
  private loadThreats(o: BotContext): void {
    NV = 0;
    const me = o.self;
    // 一秒内有可能贴上来的敌人，先推一遍他朝我冲过来的样子
    this.close = [];
    this.gunners = this.foes.filter((f) => !f.friend && !f.camo && f.shots > 0 && (f.power === 'laser' || f.power === 'rail'));
    const mine = cellOf(me.x, me.y);
    for (let e = 0; e < this.foes.length; e++) {
      const f = this.foes[e];
      if (f.friend || f.camo || E_N[e] === 0 || f.path > 460 || Math.hypot(f.x - me.x, f.y - me.y) > 330) continue;
      this.close.push(e);
      px = f.x;
      py = f.y;
      pc = f.c;
      ps = f.s;
      const a0 = e * (DUEL + 1);
      const pin = Math.ceil(f.pinned / SDT);
      for (let k = 0; k <= DUEL; k++) {
        if (k > pin) this.driveStep(mine, me.x, me.y, 1, -1, 0);
        AX[a0 + k] = px;
        AY[a0 + k] = py;
        AC[a0 + k] = pc;
        AS[a0 + k] = ps;
      }
    }
    this.close.sort((a, b) => this.foes[a].path - this.foes[b].path);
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
        V_W[NV] = Math.exp((-turn * TURN) / P.slow) * (1 - 0.4 * Math.min(1, cool / 66));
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
      // 快到时间了还没分出胜负，等着没有分：靠近点打
      const crowd = this.foes.filter((f) => !f.friend).length > 1;
      const goal = crowd ? P.goalMany : P.goal;
      this.goalWant = me.ammo <= 2 && time < 70 ? P.lowAmmo : time > 85 ? P.late : crowd ? P.engageMany : P.engage;
      this.goalWeight = goal;
      // 他打空了，我还有子弹：追上去
      if (time < 70 && target.ammo <= 0 && target.shots <= 0 && me.ammo >= 2 && target.path < 500) this.goalWant = Math.min(this.goalWant, 70);
      // 他的炮口没朝着我、我又打得了：趁机贴上去
      if (P.chase > 0 && target.path < 300 && !target.shield && target.aegis <= 0 && target.magnet <= 0 && !target.camo && me.cooldown < P.ready && (me.ammo >= 2 || me.powerShots > 0)) {
        const off = Math.abs(wrap(this.lookAt(target.x, target.y, me.x, me.y) - target.a));
        let go = off > P.turned || (target.busy && off > 0.3);
        if (!go && crowd && P.press > 0 && target.path < 190) {
          // 我的子弹正在他身边乱弹，他得先顾着躲：跟着子弹压上去
          let mine = 0;
          for (const b of o.bullets) if (b.owner === me.id && Math.hypot(b.x - target.x, b.y - target.y) < 110) mine++;
          go = mine >= 2 || (mine === 1 && (off > 0.35 || target.cooldown > 0.15));
        }
        if (go) (this.goalWant = 45), (this.goalWeight = goal * P.chase);
      }
    } else {
      this.goalCell = myCell;
      this.goalX = me.x;
      this.goalY = me.y;
      this.goalWant = 0;
      this.goalWeight = 0;
    }
    this.watch = target && target.path < 420 ? target : null;
    const armour = Math.max(me.aegis ?? 0, me.magnet ?? 0);
    if (target && P.ram > 0) {
      const his = Math.max(target.aegis, target.magnet);
      if (armour > 0.6 && his <= 0 && !target.camo && target.path < 80 + armour * 100 && (me.ammo > 0 || me.powerShots > 0)) {
        // 刀枪不入的这几秒：贴上去打，道具先不捡
        this.goalWant = 30;
        this.goalWeight = P.goal * P.ram;
        return;
      }
      if (his > 0.3 && armour <= 0.3 && target.path < 330) {
        this.goalWant = 330;
        this.goalWeight = P.goal * 1.5;
      }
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
        p.type === 'shield' ? (me.shield ? 0 : 1) : p.type === 'aegis' ? 0.8 : p.type === 'magnet' ? 0.7 : p.type === 'rapid' ? 0.9 : p.type === 'scatter' ? 0.8 : p.type === 'laser' ? 0.8 : p.type === 'rail' ? 0.9 : p.type === 'homing' ? 0.8 : p.type === 'frag' ? 0.6 : p.type === 'camo' ? 0.4 : 0;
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
    if (shot.t !== 0) {
      this.fill(plan, shot.s, shot.t, steps, variant === 2 ? -shot.s : 0, variant === 1 ? -shot.t : shot.t, variant === 2 ? 8 : K, 0, shot.t);
      return;
    }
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
  private roll(plan: number, x: number, y: number, c: number, s: number, o: BotContext, exact = false): number {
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
    const exactSteps = exact ? FT / TICKS : 0;
    let stuckS = 9,
      stuckT = 9;
    let tight = 0;
    for (let k = 1; k <= K; k++) {
      const ox = px,
        oy = py;
      const us = ST[ctl + k - 1],
        ut = TH[ctl + k - 1];
      if (k <= exactSteps) {
        // 逐帧：先动车，再动子弹，和引擎的先后一样
        precise(true);
        for (let i = 1; i <= TICKS; i++) {
          tickExact(us, ut);
          if (k <= aegis || k <= immune || dead < 999) continue;
          const t = (k - 1) * TICKS + i;
          for (let q = 0; q < n; q++) {
            const b = this.relevant[q];
            if (t <= B_FROM[b] * TICKS || k > B_TO[b] + 1) continue;
            if (B_OWNER[b] === myId && k <= B_OWN[b]) continue;
            const j = b * (FT + 1) + t;
            if (FX[b * (FT + 1) + FT] > 1e5) continue;
            const dx = FX[j] - px,
              dy = FY[j] - py;
            if (dx * dx + dy * dy > 1100) continue;
            if (touches(dx, dy, pc, ps, 0.35) || touches(FX[j - 1] - px, FY[j - 1] - py, pc, ps, 0.35)) dead = k;
          }
        }
        precise(false);
      } else if (us !== stuckS || ut !== stuckT) {
        const qc = pc;
        fine = k <= 14;
        advance(us, ut);
        // 顶着墙一动不动：操作不变就不用再算
        if (px === ox && py === oy && pc === qc) (stuckS = us), (stuckT = ut);
        else stuckS = 9;
      }
      PX[at + k] = px;
      PY[at + k] = py;
      PC[at + k] = pc;
      PS[at + k] = ps;
      if (dead < 999) break;
      if (k <= aegis) continue;
      if (k > immune)
        for (let i = k * MAXB, end = i + NEAR_N[k]; i < end; i++) {
          const dx = NEAR_X[i] - px,
            dy = NEAR_Y[i] - py;
          const d2 = dx * dx + dy * dy;
          if (d2 > 1600) continue;
          if (k <= exactSteps) {
            // 帧级已经查过，这里只看贴得多近
            if (tight === 0 && touches(dx, dy, pc, ps, 1.6)) tight = 1 - k / 60;
            if (near === 0 && touches(dx, dy, pc, ps, 4.5)) near = 1 - k / 90;
            continue;
          }
          if (touches(dx, dy, pc, ps, 0.9)) dead = k;
          else {
            // 半步处再查一次，别从车角漏过去
            const mx = (dx + NEAR_PX[i] - ox) * 0.5,
              my = (dy + NEAR_PY[i] - oy) * 0.5;
            if (NEAR_PX[i] < 1e5 && touches(mx, my, pc, ps, 0.9)) dead = k;
            else if (touches(dx, dy, pc, ps, 4.5)) {
              if (near === 0) near = 1 - k / 90;
              if (tight === 0 && k < 60 && touches(dx, dy, pc, ps, 2.2)) tight = 1 - k / 60;
            }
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
        if (dx * dx + dy * dy < this.mineReach) dead = k;
      }
      if (dead < 999) break;
    }
    fine = false;
    this.planNear = near + (P.tight / P.near) * tight;
    // 站进敌人枪口的风险
    let risk = 0;
    RISK_BY.fill(0);
    // 追着我的追踪弹：它跟着我这条开法拐弯
    for (let q = 0; q < this.homers.length; q++) {
      const from = this.homers[q];
      const h: Homer = { x: from.x, y: from.y, ux: from.ux, uy: from.uy, age: from.age, life: from.life, speed: from.speed };
      const until = Math.min(dead, K);
      for (let k = 1; k <= until && h.life > 0; k++) {
        const i = at + k;
        const hx = h.x,
          hy = h.y;
        flyHomer(h, PX[i], PY[i]);
        if (k <= aegis || k <= immune) continue;
        const dx = h.x - PX[i],
          dy = h.y - PY[i];
        if (dx * dx + dy * dy > 1600) continue;
        if (touches(dx, dy, PC[i], PS[i], 1.2) || touches((h.x + hx) * 0.5 - (PX[i] + PX[i - 1]) * 0.5, (h.y + hy) * 0.5 - (PY[i] + PY[i - 1]) * 0.5, PC[i], PS[i], 1.2)) {
          dead = k;
          break;
        }
      }
    }
    // 敌人的破片弹随时可能在身边炸开
    for (let q = 0; q < this.frags.length; q++) {
      const g = this.frags[q];
      const until = Math.min(dead, g.to, K);
      for (let k = Math.max(2, aegis, immune); k <= until; k += 3) {
        const dx = BX[g.line * W + k] - PX[at + k],
          dy = BY[g.line * W + k] - PY[at + k];
        const d = Math.hypot(dx, dy);
        if (d > 150) continue;
        if (DIST[cellOf(PX[at + k], PY[at + k]) * NN + cellOf(BX[g.line * W + k], BY[g.line * W + k])] > 2) continue;
        risk = Math.max(risk, 0.45 * Math.min(1, 60 / Math.max(d, 1)) * (1 - k / 110));
      }
    }
    const until = Math.min(dead, 60);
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
          let r = V_W[v] * HURRY_TICK[(k - from) * TICKS];
          const e = V_E[v];
          if (P.back > 0 && r * 2.6 > RISK_BY[e]) {
            const f = this.foes[e];
            const fx = PX[i] - f.x,
              fy = PY[i] - f.y;
            const d = Math.hypot(fx, fy) + 1e-6;
            r *= softness(PX[i], PY[i], fx / d, fy / d, d);
          }
          if (r > RISK_BY[e]) (RISK_BY[e] = r), (RISK_AT[e] = from);
          break;
        }
      }
    }
    this.planRisk = risk;
    return dead;
  }
  /** 现在引爆自己的破片弹值多少。 */
  private burstValue(o: BotContext): number {
    const b = o.bullets[this.myFrag];
    const me = o.self;
    const { shards, shardSpeed, shardLife } = WEAPONS.frag;
    stamp++;
    this.launch = TICKS;
    let harm = 0;
    const x = b.x + (b.vx * TICKS) / 120,
      y = b.y + (b.vy * TICKS) / 120;
    for (let i = 0; i < shards; i++) {
      const a = (i / shards) * Math.PI * 2;
      const ux = Math.cos(a),
        uy = Math.sin(a);
      trace(x, y, ux, uy, shardSpeed * shardLife, 8);
      for (let q = 0; q < TN; q++) {
        const t = clamp((me.x - TX[q]) * UX[q] + (me.y - TY[q]) * UY[q], 0, TS[q + 1] - TS[q]);
        if (Math.hypot(TX[q] + UX[q] * t - me.x, TY[q] + UY[q] * t - me.y) < 20) harm = me.aegis ? 0 : 0.8;
      }
      const last = sampleInto(SX, SY, 0, shardSpeed, TICKS, 0);
      for (let e = 0; e < this.foes.length; e++) this.sweepFoe(e, SX, SY, 0, 2, last, true);
    }
    const value = this.worthOfMarks() - harm;
    return value > 0.06 ? value : 0;
  }
  private beams: { step: number; path: { x: number; y: number }[]; radius: number; from: number }[] = [];

  private judge(plan: number, dead: number): number {
    let score = 0;
    if (dead < 999) score -= P.death * Math.pow(P.deathDecay, dead) * this.life;
    score -= P.near * this.planNear * this.life;
    const end = plan * W + Math.min(K, dead);
    const mid = plan * W + Math.min(K >> 1, dead);
    score += this.goalWeight * (0.6 * this.potential(PX[end], PY[end]) + 0.4 * this.potential(PX[mid], PY[mid]));
    if (P.room > 0 || P.squeeze > 0) score += this.terrain(plan, dead);
    if (P.swarm > 0) score -= P.swarm * (this.swarmAt(plan, Math.min(30, dead)) + this.swarmAt(plan, Math.min(60, dead))) * this.life;
    if (P.stance > 0 && this.close.length) {
      let sum = 0;
      for (let i = 0; i < 3; i++) {
        const k = STANCE_AT[i];
        if (k < dead) sum += STANCE_W[i] * this.stanceAt(plan, k);
      }
      score += P.stance * sum;
    }
    // 手里有激光、电磁炮的敌人：别站在他的炮口线上，尤其别顺着线站（扣扳机到出光只有 0.35 秒，横着才跑得开）
    if (P.beam > 0 && this.gunners.length) {
      let sum = 0;
      for (let i = 0; i < 3; i++) if (STANCE_AT[i] < dead) sum += STANCE_W[i] * this.exposed(plan, STANCE_AT[i]);
      score -= P.beam * sum * this.life;
    }
    // 离敌人近的时候，炮口最好已经朝着他会来的方向
    if (this.watch) {
      const i = plan * W + Math.min(12, dead),
        j = plan * W + Math.min(36, dead);
      score += this.facing(PX[i], PY[i], PC[i], PS[i]) * 0.6 + this.facing(PX[j], PY[j], PC[j], PS[j]) * 0.4;
    }
    return score;
  }
  /** 地形：离敌人近的时候，自己站得窄就亏；他站得窄，靠过去就赚。 */
  private terrain(plan: number, dead: number): number {
    const tight = this.maze!.tight;
    let total = 0;
    for (let i = 0; i < TERRAIN_AT.length; i++) {
      const at = plan * W + Math.min(TERRAIN_AT[i], dead);
      const x = PX[at],
        y = PY[at];
      const mine = tight[cellOf(x, y)];
      let sum = 0;
      for (const f of this.foes) {
        if (f.friend) continue;
        const dx = f.x - x,
          dy = f.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= 420 * 420) continue;
        const p = PERIL[Math.sqrt(d2) | 0];
        const loss = Math.min(0.6, p * mine) - p;
        sum -= P.room * loss * this.life * (f.ammo > 0 || f.shots > 0 ? 1 : 0.4);
        if (f.aegis <= 0 && f.magnet <= 0 && !f.shield) sum += P.squeeze * this.gun * p * (Math.min(4, tight[f.cell]) - 1) * f.worth;
      }
      total += TERRAIN_W[i] * sum;
    }
    return total;
  }
  /** 第 k 步时身边 110 像素里有几颗子弹。 */
  private swarmAt(plan: number, k: number): number {
    const x = PX[plan * W + k],
      y = PY[plan * W + k];
    let n = 0;
    for (let q = 0; q < this.relevantCount; q++) {
      const b = this.relevant[q];
      if (k < B_FROM[b] || k > B_TO[b]) continue;
      const dx = BX[b * W + k] - x,
        dy = BY[b * W + k] - y;
      if (dx * dx + dy * dy < 12100) n++;
    }
    return n;
  }
  /**
   * 第 k 步时和视线里的敌人谁占上风：我对准了他、他没对准我，就是好位置；反过来就是送死。
   * 数字来自录像统计：120 像素内我准他背，1.5 秒内杀他 28%、死 0.4%；我背他准，死 24%、杀 1%。
   */
  private stanceAt(plan: number, k: number): number {
    const i = plan * W + k;
    const x = PX[i],
      y = PY[i];
    let total = 0;
    for (const e of this.close) {
      const f = this.foes[e];
      // 他：一半当他站着转过来，一半当他照现在的操作开
      const row = e * M * W + k;
      const fx = (f.x + EX[row]) * 0.5,
        fy = (f.y + EY[row]) * 0.5;
      const dx = fx - x,
        dy = fy - y;
      const d = Math.hypot(dx, dy);
      if (d > 270 || d < 8) continue;
      trace(x, y, dx / d, dy / d, d, 0);
      if (TS[TN] < d - 9) continue;
      const mine = Math.acos(clamp((dx * PC[i] + dy * PS[i]) / d, -1, 1));
      const now = Math.acos(clamp(-(dx * f.c + dy * f.s) / d, -1, 1));
      const his = Math.max(0, now - P.swing * k);
      const m = clamp((0.95 - mine) / 0.75, 0, 1),
        h = clamp((0.95 - his) / 0.75, 0, 1);
      const g = d < 90 ? 1 : d < 130 ? 1 - (0.65 * (d - 90)) / 40 : d < 200 ? 0.35 - (0.22 * (d - 130)) / 70 : 0.13 * (1 - (d - 200) / 70);
      // 打空了的一方没有威胁，是活靶子
      const hh = f.ammo > 0 || f.shots > 0 ? h : 0;
      const mm = m * this.gun;
      const good = 0.27 * mm * (1 - hh) * f.worth,
        bad = 0.3 * hh * (1 - mm) * this.life;
      if (good > 0.01) total += g * good * this.punch * softness(fx, fy, dx / d, dy / d, d);
      if (bad > 0.01) total -= g * bad * f.brisk * softness(x, y, -dx / d, -dy / d, d);
    }
    return total;
  }
  /** 手里有激光、电磁炮的敌人。 */
  private gunners: Foe[] = [];
  /** 第 k 步时，在那些人的光束面前有多难躲（0～1）。 */
  private exposed(plan: number, k: number): number {
    const i = plan * W + k;
    const x = PX[i],
      y = PY[i];
    let worst = 0;
    for (const f of this.gunners) {
      const dx = f.x - x,
        dy = f.y - y;
      const d = Math.hypot(dx, dy);
      if (d < 8 || d > 620) continue;
      const rail = f.power === 'rail';
      if (!rail && !clearLine(x, y, f.x, f.y)) continue;
      // 他转过来要多久
      const off = Math.acos(clamp(-(dx * f.c + dy * f.s) / d, -1, 1)) - 0.09 * k;
      const soon = off < 0.3 ? 1 : Math.exp(-(off - 0.3));
      const along = Math.abs(dx * PC[i] + dy * PS[i]) / d;
      const v = soon * (0.35 + 0.65 * along * along) * (d > 420 ? 0.6 : 1) * (rail ? 0.6 : 1);
      if (v > worst) worst = v;
    }
    return worst;
  }
  /** 自己有没有子弹可打。 */
  private gun = 1;
  private pointer: Shot = { angle: 0, ticks: 0, value: 0, s: 0, t: 0 };
  /** 从 (x,y) 看，敌人 f 会从哪个方向过来。 */
  private bearing(x: number, y: number, f: Foe): number {
    return this.lookAt(x, y, f.x, f.y);
  }
  /** 从 (x,y) 看，(tx,ty) 那辆车会从哪个方向过来：不隔弯就是直线方向，隔弯就是他必经的下一格。 */
  private lookAt(x: number, y: number, tx: number, ty: number): number {
    let dx = tx - x,
      dy = ty - y;
    const at = cellOf(x, y),
      goal = cellOf(tx, ty);
    if (DIST[goal * NN + at] >= 2) {
      let n = NEXT[goal * NN + at];
      const m = NEXT[goal * NN + n];
      if (m % COLS === at % COLS || ((m / COLS) | 0) === ((at / COLS) | 0)) n = m;
      dx = ((n % COLS) + 0.5) * CELL - x;
      dy = (((n / COLS) | 0) + 0.5) * CELL - y;
    }
    return Math.atan2(dy, dx);
  }
  private watch: Foe | null = null;
  private facing(x: number, y: number, c: number, s: number): number {
    const f = this.watch!;
    const d = pathLength(x, y, f.cell, f.x, f.y);
    if (d > 380) return 0;
    let dx = f.x - x,
      dy = f.y - y;
    const at = cellOf(x, y);
    if (DIST[f.cell * NN + at] >= 2) {
      // 隔着弯：朝他过来要经过的那一格
      let n = NEXT[f.cell * NN + at];
      const m = NEXT[f.cell * NN + n];
      const tx = m % COLS,
        ty = (m / COLS) | 0,
        ax = at % COLS,
        ay = (at / COLS) | 0;
      if (tx === ax || ty === ay) n = m;
      dx = ((n % COLS) + 0.5) * CELL - x;
      dy = (((n / COLS) | 0) + 0.5) * CELL - y;
    }
    const l = Math.hypot(dx, dy) || 1;
    return (P.face * (dx * c + dy * s) * (1 - d / 420)) / l;
  }
  private potential(x: number, y: number): number {
    return -Math.abs(pathLength(x, y, this.goalCell, this.goalX, this.goalY) - this.goalWant) / 108;
  }

  // ───────────── 开火 ─────────────
  private ammoPrice(o: BotContext, infinite: boolean): number {
    if (infinite) return 0;
    const me = o.self;
    if (me.powerShots > 0) return 0.04;
    const a = me.ammo;
    const base = a >= 8 ? 0.002 : a === 7 ? 0.004 : a === 6 ? 0.007 : a === 5 ? 0.012 : a === 4 ? 0.022 : a === 3 ? 0.04 : a === 2 ? 0.08 : 0.14;
    const refill = ammoRefillInterval(o.match.elapsed) / 2;
    return P.ammoCost * base * refill * (a <= 4 ? P.reserve : 1);
  }
  /** 当前折线当作一枪：从第 t0 帧飞出，扫过所有车的推演，做记号。 */
  private markPath(t0: number, speed: number): void {
    const last = sampleInto(SX, SY, 0, speed, t0, MUZZLE);
    this.lastStep = last;
    const from = Math.max(1, Math.ceil(t0 / TICKS));
    for (let e = 0; e < this.foes.length; e++) this.sweepFoe(e, SX, SY, 0, from, last, true);
  }
  private worthOfMarks(): number {
    let total = 0;
    for (let e = 0; e < this.foes.length; e++) {
      const n = E_N[e];
      const f = this.foes[e];
      let hit = 0,
        rush = 0,
        nat = 0;
      for (let r = 0; r < n; r++) {
        const id = e * M + r;
        // 这种躲法早就会撞上别的子弹，不算这一枪的功劳
        if (E_HIT[id] !== stamp || (E_DEAD[id] !== 999 && E_DEAD[id] <= E_HITK[id])) continue;
        if (E_HITK[id] * SDT < f.aegis) continue;
        hit++;
        if (r < 3) nat++;
        rush += HURRY_TICK[Math.max(0, Math.min(300, Math.round(E_HITK[id] * TICKS - this.launch)))];
      }
      if (!hit && rush === 0) continue;
      if (rush > 0 && P.back > 0) rush *= this.cornered(e);
      const h0 = f.doomed,
        h = hit / n,
        h1 = Math.min(1, h0 + h);
      // 来不及躲的把握 + 把活路堵死的把握 + 碰上不会躲的
      let gain = P.quick * (rush / n) + P.trapTop * (Math.pow(h1, P.trapPow) - Math.pow(h0, P.trapPow)) + this.spray * (0.4 * h + 0.2 * nat);
      if (f.friend) gain = rush / n + 0.25 * h;
      if (f.magnet > 0.3) gain = -0.05;
      total += gain * f.worth;
    }
    return total;
  }
  /** 这一枪最早碰上敌人 e 的那一下，他身后有没有退路。 */
  private cornered(e: number): number {
    let at = -1,
      first = 999;
    for (let r = 0; r < E_N[e]; r++) {
      const id = e * M + r;
      if (E_HIT[id] === stamp && E_HITK[id] < first) (first = E_HITK[id]), (at = id);
    }
    if (at < 0 || first < 1) return 1;
    const d = MUZZLE + 15 + ((first * TICKS - this.launch) * SHELL_SPEED) / 120;
    if (d > 260) return 1;
    let ux = SX[first] - SX[first - 1],
      uy = SY[first] - SY[first - 1];
    const l = Math.hypot(ux, uy);
    if (l < 1 || l > 9) {
      ux = Math.cos(this.launchAngle);
      uy = Math.sin(this.launchAngle);
    } else (ux /= l), (uy /= l);
    return softness(EX[at * W + first], EY[at * W + first], ux, uy, Math.max(50, d));
  }
  private launchAngle = 0;
  /** 正在估的这一枪第几帧出膛。 */
  private launch = 0;
  /** 对手不会躲的把握：开局什么水平的都有，活得越久的越会躲。 */
  private spray = 0;
  /** 自己这一枪弹回来打不打得到自己（车停在原地、朝 angle）。半秒内弹回来的躲不掉，绝不开。 */
  private selfHarm(x: number, y: number, angle: number): number {
    if (TN < 2) return 0;
    const c = Math.cos(angle),
      s = Math.sin(angle);
    for (let i = 1; i < TN; i++) {
      const from = TS[i];
      if (from > MUZZLE + 240) break;
      const to = Math.min(TS[i + 1], MUZZLE + 240);
      const ax = TX[i] - x,
        ay = TY[i] - y;
      const len = to - from;
      if (!segmentTouches(ax, ay, ax + UX[i] * len, ay + UY[i] * len, 4.6, c, s)) continue;
      const t = clamp(-(ax * UX[i] + ay * UY[i]), 0, len);
      const when = (from + t - MUZZLE) / SHELL_SPEED;
      return when < 0.55 ? 4 : when < 0.9 ? 0.2 : 0.01;
    }
    return 0;
  }
  /** 激光、电磁炮：光路上在那一刻压住多少种躲法。 */
  private beamGain(x: number, y: number, angle: number, t0: number, rail: boolean): number {
    const k = Math.min(K, Math.ceil((t0 + (rail ? WEAPONS.rail.windup : WEAPONS.laser.windup) * 120) / TICKS));
    const c = Math.cos(angle),
      s = Math.sin(angle);
    const radius = rail ? WEAPONS.rail.radius : 2.7;
    if (!rail) {
      // 激光会偏一点点：偏左、正中、偏右各算一遍取平均，有一种会扫到自己就不开
      let sum = 0;
      for (const off of [0, 0.008, -0.008]) {
        const line = laserPath(x, y, c * Math.cos(off) - s * Math.sin(off), s * Math.cos(off) + c * Math.sin(off));
        if (!line || beamTouches(line, 4, 1, x, y, c, s)) return -1;
        sum += this.beamWorth(line, radius, k);
        if (off === 0 && sum <= 0) return 0;
      }
      return sum / 3;
    }
    return this.beamWorth([{ x: x + c * MUZZLE, y: y + s * MUZZLE }, { x: x + c * 1500, y: y + s * 1500 }], radius, k);
  }
  /** 光束在第 k 步扫过去，压住多少种躲法。 */
  private beamWorth(path: { x: number; y: number }[], radius: number, k: number): number {
    let total = 0;
    for (let e = 0; e < this.foes.length; e++) {
      const f = this.foes[e];
      if (f.aegis > k * SDT) continue;
      const n = E_N[e];
      let hit = 0;
      for (let r = 0; r < n; r++) {
        const i = (e * M + r) * W + k;
        if (beamTouches(path, radius, 0, EX[i], EY[i], EC[i], ES[i])) hit++;
      }
      const h = hit / Math.max(1, n);
      total += (f.friend ? h : 0.8 * h * h) * f.worth;
    }
    return total;
  }
  /** 从 (x,y) 朝 angle 开一枪值多少（不减弹药价）。 */
  private gainOf(o: BotContext, x: number, y: number, angle: number, t0: number): number {
    this.launch = t0;
    this.launchAngle = angle;
    const power = o.self.powerShots > 0 || o.self.power === 'rapid' || o.self.power === 'scatter' ? o.self.power : null;
    if (power === 'laser' || power === 'rail') return this.beamGain(x, y, angle, t0, power === 'rail');
    if (power === 'mine') {
      // 往身后丢一颗：附近有敌人、又不挡自己的路就丢
      const at = cellOf(x, y);
      if (this.maze!.exits[at] < 2 || this.maze!.trap[at] > 0) return 0;
      const bx = x - Math.cos(angle) * 22,
        by = y - Math.sin(angle) * 22;
      for (const m of o.mines) if (Math.hypot(m.x - bx, m.y - by) < 90) return 0;
      return this.foes.some((f) => !f.friend && f.path < 420) ? 0.08 : 0.05;
    }
    if (power === 'homing') {
      trace(x, y, Math.cos(angle), Math.sin(angle), MUZZLE + 190, 6);
      if (TN > 1 && TS[1] < MUZZLE + 45) return -1;
      const prey = this.foes.filter((f) => !f.friend && !f.camo).sort((a, b) => a.path - b.path)[0];
      if (!prey || prey.path > 720 || prey.path < 60) return 0;
      const harm = this.selfHarm(x, y, angle);
      // 直飞 0.9 秒后离目标的路程越近越好
      const e = TN - 1,
        d = TS[TN] - TS[e];
      const left = pathLength(TX[e] + UX[e] * d, TY[e] + UY[e] * d, prey.cell, prey.x, prey.y);
      return 0.25 - left / 3000 - harm;
    }
    stamp++;
    let harm = 0;
    if (power === 'scatter') {
      for (const off of [-0.17, 0, 0.17]) {
        trace(x, y, Math.cos(angle + off), Math.sin(angle + off), MUZZLE + 330, 6);
        if (TN > 1 && TS[1] < MUZZLE) return -1;
        harm = Math.max(harm, this.selfHarm(x, y, angle));
        this.markPath(t0, SHELL_SPEED);
      }
    } else {
      trace(x, y, Math.cos(angle), Math.sin(angle), MUZZLE + 330, 6);
      if (TN > 1 && TS[1] < MUZZLE) return -1;
      harm = this.selfHarm(x, y, angle);
      if (power === 'frag') {
        // 能飞到敌人身边再炸就值
        let close = 1e9;
        for (const f of this.foes) {
          if (f.friend) continue;
          for (let i = 0; i < TN; i++) {
            if (TS[i] > 380) break;
            const t = clamp((f.x - TX[i]) * UX[i] + (f.y - TY[i]) * UY[i], 0, TS[i + 1] - TS[i]);
            close = Math.min(close, Math.hypot(TX[i] + UX[i] * t - f.x, TY[i] + UY[i] * t - f.y));
          }
        }
        harm -= close < 30 ? 0.15 : close < 75 ? 0.1 : 0;
      }
      this.markPath(t0, SHELL_SPEED);
    }
    return this.worthOfMarks() - harm;
  }

  private scanShots(o: BotContext, cool: number, begun: number): Shot[] {
    const me = o.self;
    const price = this.price;
    const found: (Shot & { x: number; y: number })[] = [];
    const reach = me.power === 'homing' ? 900 : me.power === 'laser' || me.power === 'rail' ? 1500 : 430;
    if (me.power !== 'mine' && !this.foes.some((f) => !f.friend && Math.hypot(f.x - me.x, f.y - me.y) < reach)) return [];
    const test = (angle: number) => {
      const turn = Math.abs(wrap(angle - me.angle)) / TURN;
      const ticks = Math.max(1, Math.ceil(turn - 1e-6), cool);
      if (ticks > 110) return;
      const value = this.gainOf(o, me.x, me.y, angle, ticks) - price;
      if (value > 0) found.push({ angle: wrap(angle), ticks, value, s: 0, t: 0, x: me.x, y: me.y });
    };
    // 先看直瞄，再撒一圈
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
      // 炮口已经差不多对着了：不用转，马上就能打
      if (Math.abs(wrap(b0 - me.angle)) < 0.6) test(me.angle);
      if (Math.abs(wrap(b1 - b0)) > 0.02) {
        test(b1);
        test(b0 + wrap(b1 - b0) * 0.5);
      }
      const g = 9 / Math.max(40, d);
      test(b0 + g);
      test(b0 - g);
    }
    const N = 60;
    const offset = this.rand() * ((2 * Math.PI) / N);
    // 前面推演敌人花多了时间，也得留出一点来找枪
    const stop = Math.max(begun + this.budget * 0.6, performance.now() + 0.7);
    for (let i = 0; i < N; i++) {
      if ((i & 7) === 7 && performance.now() > stop) break;
      test(offset + (((i * 7) % N) * 2 * Math.PI) / N);
    }
    // 边开边转：不用停下来瞄
    if (me.power !== 'mine') {
      const c0 = Math.cos(me.angle),
        s0 = Math.sin(me.angle);
      for (const s of [1, -1])
        for (const t of [1, -1]) {
          if (performance.now() > stop) break;
          px = me.x;
          py = me.y;
          pc = c0;
          ps = s0;
          for (let k = 1; k <= 14; k++) {
            advance(s, t);
            if (k * TICKS < cool) continue;
            const x = px,
              y = py,
              c = pc,
              q = ps;
            const value = this.gainOf(o, x, y, Math.atan2(q, c), k * TICKS) - price;
            if (value > 0) found.push({ angle: Math.atan2(q, c), ticks: k * TICKS, value: value * 0.92, s, t, x, y });
            px = x;
            py = y;
            pc = c;
            ps = q;
          }
        }
    }
    found.sort((a, b) => b.value * Math.pow(P.aimDecay, b.ticks / TICKS) - a.value * Math.pow(P.aimDecay, a.ticks / TICKS));
    const out: Shot[] = [];
    // 把活路堵到一条不剩的那几枪，再仔细核一遍；真堵死了就排到最前面
    if (P.mate > 0 && me.powerShots <= 0) {
      let tried = 0;
      for (const s of found) {
        if (tried >= 12 || this.mateLeft <= 1 || performance.now() - begun > this.budget * 0.7) break;
        tried++;
        const base = this.gainOf(o, s.x, s.y, s.angle, s.ticks);
        if (base <= 0) continue;
        s.value += this.mateBonus(s.ticks);
      }
      found.sort((a, b) => b.value * Math.pow(P.aimDecay, b.ticks / TICKS) - a.value * Math.pow(P.aimDecay, a.ticks / TICKS));
    }
    for (const s of found) {
      if (s.value <= 0) continue;
      if (out.some((q) => q.t === s.t && Math.abs(wrap(q.angle - s.angle)) < 0.06)) continue;
      this.ownPath(o, QUICK + out.length, s.x, s.y, s.angle, s.ticks);
      out.push(s);
      if (out.length >= 7) break;
    }
    return out;
  }
}
const CHECKED = new Int32Array(MAXP),
  FLEXED = new Int32Array(MAXP);
/** 查“活路”用的几种后续开法：转、走、几步，再转、走。 */
const FLEX: readonly (readonly number[])[] = [
  [0, 1, 60, 0, 1],
  [0, -1, 60, 0, -1],
  [1, 1, 10, 0, 1],
  [-1, 1, 10, 0, 1],
  [1, -1, 10, 0, -1],
  [-1, -1, 10, 0, -1],
  [0, 0, 60, 0, 0],
  [1, 0, 11, 0, 1],
  [-1, 0, 11, 0, 1],
  [1, 0, 11, 0, -1],
  [-1, 0, 11, 0, -1],
];
/** 在哪几步看站位，各占多重。 */
const STANCE_AT = [8, 18, 32];
const STANCE_W = [0.35, 0.35, 0.3];
const FLEX_AT = 14;
const CX = new Float32Array(FLEX.length * W),
  CY = new Float32Array(FLEX.length * W),
  CC = new Float32Array(FLEX.length * W),
  CS = new Float32Array(FLEX.length * W);
const CLIVE = new Uint8Array(FLEX.length);
/** 查过的落点：同一个地方不查第二遍。 */
const POSE_KEY = new Float64Array(40),
  POSE_LOSS = new Float64Array(40);
const NEARB = new Int16Array(40);
/** 逃生搜索的节点：位置、朝向、从哪来、用的哪种操作。 */
/** 逃生搜索每层走几步，加起来是 K。 */
const LAYER = [3, 3, 3, 3, 4, 6, 6, 8, 9, 9, 9, 9];
const XMAX = 1600;
const XH = new Float32Array(XMAX * 4);
const XX = new Float32Array(XMAX),
  XY = new Float32Array(XMAX),
  XC = new Float32Array(XMAX),
  XS = new Float32Array(XMAX),
  XP = new Int16Array(XMAX),
  XR = new Int8Array(XMAX),
  XL = new Int8Array(XMAX),
  XM = new Int8Array(XMAX);
/** 每一步够得着我的子弹：位置、上一步的位置、是哪一颗。 */
const NEAR_N = new Int16Array(W);
const NEAR_X = new Float32Array(W * MAXB),
  NEAR_Y = new Float32Array(W * MAXB),
  NEAR_PX = new Float32Array(W * MAXB),
  NEAR_PY = new Float32Array(W * MAXB);
const NEAR_B = new Int16Array(W * MAXB);
const SX = new Float32Array(W),
  SY = new Float32Array(W);

/** 追踪弹往前飞一步（4 帧），追着 (tx,ty)。 */
interface Homer {
  x: number;
  y: number;
  ux: number;
  uy: number;
  age: number;
  life: number;
  speed: number;
}
function flyHomer(h: Homer, tx: number, ty: number): void {
  h.age += SDT;
  h.life -= SDT;
  if (h.age >= WEAPONS.homing.delay) {
    const from = cellOf(h.x, h.y),
      to = cellOf(tx, ty);
    let wx = tx,
      wy = ty;
    if (DIST[to * NN + from] >= 2) {
      const n = NEXT[to * NN + from];
      wx = ((n % COLS) + 0.5) * CELL;
      wy = (((n / COLS) | 0) + 0.5) * CELL;
    }
    const dx = wx - h.x,
      dy = wy - h.y;
    const err = Math.atan2(h.ux * dy - h.uy * dx, h.ux * dx + h.uy * dy);
    const lim = WEAPONS.homing.turn * SDT;
    const a = clamp(err, -lim, lim);
    const c = Math.cos(a),
      s = Math.sin(a);
    const ux = h.ux * c - h.uy * s;
    h.uy = h.uy * c + h.ux * s;
    h.ux = ux;
  }
  const len = h.speed * SDT;
  trace(h.x, h.y, h.ux, h.uy, len, 6);
  const e = TN - 1,
    d = TS[TN] - TS[e];
  h.x = TX[e] + UX[e] * d;
  h.y = TY[e] + UY[e] * d;
  h.ux = UX[e];
  h.uy = UY[e];
}

// ───────────────────────── 预热用的假局面 ─────────────────────────
let warmed = false;
function fakeWorld(round: number): BotContext {
  let v = 77 + round * 131;
  const rnd = () => {
    v = (Math.imul(v, 1103515245) + 12345) & 0x7fffffff;
    return v / 0x7fffffff;
  };
  const cols = 20,
    rows = 10;
  const cells = Array.from({ length: cols * rows }, (_, id) => {
    const x = id % cols,
      y = Math.floor(id / cols);
    return { id, x, y, walls: [y === 0, x === cols - 1, y === rows - 1, x === 0] as [boolean, boolean, boolean, boolean] };
  });
  for (const c of cells) {
    if (c.x < cols - 1 && rnd() < 0.36) c.walls[1] = cells[c.id + 1].walls[3] = true;
    if (c.y < rows - 1 && rnd() < 0.36) c.walls[2] = cells[c.id + cols].walls[0] = true;
  }
  const at = () => (Math.floor(rnd() * 6) + 0.5) * CELL;
  const tanks = Array.from({ length: 6 }, (_, id) => ({
    id,
    team: id,
    x: at() + 200,
    y: at(),
    angle: rnd() * 6 - 3,
    alive: true,
    steer: 0,
    throttle: rnd() < 0.5 ? 1 : 0,
    cooldown: 0,
    ammo: 10 - (round % 9),
    ammoProgress: 0,
    shield: false,
    power: null,
    powerTime: 0,
    powerShots: 0,
    vx: 0,
    vy: 0,
    stuck: 0,
    kills: 0,
  }));
  const bullets = Array.from({ length: 14 }, (_, i) => {
    const a = rnd() * 6.28;
    return { x: at() + 200, y: at(), vx: Math.cos(a) * 140, vy: Math.sin(a) * 140, owner: i % 6, life: 5, age: 1, bounces: 1 };
  });
  return {
    self: tanks[0],
    tanks,
    enemies: tanks.slice(1),
    bullets,
    powerups: [{ x: 96, y: 96, type: 'shield', life: 9 }],
    mines: [],
    map: { cols, rows, width: cols * CELL, height: rows * CELL, cells, walls: [], seed: '' },
    match: { round: 1, elapsed: 10 + round * 3, scores: [], kills: [], target: 0, state: 'playing' },
    random: rnd,
  } as unknown as BotContext;
}
/** 核对物理用（练习录像/physics.mjs），比赛时不会用到。 */
function setMaze(z: Maze): void {
  CELLS = z.cell;
  NODE = z.node;
  DIST = z.dist;
  NEXT = z.next;
  COLS = z.cols;
  ROWS = z.rows;
  NC = z.cols + 1;
  NN = z.n;
}
