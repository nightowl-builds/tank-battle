import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { Decision, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';
import type { Point, ReadonlyGameMap, Wall } from '../types.ts';

type Tank = BotContext['self'];
type Shell = BotContext['bullets'][number];
type Pose = Point & { angle: number };

const PI = Math.PI, TAU = 2 * PI, STEP = 1 / 30, MAX = 48;
const { min, max, abs, sin, cos, atan2, sqrt } = Math;
const sq = (n: number) => n * n;
const clamp = (x: number, a: number, b: number) => min(b, max(a, x));
const wrap = (a: number) => a - TAU * Math.round(a / TAU);
const dist = (a: Point, b: Point) => sqrt(sq(a.x - b.x) + sq(a.y - b.y));
const bearing = (a: Point, b: Point) => atan2(b.y - a.y, b.x - a.x);
const cell = (x: number, y: number) => (x >> 6) + 20 * (y >> 6);
const at = (p: Point) => cell(p.x, p.y);
const cx = (i: number) => i % 20 * 64 + 32;
const cy = (i: number) => Math.floor(i / 20) * 64 + 32;
const kitGuard = (t: Tank) => t.kit?.type === 'aegis' || t.kit?.type === 'magnet';
const guard = (t: Tank) => max(t.aegis || 0, t.magnet || 0);

// Geometry for this round. Index walls by all cells within 30 pixels of them.
// A ray is unit speed and returns distance, leaving the normal in nx, ny.
class Maze {
  near: Wall[][] = [];
  links: number[][] = [];
  field: (Int16Array | undefined)[] = [];
  queue = new Int16Array(200);
  nx = 0;
  ny = 0;

  constructor(map: ReadonlyGameMap) {
    for (let i = 0; i < 200; i++) {
      const w = map.cells[i].walls;
      const n: number[] = [];
      if (!w[0]) n.push(i - 20);
      if (!w[1]) n.push(i + 1);
      if (!w[2]) n.push(i + 20);
      if (!w[3]) n.push(i - 1);
      this.links.push(n);
      this.near.push([]);
    }
    for (const w of map.walls) {
      const copy = { x1: w.x1, x2: w.x2, y1: w.y1, y2: w.y2 };
      for (let y = max(0, (w.y1 >> 6) - 1); y <= min(9, w.y2 >> 6); y++)
        for (let x = max(0, (w.x1 >> 6) - 1); x <= min(19, w.x2 >> 6); x++)
          this.near[x + 20 * y].push(copy);
    }
  }

  distances(i: number) {
    const saved = this.field[i];
    if (saved) return saved;
    const d = new Int16Array(200).fill(1000), q = this.queue;
    d[i] = 0;
    q[0] = i;
    for (let k = 0, n = 1; k < n; k++) {
      const j = q[k];
      const nb = this.links[j];
      for (let h = 0; h < nb.length; h++) {
        const v = nb[h];
        if (d[v] === 1000) {
          d[v] = d[j] + 1;
          q[n++] = v;
        }
      }
    }
    this.field[i] = d;
    return d;
  }

  ray(x: number, y: number, u: number, v: number, length: number, r = 5.7) {
    let hit = length, nx = 0, ny = 0, prev = -1;
    const stride = r <= 7 ? 44 : 16;
    for (let t = 0; t < hit; t += stride) {
      const z = (t + min(hit, t + stride)) * .5;
      const ix = clamp((x + u * z) >> 6, 0, 19), iy = clamp((y + v * z) >> 6, 0, 9);
      const i = ix + iy * 20;
      if (i === prev) continue;
      prev = i;
      const a = this.near[i];
      for (let h = 0; h < a.length; h++) {
        const w = a[h];
        const ax = w.x1 - x, ay = w.y1 - y, bx = w.x2 - x, by = w.y2 - y;
        if (ax > max(0, u * hit) + r || bx < min(0, u * hit) - r ||
            ay > max(0, v * hit) + r || by < min(0, v * hit) - r) continue;
        const vert = ax === bx;
        const dir = vert ? u : v;
        const sign = dir > 0 ? -1 : 1;
        const d = ((vert ? ax : ay) + sign * r) / dir;
        if (d >= -1e-7 && d < hit && (vert ? v * d >= ay && v * d <= by : u * d >= ax && u * d <= bx)) {
          hit = max(0, d);
          nx = vert ? sign : 0;
          ny = vert ? 0 : sign;
          continue;
        }
        for (let e = 0; e < 2; e++) {
          const px = e ? bx : ax, py = e ? by : ay;
          const along = px * u + py * v, side = px * v - py * u;
          if (along <= 0 || along >= hit + r || abs(side) >= r) continue;
          const dt = along - sqrt(r * r - side * side);
          if (dt >= -1e-7 && dt < hit) {
            hit = max(0, dt);
            nx = (u * dt - px) / r;
            ny = (v * dt - py) / r;
          }
        }
      }
    }
    this.nx = nx;
    this.ny = ny;
    return hit;
  }

  clear(x: number, y: number, tx: number, ty: number, r = 5.7) {
    const dx = tx - x, dy = ty - y;
    const d = sqrt(dx * dx + dy * dy);
    return d < .1 || this.ray(x, y, dx / d, dy / d, d, r) >= d;
  }

  // Separating distance for a rounded track envelope and the protruding gun.
  // Normal points away from the obstruction, useful for sliding around corners.
  overlap(x: number, y: number, c: number, s: number) {
    const a = this.near[cell(x, y)];
    let depth = 0, nx = 0, ny = 0;
    if (!a) return 50;
    for (let h = 0; h < a.length; h++) {
      const w = a[h];
      if (x + 29 < w.x1 || y + 29 < w.y1 || x - 29 > w.x2 || y - 29 > w.y2) continue;
      const vertical = w.x1 === w.x2;
      const dx = w.x1 - x, dy = w.y1 - y;
      const perp = vertical ? dx : dy;
      const side = perp > 0 ? 1 : -1;
      const C = vertical ? c : s, S = vertical ? -s : c;
      const P = vertical ? s : c, Q = vertical ? c : -s;
      const t = vertical ? dy : dx;
      const f = C * side, g = S * side;
      for (let p = 0; p < 2; p++) {
        const X = f > 0 ? (p ? 23.7 : 13) : (p ? 1.3 : -14);
        const Y = (g > 0 ? 1 : -1) * (p ? 1.7 : 12);
        const radius = p ? 4.3 : 5;
        const pen = X * f + Y * g + radius - abs(perp);
        if (pen <= depth) continue;
        const tangent = X * P + Y * Q - t;
        if (tangent >= 0 && tangent <= 64) {
          nx = vertical ? -side : 0;
          ny = vertical ? 0 : -side;
          depth = pen;
        } else {
          const r = t + (tangent > 64 ? 64 : 0);
          const lx = C * perp + P * r, ly = S * perp + Q * r;
          const ex = (p ? clamp(lx, 1.3, 23.7) : clamp(lx, -14, 13)) - lx;
          const ey = (p ? clamp(ly, -1.7, 1.7) : clamp(ly, -12, 12)) - ly;
          const D = ex * ex + ey * ey;
          if (D >= radius * radius || D < 1e-10) continue;
          const len = sqrt(D);
          if (radius - len > depth) {
            nx = (ex * c - ey * s) / len;
            ny = (ey * c + ex * s) / len;
            depth = radius - len;
          }
        }
      }
    }
    this.nx = nx;
    this.ny = ny;
    return depth;
  }
}

// A time slice is four physics ticks. The arrays are reused even in dense crossfire.
class Slice {
  n = 0;
  x = new Float64Array(128);
  y = new Float64Array(128);
  r = new Float64Array(128);
  add(x: number, y: number, r: number) {
    if (this.n >= 128) return;
    this.x[this.n] = x;
    this.y[this.n] = y;
    this.r[this.n++] = r;
  }
}
interface Line {
  x: number; y: number; dx: number; dy: number; length: number; width: number; k: number;
}
interface Way extends Point {
  angle: number;
  steer: number;
  drive: number;
  cost: number;
  value: number;
  slow: number;
  danger: number;
  first: number;
}
interface Aim {
  angle: number;
  score: number;
  range: number;
  until: number;
}
interface Target {
  t: Tank;
  vx: number; vy: number;
  d: number; path: number; a: number; los: boolean; ready: number;
  c: number; s: number;
}
const itemValue = {
  mine: -1, rapid: 3.4, scatter: 4.1, frag: 5.5, homing: 10, laser: 4, rail: 6,
  shield: 16, magnet: 16, aegis: 14, camo: 10,
};

export class ContestantBot extends AbstractPlayer {
  private m!: Maze;
  private obs!: BotContext;
  private me!: Tank;
  private t = 0;
  private stop = 0;
  private hazards = Array.from({length: MAX + 1}, () => new Slice());
  private beams: Line[] = [];
  private earliest = 99;
  private danger = 0;
  private incoming = 0;
  private foes: Target[] = [];
  private friends: Tank[] = [];
  private goal = -1;
  private gx = 0;
  private gy = 0;
  private goalWeight = 0;
  private focus = -1;
  private spacing = 180;
  private nearest = 9999;
  private targetItem = false;
  private desired = 0;
  private pressure = 0;
  private aim: Aim = {angle: 0, score: 0, range: 0, until: -1};
  private lastShot = -2;
  private lastDrive = 0;
  private lastSteer = 0;
  private nextScan = 0;
  private barrel = 0;
  private range = 0;
  private density = 0;
  private retreatUntil = 0;
  private escape = 0;
  private homeX = 0;
  private homeY = 0;
  private homeTime = 0;
  private use = false;
  private fire = false;
  private armed = false;
  private frag?: Shell;

  constructor() {
    super(CONTEST_PROFILE);
  }

  private targets() {
    const me = this.me, m = this.m;
    const d = m.distances(at(me));
    this.foes.length = 0;
    this.friends.length = 0;
    this.nearest = 2000;
    for (const t of this.obs.tanks) {
      if (!t.alive || t.id === me.id) continue;
      if (t.team === me.team) {
        this.friends.push(t);
        continue;
      }
      const D = dist(me, t);
      const path = d[at(t)];
      const a = bearing(me, t);
      const los = D < 650 && m.clear(me.x, me.y, t.x, t.y);
      let ready = t.cooldown + (t.charging?.left ?? 0);
      if (t.ammo === 0 && !t.powerShots && this.t < 70)
        ready = max(ready, (1 - t.ammoProgress) * max(.5, 2 - .5 * Math.floor(this.t / 20)));
      if (t.power === 'mine') ready += .8;
      if (!t.camo) this.nearest = min(this.nearest, D + (los ? 0 : 32 * min(6, max(0, path - 2))));
      const v = t.camo ? 0 : 1;
      this.foes.push({t, d:D, path, a, los, ready, c:cos(t.angle), s:sin(t.angle),
        vx: clamp(t.vx, -108, 108) * v, vy: clamp(t.vy, -108, 108) * v});
    }
  }

  private planRoute() {
    const me = this.me, m = this.m;
    const start = at(me), ds = m.distances(start);
    let enemy: Target | undefined, best = 1e5;
    let group = 0;
    for (const q of this.foes) {
      const t = q.t;
      if (q.path < 5) group++;
      const s = q.path * 41 + q.d * .35 - (q.los ? 94 : 0) +
        (guard(t) > .5 || kitGuard(t) ? 250 : 0) + (t.shield ? 65 : 0) +
        (t.camo ? 173 : 0) - (this.focus === t.id ? 63 : 0) - 48 * q.ready;
      if (s < best) { best = s; enemy = q; }
    }
    const power = guard(me) > .65 || kitGuard(me) || !!me.camo;
    const strong = power || me.shield || me.power === 'scatter' && me.ammo >= 4;
    const late = this.t > 108;
    const outnumbered = max(0, group - 1);
    const bad = enemy && (guard(enemy.t) > .5 || kitGuard(enemy.t) || enemy.t.shield);
    this.focus = enemy ? enemy.t.id : -1;
    this.spacing = (power ? 51 : strong ? 101 : late ? 119 : 166)
      + (bad ? 96 : 0) + outnumbered * 33 + (me.ammo <= 1 && this.t < 69 ? 44 : 0);
    if (enemy && !bad && !enemy.t.camo && enemy.d < 205 &&
        (enemy.ready > .34 || abs(wrap(enemy.t.angle - enemy.a - PI)) > 1.86)) this.spacing *= .68;
    let dest: Point = enemy?.t || me;
    let itemScore = 0;
    this.targetItem = false;
    for (const p of this.obs.powerups) {
      const id = at(p), steps = ds[id];
      if (steps > p.life * 1.75 + .5 || (p.type === 'shield' && me.shield)) continue;
      const value = itemValue[p.type];
      const dp = m.distances(id);
      let near = 200;
      for (const t of this.obs.tanks) if (t.alive && t.id !== me.id)
        near = min(near, dp[at(t)] + dist(t, p) / 400);
      const s = value - .85 * steps - max(0, steps - near) * 2.2 +
        (id === this.goal ? 2 : 0) - (power && enemy && enemy.path < 6 ? 8 : 0) -
        (this.t + steps * .7 > 118 ? 9 : 0);
      if (s > itemScore && value > 0) {
        dest = p;
        itemScore = s;
        this.targetItem = true;
      }
    }
    if (!this.targetItem && enemy && enemy.path <= 5 && (bad && !strong || me.power === 'mine' ||
        group > 1 && !strong && this.foes.length > 1 && this.friends.length === 0)) {
      let top = -999;
      for (let i = 0; i < 200; i++) {
        const k = ds[i];
        if (k > 5 || k < 2) continue;
        let s = -k * 1.1 + m.links[i].length * 1.8;
        for (const q of this.foes) {
          const away = m.distances(at(q.t))[i];
          s += 1.7 * min(6, away) - max(0, 3 - away) * 3;
        }
        if (s + (i === this.goal ? 2 : 0) > top) {
          top = s + (i === this.goal ? 2 : 0);
          dest = {x:cx(i), y:cy(i)};
        }
      }
    }
    this.goal = at(dest);
    const remaining = m.distances(this.goal);
    let i = start;
    let wx = cx(i), wy = cy(i);
    const combat = enemy && dest === enemy.t;
    for (let k = 0; k < 5 && i !== this.goal; k++) {
      let next = i, val = -1e6;
      for (const j of m.links[i]) {
        if (remaining[j] >= remaining[i]) continue;
        const s = m.links[j].length * 8 - .1 * sqrt(sq(cx(j)-dest.x) + sq(cy(j)-dest.y));
        if (s > val) {val=s; next=j;}
      }
      const x = cx(next), y = cy(next);
      if (!m.clear(me.x, me.y, x, y, 23)) break;
      wx = x; wy = y; i = next;
    }
    if (i === this.goal || (combat && enemy?.los && enemy.d < 286)) {
      wx = dest.x; wy = dest.y;
    }
    this.gx = wx;
    this.gy = wy;
    this.goalWeight = this.targetItem ? 1.32 : 1;
    if (combat && enemy && (enemy.los || enemy.d < 123)) {
      this.goalWeight = clamp((enemy.d - this.spacing) / 65, -1.05, 1);
    }
    if (!enemy) this.goalWeight = 0;
    if (sq(this.homeX - me.x) + sq(this.homeY - me.y) > 33 * 33) {
      this.homeTime = this.t;
      this.homeX = me.x;
      this.homeY = me.y;
    } else if (this.t > this.homeTime + 1.32 && this.goalWeight > .55 && this.nearest > 144) {
      this.homeTime = this.t;
      this.retreatUntil = this.t + .34;
      this.escape = Math.sign((cx(start)-me.x)*cos(me.angle)+(cy(start)-me.y)*sin(me.angle)) || -1;
    }
  }

  private predict(b: Shell) {
    const m = this.m, me = this.me, own = b.owner === me.id;
    if (b.held === me.id || (own && (b.grace || 0) > MAX * STEP)) return;
    const sp = sqrt(b.vx * b.vx + b.vy * b.vy);
    if (sp < 1 || dist(b, me) > min(b.life, MAX * STEP) * (sp + 112) + 60) return;
    let x=b.x, y=b.y, u=b.vx/sp, v=b.vy/sp;
    let bounced = b.bounces;
    const held = b.held !== undefined;
    const homing = b.kind === 'homing';
    const end = min(MAX, Math.ceil(min(b.life, b.fuse ?? 99) * 30));
    const auto = (me.kit?.type === 'magnet' || me.kit?.type === 'aegis') ? me.kit.left : 100;
    const inv = max(guard(me), own ? b.grace || 0 : 0);
    const step = sp * STEP;
    let left = 0, nx = 0, ny = 0;
    for (let k=1; k<=end; k++) {
      const t = k * STEP;
      if (homing && b.age + t >= .9 && !own && !me.camo) {
        const a = atan2(v,u);
        const turn = clamp(wrap(atan2(me.y-y,me.x-x)-a), -.1167, .1167);
        u=cos(a+turn); v=sin(a+turn); left=0;
      }
      let travel = step;
      for (let l=0; l<4; l++) {
        if (left <= 0) {
          left = m.ray(x,y,u,v,(end-k+1)*step+1);
          nx = m.nx; ny = m.ny;
        }
        if (travel < left) {
          x += u*travel; y += v*travel; left -= travel;
          break;
        }
        x += u*left+nx*.02; y += v*left+ny*.02;
        travel -= left;
        const dp = 2 * (u*nx + v*ny);
        u -= dp*nx; v -= dp*ny;
        left=0;
        bounced++;
      }
      if (bounced > 18) break;
      if (t < inv || t > auto || (own && !bounced)) continue;
      const d2 = sq(me.x-x)+sq(me.y-y);
      if (d2 > sq(108*t+68)) continue;
      const extra = homing ? min(16, 18*t*t) : held ? min(24,30*t) : 0;
      this.hazards[k].add(x,y,extra);
      if (d2 < sq(30+108*t+extra)) this.earliest = min(k,this.earliest);
      if (d2 < sq(26+extra)) this.incoming = min(k,this.incoming);
      if (d2 < sq(106) && k === 4) this.density++;
    }
    if (b.kind === 'frag' && (b.fuse ?? 3) < 1.6 && end*STEP >= inv) {
      this.hazards[end].add(x,y,30);
      this.earliest = min(this.earliest,end);
    }
  }

  private prepare() {
    this.earliest = 99;
    this.incoming = 99;
    this.density = 0;
    this.beams.length = 0;
    for (const z of this.hazards) z.n = 0;
    this.frag = undefined;
    for (const b of this.obs.bullets) {
      if (b.kind === 'frag' && b.owner === this.me.id && b.primed) this.frag = b;
      this.predict(b);
    }
    for (const t of this.obs.tanks) {
      if (!t.alive || !t.charging || t.id === this.me.id) continue;
      const ch = t.charging;
      if (ch.left < (this.me.aegis || 0)) continue;
      for (let i=1;i<ch.path.length;i++) {
        const a=ch.path[i-1], b=ch.path[i];
        const d=dist(a,b);
        if (d < .01) continue;
        const dx=(b.x-a.x)/d,dy=(b.y-a.y)/d;
        const k=max(1,Math.round(ch.left*30));
        const l=clamp((this.me.x-a.x)*dx+(this.me.y-a.y)*dy,0,d);
        const D=sqrt(sq(this.me.x-a.x-l*dx)+sq(this.me.y-a.y-l*dy));
        if (D > 49+ch.left*110) continue;
        this.beams.push({x:a.x,y:a.y,dx,dy,length:d,width:ch.radius??2.7,k});
        this.earliest = min(k,this.earliest);
        if (D < 25+(ch.radius||2.7)) this.incoming = min(k,this.incoming);
      }
    }
    this.danger = this.earliest < 25 ? 2 : this.earliest <= MAX ? 1 : 0;
  }

  // Reward both an interception and passing through space where the target
  // can dodge. A corridor can be denied repeatedly by the same projectile.
  private rate(a: number, offset = 0, error = 0) {
    const me=this.me, m=this.m;
    const rail=me.power==='rail', laser=me.power==='laser', beam=rail||laser;
    let u=cos(a),v=sin(a);
    if (!rail && m.ray(me.x,me.y,u,v,27.76)<27.76) return -50;
    let x=me.x+27.75*u, y=me.y+27.75*v;
    if (offset || error) {u=cos(a+offset+error); v=sin(a+offset+error);}
    const speed = me.power==='homing' ? 161 : 140;
    const reach=rail?1500:laser?1400:me.power==='frag'?408:950;
    const turn=abs(wrap(a-me.angle))/3.9;
    let run=0, top=0, penalty=0, bestDist=1e5, cross=0;
    for (let h=0; h <= (rail?0:laser?6:9) && run<reach; h++) {
      const length = rail ? reach : m.ray(x,y,u,v,reach-run);
      const nx=m.nx, ny=m.ny;
      if (h>0 && (laser || run < 290) && guard(me) < .45 && !kitGuard(me)) {
        const d=clamp((me.x-x)*u+(me.y-y)*v,0,length);
        const b=sq(me.x-x-u*d)+sq(me.y-y-v*d);
        if (b < sq(30)) {
          const s=run+d;
          if (laser && b<sq(24) && s<bestDist+12) return -99;
          if (s < 86 && s<bestDist+15 && b<sq(25)) return -75;
          if (s<bestDist || bestDist>68) penalty+= (b<sq(22)?1:.5) * 46 * max(0,1-s/280);
        }
      }
      for (const t of this.friends) {
        const d=clamp((t.x-x)*u+(t.y-y)*v,0,length);
        const b=sq(t.x-x-u*d)+sq(t.y-y-v*d);
        if (b < sq(rail ? 40 : 30)) {
          if (rail || laser && run+d<bestDist || run+d<95 && run+d<bestDist) return -120;
          penalty += 26/(1+(run+d)/300);
        }
      }
      for (const q of this.foes) {
        const t=q.t;
        const rx=t.x-x, ry=t.y-y;
        const p=clamp(rx*u+ry*v,0,length);
        const err=sq(rx-u*p)+sq(ry-v*p);
        if (err>sq(115)) continue;
        const total=run+p;
        const time=turn+(beam?(rail?.45:.35):total/speed);
        if (time < (t.aegis||0) || (!beam && time < (t.magnet||0)+.16 && t.magnet)) continue;
        const lead=min(.54,time) * (t.charging ? 0 : time<.3 ? .75 : .50);
        const px=rx+q.vx*lead,py=ry+q.vy*lead;
        const p1=clamp(px*u+py*v,0,length);
        const miss=sqrt(sq(px-p1*u)+sq(py-p1*v));
        const e0=sqrt(err);
        const e=min(e0+.12*lead*min(108,abs(q.vx*v-q.vy*u)),miss+.8);
        const w=rail?27:me.power==='frag'?45:19;
        if (e > w+45) continue;
        const coeff=(t.camo ? .32 : 1) * (kitGuard(t) && !beam ? .24 : 1);
        let value=0;
        if (beam) {
          value = 96*max(0,1-sq(e/(w+5))) + (e0<w && miss<w ? 22 : 0);
          if (t.charging || abs(q.c*v-q.s*u)<.27) value*=1.28;
        } else {
          const weight = total<50 ? 180-total*1.9 : 16+78/(1+total/160);
          value = weight*(.72*max(0,1-sq(e/(w+5)))+.28*max(0,1-e/(w+45)));
          if (e < w && e0 < w) value += 7;
          if (miss<w && time<.24 && e0<24) value+=48;
          if (total < 90 && e > w) value*=.31;
          if (total>360) value*=1- .00058*(total-360);
          if (h>0 && length<23) value*=.73;
        }
        value*=coeff;
        if (value>top) {top=value; bestDist=total;}
        cross+=min(26,value)*.15;
      }
      if (rail || !(nx || ny)) break;
      x+=u*length+nx*(laser?.03:.02); y+=v*length+ny*(laser?.03:.02);
      const dot=2*(u*nx+v*ny);
      u-=dot*nx; v-=dot*ny;
      run+=length;
    }
    this.range=bestDist;
    return top+min(cross,16)-penalty;
  }

  private aimGun() {
    const me=this.me, t=this.t;
    this.pressure = 0;
    this.armed = (me.ammo>0 || me.powerShots>0 || t>=70 || !!this.frag)
      && !me.charging && me.cooldown < .009;
    this.fire = false;
    this.barrel = me.angle;
    if (!this.foes.length || me.charging) return;
    if (this.frag) {
      const p=this.frag;
      const safe=dist(me,p) > 105 || guard(me)>.75 || !this.m.clear(me.x,me.y,p.x,p.y);
      if (this.armed && safe && this.foes.some(q=>dist(q.t,p)<68) &&
        !this.friends.some(q=>dist(q,p)<68)) this.fire=true;
      return;
    }
    if (me.power==='mine') {
      this.fire=this.armed && !me.camo && this.nearest>60 && me.throttle>.4;
      return;
    }
    if (me.cooldown>.31 || (!me.ammo&&!me.powerShots&&t<69.8&&me.ammoProgress<.74)) return;
    const beam=me.power==='laser'||me.power==='rail';
    const scatter=me.power==='scatter';
    const home=me.power==='homing';
    const urgent=this.nearest<134;
    const need = beam ? 48 : (me.camo?.left||0)>.4 ? 82 :
      (me.ammo<=2 && t<69 && !me.powerShots ? 43 : this.t<60 ? 26 : 20);
    const prev=this.aim;
    if (t>=this.nextScan || prev.until<t || urgent) {
      let best=-1e6, aim=me.angle, score=0, range=0;
      const evaluate=(a:number)=>{
        const delta=abs(wrap(a-me.angle));
        const r=this.rate(a,scatter&&me.ammo===1?-.17:0);
        const gain=r/(1+.53*max(0,delta-me.cooldown*3.6))-
          (urgent?11:6)*delta+(abs(wrap(a-prev.angle))<.035?3:0);
        if (gain>best) {best=gain; aim=a; score=r; range=this.range;}
      };
      evaluate(me.angle);
      if (prev.score>0) evaluate(prev.angle);
      for (const q of this.foes) {
        if (!q.los && me.power!=='rail' && q.path>6) continue;
        evaluate(q.a);
        const lead=clamp((q.d-45)/165,.02,.4);
        evaluate(atan2(q.t.y-me.y+q.vy*lead,q.t.x-me.x+q.vx*lead));
        if (q.d<240) {
          evaluate(q.a+.09);evaluate(q.a-.09);
          if (q.d<128) {evaluate(q.a+.21);evaluate(q.a-.21);}
        }
      }
      if (me.power!=='rail') {
        const n = this.nearest<400 || beam ? 94 : 56;
        const off = (Math.floor(t*13)*.381966)%1;
        for (let i=0;i<n;i++) {
          if (!(i%12) && performance.now()>this.stop-1.6) break;
          const sign = i%2 ? 1 : -1;
          evaluate(me.angle + (Math.floor(i/2)+off)*sign*4.2/n);
        }
        const mid=aim;
        if (best>10) for (const delta of [-.012,.012,-.024,.024]) evaluate(mid+delta);
      }
      this.aim={angle:aim,score,range,until:t+.21};
      this.nextScan=t+(urgent?.03:this.nearest>380?.16:.083);
    }
    const a=wrap(this.aim.angle-me.angle);
    if (this.aim.score>need*.82) {
      this.barrel=this.aim.angle;
      this.pressure=clamp(this.aim.score/45,.5,2.4) * (beam ? 2 : 1);
      if (this.targetItem && !urgent) this.pressure*=.54;
      if (this.aim.range>340 && !beam) this.pressure*=.64;
    }
    if (!this.armed) return;
    const delta=clamp(a,-.0325,.0325);
    const angle=me.angle+delta;
    let rate=this.rate(angle,scatter&&me.ammo===1?-.17:0);
    if (scatter && me.ammo>1) {
      const l=this.rate(angle,-.17),r=me.ammo>=3?this.rate(angle,.17):0;
      rate=min(rate,l,r)<-60 ? -80 : max(rate,l,r)+min(22,(l+r)*.25);
    }
    if (home && rate>=0 && abs(a)<.3 && !me.camo) rate+=33;
    const fast=rate>91 || urgent && rate>70;
    const matched=abs(a)<.043 || rate>this.aim.score*(this.nearest<140?.80:.68);
    if (rate<need || !(matched||fast)) return;
    if (beam && (this.incoming<17 || this.earliest<7) && !me.shield && !kitGuard(me)) return;
    if (beam && (this.rate(angle,0,-.011)<0 || this.rate(angle,0,.011)<0)) return;
    this.fire=true;
    this.desired=delta/.0325;
    this.lastShot=t;
    this.nextScan=t+.18;
  }

  // Risk against the hull and the gun in local coordinates. Hard hits dominate
  // tactical preferences. Clearance still matters on two otherwise safe paths.
  private risk(x: number, y: number, c: number, s: number, k: number) {
    const z=this.hazards[k];
    let risk=0;
    for (let i=0;i<z.n;i++) {
      const px=z.x[i]-x,py=z.y[i]-y, r=z.r[i];
      const d2=px*px+py*py;
      if (d2>sq(51+r)) continue;
      const X=px*c+py*s,Y=abs(py*c-px*s);
      const ax=max(0,abs(X+.5)-13.5);
      const ay=max(0,Y-12);
      let gap=sqrt(ax*ax+ay*ay)-4.7;
      if (X>12) gap=min(gap,sqrt(sq(max(0,X-23.7))+sq(max(0,Y-1.7)))-4);
      gap-=r;
      if (gap<.65) return 30000+500*(MAX-k)+min(22,-gap)*8;
      risk+=.029*sq(max(0,16-gap))+.004*sq(max(0,30-gap));
      if (gap<4) risk+=5*sq(4-gap);
    }
    for (const q of this.beams) if (k===q.k) {
      const dx=x-q.x,dy=y-q.y;
      const l=clamp(dx*q.dx+dy*q.dy,0,q.length);
      const R=sqrt(sq(dx-l*q.dx)+sq(dy-l*q.dy));
      const f=abs(q.dy*c-q.dx*s), g=abs(q.dy*s+q.dx*c);
      const safe=R-max(14*f+12*g+2,23*f+1.7*g+1.3)+0-q.width;
      if (safe<2) return 62000+400*(MAX-k)-150*safe;
      risk+=1.3*sq(max(0,13-safe));
    }
    for (const p of this.obs.mines) {
      if (p.life<k*STEP || p.armIn>k*STEP+.015 || (this.me.aegis||0)>k*STEP+.02) continue;
      const dd=sq(x-p.x)+sq(y-p.y);
      if (dd<sq(24) && this.m.clear(p.x,p.y,x,y)) return 40000+500*(MAX-k);
      if (dd<sq(40)) risk+=(1600-dd)*.011;
    }
    return risk;
  }

  private advance(parent: Way, steer: number, drive: number, begin: number, n: number, id: number): Way {
    let x=parent.x, y=parent.y, a=parent.angle, cost=parent.cost;
    let danger=parent.danger, slow=parent.slow;
    const m=this.m;
    const delta=steer*.13, step=drive*3.6;
    const first = begin===0;
    const decay = 1/(1+begin*.1);
    const myGuard=guard(this.me);
    const locked=this.me.charging?.left||0;
    for (let k=begin+1; k<=begin+n;k++) {
      const hold=k*STEP<locked;
      const d=hold ? 0 : delta;
      const u=cos(a+d*.625),v=sin(a+d*.625);
      a+=d;
      const c=cos(a),s=sin(a);
      let tx=x+(hold?0:u*step),ty=y+(hold?0:v*step);
      if (tx%64<29 || tx%64>35 || ty%64<29 || ty%64>35) {
        const pen=m.overlap(tx,ty,c,s);
        if (pen>0) {
          tx+=m.nx*(pen+.002);
          ty+=m.ny*(pen+.002);
          if (pen>.12) {
            cost+=decay*(.54+pen*.65);
            slow+=pen;
          }
        }
      }
      for (const t of this.obs.tanks) {
        if (t.id===this.me.id || !t.alive || t.camo && t.team!==this.me.team) continue;
        if (abs(t.x-tx)>73||abs(t.y-ty)>73) continue;
        const px=t.x+t.vx*min(.17,k*STEP)-tx,py=t.y+t.vy*min(.17,k*STEP)-ty;
        if (px*px+py*py<sq(38)) {
          tx=x;ty=y;cost+=decay*4;
        }
      }
      x=tx;y=ty;
      if (this.danger || this.obs.mines.length) {
        const r=this.risk(x,y,c,s,k);
        if (r>10000) {danger=r;break;}
        cost+=r/(.85+.065*k);
      }
    }
    const k=begin+n, seconds=k*STEP;
    const gd=sqrt(sq(x-this.gx)+sq(y-this.gy));
    const offset=wrap(atan2(this.gy-y,this.gx-x)-a);
    const turn=min(abs(offset),PI-abs(offset));
    const diff=abs(wrap(this.barrel-a));
    let pose=gd*this.goalWeight+turn*max(0,this.goalWeight)*15;
    if (this.goalWeight<0) pose=max(-320,pose);
    // Keep an escape direction and discourage staying against two walls.
    const corners=m.links[cell(x,y)]?.length??0;
    if (corners<2 && !this.targetItem) pose+=14;
    if (first) {
      if (drive!==this.lastDrive) cost+=1.3;
      if (steer*this.lastSteer<0) cost+=1.1;
      if (this.t<this.retreatUntil && drive!==this.escape) cost+=43;
    }
    cost+=abs(drive-parent.drive)*1.25*decay;
    if (drive===0 && this.goalWeight>.5) cost+=1.7*decay;
    if (this.pressure>0 && !this.fire) {
      const aimCost=min(diff,1.6)*this.pressure;
      cost+=aimCost*33*decay;
      pose+=aimCost*14;
    }
    for (const q of this.foes) {
      const ex=q.t.x-x,ey=q.t.y-y;
      if (abs(ex)>310||abs(ey)>310 || q.t.camo) continue;
      const D=sqrt(ex*ex+ey*ey);
      const inFront=-(ex*q.c+ey*q.s);
      const side=abs(ex*q.s-ey*q.c);
      if (D>310) continue;
      const exposed=q.los || D<97 && q.path<=3;
      const nearby=exposed || q.path<=3;
      if (myGuard>seconds+.24 || this.me.camo && q.ready<.4) {
        if (exposed) pose+=.4*D;
        continue;
      }
      if (!nearby) continue;
      let p=0;
      const lethal = q.ready<seconds+.25;
      const close=max(0,118-D);
      if (!this.me.shield && !kitGuard(this.me)) {
        p+=close*(lethal?.37:.12)*max(.15,(inFront/D+.5));
        if (lethal && inFront>5 && (exposed || D<77)) {
          const gun=max(0,1-side/(43+D*.14));
          p+=gun*max(0,(246-D)*.24);
          if (D<100 && side<29) p+=sq(100-D)*.035;
        }
        if (D<82 && (guard(q.t)>.3 || q.t.shield || kitGuard(q.t))) p+=120-D;
      }
      if (q.t.id===this.focus && exposed && !this.targetItem) {
        pose+=.67*max(0,this.spacing-D);
        if (this.pressure===0 && !this.fire && this.me.cooldown<.36)
          pose+=min(1.7,abs(wrap(atan2(ey,ex)-a)))*13;
      }
      cost+=p*decay*.88;
    }
    const value=cost+danger+pose;
    return {x,y,angle:a,cost,value,steer,drive,slow,danger,first:first?id:parent.first};
  }

  private search() {
    const me=this.me;
    const root: Way={x:me.x,y:me.y,angle:me.angle,drive:this.lastDrive,steer:this.lastSteer,
      first:0,value:0,cost:0,slow:0,danger:0};
    const near=this.danger===2, combat=this.nearest<200;
    const layers=near ? 10 : this.danger ? 7 : combat ? 4 : 3;
    const width=near ? 11 : this.danger ? 7 : 4;
    const n=near ? 4 : 5;
    let beam=[root], choices: Way[]=[];
    let best=root;
    for (let h=0;h<layers;h++) {
      const list:Way[]=[];
      for (let p=0;p<beam.length;p++) {
        const b=beam[p];
        const diff=wrap(atan2(this.gy-b.y,this.gx-b.x)-b.angle);
        const turn=abs(diff)>PI/2 ? diff-Math.sign(diff)*PI : diff;
        const nav=clamp(turn/(n*.13),-1,1);
        const aim=clamp(wrap(this.barrel-b.angle)/(n*.13),-1,1);
        for (let j=0;j<12;j++) {
          const drive=j%3===0 ? 1 : j%3===1 ? -1 : 0;
          let steer=j<3 ? 0 : j<6 ? 1 : j<9 ? -1 : this.pressure&&!this.fire?aim:nav;
          if (j>=9 && (abs(steer)>.98 || abs(steer)<.04)) continue;
          if (j%3===2 && h>0 && !near && abs(steer)>.9) continue;
          if (me.charging) steer=0;
          const child=this.advance(b,steer,drive,h*n,n,list.length);
          list.push(child);
          if (me.charging && (h+1)*n*STEP<me.charging.left) break;
        }
        if (performance.now()>this.stop) break;
      }
      if (h===0) choices=list.slice();
      list.sort((a,b)=>a.value-b.value);
      best=list[0];
      if (best.danger || performance.now()>this.stop) break;
      beam=[];
      for (const c of list) {
        if (c.danger) break;
        let distinct=true;
        for (const w of beam) {
          if (sq(c.x-w.x)+sq(c.y-w.y)+sq(17*(c.angle-w.angle))<sq(near?9:12)) {distinct=false;break;}
        }
        if (distinct) beam.push(c);
        if (beam.length>=width) break;
      }
    }
    return choices[best.first] || root;
  }

  override decide(ctx: PlayerContext): Decision {
    const start=performance.now();
    this.stop=start+3.1;
    const o=ctx.observe(), me=o.self;
    this.obs=o; this.me=me; this.t=o.match.elapsed;
    if (!this.m) {
      this.m=new Maze(o.map);
      return {segments:[{ticks:5}]};
    }
    this.targets();
    this.planRoute();
    this.prepare();
    this.desired=0;
    this.aimGun();
    const kit=me.kit?.type;
    this.use=kit==='camo' ? (!this.fire && this.nearest<318) :
      !!kit && (this.incoming<=5 || this.nearest<89 || (kit==='magnet' && this.incoming<14) ||
         this.beams.length>0 && kit==='aegis' || this.earliest<7 && this.density>3);
    const move=this.search();
    this.lastDrive=move.drive;
    this.lastSteer=move.steer;
    let ticks=this.nearest<106 || this.incoming<8 ? 4 : this.nearest<220||this.danger===2 ? 7 : 12;
    if (!this.fire && this.pressure>0 && me.cooldown<.1) {
      ticks=min(ticks,max(2,Math.ceil(abs(wrap(this.barrel-me.angle))/.0325)));
    }
    if (me.cooldown>.01 && me.cooldown<.12)
      ticks=min(ticks,max(1,Math.ceil(me.cooldown*120)-1));
    if (me.charging) ticks=min(ticks,max(1,Math.ceil(me.charging.left*120)));
    if (this.fire && !this.frag && me.power!=='mine') {
      return {segments:[{ticks:1,steer:this.desired,throttle:move.drive,fire:'once',use:this.use?'once':undefined},
        ...(ticks>1 ? [{ticks:ticks-1,steer:move.steer,throttle:move.drive}] : [])]};
    }
    return {segments:[{ticks,steer:move.steer,throttle:move.drive,fire:this.fire?'once':undefined,
      use:this.use?'once':undefined}]};
  }
}
