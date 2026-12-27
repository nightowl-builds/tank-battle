import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { Decision, DecisionSegment, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';
import type { Point } from '../types.ts';

type TankView = BotContext['self'];
type Shell = BotContext['bullets'][number];
type MapView = BotContext['map'];
const PI = Math.PI, TAU = 2 * PI, TURN = 3.9, MUZZLE = 27.75;
// The rollout samples 51 slices of four physics frames. In close combat
// the bot can request a fresh observation before the first slice is over.
const STEP = 4, DT = STEP / 120, N = 51;
const { sin, cos, atan2, abs, sqrt, min, max, floor } = Math;
const clip = (x: number, a: number, b: number) => x < a ? a : x > b ? b : x;
const sq = (x: number) => x * x;
const dist = (a: Point, b: Point) => sqrt(sq(a.x - b.x) + sq(a.y - b.y));
const steeringAt = (turn: number, step: number) => Math.sign(turn) * clip(abs(turn) - step, 0, 1);
const wrap = (a: number) => a - TAU * floor((a + PI) / TAU);
const cx = (id: number) => (id % 20) * 64 + 32;
const cy = (id: number) => ((id / 20) | 0) * 64 + 32;
const cell = (x: number, y: number) => (x >> 6) + 20 * (y >> 6);
const aim = (a: Point, b: Point) => atan2(b.y - a.y, b.x - a.x);
const powerValue = {
  shield: 15, magnet: 16, aegis: 13, camo: 11, rail: 18, laser: 8,
  homing: 14, rapid: 6, scatter: 6, mine: -10, frag: 12,
};

// Distance from a round to a tank in its local frame. Treat the two tracks
// and hull as a rounded box, with a second narrower box for the gun.
function gap(dx: number, dy: number, c: number, s: number) {
  const x = c * dx + s * dy, y = abs(c * dy - s * dx);
  const u = max(0, abs(x + 0.5) - 13.5), v = max(0, y - 12);
  let d = sqrt(u * u + v * v) - 4.7;
  if (d < 4 && y < 9 && abs(x) > 10) {
    const track = sqrt(u * u + sq(max(0, 9 - y))) - 4.7;
    const hull = sqrt(sq(abs(x) - 10) + sq(max(0, y - 6))) - 5.7;
    d = min(track, hull);
  }
  if (x > 12 && y < 19) d = min(d, sqrt(sq(max(0, x - 23.7)) + sq(max(0, y - 1.7))) - 4);
  return d;
}

class Arena {
  // Vertex and edge indices use a row stride of 21. Cells use a stride of 20.
  readonly vertex = new Uint8Array(231);
  readonly vert = new Uint8Array(231);
  readonly horiz = new Uint8Array(231);
  readonly edges = new Int16Array(800).fill(-1);
  readonly degree = new Uint8Array(200);
  readonly queue = new Int16Array(200);
  readonly steps = new Int16Array(200);
  readonly prev = new Int16Array(200);
  readonly path = new Int16Array(200);
  readonly blocked = new Uint8Array(200);
  private last = -1;
  nx = 0; ny = 0;
  constructor(map: MapView) {
    for (let i = 0; i < 200; i++) {
      const w = map.cells[i].walls;
      let j = 4 * i;
      if (!w[0]) this.edges[j++] = i - 20;
      if (!w[1]) this.edges[j++] = i + 1;
      if (!w[2]) this.edges[j++] = i + 20;
      if (!w[3]) this.edges[j++] = i - 1;
      this.degree[i] = j - 4 * i;
    }
    for (const w of map.walls) {
      const i = (w.x1 >> 6) + (w.y1 >> 6) * 21;
      this.vertex[i] = 1;
      if (w.x1 === w.x2) { this.vert[i] = 1; this.vertex[i + 21] = 1; }
      else { this.horiz[i] = 1; this.vertex[i + 1] = 1; }
    }
  }

  distancesFrom(start: number, p: Int16Array) {
    p.fill(999); p[start] = 0; this.queue[0] = start;
    let end = 1;
    for (let i = 0; i < end; i++) {
      const k = this.queue[i];
      for (let j = k * 4; j < k * 4 + this.degree[k]; j++) {
        const v = this.edges[j];
        if (p[v] === 999) { p[v] = p[k] + 1; this.queue[end++] = v; }
      }
    }
  }

  search(start: number, ctx: BotContext) {
    if (this.last === start && !ctx.mines.length) return;
    this.last = ctx.mines.length ? -1 : start;
    this.blocked.fill(0);
    if (!ctx.self.aegis) for (const m of ctx.mines) {
      const k = cell(m.x, m.y);
      if (sq(m.x - cx(k)) + sq(m.y - cy(k)) < 900) this.blocked[k] = 1;
    }
    this.steps.fill(999);
    this.steps[start] = 0;
    this.queue[0] = start;
    let end = 1;
    for (let i = 0; i < end; i++) {
      const k = this.queue[i];
      for (let j = k * 4; j < k * 4 + this.degree[k]; j++) {
        const u = this.edges[j];
        if (this.steps[u] !== 999 || this.blocked[u]) continue;
        this.queue[end++] = u;
        this.steps[u] = this.steps[k] + 1;
        this.prev[u] = k;
      }
    }
  }

  // Traverse only the cells touched by a ray. Each wall has planar faces
  // and circular end caps. Return distance and retain the exact normal.
  ray(x: number, y: number, u: number, v: number, limit: number, r = 5.7): number {
    let col = x >> 6, row = y >> 6;
    const sx = u >= 0 ? 1 : -1, sy = v >= 0 ? 1 : -1;
    const ix = 1 / (abs(u) + 1e-20), iy = 1 / (abs(v) + 1e-20);
    const rx = r * ix, ry = r * iy;
    let tx = ((sx > 0 ? (col + 1) * 64 : col * 64) - x) * sx * ix;
    let ty = ((sy > 0 ? (row + 1) * 64 : row * 64) - y) * sy * iy;
    let best = limit, nx = 0, ny = 0, entry = 0;
    for (let i = 0; i < 32 && col >= 0 && col < 20 && row >= 0 && row < 10; i++) {
      const k = row * 21 + col;
      if (tx - rx < best && this.vert[k + (sx > 0 ? 1 : 0)] && tx - rx >= entry - 1e-6 && tx - rx <= ty) {
        best = max(0, tx - rx); nx = -sx; ny = 0;
      }
      if (ty - ry < best && this.horiz[k + (sy > 0 ? 21 : 0)] && ty - ry >= entry - 1e-6 && ty - ry <= tx) {
        best = max(0, ty - ry); nx = 0; ny = -sy;
      }
      const dx = col * 64 - x, dy = row * 64 - y;
      for (let j = 0; j < 4; j++) {
        if (!this.vertex[k + (j & 1) + (j > 1 ? 21 : 0)]) continue;
        const ax = dx + (j & 1) * 64, ay = dy + (j > 1 ? 64 : 0);
        const off = ax * v - ay * u;
        if (abs(off) >= r) continue;
        const p = ax * u + ay * v;
        if (p < 0 || p >= best + r) continue;
        const d = p - sqrt(max(0, r * r - off * off));
        if (d < best && d >= -1e-6) {
          best = max(0, d); nx = (d * u - ax) / r; ny = (d * v - ay) / r;
        }
      }
      if (best <= tx && best <= ty) break;
      entry = min(tx, ty);
      if (tx < ty) { col += sx; tx += 64 * ix; }
      else { row += sy; ty += 64 * iy; }
    }
    this.nx = nx; this.ny = ny;
    return best;
  }
  clear(x: number, y: number, px: number, py: number, r = 5.7) {
    const dx = px - x, dy = py - y, d = sqrt(dx * dx + dy * dy);
    return d < 0.01 || this.ray(x, y, dx / d, dy / d, d, r) >= d;
  }

  // A single track contacting the wall can rotate the vehicle about
  // its contact point. Estimate the blocked distance along the tracks,
  // then reject the pivot if the rotated pose would cut into another wall.
  pivot(x: number, y: number, c: number, s: number, length: number) {
    const dx = x - this.px, dy = y - this.py;
    const depth = sqrt(dx * dx + dy * dy);
    if (depth < 0.08) return 0;
    const forward = (dx * c + dy * s) / depth, side = (dy * c - dx * s) / depth;
    if (forward * length < 0.11 || abs(side) < 0.044) return 0;
    if (forward * 23.7 + abs(side) * 1.7 + 4.3 > abs(forward) * 13.5 + abs(side) * 12 - forward * 0.5 + 5) return 0;
    const signed = Math.sign(length) * min(abs(length), depth / abs(forward));
    const turn = Math.sign(side) * signed / 21, px = this.px, py = this.py;
    const tx = (forward > 0 ? 13 : -14) + 2 * forward, ty = Math.sign(side) * 12 + 2 * side;
    const rx = tx * c - ty * s, ry = tx * s + ty * c, C = cos(turn), S = sin(turn);
    const ax = x - c * signed + rx * (1 - C) + ry * S, ay = y - s * signed + ry * (1 - C) - rx * S;
    if (this.project(ax, ay, c * C - s * S, s * C + c * S) < -1.8) {
      this.px = px; this.py = py;
      return 0;
    }
    return turn;
  }

  // Approximate wall separation in a few arithmetic operations per pose.
  // Resolve planes with the supporting point of each part, then end caps
  // in the frame of the hull. Positive clearance denotes free space.
  px = 0; py = 0;
  project(x: number, y: number, c: number, s: number) {
    const col = x >> 6, row = y >> 6, k = col + row * 21;
    const l = col * 64, t = row * 64, ox = x, oy = y;
    const hx = 13.5 * abs(c) + 12 * abs(s) + 5, hy = 13.5 * abs(s) + 12 * abs(c) + 5;
    let clearance = 32;
    if (this.vert[k]) {
      const z = x - l - max(hx + c * 0.5, -23.7 * c + 1.7 * abs(s) + 4.3);
      if (z < 0) x -= z;
      clearance = min(clearance, z);
    }
    if (this.vert[k + 1]) {
      const z = l + 64 - x - max(hx - c * 0.5, 23.7 * c + 1.7 * abs(s) + 4.3);
      if (z < 0) x += z;
      clearance = min(clearance, z);
    }
    if (this.horiz[k]) {
      const z = y - t - max(hy + s * 0.5, -23.7 * s + 1.7 * abs(c) + 4.3);
      if (z < 0) y -= z;
      clearance = min(clearance, z);
    }
    if (this.horiz[k + 21]) {
      const z = t + 64 - y - max(hy - s * 0.5, 23.7 * s + 1.7 * abs(c) + 4.3);
      if (z < 0) y += z;
      clearance = min(clearance, z);
    }
    const east = x - l > 32, south = y - t > 32;
    if (this.vertex[k + (east ? 1 : 0) + (south ? 21 : 0)]) {
      const dx = l + (east ? 64 : 0) - x, dy = t + (south ? 64 : 0) - y;
      if (dx * dx + dy * dy < 1089) {
        const a = dx * c + dy * s, b = dy * c - dx * s;
        let u = a - clip(a, -14, 13), v = b - clip(b, -12, 12);
        let d = sqrt(u * u + v * v), z = d - 5;
        if (a > 12 && abs(b) < 12) {
          const p = max(0, a - 23.7), q = b - clip(b, -1.7, 1.7);
          const f = sqrt(p * p + q * q);
          if (f - 4.3 < z) { u = p; v = q; d = f; z = f - 4.3; }
        }
        clearance = min(clearance, z);
        if (z < 0) {
          if (d < 0.001) { x -= dx * 0.18; y -= dy * 0.18; }
          else { x += z * (u * c - v * s) / d; y += z * (u * s + v * c) / d; }
        }
      }
    }
    this.px = clip(x, 17, 1263); this.py = clip(y, 17, 623);
    return min(clearance, 32 - abs(ox - x) - abs(oy - y));
  }
}

// Sample the same time slices for all candidate drives. A slice only keeps
// shells that could get near our reachable region, regardless of our plan.
const WIDTH = 96;
class Forecast {
  count = new Uint8Array(N + 1);
  x = new Float64Array((N + 1) * WIDTH);
  y = new Float64Array((N + 1) * WIDTH);
  tickDX = new Float32Array((N + 1) * WIDTH);
  tickDY = new Float32Array((N + 1) * WIDTH);
  pad = new Float64Array((N + 1) * WIDTH);
  near = 1e5;
  approach = 100;
  imminent = false;
  threat = false;
  mine = false;
  beams = false;
  beamMargin = 100;
  frag: Shell | null = null;
  seeker: Shell | null = null;
  aegis = 0;
  field = 0;
  me!: TankView;
  add(i: number, x: number, y: number, extra: number, startX: number, startY: number) {
    const d2 = sq(x - this.me.x) + sq(y - this.me.y);
    if (d2 > sq(i * 3.8 + 79 + extra) || this.count[i] >= WIDTH) return;
    const k = i * WIDTH + (this.count[i]++);
    this.x[k] = x; this.y[k] = y; this.pad[k] = extra;
    this.tickDX[k] = (x - startX) / STEP;
    this.tickDY[k] = (y - startY) / STEP;
    if (d2 < sq(47 + extra)) {
      if (i <= 6) this.imminent = true;
      this.approach = min(this.approach, i * DT);
    }
    if (d2 < sq(i * 3.7 + 36 + extra)) this.threat = true;
  }
  reset(ctx: BotContext, map: Arena) {
    this.me = ctx.self;
    this.count.fill(0);
    this.threat = this.imminent = this.beams = this.mine = false;
    this.near = 1e5; this.approach = 100; this.frag = null; this.seeker = null;
    this.aegis = ctx.self.aegis ?? 0;
    this.field = max(this.aegis, ctx.self.magnet ?? 0);
    for (const t of ctx.tanks) if (t.alive && t.charging) {
      this.beams = this.threat = true;
      if (t.charging.left < 0.24) this.imminent = true;
    }
    for (const m of ctx.mines) if (dist(this.me, m) < 230) {
      this.mine = this.threat = true;
      if (dist(this.me, m) < 43) this.imminent = true;
    }
    for (const b of ctx.bullets) {
      const own = b.owner === ctx.self.id;
      if (own && b.primed && b.kind === 'frag') this.frag = b;
      if (own && b.held === ctx.self.id) continue;
      const d = dist(ctx.self, b), curved = b.kind === 'homing' || b.held !== undefined;
      const speed = b.kind === 'shard' ? 190 : b.kind === 'homing' ? 161 : 140;
      if (d > min(N * DT, b.life + 0.02) * (speed + 116) + 75) continue;
      if (!own || b.bounces > 0) this.near = min(this.near, d);
      if (b.kind === 'homing' && b.held === undefined && b.age > 0.71 && d < 167 &&
        !ctx.self.camo && ctx.tanks[b.owner]?.team !== this.me.team && !this.seeker &&
        !ctx.tanks.some(t => t.alive && t.team !== ctx.tanks[b.owner]?.team && t.id !== this.me.id && !t.camo && dist(b, t) < d)) {
        this.seeker = b;
        this.threat = true;
        this.imminent = d < 105 || this.imminent;
        this.approach = min(this.approach, (d - 30) / 180);
        continue;
      }
      this.trace(ctx, map, b.x, b.y, b.vx / speed, b.vy / speed, speed, own, b.bounces, b.life, b.grace ?? 0, curved ? b : null, b.fuse ?? 100, b.primed && !own ? 1 : 0, false);
    }
  }

  trace(ctx: BotContext, map: Arena, x: number, y: number, u: number, v: number, speed: number, own: boolean,
    bounces: number, life: number, grace: number, curve: Shell | null, fuse: number, primed: number, proposed: boolean) {
    let wayX = 0, wayY = 0, nextPlan = 0, left = 0, nx = 0, ny = 0;
    const end = min(N, Math.ceil(life / DT));
    const homing = curve?.kind === 'homing', held = curve?.held;
    const bends = homing ? max(0, 0.9 - curve!.age) : 10;
    for (let i = 1; i <= end; i++) {
      const time = i * DT;
      if (time > fuse + 0.01) break;
      if (homing && time > bends && held === undefined) {
        if (i >= nextPlan) {
          let best = 1e10;
          const team = ctx.tanks[curve!.owner]?.team;
          for (const t of ctx.tanks) if (t.alive && t.team !== team && !t.camo) {
            const d = sq(x - t.x) + sq(y - t.y);
            if (d >= best) continue;
            best = d; wayX = t.x; wayY = t.y;
            const k = cell(x, y);
            if (t.id === ctx.self.id && map.steps[k] > 1 && map.steps[k] < 999) {
              wayX = cx(map.prev[k]); wayY = cy(map.prev[k]);
            }
          }
          if (best === 1e10) { wayX = x + u * 50; wayY = y + v * 50; }
          nextPlan = i + 2;
        }
        const a = atan2(v, u), h = a + clip(wrap(atan2(wayY - y, wayX - x) - a), -3.5 * DT, 3.5 * DT);
        u = cos(h); v = sin(h); left = 0;
      }
      if (held !== undefined && i < 10) {
        const h = ctx.tanks[held];
        if (h) {
          const a = atan2(v, u), dir = atan2(y - h.y, x - h.x) + (curve!.spin ?? 1) * PI / 2;
          const angle = a + clip(wrap(dir - a), -9 * DT, 9 * DT);
          u = cos(angle); v = sin(angle); left = 0;
        }
      }
      const startX = x, startY = y;
      let travel = speed * DT;
      for (let j = 0; j < 5 && travel > 1e-6; j++) {
        if (left <= 0) {
          left = map.ray(x, y, u, v, (end - i + 1) * speed * DT + 2);
          nx = map.nx; ny = map.ny;
        }
        if (left > travel) { x += travel * u; y += travel * v; left -= travel; break; }
        x += left * u + nx * 0.02; y += left * v + ny * 0.02; travel -= left;
        const dot = 2 * (u * nx + v * ny);
        u -= dot * nx; v -= dot * ny;
        left = 0;
        if (++bounces > 18) return;
      }
      if ((!own || bounces > 0) && time > grace - 0.005 && time > this.field - 0.005) {
        let e = proposed ? min(7, time * 4) : 0;
        if (homing && time > bends) e += min(12, (time - bends) * 15);
        if (held !== undefined) e += min(18, time * 36);
        if (primed || time + 0.12 > fuse) e += 16;
        this.add(i, x, y, e, startX, startY);
      }
    }
  }
}

// Goal mode values: 0 hold, 1 approach, 2 collect, 3 withdraw.
interface Goal {
  x: number; y: number; angle: number; drive: number; mode: number; range: number;
}

const CUTS = [4, 8, 12, 17, 23, 31, 40, 51];
class Branch {
  previous: Branch | null = null;
  x = 0; y = 0; a = 0; cost = 0; risk = 0; error = 0; score = 0; at = 0;
  gas = 0; steer = 0; turn = 0;
}

export class ContestantBot extends AbstractPlayer {
  constructor() { super(CONTEST_PROFILE); }
  private map!: Arena;
  private danger = new Forecast();
  private ctx!: BotContext;
  private me!: TankView;
  private tick = 0;
  private start = 0;
  private phase = 0;
  private rivals: TankView[] = [];
  private friends: TankView[] = [];
  private interest: TankView | null = null;
  private visible = false;
  private nearest = 1e5;
  private advantage = 0;
  private goal: Goal = { x: 0, y: 0, angle: 0, drive: 0, mode: 0, range: 0 };
  private prevTarget = -1;
  private prevPick = -1;
  private rush = false;
  private force = 0;
  private opponent: TankView | null = null;
  private duelDistance = 1e5;
  private headingError = 0;
  private closing = false;
  private backOff = false;
  private clearPath = false;
  private nearCorner = -1;
  private alignment = 0;
  private duelAim = 0;
  private engaged = false;
  private gunReady = 0;
  private firstShot = 0;
  private breakAway = false;
  private coverFire = false;
  private herding = false;
  private losingRace = false;
  private caught = 0;
  private refX = 0;
  private refY = 0;
  private escape = 0;
  private lastFire = -1000;
  private lastAim = 0;
  private aimScore = 0;
  private shotAngle = 0;
  private shoot = false;
  private fireQuality = 0;

  private detonate = false;
  private haveCover = false;

  private support: TankView | null = null;
  private solo = false;
  private melee = false;
  private loneStart = false;
  private kite = false;
  private fallbackCell = -1;
  private pressure = new Int16Array(200);
  private refresh = 0;

  // Multi-source BFS gives the time the first opposing tank could enter
  // each cell. Penalise shortcuts through an opponent, and prefer junctions
  // where there will be more than one way out on the following turn.
  private reposition(from: number) {
    const g = this.map, p = this.pressure;
    if (this.tick >= this.refresh) {
      this.refresh = this.tick + 15;
      p.fill(999);
      let end = 0;
      for (const t of this.rivals) {
        const k = cell(t.x, t.y);
        if (p[k] !== 0) { p[k] = 0; g.queue[end++] = k; }
      }
      for (let j = 0; j < end; j++) {
        const k = g.queue[j];
        for (let i = 4 * k; i < 4 * k + g.degree[k]; i++) {
          const v = g.edges[i];
          if (p[v] === 999) { p[v] = p[k] + 1; g.queue[end++] = v; }
        }
      }
    }
    let top = -1e9, dest = from;
    for (let k = 0; k < 200; k++) {
      const n = g.steps[k];
      if (n > 5 || g.blocked[k]) continue;
      const x = cx(k), y = cy(k);
      let score = 17 * g.degree[k] - 17 * n;
      if (g.degree[k] <= 1) score -= 75;
      if (k === this.fallbackCell) score += 42;
      let minDist = 600, lines = 0;
      for (const t of this.rivals) {
        const d = sqrt(sq(t.x - x) + sq(t.y - y));
        minDist = min(minDist, d);
        score -= max(0, 250 - d) * 0.45;
        if (d < 330 && g.clear(x, y, t.x, t.y)) lines++;
      }
      score += min(minDist, 312) * 0.65 + min(p[k], 7) * 14 - lines * 37;
      score -= max(0, n + 1 - p[k]) * 29;
      let k2 = k;
      for (let j = n; j > 0; j--) {
        if (p[k2] < min(p[from], j + 2)) score -= (j <= 2 ? 63 : 36);
        k2 = g.prev[k2];
      }
      if (n === 0 && (this.nearest < 206 || this.danger.approach < 0.7)) score -= 35;
      if (score > top) { top = score; dest = k; }
    }
    this.fallbackCell = dest;
    return dest;
  }

  // Two versus two: distances from our teammate can be very different
  // from straight-line ranges across a wall. Compute a second distance
  // field and pick a fight that both of us can reach.
  private partnerRoute = new Int16Array(200);
  private partnerCell = -1;
  private gather = false;
  private assist(f: TankView) {
    const g = this.map, p = this.partnerRoute, start = cell(f.x, f.y);
    if (start !== this.partnerCell) {
      this.partnerCell = start;
      g.distancesFrom(start, p);
    }
    const m = this.me;
    let best = 1e5, range = 1e4, mine = 1e4;
    for (const e of this.ctx.tanks) if (e.alive && e.team !== m.team && !e.camo) {
      const k = cell(e.x, e.y);
      const his = 0.81 * p[k] * 64 + 0.19 * dist(f, e);
      const ours = 0.81 * g.steps[k] * 64 + 0.19 * dist(m, e);
      mine = min(mine, ours);
      const focused = his < 245 && g.clear(f.x, f.y, e.x, e.y);
      const closing = cos(f.angle - aim(f, e)) * f.throttle;
      const merit = 0.66 * his + 0.34 * ours + 0.15 * abs(his - ours) - 42 * closing -
        (focused ? 178 : 0) - (this.prevTarget === e.id ? 68 : 0) - (his < 205 ? 100 : 0);
      if (merit < best) {
        best = merit;
        this.support = e;
        range = his;
      }
    }
    this.gather = !!this.support && mine > 166 && (range <= 385 || mine > 254 || g.steps[start] < 6);
    return range;
  }

  private choosePartnerTarget() {
    this.support = null;
    this.gather = false;
    if (this.ctx.enemies.length === 2) {
      for (const f of this.ctx.tanks) if (f.alive && f.id !== this.me.id && f.team === this.me.team) {
        return this.assist(f);
      }
    }
    return 1e4;
  }

  // In a duel, the first pickup can decide a long fight. Allocate the
  // distance table only for this mode, and build a few rows per observation.
  private duelMap?: Uint8Array;
  private rows = 0;
  private hub = -1;
  private nextHub = -1;
  private collectFirst = false;

  private updateRoutes() {
    if (!this.duelMap) this.duelMap = new Uint8Array(200 * 200);
    const stop = min(200, this.rows + 6);
    for (; this.rows < stop; this.rows++) {
      this.map.distancesFrom(this.rows, this.partnerRoute);
      this.duelMap.set(this.partnerRoute, 200 * this.rows);
    }
  }

  private fleeing = false;
  private escapeGoal = -1;
  private escapeRefresh = -1;

  // A chaser with a long-lived defence can cut across a U-turn. Compare
  // arrival times along the whole escape path, not just at its end.
  private runOut(from: number, enemy: TankView) {
    const g = this.map, matrix = this.duelMap!, offset = 200 * cell(enemy.x, enemy.y);
    if (this.tick < this.escapeRefresh && this.escapeGoal !== from && this.escapeGoal >= 0)
      return this.escapeGoal;
    this.escapeRefresh = this.tick + 19;
    const lead = min(5, matrix[offset + from]);
    let best = -1e7, goal = from;
    for (let k = 0; k < 200; k++) {
      const n = g.steps[k];
      if (n > 12 || !n) continue;
      const arrival = matrix[offset + k];
      let score = 9 * min(13, arrival) + 10 * g.degree[k] - 3 * n;
      if (g.degree[k] <= 1) score -= 46;
      if (this.escapeGoal === k) score += 21;
      let v = k, incoming = 0, least = 20;
      for (let j = n; j > 0; j--) {
        const reach = matrix[offset + v], diff = reach - j;
        const prior = g.prev[v], dir = v - prior;
        if (incoming && incoming !== dir) score -= 5.3;
        incoming = dir;
        least = min(least, diff);
        if (j <= 4 && diff < lead) score -= (lead - diff) * (5 - j) * 9;
        if (j <= 3 && reach < 5 && g.clear(cx(v), cy(v), enemy.x, enemy.y)) score -= 13;
        v = prior;
      }
      score += min(lead + 1, least) * 17;
      if (score > best) { best = score; goal = k; }
    }
    this.escapeGoal = goal;
    return goal;
  }

  private staging(from: number, foe: TankView) {
    if (this.tick < this.nextHub && this.hub >= 0) return this.hub;
    this.nextHub = this.tick + 26;
    const g = this.map, matrix = this.duelMap!, enemy = 200 * cell(foe.x, foe.y);
    let top = -1e6, dest = from;
    for (let k = 0; k < 200; k++) {
      const n = g.steps[k], ahead = matrix[enemy + k];
      if (n > 10 || ahead < 4 || g.blocked[k] || g.degree[k] < 2) continue;
      let score = -n * 2.4 + g.degree[k] * 6 + min(7, ahead) * 2 + (k === this.hub ? 9 : 0);
      if (ahead <= 6 && g.clear(cx(k), cy(k), foe.x, foe.y)) score -= 38;
      let z = k;
      for (let j = n; j > 0; j--) {
        if (matrix[enemy + z] < 4) score -= 46;
        z = g.prev[z];
      }
      // Estimate how many potential spawns we could win a race to.
      const offset = 200 * k;
      for (let j = 0; j < 200; j++) {
        const p = matrix[offset + j], q = matrix[enemy + j];
        if (p < 18) score += (18 - p) * 0.045 + clip((q - p + 3) * 0.16, 0, 1);
      }
      if (score > top) { top = score; dest = k; }
    }
    this.hub = dest;
    return dest;
  }

  private strategy() {
    const ctx = this.ctx, m = this.me, g = this.map, h = this.danger;
    this.rivals.length = this.friends.length = 0;
    this.collectFirst = this.fleeing = false;
    if (ctx.tanks.length === 2 && this.rows < 200) this.updateRoutes();
    this.solo = this.kite = false;
    let nearby = 0, facing = 0, accessible = 0;
    const supportRange = this.choosePartnerTarget();
    this.nearest = 1e5;
    this.visible = false;
    this.opponent = null; this.duelDistance = 1e5;
    this.closing = this.backOff = this.engaged = this.clearPath = false;
    let best = 1e5, target: TankView | null = null;
    const armed = m.ammo > 0 || m.powerShots > 0 || ctx.match.elapsed >= 70;
    this.advantage = max(h.field, m.kit?.type === 'magnet' || m.kit?.type === 'aegis' ? 3 : 0);
    this.haveCover = this.advantage > 0.42;
    for (const t of ctx.tanks) if (t.alive && t.id !== m.id) {
      if (t.team === m.team) { this.friends.push(t); continue; }
      this.rivals.push(t);
      const d = dist(t, m), k = cell(t.x, t.y), n = g.steps[k];
      const los = d < 450 && g.clear(m.x, m.y, t.x, t.y);
      if (!t.camo && (n <= 4 || los && d < 276)) accessible++;
      if (!t.camo) {
        this.nearest = min(this.nearest, d);
        if (d < 239 && los) {
          nearby++;
          if (cos(t.angle - aim(t, m)) > 0.53 && t.ammo + t.powerShots > 0) facing++;
        }
        if (los) {
          this.visible = true;
          if (d < this.duelDistance) {
            this.opponent = t;
            this.duelDistance = d;
          }
        }
      }
      const protectedEnemy = max(t.magnet ?? 0, t.aegis ?? 0) > 0.6 || t.kit?.type === 'aegis' || t.kit?.type === 'magnet';
      const away = cos(t.angle - aim(m, t));
      const opening = !t.camo && !protectedEnemy && d < 380 && n <= 6 ?
        45 * max(0, away) + 52 * t.cooldown + (t.charging ? 41 : 0) : 0;
      // In a melee, look for a tank that is tied down by another
      // opponent. A short flanking route is worth more than a frontal duel.
      let occupied = 0;
      if (this.melee && !t.camo && !protectedEnemy && d < 480 && n <= 8) {
        for (const q of ctx.tanks) {
          if (!q.alive || q.id === t.id || q.id === m.id || q.camo) continue;
          const range = dist(q, t);
          if (range > 236 || !g.clear(t.x, t.y, q.x, q.y)) continue;
          const angle = aim(t, q);
          const dueling = cos(t.angle - angle) > 0.71 || cos(q.angle - angle) < -0.75;
          occupied = max(occupied, (236 - range) * (dueling ? 0.56 : 0.18));
        }
      }
      const score = 0.32 * d + 0.68 * min(d + 550, 64 * n) - max(0, away) * min(54, 11600 / (d + 30)) - opening - occupied
        - (los ? 45 : 0) - (t.id === this.prevTarget ? 40 : 0) + (t.camo ? 240 : 0)
        - (this.support === t ? max(0, 400 - supportRange) * 0.76 : 0)
        + (protectedEnemy ? 250 : t.shield ? 54 : 0) - (t.ammo === 0 ? 36 : 0);
      if (score < best) { best = score; target = t; }
    }
    if (this.opponent && this.duelDistance < 211) target = this.opponent;
    if (this.gather && this.support && this.duelDistance > 211 && this.nearest > 112) target = this.support;
    this.interest = target;
    this.prevTarget = target?.id ?? -1;
    const goal = this.goal;
    goal.x = m.x; goal.y = m.y;
    goal.drive = 0; goal.mode = 0; goal.angle = m.angle; goal.range = 0;
    this.rush = false;
    this.losingRace = this.coverFire = this.herding = this.breakAway = false;
    if (!target) return;
    const d = dist(m, target);
    this.clearPath = target === this.opponent;
    const targetProtected = max(target.magnet ?? 0, target.aegis ?? 0) > 0.5 || target.kit?.type === 'magnet' || target.kit?.type === 'aegis';
    const outnumbered = this.rivals.length > this.friends.length + 1;
    this.solo = this.rivals.length > 1 && !this.friends.length && this.rivals.every(t => t.team === target!.team);
    const surrounded = this.solo && (nearby > 1 || accessible >= 2 && this.duelDistance > 167 ||
      this.duelDistance > 236 && this.tick < 4200);
    // With only two starters, breaking contact does not give a third
    // player free kills. Seek a defensive item before the first duel.
    const seekCover = ctx.tanks.length === 2 && !m.shield && !m.camo && !this.haveCover &&
      m.power !== 'rapid' && m.power !== 'scatter' && m.power !== 'homing' &&
      this.tick < 10800 && (target.ammo > 0 || target.powerShots > 0 || ctx.match.elapsed >= 70);
    this.fleeing = ctx.tanks.length === 2 && this.rows === 200 && targetProtected &&
      !m.camo && !this.haveCover && m.power !== 'rail' && m.power !== 'laser';
    this.collectFirst = seekCover;
    const wary = seekCover && this.duelDistance > 195 && d > 152 || surrounded || facing >= 2 || nearby >= 3;
    this.kite = (wary || targetProtected || !armed) && !this.haveCover && !m.camo && this.tick < 13740;
    const push = armed && !targetProtected && (this.advantage > 0.7 || (m.camo?.left ?? 0) > 0.4 ||
      (m.shield && !target.shield && !this.kite) ||
      (target.ammo === 0 && !target.powerShots && d < 180 && target.ammoProgress < 0.6));
    this.rush = push;
    this.headingError = abs(wrap(aim(target, m) - target.angle));
    this.alignment = abs(wrap(aim(m, target) - m.angle));
    const foeCanShoot = (target.ammo > 0 || target.powerShots > 0 || ctx.match.elapsed >= 70) && target.power !== 'mine';
    const canAim = armed && m.power !== 'mine' && !h.frag;
    const hisTime = foeCanShoot ? max(target.cooldown, (this.headingError - 0.18) / TURN, target.charging?.left ?? 0) : 1;
    this.gunReady = canAim ? max(m.cooldown, (this.alignment - 0.16) / TURN) : 1;
    const opening = hisTime > this.gunReady - 0.017 || this.headingError > 0.92 || hisTime > 0.29;
    this.quickShot = false;
    this.engaged = this.clearPath && d < 235 && !target.camo;
    this.firstShot = hisTime;
    // Keep an opponent under pressure if a shell is bearing down on it.
    // Our own cooldown does not preclude pursuit in this case.
    if (this.engaged && !targetProtected) {
      for (const b of ctx.bullets) {
        const dx = target.x - b.x, dy = target.y - b.y;
        if (b.held !== undefined || dx * dx + dy * dy > 11236) continue;
        const along = (dx * b.vx + dy * b.vy) / 140, across = (dx * b.vy - dy * b.vx) / 140;
        if (along < -4 || abs(across) > 24) continue;
        if (along < 92 && (b.owner === m.id || along < 54)) this.coverFire = true;
      }
    }
    // Only interrupt pursuit for a shot crossing the space we would
    // drive into. This also covers a return volley during our cooldown.
    this.breakAway = false;
    if (this.engaged && d < 183 && !push && this.alignment < 1.15 && !this.haveCover && !this.loneStart) {
      const fx = (target.x - m.x) / d, fy = (target.y - m.y) / d;
      for (const b of ctx.bullets) {
        if (b.owner === m.id && !b.bounces || b.held !== undefined || b.grace && b.owner === m.id) continue;
        const x = b.x - m.x, y = b.y - m.y, approach = -(x * b.vx + y * b.vy) / 140;
        if (approach < 3 || approach > (this.melee ? 82 : 108) || x * fx + y * fy < 16 || b.vx * fx + b.vy * fy > -86) continue;
        const cross = abs(b.vx * y - b.vy * x) / 140;
        if (cross > (this.melee ? 17 : 22) || !g.clear(m.x, m.y, b.x, b.y, 5)) continue;
        this.breakAway = true;
        break;
      }
    }
    this.herding = this.engaged && canAim && !targetProtected && !this.breakAway &&
      (push || this.coverFire && (d > 86 || hisTime > 0.12) || this.headingError > 1.14 || hisTime > 0.21 && this.alignment < 1.21);
    this.losingRace = this.engaged && this.gunReady > hisTime + 0.048 && hisTime < 0.31 && !this.herding &&
      (d < 106 || this.headingError < 0.55 && d < 145);
    this.backOff = this.engaged && !push && (targetProtected || !canAim || this.losingRace && d < 147);
    this.closing = this.engaged && canAim && !targetProtected && !this.backOff && !this.breakAway &&
      (this.herding || opening || d > 102 || hisTime > 0.13 && this.alignment < 0.86);
    this.force = push ? 53 : (!armed || targetProtected ? 270 : this.closing ? 67 : (outnumbered ? 149 : 131));
    if (this.kite && !push && (!this.herding || seekCover && d > 138)) {
      this.closing = false;
      this.force = seekCover ? 302 : this.solo ? 266 : 218;
      this.backOff = this.engaged;
    }
    let px = target.x, py = target.y;
    let utility = 0, picked = -1;
    for (const p of ctx.powerups) {
      const k = cell(p.x, p.y), cost = g.steps[k], pd = dist(m, p);
      if (p.life < cost * 0.63 - 0.38 || cost > 22) continue;
      let value = powerValue[p.type] + (k === this.prevPick ? 2.8 : 0);
      if (seekCover && (p.type === 'shield' || p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo')) value += 5;
      if (this.melee && value < 10 && cost > 3 && this.nearest < 307) value -= 5;
      if (m.shield && p.type === 'shield') value -= 10;
      let enemySteps = 100;
      for (const t of this.rivals) enemySteps = min(enemySteps, dist(p, t) / 64);
      if (seekCover && this.rows === 200) {
        enemySteps = this.duelMap![200 * cell(target.x, target.y) + k];
        if (enemySteps + 2.6 < cost && pd > 170) continue;
        if (p.type !== 'mine' && enemySteps >= cost - 1) value += 5.5;
      }
      if (this.kite && this.nearest < 210 && cost > 2) {
        let first = k;
        if (cost < 999) for (let j = cost; j > 2; j--)first = g.prev[first];
        if (this.rivals.some(t => sq(t.x - cx(first)) + sq(t.y - cy(first)) < sq(155))) value -= 18;
      }
      if (this.gather && this.support && cost > 1 && pd > 95) {
        const teamGoal = cell(this.support.x, this.support.y);
        const diversion = cost + max(0, this.partnerRoute[k] - this.partnerRoute[teamGoal]) - g.steps[teamGoal];
        value -= min(15, (supportRange < 280 ? 9 : 2) + cost * 0.56 + max(0, diversion) * 0.7);
      }
      const gain = value - 0.59 * cost - max(0, cost - enemySteps - 1) * 0.61 -
        (push && d < 280 ? 12 : this.engaged && d < 179 ? 12 : d < 224 ? 4 : 0) + (pd < 95 ? 3 : 0);
      if (gain > utility) { utility = gain; px = p.x; py = p.y; picked = k; }
    }
    this.prevPick = picked;
    goal.mode = picked >= 0 ? 2 : 1;
    const from = cell(m.x, m.y), to = cell(px, py);
    const route = g.steps[to];
    const los = g.clear(m.x, m.y, px, py, 8);
    const danger = (!armed || targetProtected || this.backOff || (!push && d < this.force - 10 && los));
    if (this.fleeing && (picked < 0 || d < 313)) {
      const run = this.runOut(from, target);
      px = cx(run); py = cy(run); goal.mode = 3;
    } else if (picked < 0 && seekCover && !push && this.rows === 200 && this.nearest > 202 &&
      (this.duelDistance > 230 || !this.herding)) {
      const safe = this.staging(from, target);
      px = cx(safe); py = cy(safe); goal.mode = 3;
    } else if (picked < 0 && this.kite && !push && (!this.herding || seekCover && d > 138) &&
      (this.nearest < (seekCover ? 330 : this.solo ? 287 : 241) || route <= 4 || this.nearest < 315 && h.approach < 0.6)) {
      const hold = this.reposition(from);
      px = cx(hold); py = cy(hold); goal.mode = 3;
    } else if (picked < 0 && danger && d < 270 && (los || route < 5)) {
      let exit = from, top = -1e6;
      for (let k = 0; k < 200; k++) {
        if (g.steps[k] > 4 || g.steps[k] === 0) continue;
        let s = -17 * g.steps[k] + 5 * g.degree[k], closest = 600;
        const x = cx(k), y = cy(k);
        for (const e of this.rivals) {
          const r = sqrt(sq(e.x - x) + sq(e.y - y));
          if (r < 330 && g.clear(x, y, e.x, e.y)) s -= 42;
          closest = min(closest, r);
        }
        s += min(closest, 300);
        if (s > top) { top = s; exit = k; }
      }
      px = cx(exit); py = cy(exit); goal.mode = 3;
    }
    if (goal.mode === 1 && this.gather && this.support && this.friends.length === 1 && !this.engaged && !this.rush) {
      // If the teammate is closer than the target, take the branch
      // toward them until we can converge on the opponent.
      const f = this.friends[0], k = cell(f.x, f.y), away = g.steps[k];
      if (away > 3 && away + 1 < route && supportRange > 235) {
        px = f.x; py = f.y;
      }
    }
    const dest = cell(px, py), n = g.steps[dest];
    if (n === 999) { goal.mode = 0; return; }
    g.path[n] = dest;
    for (let i = n - 1; i >= 0; i--)g.path[i] = g.prev[g.path[i + 1]];
    let wx = cx(from), wy = cy(from);
    for (let i = min(4, n); i >= 0; i--) {
      const x = i === n ? px : cx(g.path[i]), y = i === n ? py : cy(g.path[i]);
      if (g.clear(m.x, m.y, x, y, 8) && g.clear(m.x, m.y, x, y, 21.5)) { wx = x; wy = y; break; }
    }
    if (n > 0 && (wx === cx(from) && wy === cy(from))) this.nearCorner = from;
    if (this.nearCorner === from && sq(m.x - cx(from)) + sq(m.y - cy(from)) > 90) {
      wx = cx(from); wy = cy(from);
    } else this.nearCorner = -1;
    if (this.collectFirst && goal.mode === 3 && dest === from) this.caught = this.tick + 90;
    if (this.tick >= this.caught) {
      if (sq(this.refX - m.x) + sq(this.refY - m.y) < sq(25) && this.tick - this.lastFire > 116 && !h.imminent) {
        this.escape = this.tick + 62;
      }
      this.refX = m.x; this.refY = m.y; this.caught = this.tick + 165;
    }
    if ((m.stuck > 0.15 || this.escape > this.tick) && dist(m, { x: cx(from), y: cy(from) }) > 10) {
      wx = cx(from); wy = cy(from);
    }
    goal.x = wx; goal.y = wy; goal.range = dist(m, goal);
    const angle = aim(m, goal);
    goal.drive = abs(wrap(angle - m.angle)) > (push || this.closing ? 2.53 : 1.79) ? -1 : 1;
    goal.angle = angle + (goal.drive < 0 ? PI : 0);
    if (goal.range < 5) goal.drive = 0;
  }

  private homingGoal = -1;
  private homingRoute = new Int16Array(200);

  // Value of a whole flight. A good bank shot can cross the same corridor
  // several times. Reward a second pass even when the first can be dodged.
  private flight(a: number, error: number, full: boolean): number {
    const m = this.me, g = this.map, laser = m.power === 'laser', rail = m.power === 'rail';
    const beam = laser || rail, frag = m.power === 'frag', homing = m.power === 'homing';
    let u = cos(a), v = sin(a);
    const range = rail ? 1500 : laser ? 1400 : homing ? 147 : frag ? 420 : full ? 1020 : 780;
    let x = m.x + MUZZLE * u, y = m.y + MUZZLE * v;
    if (error !== 0) { u = cos(a + error); v = sin(a + error); }
    let total = 0, best = 0, sum = 0, penalty = 0, firstTarget = 1e5;
    let blocked = 1e5, self = 1e5, ally = 1e5;
    const speed = homing ? 161 : 140;
    for (let i = 0; i <= (rail ? 0 : laser ? 6 : full ? 13 : 9); i++) {
      const len = rail ? range : g.ray(x, y, u, v, range - total);
      const nx = g.nx, ny = g.ny;
      if (i === 0 && len < 7 && !rail) return -8;
      if (i > 0) {
        const dx = m.x - x, dy = m.y - y, along = clip(u * dx + v * dy, 0, len);
        const ds = sq(dx - along * u) + sq(dy - along * v), travel = total + along;
        if (ds < 2304 && (beam || this.advantage * speed < travel + 34)) {
          if (ds < sq(beam ? 26 : 24)) {
            self = min(self, travel);
            if (!beam && travel < 106) return -3;
          }
          if (!beam) penalty += max(0, 1 - sqrt(ds) / 48) * (travel < 200 ? 1.8 : travel < 390 ? 0.65 : 0.23);
        }
      }
      for (let j = 0; j < this.friends.length; j++) {
        const f = this.friends[j];
        const dx = f.x - x, dy = f.y - y, along = clip(dx * u + dy * v, 0, len);
        const ds = sq(dx - along * u) + sq(dy - along * v), travel = total + along;
        if (ds < sq(beam ? 65 : 76)) {
          if (ds < sq(beam ? 45 : 33)) ally = min(ally, travel);
          penalty += max(0, 1 - sqrt(ds) / 76) * (beam ? 4 : travel < 180 ? 2.5 : 0.9);
        }
      }
      for (let j = 0; j < this.rivals.length; j++) {
        const t = this.rivals[j];
        const dx = t.x - x, dy = t.y - y;
        const along = clip(dx * u + dy * v, 0, len);
        const ox = dx - u * along, oy = dy - v * along;
        const d2 = ox * ox + oy * oy;
        if (d2 > 14400) continue;
        const travel = total + along, time = rail ? 0.45 : laser ? 0.35 : travel / speed;
        if (!beam && ((t.magnet ?? 0) + 0.4 > time && t.magnet || t.kit?.type === 'magnet') && d2 < 4900) {
          blocked = min(blocked, travel);
          continue;
        }
        if ((t.aegis ?? 0) > time || t.kit?.type === 'aegis' && time < 2.1) continue;
        const lead = beam ? 0.16 : min(time * 0.83, 0.28);
        const fx = dx + t.vx * lead, fy = dy + t.vy * lead;
        const p = clip(fx * u + fy * v, 0, len);
        const pred = sqrt(sq(fx - p * u) + sq(fy - p * v));
        const dd = sqrt(d2);
        let value = 0;
        if (beam) {
          const width = rail ? 27 : 18, cross = abs(cos(t.angle) * v - sin(t.angle) * u);
          const evade = max(0, 1 - cross);
          if (dd > width + 22 || pred > width + 18 || t.camo) continue;
          value = (0.54 * max(0, 1 - dd / (width + 6)) + 0.46 * max(0, 1 - pred / (width + 6))) *
            (1 + 0.45 * evade) * (1 - travel * 0.00021);
          if (i > 0 && dd < width) value += 0.1;
          if (t.charging) value += 0.45;
        } else {
          const width = frag ? 59 : min(69, 28 + time * 17);
          const centered = max(0, 1 - dd / width), moving = max(0, 1 - pred / width);
          const ratio = clip(1.05 - time, 0.2, 0.85);
          const hit = (1 - ratio) * centered + ratio * moving;
          const weight = 1.48 / (1 + 0.0026 * travel);
          value = (0.8 * hit + 0.2 * max(0, 1 - dd / 92)) * weight;
          if (dd < 17 && travel < 88) value += 0.42;
          if (dd < 19 && travel < 38) value += 1.15;
          if (travel < 62 && pred < 15) value += 0.5;
          if (t.charging && time < t.charging.left + 0.16 && dd < 18) value += 1;
          if (frag && travel > 60 && dd < 55) value += 0.47;
          if (t.camo) value *= 0.17;
          if (t.shield) value *= 0.88;
          if (travel > 140 && dd > 18 && (abs(ox) > 20 || abs(oy) > 20) &&
            !g.clear(t.x, t.y, t.x - ox, t.y - oy, 3)) value *= 0.14;
        }
        if (value > best) { best = value; firstTarget = travel; }
        sum += value;
      }
      // A homing round goes straight for the first 0.9 seconds. A shot
      // into a dead end can return from behind and follow us up a corridor.
      if (homing && total + len >= range - 0.001 && this.nearest > 165) {
        const ex = x + len * u, ey = y + len * v;
        const dx = ex - m.x, dy = ey - m.y;
        const gain = this.homingRoute[cell(m.x, m.y)] - this.homingRoute[cell(ex, ey)];
        if (i > 0 && (dx * u + dy * v < -4 && abs(dx * v - dy * u) < 33 || dx * dx + dy * dy < 4900)) return -3;
        if (m.powerTime > 1.2 && gain < 1) return -1;
        penalty -= clip(gain * 0.16, -0.25, 0.42);
      }
      total += len;
      if (total >= range - 0.001 || (!nx && !ny)) break;
      x += len * u + nx * (beam ? 0.03 : 0.02); y += len * v + ny * (beam ? 0.03 : 0.02);
      const dot = 2 * (u * nx + v * ny);
      u -= dot * nx; v -= dot * ny;
    }
    if (beam) {
      if (self < 1e4 || ally < 1e4) return -6;
      return best + (sum - best) * (rail ? 0.8 : 0.13) - penalty;
    }
    if (blocked < min(firstTarget, 465)) return -1;
    if (ally < min(firstTarget + 24, 350)) return -2;
    if (homing && self > 150 && ally > 180) return 0.86 + best * 0.6 - penalty;
    return best + min(1.45, (sum - best) * 0.54) - penalty - (self < min(firstTarget, 270) ? 0.65 : 0);
  }

  private option(a: number, ready: boolean, refine: boolean) {
    const m = this.me, g = this.map;
    const delta = wrap(a - m.angle), now = ready && abs(delta) <= TURN / 120 + 1e-8;
    if (m.power !== 'rail' && g.ray(m.x, m.y, cos(a), sin(a), MUZZLE) < MUZZLE) return;
    const full = now || refine;
    let q = this.flight(a, 0, full);
    if (q <= 0.01) return;
    if (full && m.power === 'scatter') {
      const l = this.flight(a, -0.17, true), r = m.ammo >= 3 ? this.flight(a, 0.17, true) : 0;
      q = m.ammo === 1 ? l : q + 0.36 * (l + r);
      if (l < -1 || r < -1) q -= 2;
    }
    if (now && q > this.fireQuality * 0.66) {
      const l = this.flight(a, -0.011, true), r = this.flight(a, 0.011, true);
      if ((m.power === 'rail' || m.power === 'laser') && min(l, r) < -1) return;
      q = 0.56 * q + 0.22 * (l + r);
      if (q > this.fireQuality) {
        this.fireQuality = q; this.shotAngle = a;
      }
    }
    const turnCost = abs(delta) * 0.11 + max(0, abs(delta) - m.cooldown * TURN) * 0.065;
    if (this.tick - this.lastFire < 200 && abs(wrap(a - this.lastShotAngle)) < 0.093 && this.nearest > 121) q *= 0.73;
    const merit = q / (1 + turnCost) - 0.085 * abs(delta);
    if (merit > this.aimScore) { this.aimScore = merit; this.lastAim = a; }
  }

  // In a face-to-face fight the centre of the target can be a bad lead
  // point. Estimate time to the near edge, and limit extrapolation if the
  // tracks are already bringing the opponent against a wall.
  private intercept(t: TankView) {
    const m = this.me, g = this.map;
    const dx = t.x - m.x, dy = t.y - m.y, d = this.duelDistance;
    const speed = m.power === 'homing' ? 161 : 140;
    const vel = min(109, sqrt(t.vx * t.vx + t.vy * t.vy));
    let vx = t.vx, vy = t.vy;
    if (vel > 0.1) {
      const a = atan2(t.vy, t.vx);
      vx = cos(a) * vel; vy = sin(a) * vel;
    }
    const turn = clip(this.alignment / TURN, 0, 0.12);
    let time = max(0, (d - MUZZLE - 18) / speed);
    let px = dx, py = dy;
    for (let i = 0; i < 3; i++) {
      const dt = min(0.33, time + turn) * (time < 0.24 ? 0.92 : time < 0.47 ? 0.78 : 0.54);
      px = dx + vx * dt; py = dy + vy * dt;
      time = max(0, (sqrt(px * px + py * py) - MUZZLE - 18) / speed);
    }
    if (vel > 1) {
      g.project(m.x + px, m.y + py, cos(t.angle), sin(t.angle));
      px = g.px - m.x; py = g.py - m.y;
    }
    this.duelAim = atan2(py, px);
    if (!g.clear(m.x, m.y, m.x + px, m.y + py, 5.7)) this.duelAim = atan2(dy, dx);
    if (m.power === 'scatter' && m.ammo === 1) this.duelAim += 0.152;
    return this.duelAim;
  }

  // A tank can expose a track or a gun around a corner while the
  // centre-to-centre ray is blocked. Search the visible part of its pose
  // and favour the first angle with a short, well-centred interception.
  private closeAngle = 0;
  private quickShot = false;
  private edgeShot(t: TankView, d: number, ready: boolean) {
    const g = this.map, m = this.me;
    const c = cos(t.angle), s = sin(t.angle);
    const center = aim(m, t);
    const lead = clip((d - 48) / 140, 0, 0.27);
    const target = this.engaged ? this.duelAim : atan2(t.y - m.y + lead * t.vy * 0.67, t.x - m.x + lead * t.vx * 0.67);
    const speed = m.power === 'homing' ? 161 : 140;
    const scatter = m.power === 'scatter' && m.ammo === 1;
    let score = -1e6, now = -1e6, best = center, fire = m.angle;
    for (let k = 0; k < 16; k++) {
      const dir = k === 0 ? m.angle : k === 1 ? m.angle - TURN / 120 : k === 2 ? m.angle + TURN / 120 :
        k === 3 ? target : k === 4 ? center : target + ((k & 1) ? 1 : -1) * ((k - 3) >> 1) * 4.5 / d;
      const turn = abs(wrap(dir - m.angle));
      if (k < 3 && (!ready || abs(wrap(dir - center)) * d > 34)) continue;
      const u = cos(dir), v = sin(dir);
      const dx = t.x - m.x, dy = t.y - m.y;
      const length = g.ray(m.x, m.y, u, v, d + 44);
      if (length < MUZZLE + 0.6) continue;
      const along = dx * u + dy * v;
      if (along < 31) continue;
      if (length < along - 28) continue;
      const off = dy * u - dx * v;
      const cut = clip((along - 45) / speed + turn / 3.9, 0, 0.29);
      const drift = (t.vy * u - t.vx * v) * cut;
      const time = max(0, (along - 46) / speed);
      // The unperturbed shell and one against continued motion.
      const far = min(length - 0.1, along);
      let margin = 100, leadMargin = 100, contact = 100;
      for (let j = 0; j <= 5; j++) {
        const len = max(MUZZLE, far - j * 5);
        const x = len * u - dx, y = len * v - dy;
        const miss = gap(x, y, c, s);
        const age = (len - MUZZLE) / speed;
        if (miss < 0) contact = age;
        if (miss < margin) margin = miss;
        const dt = min(0.28, age);
        leadMargin = min(leadMargin, gap(x - t.vx * dt, y - t.vy * dt, c, s));
      }
      if (min(margin, leadMargin) >= 0) continue;
      const aimError = abs(off + 0.7 * drift);
      let value = 0.5 * clip(3 - margin, -6, 9) + 0.4 * clip(3 - leadMargin, -6, 9) - 0.25 * aimError;
      if (contact < 0.064 && margin < -0.8) value += 6;
      if (contact < 0.025 && margin < 0) value += 9;
      value -= 2 * time + 0.35 * abs(off);
      if (k < 3 && value > now) { now = value; fire = dir; }
      value -= turn * 2.7;
      if (value > score) { best = dir; score = value; }
    }
    if (score > -1) {
      this.closeAngle = best;
      this.quickShot = true;
      if (this.engaged) this.duelAim = best;
    }
    if (!ready || scatter || now < max(d < 68 ? 0.35 : 2, score - (d < 71 ? 5.8 : 2.1))) return false;
    if (m.camo && m.camo.left > 0.25 && d > 82) return false;
    if (d > 101 && this.closing && t.cooldown > 0.25 && this.alignment < 0.85) return false;
    for (const f of this.friends) {
      const x = f.x - m.x, y = f.y - m.y;
      const along = x * cos(fire) + y * sin(fire);
      if (along > 0 && along < d + 9 && abs(x * sin(fire) - y * cos(fire)) < 35) return false;
    }
    this.shotAngle = fire; this.shoot = true;
    this.aimScore = 1.6; this.fireQuality = 2;
    return true;
  }

  private gun() {
    const m = this.me, h = this.danger, ctx = this.ctx;
    const available = m.cooldown <= 1 / 120 && (m.ammo > 0 || m.powerShots || ctx.match.elapsed >= 70);
    const last = this.lastAim;
    const fight = this.engaged && this.opponent && !this.opponent.magnet && !this.opponent.aegis &&
      this.opponent.kit?.type !== 'magnet' && this.opponent.kit?.type !== 'aegis' &&
      m.power !== 'rail' && m.power !== 'laser';
    if (fight) this.intercept(this.opponent!);
    this.aimScore = this.fireQuality = 0;
    this.shoot = this.detonate = false;
    const enemy = this.interest;
    if (!enemy || m.charging) return;
    if (m.power === 'homing') {
      const k = cell(enemy.x, enemy.y);
      if (this.homingGoal !== k) {
        this.homingGoal = k;
        this.map.distancesFrom(k, this.homingRoute);
      }
    }
    if (h.frag) {
      const b = h.frag, d = dist(m, b);
      let closest = 1e4;
      for (const t of this.rivals) if (!t.camo && !t.magnet && !t.aegis && this.map.clear(t.x, t.y, b.x, b.y, 3)) {
        closest = min(closest, dist(t, b));
      }
      const clear = this.haveCover || d > 183 || (d > 82 && !this.map.clear(m.x, m.y, b.x, b.y, 3));
      const clean = this.friends.every(t => dist(t, b) > 110);
      this.detonate = !!(m.cooldown <= 1 / 120 && clean && (clear && closest < 82 || d > 118 && closest < 49 || closest < 28 && d > 75));
      return;
    }
    if (m.power === 'mine') {
      this.detonate = !!(available && !m.camo && this.friends.every(f => dist(m, f) > 85)
        && this.ctx.mines.every(p => dist(m, p) > 40) && (this.goal.drive >= 0 || m.powerTime < 10.5));
      return;
    }
    if (this.fleeing) return;
    if (!m.ammo && !m.powerShots && m.ammoProgress < 0.7 && ctx.match.elapsed < 70) return;
    if (this.collectFirst && !m.powerShots && !this.engaged && this.nearest > 143) return;
    if (this.collectFirst && this.goal.mode === 2 && this.nearest > 187 && !m.powerShots) return;
    if (this.nearest > 254 && !m.powerShots && !this.kite && ctx.match.elapsed < 58) return;
    if (this.nearest > 362 && !m.powerShots) return;
    const ready = !!available;
    const quick = m.power === 'rapid', rail = m.power === 'rail', laser = m.power === 'laser';
    const a = m.angle;
    if (!rail && !laser && (!this.engaged || this.duelDistance < 68) && this.nearest < 122 && enemy && !enemy.aegis && !enemy.magnet && !enemy.camo &&
      enemy.kit?.type !== 'magnet' && enemy.kit?.type !== 'aegis' && dist(m, enemy) < 122) {
      if (this.edgeShot(enemy, dist(m, enemy), ready)) return;
    }
    const conserving = !m.powerShots && !this.haveCover && ctx.match.elapsed < 68 &&
      ((m.ammo <= 1 && this.duelDistance > 124) || (m.ammo <= 2 && this.duelDistance > 158 && ctx.match.elapsed < 54) ||
        (m.ammo <= 4 && this.nearest > 192 && ctx.match.elapsed < 38));
    const hold = fight && !quick && this.closing && this.opponent && this.duelDistance > (this.herding ? 64 : 113) &&
      this.duelDistance < 212 && this.alignment < 1.48 && !m.powerShots &&
      (this.duelDistance < (this.melee ? 84 : 117) || this.opponent.vx * (m.x - this.opponent.x) + this.opponent.vy * (m.y - this.opponent.y) > -55 * this.duelDistance);
    // With a live close target the controller already tracks its lead.
    // Avoid tracing banks during a cooldown or a deliberate hold.
    if (fight && (!ready || hold) && this.duelDistance < 181 && !this.quickShot) {
      this.lastAim = this.duelAim;
      this.aimScore = 0.94;
      return;
    }
    if (ready && fight && !hold && this.opponent && this.duelDistance < 167) {
      const delta = wrap(this.duelAim - a);
      const dir = a + clip(delta, -TURN / 120, TURN / 120);
      const error = abs(wrap(dir - this.duelAim));
      const d = this.duelDistance;
      const width = m.power === 'scatter' && m.ammo > 1 ? 21 : 13;
      const margin = d < 56 ? width + 1 : d < 65 ? width * 0.63 : d < 77 ? width * 0.48 : d < 115 ? width * 0.35 : width * 0.49;
      const room = this.map.ray(m.x, m.y, cos(dir), sin(dir), d + 25);
      const travel = max(0, d - 47);
      if (room > max(MUZZLE + 4, d - 16) && error * d < margin && (!m.camo || d < 91 || m.camo.left < 0.26)) {
        let safe = true;
        for (const f of this.friends) {
          const x = f.x - m.x, y = f.y - m.y, p = x * cos(dir) + y * sin(dir);
          if (p > 0 && p < d + 10 && abs(x * sin(dir) - y * cos(dir)) < 35) safe = false;
        }
        if (safe && (d < 99 || this.flight(dir, 0, true) > 0.26)) {
          this.shoot = true; this.shotAngle = dir; this.aimScore = 1.36; this.fireQuality = 2 - 0.007 * travel;
          return;
        }
      }
    }
    if (ready) {
      this.option(a, true, false);
      this.option(a + TURN / 120, true, false);
      this.option(a - TURN / 120, true, false);
    }
    const full = m.cooldown < 0.16;
    this.option(last, ready, true);
    this.option(last + 0.037, ready, false); this.option(last - 0.037, ready, false);
    for (const t of this.rivals) {
      if (t.camo) continue;
      const d = dist(m, t), alpha = aim(m, t);
      const lead = rail ? 0.13 : laser ? 0.14 : clip((d - 43) / 151, 0, 0.32);
      const beta = atan2(t.y - m.y + lead * t.vy, t.x - m.x + lead * t.vx);
      this.option(alpha, ready, true);
      this.option(beta, ready, true);
      if (!rail) { this.option(alpha - 0.11, ready, false); this.option(alpha + 0.11, ready, false); }
    }
    if (!rail) {
      const trials = this.phase < 4 ? 12 : full ? (laser ? 56 : 41) : 23;
      const roll = (this.phase * 0.381966) % 1;
      for (let i = 0; i < trials; i++) {
        if ((i & 7) === 0 && performance.now() - this.start > 1.25) break;
        this.option(a + TAU * (i + roll) / trials, ready, false);
      }
      const b = this.lastAim;
      if (full && this.aimScore > 0.15) for (const off of [-0.017, 0.017, -0.065, 0.065]) this.option(b + off, ready, true);
    }
    if (fight && this.opponent && this.duelDistance < 181 && this.aimScore < 1.6 && !this.shoot) {
      this.aimScore = max(this.aimScore, 0.94);
      this.lastAim = this.duelAim;
    }
    if (!ready || hold || conserving) return;
    if (!this.engaged && !m.powerShots && !quick && !this.kite && !this.visible &&
      ctx.match.elapsed < 62 && this.nearest > 122 && this.fireQuality < 1.71) return;
    let required = ctx.match.elapsed >= 70 ? 0.26 : 0.43 + max(0, 7 - m.ammo) * 0.085;
    if (!this.kite && ctx.match.elapsed < 41 && this.nearest > 225) required += 0.19;
    if (m.power === 'frag') required = 0.59;
    if (m.power === 'homing') required = 0.65;
    if (quick) required -= 0.06;
    if (m.camo && m.camo.left > 0.28 && !rail && !laser) required = this.nearest > 106 ? 1.95 : 1.04;
    if (rail || laser) {
      if ((h.approach < (rail ? 0.64 : 0.53) || this.nearest < 108 && this.visible) && !this.haveCover && !m.shield) return;
      required = m.powerTime > 2 ? (rail ? 0.66 : 0.57) : 0.33;
    }
    if (this.fireQuality >= required && (this.fireQuality >= this.aimScore * 0.73 ||
      this.fireQuality > 1.27 || (this.visible && this.nearest < 123 && this.fireQuality > 0.75))) {
      this.shoot = laser || rail || m.power === 'homing' || this.nearest < 340;
      if (this.nearest > 250 && m.ammo <= 5 && ctx.match.elapsed < 60 && !m.powerShots) this.shoot = false;
      if (!this.kite && !m.powerShots && !quick && !this.engaged && this.nearest < 198 &&
        this.interest && this.map.steps[cell(this.interest.x, this.interest.y)] <= 2 && this.fireQuality < 1.48) this.shoot = false;
      if (fight && this.duelDistance < 150 && abs(wrap(this.duelAim - this.shotAngle)) * this.duelDistance > 7) this.shoot = false;
    }
  }

  private desire = 0;
  private focus = 0;
  private orient = 0;
  private move = 0;
  private pace = 0;
  private steerPlan = new Float64Array(N);
  private drivePlan = new Float64Array(N);
  private bestSteer = new Float64Array(N);
  private bestDrive = new Float64Array(N);
  private best = 1e12;
  private costRisk = 0;

  private lastShotAngle = 0;
  private fallback = false;

  // A wall that blocks a shot between the two tank centres may still
  // leave a track or muzzle exposed. For each close enemy store the first
  // firing lane past either side of the obstruction. The rollouts then
  // price exposure to these lanes as the enemy finishes turning.
  private portCount = 0;
  private ports = new Float64Array(60);
  private cornerLanes() {
    this.portCount = 0;
    const g = this.map, m = this.me;
    if (this.nearest > 132 || this.advantage > 0.56 || m.camo || m.shield) return;
    for (const e of this.rivals) {
      if (e.camo || e.cooldown > 0.33 || e.charging || e.power === 'mine' ||
        e.power === 'rail' || e.power === 'laser' || !e.ammo && !e.powerShots) continue;
      const d = dist(m, e);
      if (d > 132 || g.clear(e.x, e.y, m.x, m.y, 5.7)) continue;
      const a = aim(e, m);
      if (abs(wrap(e.angle - a)) > 1.91) continue;
      const ourTurn = max(0, abs(wrap(a + PI - m.angle)) - 0.18) / TURN;
      const ourTime = (m.ammo || m.powerShots) && m.power !== 'mine' && !this.danger.frag ?
        max(m.cooldown, ourTurn) : 1;
      const window = min(this.melee ? 0.24 : 0.38, ourTime + 0.035);
      for (let side = -1; side <= 1; side += 2) {
        for (let j = 1; j <= 13; j++) {
          const dir = a + side * j * 2.8 / d;
          const ready = max(e.cooldown, abs(wrap(dir - e.angle)) / TURN);
          if (ready > window) continue;
          const u = cos(dir), v = sin(dir), length = g.ray(e.x, e.y, u, v, d + 75);
          if (length < max(28, d - 15)) continue;
          const k = this.portCount * 6;
          this.ports[k] = e.x; this.ports[k + 1] = e.y;
          this.ports[k + 2] = u; this.ports[k + 3] = v;
          this.ports[k + 4] = length; this.ports[k + 5] = ready;
          this.portCount++;
          break;
        }
      }
    }
  }

  private angleRisk(t: number, x: number, y: number, c: number, s: number) {
    let risk = 0;
    const p = this.ports;
    for (let k = 0; k < this.portCount * 6; k += 6) {
      const dx = x - p[k], dy = y - p[k + 1], u = p[k + 2], v = p[k + 3];
      const along = clip(dx * u + dy * v, MUZZLE, p[k + 4]);
      const arrive = p[k + 5] + max(0, along - 46) / 140;
      if (arrive > t + 0.21) continue;
      const margin = gap(along * u - dx, along * v - dy, c, s);
      if (margin > 10) continue;
      const danger = clip(1.05 - 2.1 * (arrive - t), 0.3, 1) / (1 + 1.8 * arrive);
      risk = max(risk, danger * (0.32 * sq(10 - max(-7, margin)) + (margin < 0 ? 14 : 0)));
    }
    return risk;
  }

  private targetControl() {
    const m = this.me, goal = this.goal;
    if (this.fleeing && goal.mode === 3) {
      this.fallback = false;
      this.focus = 0;
      this.desire = goal.angle;
      this.orient = 21;
      this.pace = goal.drive;
      this.move = 4;
      return;
    }
    const beam = m.power === 'rail' || m.power === 'laser';
    let threshold = 0.36;
    if (m.ammo <= 3 && !m.powerShots && this.ctx.match.elapsed < 70) threshold = 0.51;
    if (m.ammo <= 4 && !m.powerShots && this.ctx.match.elapsed < 54) threshold += 0.18 * (5 - m.ammo);
    if (this.nearest > 184) threshold += (this.kite ? 0.003 : 0.009) * (this.nearest - 184);
    if (!this.engaged && this.tick - this.lastFire < 41) threshold += 0.45;
    if (!this.visible && this.goal.mode === 1) threshold += 1.12;
    if (this.nearest > 305) threshold += 0.017 * (this.nearest - 305);
    if (m.cooldown > 0.22) threshold += 0.45;
    if (goal.mode === 2) threshold += this.nearest < 170 ? 0.68 : 1.55;
    if (goal.mode === 3) threshold += 0.32;
    if (this.rush) threshold += 0.24;
    if (this.nearest < 135 && this.visible) threshold = 0.43;
    if (beam) threshold = 0.25;
    if (m.power === 'homing' && goal.mode === 1) threshold = 0.34;
    if (m.camo && m.camo.left > 0.38 && this.nearest > 125 && !beam) threshold = 3;
    this.fallback = !beam && this.escape > this.tick && this.nearest > 145;
    const lock = !this.fallback && !this.shoot && this.aimScore >= threshold && (!this.detonate);
    this.focus = lock ? min(1.7, 0.65 + 0.65 * this.aimScore) : 0;
    this.desire = lock ? this.lastAim : goal.angle;
    this.orient = lock ? (beam ? 33 : m.power === 'homing' ? 43 : 19) * this.focus : 8;
    this.move = goal.mode === 0 ? 0 : goal.mode === 2 ? 2.54 : goal.mode === 3 ? 1.93 : this.rush ? 3.1 : this.kite ? 1.26 : 2.28;
    if (goal.mode === 1 && !this.rush && this.interest && !beam) {
      const inRange = dist(m, this.interest);
      if (this.engaged && !this.closing && inRange < this.force + 5 && this.aimScore > 0.25) this.move = 0.31;
      else if (inRange < this.force + 28 && this.aimScore > 0.43) this.move *= 0.78;
    }
    if (this.gather && !this.engaged && goal.mode === 1) this.move = max(this.move, 3.2);
    if (this.melee && !this.engaged && goal.mode === 1 && !lock) this.move *= 1.31;
    if (this.collectFirst && goal.mode === 2 && this.nearest > 133) this.move = max(this.move, 4.1);
    if (this.fallback) this.move = 1.6;
    if (lock && (goal.mode === 1 && !this.rush || beam)) this.move *= beam ? 0.12 : this.kite ? 0.37 : 0.52;
    if (!this.engaged && (this.quickShot || this.nearest < 96) && !beam && !this.shoot && this.interest &&
      !this.interest.camo && goal.mode === 1 && this.map.steps[cell(this.interest.x, this.interest.y)] <= 3) {
      const look = this.quickShot ? this.closeAngle : aim(m, this.interest);
      this.desire = look;
      this.focus = 1;
      this.orient = this.quickShot ? 102 : this.portCount ? 47 : 16;
      this.move = this.quickShot ? 1.3 : 2.15;
      goal.drive = 1;
    }
    if (this.engaged && !beam && m.ammo + m.powerShots > 0 && !this.danger.frag && this.opponent &&
      !this.opponent.magnet && !this.opponent.aegis && !this.opponent.camo &&
      this.opponent.kit?.type !== 'magnet' && this.opponent.kit?.type !== 'aegis' && m.power !== 'mine' &&
      (goal.mode !== 2 || this.duelDistance < 128)) {
      if (this.duelDistance < 194 || this.closing) {
        this.desire = this.duelAim;
        this.focus = 1.32;
        this.orient = this.duelDistance < 110 ? 104 : 61;
        if (m.cooldown > 0.19 || this.shoot) this.orient *= 0.28;
        else if (this.danger.approach < 0.27 && this.alignment > 0.55) this.orient *= 0.58;
        if (this.closing || this.rush) {
          this.move = this.rush ? 5 : this.herding ? (this.melee ? 5.13 : 4.32) : this.duelDistance < 109 ? 2.73 : 3.42;
          goal.x = this.opponent.x; goal.y = this.opponent.y; goal.range = this.duelDistance;
          goal.angle = this.desire;
          goal.drive = 1;
        }
      }
    }

    this.pace = (this.move > 0.32 && abs(wrap(goal.angle - m.angle)) < 1.17) ? goal.drive : 0;
    if (lock && this.move < 0.3) this.pace = 0;
    if (this.backOff && this.focus && this.duelDistance < 148 && this.alignment < 1.05) this.pace = -1;
    if (this.breakAway && this.opponent) {
      const t = this.opponent;
      goal.x = m.x + (m.x - t.x); goal.y = m.y + (m.y - t.y); goal.range = this.duelDistance;
      this.pace = -1; goal.drive = -1;
      this.move = 1.65;
      this.orient = m.cooldown < 0.075 && !this.shoot ? 50 : 13;
    } else if (this.losingRace && this.duelDistance < 142 && this.opponent) {
      // Change range along the line of fire, without turning the gun away.
      const t = this.opponent;
      goal.x = m.x + 1.6 * (m.x - t.x); goal.y = m.y + 1.6 * (m.y - t.y);
      goal.range = this.duelDistance * 1.6;
      this.move = 2.15;
      if (this.alignment < 1.36) {
        this.pace = -1; goal.drive = -1;
        if (!t.magnet && !t.aegis) {
          this.desire = aim(m, t);
          this.orient = 62;
          this.focus = 1;
        }
      }
    }
    if (this.kite && goal.mode === 3 && goal.range > 10 && !this.breakAway) {
      this.move = 1.94;
      if (!this.engaged && this.aimScore > 0.67 && this.nearest > 150 && m.cooldown < 0.23) {
        this.desire = this.lastAim; this.focus = 1; this.orient = 32; this.move = 0.87;
      }
      if (this.engaged && this.duelDistance >= 140) {
        this.orient = 24;
        if (this.alignment < 1.1) this.pace = -1;
      }
    }

  }

  private hazard(i: number, x: number, y: number, c: number, s: number, oldX: number, oldY: number, omega: number) {
    const h = this.danger, ctx = this.ctx;
    let cost = 0, hit = 0;
    const t = i * DT;
    for (let k = i * WIDTH, end = k + h.count[i]; k < end; k++) {
      const dx = h.x[k] - x, dy = h.y[k] - y, d2 = dx * dx + dy * dy;
      const extra = h.pad[k];
      if (d2 > sq(78 + extra)) continue;
      if (d2 > sq(48 + extra)) continue;
      let d = gap(dx, dy, c, s);
      // The physics engine first moves the tank, then sweeps the shell.
      // Check both ends of that sweep against the new pose, tick by tick,
      // when a track or the barrel may be crossed between two samples.
      if (i <= 8 && d < 9.6 && d > -0.5) {
        const bx = h.tickDX[k], by = h.tickDY[k];
        const ticks = i === 1 && this.shoot ? STEP - 1 : STEP;
        const vx = (x - oldX) / ticks - bx, vy = (y - oldY) / ticks - by;
        for (let j = 0; j < STEP; j++) {
          const w = omega * j / ticks, u = 1 - 0.5 * w * w;
          const C = c * u + s * w, S = s * u - c * w;
          const rx = dx + j * vx, ry = dy + j * vy;
          if (j) d = min(d, gap(rx, ry, C, S));
          d = min(d, gap(rx - bx, ry - by, C, S));
          if (d < -0.25) break;
        }
      }
      const margin = d - extra;
      if (d < (i <= 8 ? 0.29 : 0.51)) hit++;
      if (margin < 1.65) cost += 38 + (1.65 - margin) * 114;
      else if (margin < 5.4) cost += 1 + sq(5.4 - margin) * 2.4;
      if (margin < 17) cost += sq(17 - margin) * 0.012;
      if (margin < 27) cost += (27 - margin) * 0.035;
    }
    if (h.mine && t >= h.aegis) for (const m of ctx.mines) {
      if (t + 0.02 < m.armIn || t > m.life) continue;
      const d2 = sq(m.x - x) + sq(m.y - y);
      if (d2 > 2500) continue;
      if (d2 < 529) hit++;
      if (d2 < 900) cost += sq(30 - sqrt(d2)) * 3.8;
      cost += (50 - sqrt(d2)) * 0.08;
    }
    h.beamMargin = 100;
    if (h.beams && t >= h.aegis) for (const tank of ctx.tanks) {
      const l = tank.charging;
      if (!l || t + 0.00001 < l.left || t - DT + 0.00001 >= l.left) continue;
      const path = l.path;
      const radius = l.radius ?? 2.7;
      const f = clip((t - l.left) / DT, 0, 1), px = x + (oldX - x) * f, py = y + (oldY - y) * f;
      const ca = cos(omega * f), sa = sin(omega * f), C = c * ca + s * sa, S = s * ca - c * sa;
      for (let j = 1; j < path.length; j++) {
        const a = path[j - 1], b = path[j];
        const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy || 1;
        const u = clip(((px - a.x) * dx + (py - a.y) * dy) / len, 0, 1);
        const rx = a.x + u * dx - px, ry = a.y + u * dy - py;
        const d = sqrt(rx * rx + ry * ry);
        if (d > 50) continue;
        const extent = (abs(dx * C + dy * S) * 12 + abs(dy * C - dx * S) * 13.5) / sqrt(len) + 2;
        const gun = max(0, (rx * C + ry * S) * 23.7 / max(1, d) + 2.5);
        const margin = d - radius - max(extent, gun);
        h.beamMargin = min(h.beamMargin, margin);
        if (margin < 0.7) hit++;
        if (margin < 7) cost += 32 * sq(7 - margin);
      }
    }
    if (hit > 0) cost += this.me.shield && hit === 1 ? 1500 : 55000 + hit * 2000;
    return cost;
  }

  // Compare future positions to both the opponent's muzzle and their turn
  // time. Keep a buffer against point-blank shots which cannot be dodged
  // after they appear in the observation.
  private exposure(i: number, x: number, y: number, c: number, s: number) {
    const t = i * DT, m = this.me, g = this.map;
    let cost = 0;
    for (const f of this.friends) {
      const dx = f.x - x, dy = f.y - y, d2 = dx * dx + dy * dy;
      if (d2 < 10000) cost += 0.004 * sq(100 - sqrt(d2));
    }
    for (const e of this.rivals) {
      if (e.camo) continue;
      const dx = e.x - x, dy = e.y - y, d2 = dx * dx + dy * dy;
      if (d2 > 84100) continue;
      const d = sqrt(d2);
      const enemySafe = (e.aegis ?? 0) > t || (e.magnet ?? 0) > t || e.kit?.type === 'magnet' || e.kit?.type === 'aegis';
      const strong = this.advantage > t + 0.14 || this.rush && !enemySafe && m.shield;
      if (d < 51) cost += 0.13 * sq(51 - d);
      if (strong && !enemySafe) continue;
      const threshold = enemySafe ? 242 : this.rush ? 75 : this.engaged ? 112 : 129;
      if (d < threshold) cost += 0.00072 * sq(threshold - d);
      if (d > 224 && !enemySafe || !g.clear(x, y, e.x, e.y, 6)) continue;
      const toward = (-dx * cos(e.angle) - dy * sin(e.angle)) / max(1, d);
      const looking = (dx * c + dy * s) / max(1, d);
      const canShoot = (e.ammo > 0 || e.powerShots > 0) && e.power !== 'mine' && e.cooldown < t + 0.045 && !e.charging;
      const advantage = this.engaged && this.closing && e.id === this.opponent?.id;
      const inSight = toward > 0.8;
      const alert = inSight && canShoot ? 1.7 : canShoot ? 0.86 : 0.43;
      const hidden = (m.camo?.left ?? 0) > t && !this.shoot;
      const minD = enemySafe ? 245 : !canShoot ? 75 : inSight ? (advantage ? 113 : 153) : toward > 0.42 ? 100 : 75;
      if (d < 140 && looking < 0.68 && !enemySafe && !hidden) cost += max(0, 0.68 - looking) * (140 - d) * 0.6;
      const caution = hidden ? 0.14 : m.shield ? 0.49 : advantage && this.herding ? 0.36 : 1;
      cost += max(0, minD + 25 - d) * 0.031 * alert * caution;
      cost += sq(max(0, minD - d)) * 0.0024 * alert * caution;
      if (this.losingRace && this.opponent?.id === e.id && t < this.firstShot + 0.22) {
        const approaching = (e.vx * dx + e.vy * dy) / max(1, d);
        const estimate = d + min(0.24, t) * min(15, approaching);
        cost += sq(max(0, 104 - estimate)) * 0.042;
      }
      if (canShoot && toward > 0.93 && this.headingError < 0.45 && d < 90 && this.opponent === e &&
        !this.rush && !hidden && !m.shield && t < 0.36) {
        const closingSpeed = min(0, (e.vx * dx + e.vy * dy) / max(d, 1));
        cost += 0.031 * sq(max(0, 83 - d - min(0.17, t) * closingSpeed));
      }
      if (canShoot && toward > 0.84 && d < 122) cost += sq(max(0, (advantage ? 95 : 122) - d)) * (advantage ? 0.008 : 0.022) * caution;
      if (d < 145 && looking > 0.86 && toward < 0.66 && !enemySafe && m.ammo > 0) cost -= (145 - d) * 0.19;
      if (looking > 0.94 && d < 155 && m.cooldown < t + 0.07 && !enemySafe && m.ammo > 0) cost -= 3.5;
    }
    return cost;
  }

  private evaluate(limit: number, from?: Branch, out?: Branch) {
    const m = this.me, h = this.danger, g = this.map, goal = this.goal;
    const turns = this.steerPlan, gas = this.drivePlan;
    let wallError = from?.error ?? 0;
    const seek = h.seeker;
    let bx = seek?.x ?? 0, by = seek?.y ?? 0, bvx = (seek?.vx ?? 0) / 161, bvy = (seek?.vy ?? 0) / 161;
    let aimX = m.x, aimY = m.y;
    let x = from?.x ?? m.x, y = from?.y ?? m.y, a = from?.a ?? m.angle;
    let cost = from?.cost ?? 0, risk = from?.risk ?? 0;
    const close = this.nearest < 310 || this.friends.length !== 0;
    for (let j = from?.at ?? 0; j < limit; j++) {
      const i = j + 1, dt = j === 0 && this.shoot ? (STEP - 1) / 120 : DT;
      if (!j && this.shoot) a = this.shotAngle;
      const oldX = x, oldY = y;
      let w = turns[j] * TURN * dt;
      a += w;
      let c = cos(a), s = sin(a);
      const length = gas[j] * 108 * dt;
      if (length || w) {
        const mid = w * (0.5 - 0.5 / STEP);
        const nx = x + length * (c + mid * s), ny = y + length * (s - mid * c);
        const clear = g.project(nx, ny, c, s);
        if (clear < -0.08 && length) {
          const pivot = g.pivot(nx, ny, c, s, length);
          if (pivot) { a += pivot; w += pivot; c = cos(a); s = sin(a); }
        }
        x = g.px; y = g.py;
        if (clear < 0.2) cost += (0.28 - 0.22 * clear) * (j < 9 ? 1 : 0.25);
        if (clear < -0.35) {
          risk += 0.47;
          wallError = min(7, wallError + 0.65 - 0.7 * clear);
        }
        if (clear < 4 && j < 11) cost += 0.45 * (4 - clear);
        if (m.stuck > 0.018 && j < 3 && gas[j] === m.throttle && gas[j]) {
          x = m.x; y = m.y;
        }
      }
      if (seek && seek.life > i * DT - 0.02 && h.field < i * DT) {
        if (j % 2 === 0) {
          aimX = x; aimY = y;
          const bCell = cell(bx, by);
          if (g.steps[bCell] > 1 && g.steps[bCell] < 999 && !g.clear(x, y, bx, by)) {
            aimX = cx(g.prev[bCell]); aimY = cy(g.prev[bCell]);
          }
        }
        let a0 = atan2(bvy, bvx);
        let da = clip(wrap(atan2(aimY - by, aimX - bx) - a0), -3.5 * DT, 3.5 * DT);
        if (seek.age + i * DT < 0.9) da = 0;
        bvx = cos(a0 + da * 0.57); bvy = sin(a0 + da * 0.57);
        const travel = 161 * DT;
        const len = g.ray(bx, by, bvx, bvy, travel);
        if (len < travel) {
          const dot = 2 * (bvx * g.nx + bvy * g.ny);
          bx += len * bvx + g.nx * 0.02; by += len * bvy + g.ny * 0.02;
          bvx -= dot * g.nx; bvy -= dot * g.ny;
          bx += (travel - len) * bvx; by += (travel - len) * bvy;
        } else {
          bx += bvx * travel; by += bvy * travel;
          bvx = cos(a0 + da); bvy = sin(a0 + da);
        }
        const margin = gap(bx - x, by - y, c, s);
        if (margin < 1) { risk += 1200000 / (i + 3); break; }
        risk += (sq(max(0, 40 - margin)) * 0.16 + sq(max(0, 13 - margin)) * 11) / (1 + i * 0.12);
      }
      if (h.count[i] || h.mine || h.beams) {
        const value = this.hazard(i, x, y, c, s, oldX, oldY, w);
        if (value >= 51000) {
          if (out) return;
          risk += 1600000 / (i + 3) + (h.beamMargin < 0.7 ? 120 * sq(1 - h.beamMargin) : 0);
          break;
        }
        const p = value * (1 + wallError * 0.41) / (1 + i * 0.115 + i * i * 0.004);
        risk += p;
        if (p > 0 && risk > this.best + 385) return;
      }
      if (i <= 16 && i % 4 === 0) {
        const weight = i === 4 ? 0.38 : i === 8 ? 0.31 : i === 12 ? 0.19 : 0.12;
        const da = abs(wrap(this.desire - a));
        cost += weight * this.orient * da;
        cost += this.move * weight * (sqrt(sq(goal.x - x) + sq(goal.y - y)) - goal.range);
        if (this.focus && da < 0.08) cost -= weight * 3.1;
        if (close) cost += weight * this.exposure(i, x, y, c, s) * 2.1;
        if (this.portCount) cost += weight * this.angleRisk(i * DT, x, y, c, s) * 2;
      }
      if (i === 1) {
        cost += 0.29 * abs(turns[0] - m.steer) + 0.33 * abs(gas[0] - m.throttle);
        if (this.focus) cost += this.orient * (this.engaged ? 1.18 : 0.54) * abs(wrap(this.desire - a));
        else if (this.move > 0.6 && goal.drive !== 0) {
          cost += abs(wrap(this.desire - a)) * 5.1 + abs(this.pace - gas[0]) * 1.15;
        }
        if (gas[0] === 0 && this.pace !== 0) cost += 1.1;
        if (this.breakAway) cost += (gas[0] + 1) * 5.2;
        if (this.closing && this.alignment < 1.08 && this.duelDistance > 72) cost += (this.herding ? 20 : 10) * (1 - gas[0]);
        if (m.stuck > 0.02 && gas[0] === m.throttle && gas[0] !== 0) cost += 32;
      }
      if (j < 8) {
        if (!this.move || this.move < 0.5) cost += 0.45 * abs(gas[j]);
        if (j > 0) cost += 0.035 * abs(gas[j] - (from && j === from.at ? from.gas : gas[j - 1]));
        cost += 0.025 * abs(turns[j]);
      }
    }
    if (out) {
      out.x = x; out.y = y; out.a = a; out.error = wallError;
      out.cost = cost; out.risk = risk; out.score = cost + risk;
      return;
    }
    if (cost + risk < this.best) {
      this.best = cost + risk;
      this.costRisk = risk;
      this.bestSteer.set(turns); this.bestDrive.set(gas);
    }
  }

  // A beam of distinct poses lets an early attack turn lead into a later
  // brake or escape turn. The beam and full rollouts use the same physics.
  private pool = Array.from({ length: 784 }, () => new Branch());
  private front = new Array<Branch>(9);
  private candidates = new Array<Branch>(108);
  private branchSearch() {
    const m = this.me, h = this.danger, t = this.steerPlan, p = this.drivePlan;
    const beam = this.front, list = this.candidates;
    let used = 0, base = this.pool[used++];
    base.x = m.x; base.y = m.y; base.a = m.angle;
    base.cost = base.risk = base.error = base.at = 0; base.previous = null;
    beam[0] = base;
    let live = 1;
    const width = h.imminent ? 9 : this.engaged ? 8 : 6;
    let lo = 0;
    for (let depth = 0; depth < 8; depth++) {
      const hi = CUTS[depth];
      let count = 0;
      for (let f = 0; f < live; f++) {
        if ((f & 1) === 0 && performance.now() - this.start > 1.83) return;
        const b = beam[f];
        const initial = (lo === 0 && this.shoot) ? this.shotAngle : b.a;
        const delta = wrap(this.desire - initial) / (DT * TURN);
        const align = abs(delta) < (hi - lo) - 0.02 && abs(delta) > 0.02 && depth <= 3;
        const size = align ? 12 : 9;
        for (let l = 0; l < size; l++) {
          const v = l % 3 - 1, u = (l / 3 | 0) - 1;
          const path = this.pool[used++];
          if (u === 2) {
            for (let j = lo; j < hi; j++)t[j] = steeringAt(delta, j - lo);
          } else t.fill(u, lo, hi);
          p.fill(v, lo, hi);
          path.at = hi; path.previous = b; path.steer = u; path.gas = v; path.turn = delta;
          path.score = 1e15;
          this.evaluate(hi, b, path);
          if (path.score >= 1e12) continue;
          if (depth < 7) {
            // Reserve room to start the next turn before a nearby crossing.
            let warning = 0;
            const x = path.x, y = path.y;
            for (let i = hi + 1; i <= min(N, hi + 10); i += 2) {
              for (let k = i * WIDTH, end = k + h.count[i]; k < end; k++) {
                const d = sq(h.x[k] - x) + sq(h.y[k] - y);
                if (d < 1369) warning += sq(37 - sqrt(d)) * 0.15 / (i - hi);
              }
            }
            path.score += warning;
          }
          list[count++] = path;
        }
      }
      if (count === 0) return;
      // Select only the few poses we will expand. Compact the surviving
      // candidates in place and preserve generation order for ties.
      live = 0;
      const threshold = depth === 0 ? 25 : 96;
      while (count > 0) {
        let winner = list[0];
        for (let j = 1; j < count; j++) if (list[j].score < winner.score) winner = list[j];
        beam[live++] = winner;
        if (depth === 7 || live === width) break;
        let kept = 0;
        for (let j = 0; j < count; j++) {
          const b = list[j];
          if (sq(winner.x - b.x) + sq(winner.y - b.y) + sq(17 * wrap(winner.a - b.a)) >= threshold)
            list[kept++] = b;
        }
        count = kept;
      }
      lo = hi;
    }
    const best = beam[0];
    if (best.score >= this.best) return;
    for (let b = best; b.previous; b = b.previous) {
      const first = b.previous.at;
      if (b.steer === 2) {
        for (let j = first; j < b.at; j++)t[j] = steeringAt(b.turn, j - first);
      } else t.fill(b.steer, first, b.at);
      p.fill(b.gas, first, b.at);
    }
    this.evaluate(N);
  }

  // Model predictive control. Keep the unexecuted suffix as a candidate.
  // Search brakes, reversing arcs and short turns, then refine promising
  // paths by changing just one contiguous run of controls at a time.
  private choose() {
    const h = this.danger, m = this.me;
    const busy = h.threat || h.approach < 1.5;
    const steps = busy ? N : 16;
    this.best = this.costRisk = 1e12;
    const t = this.steerPlan, p = this.drivePlan;
    t.set(this.bestSteer); p.set(this.bestDrive);
    t.copyWithin(0, 1); p.copyWithin(0, 1);
    t[N - 1] = p[N - 1] = 0;
    const initial = this.shoot ? this.shotAngle : m.angle;
    const turn = wrap(this.desire - initial) / (DT * TURN);
    const count = this.phase <= 3 ? 9 : busy ? (h.imminent ? 122 : 78) : 14;
    for (let k = 0; k < count; k++) {
      if (k > 1 && (k & 3) === 0 && performance.now() - this.start > 2.09) break;
      if (k >= 1 && k <= 4) {
        const drive = k === 1 ? this.pace : k === 2 ? 0 : k === 3 ? 1 : -1;
        const stop = k === 1 ? clip(Math.round(this.goal.range / 3.6), 4, 24) : k === 2 ? 0 : 12;
        for (let i = 0; i < N; i++) {
          t[i] = steeringAt(turn, i);
          p[i] = i < stop ? drive : 0;
          if (k === 1 && i >= 2 && abs(turn) - i < 4 && i < stop && this.move > 0.45) p[i] = this.goal.drive;
        }
      } else if (k >= 5 && k <= 13) {
        const drive = 1 - (((k - 5) / 3) | 0), s = ((k - 5) % 3) - 1;
        for (let i = 0; i < N; i++) {
          t[i] = i < 9 ? s : 0; p[i] = i < 16 ? drive : 0;
        }
      } else if (k >= 14 && k <= 31) {
        const j = k - 14, drive = (j % 2) ? -1 : 1, s = ((j >> 1) % 3) - 1, mode = (j / 6) | 0;
        for (let i = 0; i < N; i++) {
          t[i] = mode === 0 ? (i < 4 ? s : 0) : mode === 1 ? (i < 12 ? s : i < 21 ? -s : 0) : i < 6 ? -s : i < 17 ? s : 0;
          p[i] = mode === 0 ? (i < 6 ? drive : 0) : mode === 1 ? (i < 30 ? drive : 0) : i < 6 ? 0 : i < 21 ? drive : 0;
        }
      } else if (k > 31) {
        t.set(this.bestSteer); p.set(this.bestDrive);
        const rnd = this.ctx.random;
        const a = k % 4 === 0 ? 0 : floor(rnd() * (h.imminent ? 22 : 32));
        const b = min(N, a + 1 + floor(rnd() * 14)), d = floor(rnd() * 3) - 1, s = floor(rnd() * 3) - 1;
        if (k % 3 !== 0) t.fill(s, a, b);
        if (k % 3 !== 1) p.fill(d, a, b);
      }
      this.evaluate(steps);
      if (k === 13 && !h.seeker && (this.costRisk < 0.78 || !h.imminent && this.costRisk < 1.4)) break;
      if (k === 13 && !h.seeker && !h.beams && this.costRisk < 4.5 && this.bestDrive[0] === this.pace &&
        abs(this.bestSteer[0] - clip(turn, -1, 1)) < 0.04) break;
      if (k === 13 && busy && !h.seeker && (this.costRisk > 4 || this.nearest < 198 || h.imminent) &&
        performance.now() - this.start < 1.46) this.branchSearch();
      if (k === 31 && this.costRisk < 4) break;
      if (k === 55 && this.costRisk < 34) break;
    }

  }

  private activate() {
    const m = this.me, kit = m.kit, h = this.danger;
    if (!kit) return false;
    for (const p of this.ctx.powerups) {
      if ((p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo') && dist(m, p) < 34) return true;
    }
    if (kit.type === 'camo') return !this.shoot && (this.nearest < 345 || h.approach < 0.85 || kit.left < 1.55);
    if (kit.type === 'magnet' && (h.near < 83 || this.engaged && this.duelDistance < 164)) return true;
    if (kit.type === 'aegis' && (h.beams || h.mine) && h.imminent) return true;
    return h.approach < 0.24 || this.nearest < 100 && this.visible || this.costRisk > 50;
  }

  // Timed loops stop well before the worker deadline to leave headroom
  // for the structured clone, cold functions and scheduling variation.
  override decide(context: PlayerContext): Decision {
    this.start = performance.now();
    const ctx = this.ctx = context.observe();
    this.tick = context.tick;
    this.phase++;
    const m = this.me = ctx.self;
    if (!this.map) {
      this.map = new Arena(ctx.map);
      const teams = new Set(ctx.tanks.map(t => t.team));
      this.melee = teams.size > 2;
      this.loneStart = !this.melee && ctx.tanks.length > 2 &&
        !ctx.tanks.some(t => t.team === m.team && t.id !== m.id);
    }
    this.map.search(cell(m.x, m.y), ctx);
    const h = this.danger;
    h.reset(ctx, this.map);
    if (m.charging) {
      return { segments: [{ ticks: clip(Math.round(m.charging.left * 120), 1, 8), use: this.activate() ? 'once' : undefined }] };
    }
    this.strategy();
    this.cornerLanes();
    // At spawn both guns are cooling down and there is nothing to dodge.
    // Split map setup, the first rollout and the first aim search across
    // observations instead of paying all the cold costs on one tick.
    if (this.phase === 1 && ctx.bullets.length === 0 && m.cooldown > 0.26) {
      const turn = wrap(this.goal.angle - m.angle);
      const steer = clip(turn * 120 / (4 * TURN), -1, 1);
      const throttle = abs(turn) < 1.24 ? this.goal.drive : 0;
      return { segments: [{ ticks: 4, steer, throttle }] };
    }
    if ((this.phase > 2 || m.cooldown < 0.16) && performance.now() - this.start < 1.89) this.gun();
    else {
      this.shoot = this.detonate = false;
      this.aimScore = 0;
      this.duelAim = this.opponent ? aim(m, this.opponent) : m.angle;
    }
    this.targetControl();
    const beam = m.power === 'rail' || m.power === 'laser';
    if (this.shoot && !beam) {
      const a = this.shotAngle, speed = m.power === 'homing' ? 161 : 140;
      const x = m.x + MUZZLE * cos(a), y = m.y + MUZZLE * sin(a);
      h.trace(ctx, this.map, x, y, cos(a), sin(a), speed, true, 0, 7.5, 0, null, 100, 0, true);
      if (m.power === 'scatter') for (const v of [-0.17, 0.17]) {
        h.trace(ctx, this.map, x, y, cos(a + v), sin(a + v), 140, true, 0, 7.5, 0, null, 100, 0, true);
      }
    }
    this.choose();
    if (this.shoot && !beam && this.costRisk > 175 && this.nearest > 87 && performance.now() - this.start < 1.65) {
      this.shoot = false;
      h.reset(ctx, this.map);
      this.targetControl();
      this.choose();
    }
    const use = this.activate() ? 'once' : undefined;
    const steering = this.bestSteer[0], drive = this.bestDrive[0];
    let ticks = (h.imminent || this.visible && this.nearest < 170) ? 2 : STEP;
    if (!this.shoot && !h.threat && this.nearest > 305 && !this.aimScore && !this.me.powerShots) ticks = 7;
    // Use the entire simulated control slice away from a firing window.
    if (ticks === 2 && !h.imminent && this.nearest > 117 && m.cooldown > 0.11 && !this.shoot) ticks = STEP;
    if (this.engaged && this.duelDistance < 79 && m.cooldown < 0.045 && !this.shoot) ticks = 1;
    if (m.cooldown > 1 / 120 && m.cooldown < ticks / 120 && !this.shoot)
      ticks = max(1, Math.ceil(m.cooldown * 120) - 1);
    const segments: DecisionSegment[] = [];
    if (this.shoot) {
      this.lastShotAngle = this.shotAngle;
      this.lastFire = this.tick;
      segments.push({ ticks: 1, steer: clip(wrap(this.shotAngle - m.angle) * 120 / TURN, -1, 1), fire: 'once', use });
      if (!beam) segments.push({ ticks: ticks - 1, steer: steering, throttle: drive });
    } else {
      segments.push({ ticks, steer: steering, throttle: drive, fire: this.detonate ? 'once' : undefined, use });
      if (ticks === STEP && !this.detonate && !use && !this.visible && this.nearest > 218 &&
        !this.aimScore && !m.powerShots && !m.kit && !h.seeker && !h.mine && !h.beams &&
        h.approach > 0.67 && h.near > 100 && this.costRisk < 2 && this.goal.range > 28) {
        segments.push({ ticks: STEP, steer: this.bestSteer[1], throttle: this.bestDrive[1] });
      }
    }
    return { segments };
  }
}

