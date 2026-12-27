import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { Decision, PlayerContext } from '../players/types.ts';
import type { BotContext } from './types.ts';
import type { Point, ReadonlyGameMap, Wall } from '../types.ts';

type Tank = BotContext['self'];
type Shell = BotContext['bullets'][number];

// 赛场固定为 20 × 10。STEP 表示搜索的采样间隔，MAX 是可查询的最后一层。
// 子弹的远期落点另记在 32 像素网格中，仅作为选择路线的辅助信息。
const PI = Math.PI, TAU = 2 * PI, STEP = 1 / 30, MAX = 56;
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
  dx = new Float64Array(128);
  dy = new Float64Array(128);
  add(x: number, y: number, r: number, dx=0, dy=0) {
    if (this.n >= 128) return;
    this.x[this.n] = x;
    this.y[this.n] = y;
    this.dx[this.n]=dx;this.dy[this.n]=dy;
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
  danger: number;
  first: number;
  hx: number; hy: number; hu: number; hv: number;
}
function makeWay(): Way {
  return {x:0,y:0,angle:0,cost:0,value:0,steer:0,drive:0,danger:0,first:0,hx:0,hy:0,hu:0,hv:0};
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
  mine: -1, rapid: 3.1, scatter: 3.5, frag: 5.4, homing: 14, laser: 3, rail: 9,
  shield: 24, magnet: 22, aegis: 21, camo: 13,
};

export class ContestantBot extends AbstractPlayer {
  private m!: Maze;
  private obs!: BotContext;
  private me!: Tank;
  private t = 0;
  private stop = 0;
  private chase?: Shell;
  private heat = new Float32Array(40*20);
  private hazards = Array.from({length: MAX + 1}, () => new Slice());
  private beams: Line[] = [];
  private crossfire: Line[] = [];
  private sensedFrag?: Shell;

  private earliest = 99;
  private danger = 0;
  private incoming = 0;
  private foes: Target[] = [];
  private friends: Tank[] = [];
  private goal = -1;
  private gx = 0;
  private gy = 0;
  private goalWeight = 0;
  private initialD=0;
  private assault=0;
  private cover?:Tank;
  private help=0;
  private moving=0;
  private focus = -1;
  private spacing = 180;
  private nearest = 9999;
  private targetItem = false;
  private desired = 0;
  private pressure = 0;
  private aim: Aim = {angle: 0, score: 0, range: 0, until: -1};
  private lockX = new Float64Array(256);
  private lockY = new Float64Array(256);
  private lockC = new Float64Array(256);
  private lockS = new Float64Array(256);
  private paths=[Array.from({length:400},makeWay),Array.from({length:400},makeWay)];
  private picks=Array.from({length:24},makeWay);
  private work:Way[]=[];
  private keep:Way[]=[];
  private out=this.paths[0];
  private face = 0;
  private turnWeight = 0;
  private centerWeight = 0;
  private access = new Float32Array(200);
  private active = false;
  private readonly obstacles: Tank[]=[];
  private exposure=0;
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

  // 观测只在本次决策有效。保留目标编号以减少来回换目标，同时更新双方的冷却和视线。
  private targets() {
    const me = this.me, m = this.m;
    const d = m.distances(at(me));
    this.foes.length = 0;
    this.friends.length = 0;
    this.nearest = 2000;
    this.obstacles.length=0; this.exposure=0;
    for (const t of this.obs.tanks) {
      if (!t.alive || t.id === me.id) continue;
      if (dist(t,me)<235 && (!t.camo||t.team===me.team)) this.obstacles.push(t);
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
      if (los && D<300) this.exposure++;
      const v = t.camo ? 0 : 1;
      this.foes.push({t, d:D, path, a, los, ready, c:cos(t.angle), s:sin(t.angle),
        vx: clamp(t.vx, -108, 108) * v, vy: clamp(t.vy, -108, 108) * v});
    }
  }

  // 比较到达道具和交战区域的实际通路。碰到两队混战时优先支援近处的队友。
  private planRoute() {
    const me = this.me, m = this.m;
    const start = at(me), ds = m.distances(start);
    let enemy: Target | undefined, best = 1e5;
    let group = 0;
    this.cover=undefined;
    this.help=0;
    let minD=1e6;
    for(const f of this.friends) {
      const d=ds[at(f)]*64+.28*dist(f,me);
      if (d<minD) {this.cover=f;minD=d;}
    }
    const buddy=this.cover;
    const support=buddy && this.foes.length>1 ? m.distances(at(buddy)) : null;
    for (const q of this.foes) {
      const t = q.t;
      if (q.path < 5) group++;
      const allyDist=support?support[at(t)]:0;
      const s = q.path * 39 + q.d * .34 - (q.los ? 103 : 0) +
        (support ? min(9,allyDist)*19 - (allyDist<4?65:0) : 0) +
        (guard(t) > .5 || kitGuard(t) ? 250 : 0) + (t.shield ? 65 : 0) +
        (t.camo ? 173 : 0) - (this.focus === t.id ? 63 : 0) - 48 * q.ready;
      if (s < best) { best = s; enemy = q; }
    }
    const power = guard(me) > .65 || kitGuard(me) || !!me.camo;
    const strong = power || me.shield || me.power === 'scatter' && me.ammo >= 4;
    const late = this.t > 103;
    const outnumbered = max(0, group - 1);
    const bad = enemy && (guard(enemy.t) > .5 || kitGuard(enemy.t) || enemy.t.shield);
    this.focus = enemy ? enemy.t.id : -1;
    this.moving=0;
    if (enemy) this.moving=(enemy.vx*(me.x-enemy.t.x)+enemy.vy*(me.y-enemy.t.y))/max(enemy.d,1);
    if (enemy && buddy && support && support[at(enemy.t)]<6 && enemy.path>3)
      this.help=1;
    this.spacing = (power ? 52 : strong ? 92 : late ? 109 : 151)
      + (bad ? 85 : 0) + outnumbered * 38 + (me.ammo <= 1 && this.t < 69 ? 44 : 0);
    if (enemy && !bad && !enemy.t.camo && enemy.d < 205 &&
        (enemy.ready > .34 || abs(wrap(enemy.t.angle - enemy.a - PI)) > 1.86)) this.spacing *= .67;
    let dest: Point = enemy?.t || me;
    let itemScore = 0;
    this.targetItem = false;
    for (const p of this.obs.powerups) {
      const id = at(p), steps = ds[id];
      if (steps > p.life * 1.75 + .5 || (p.type === 'shield' && me.shield)) continue;
      const value = itemValue[p.type]+(p.type==='homing'||p.type==='camo'?6:0);
      const dp = m.distances(id);
      let near = 200;
      for (const t of this.obs.tanks) if (t.alive && t.id !== me.id)
        near = min(near, dp[at(t)] + dist(t, p) / 400);
      const s = value - .77 * steps - max(0, steps - near) * 2.75 +
        (id === this.goal ? 2 : 0) - (power && enemy && enemy.path < 6 ? 8 : 0) -
        (this.t + steps * .7 > 118 ? 9 : 0);
      if (s > itemScore && value > 0) {
        dest = p;
        itemScore = s;
        this.targetItem = true;
      }
    }
    if (!this.targetItem && enemy && enemy.path <= 5 && (bad && !strong || me.power === 'mine' ||
        !this.help && group>1 && !strong && this.friends.length===1 && buddy && ds[at(buddy)]>4 ||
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
        if (support) s-=.96*support[i];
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
      if (!m.clear(me.x, me.y, x, y, k?22:20.3)) break;
      wx = x; wy = y; i = next;
    }
    if (i === this.goal || (combat && enemy?.los && enemy.d < 286)) {
      wx = dest.x; wy = dest.y;
    }
    this.gx = wx;
    this.gy = wy;
    this.goalWeight = this.targetItem ? 1.55 : 1.1;
    this.initialD = sqrt(sq(this.gx-me.x)+sq(this.gy-me.y));
    this.turnWeight=0;
    this.centerWeight=this.targetItem ? 0.08:.42;
    this.active=false;
    this.assault=0;
    if (!enemy) this.goalWeight = 0;
    else {
      this.face=enemy.a;
      const direct=enemy.los && enemy.d<340;
      this.active=direct || enemy.path<=4;
      this.turnWeight=direct ? .71 : enemy.path<=4 ? .41 : enemy.path<=6 ? .14 : .03;
      if (this.targetItem && enemy.d>124) this.turnWeight*=.15;
      if (me.cooldown>.16 && enemy.d<223 && !strong) this.turnWeight*=.33;
      if (combat) {
        const foeTurn=abs(wrap(enemy.a+PI-enemy.t.angle)), myTurn=abs(wrap(me.angle-enemy.a));
        const duel=this.foes.length===1;
        const winning=enemy.ready>.32 && me.cooldown<.12 && enemy.d<119 ||
          foeTurn>1.65 && enemy.ready<1 || enemy.t.power==='mine';
        this.assault=power ? 2.2 : strong ? 1.5 : bad || me.ammo<3 ? 0 :
          winning && myTurn<1.38 && outnumbered<1 ? 1.32 : 0;
        if (this.assault) {
          this.spacing=power?42:85;
          this.goalWeight=power?1.55:1.04;
        } else if (enemy.los) {
          this.spacing=bad?245:this.help?146:duel?192:199;
          if(this.moving>53 && !this.help) this.spacing+=21;
          this.goalWeight=clamp((enemy.d-this.spacing)/65,-.42,.83);
        } else this.goalWeight=clamp(.34+(enemy.path-3)*.22,.28,1.15);
      }
    }
    if (this.help && combat && !this.assault) this.goalWeight*=1.19;
    if (sq(this.homeX - me.x) + sq(this.homeY - me.y) > 33 * 33) {
      this.homeTime = this.t;
      this.homeX = me.x;
      this.homeY = me.y;
    } else if (this.t > this.homeTime + 1.95 && this.goalWeight > .55 && this.nearest > 144) {
      this.homeTime = this.t;
      this.retreatUntil = this.t + .34;
      this.escape = Math.sign((cx(start)-me.x)*cos(me.angle)+(cy(start)-me.y)*sin(me.angle)) || -1;
    }
  }

  // 普通炮弹在两次撞墙之间匀速运动。到达反射点后，当前步剩余的路程仍然要走完。
  private predict(b: Shell) {
    const m = this.m, me = this.me, own = b.owner === me.id;
    if (b.held === me.id || (own && (b.grace || 0) > MAX * STEP)) return;
    const sp = sqrt(b.vx * b.vx + b.vy * b.vy);
    if (sp < 1 || dist(b, me) > min(b.life, MAX * STEP) * (sp + 112) + 60) return;
    let x=b.x, y=b.y, u=b.vx/sp, v=b.vy/sp;
    let bounced = b.bounces;
    const held = b.held !== undefined;
    const homing = b.kind === 'homing';
    const end = min(homing||held?MAX:96, Math.ceil(min(b.life, b.fuse ?? 99) * 30));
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
      const ox=x,oy=y,live=bounced>0 || !own;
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
      if (k>=17 && k%4===1 && x>1 && y>1 && x<1279 && y<639) {
        const col=clamp(x/32-.5,0,38.999), row=clamp(y/32-.5,0,18.999);
        const j=(col|0)+40*(row|0), f=col-(col|0), g=row-(row|0);
        const value=(1.3-k*.0108);
        this.heat[j]+=value*(1-f)*(1-g);
        this.heat[j+1]+=value*f*(1-g);
        this.heat[j+40]+=value*(1-f)*g;
        this.heat[j+41]+=value*f*g;
      }
      if (k>MAX) continue;
      const d2 = sq(me.x-x)+sq(me.y-y);
      if (d2 > sq(108*t+68)) continue;
      const extra = homing ? min(16, 18*t*t) : held ? min(24,30*t) : 0;
      this.hazards[k].add(x,y,extra,live ? x-ox : 0,live ? y-oy : 0);
      if (d2 < sq(30+108*t+extra)) this.earliest = min(k,this.earliest);
      if (d2 < sq(26+extra)) this.incoming = min(k,this.incoming);
      if (d2 < sq(106) && k === 4) this.density++;
    }
    if (b.kind === 'frag' && (b.fuse ?? 3) < 1.6 && end<=MAX && end*STEP >= inv) {
      this.hazards[end].add(x,y,30);
      this.earliest = min(this.earliest,end);
    }
  }

  private prepare() {
    this.earliest = 99;
    this.incoming = 99;
    this.density = 0;
    this.beams.length = 0;
    this.crossfire.length=0;
    this.sensedFrag=undefined;
    for (const z of this.hazards) z.n = 0;
    this.frag = undefined;
    this.chase=undefined;
    this.heat.fill(0);
    for (const b of this.obs.bullets) {
      if (b.kind === 'frag' && b.owner === this.me.id && b.primed) this.frag = b;
      if (b.kind==='frag' && b.owner!==this.me.id && (b.primed || (b.fuse||0)<1.2) &&
          dist(this.me,b)<210) this.sensedFrag=b;
      if (b.kind==='homing' && !this.chase && b.held===undefined && !this.me.camo &&
          this.obs.tanks[b.owner]?.team!==this.me.team && dist(b,this.me)<205 && b.age>.61 &&
          !this.obs.tanks.some(t=>t.alive&&t.team!==this.obs.tanks[b.owner]?.team&&t.id!==this.me.id&&
              !t.camo&&dist(t,b)<dist(b,this.me)-10)) {
        this.chase=b;
        this.earliest=min(this.earliest,6);
        if(dist(b,this.me)<75)this.incoming=min(this.incoming,4);
      } else this.predict(b);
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
        const k=max(1,Math.floor(ch.left*30+.49));
        const l=clamp((this.me.x-a.x)*dx+(this.me.y-a.y)*dy,0,d);
        const D=sqrt(sq(this.me.x-a.x-l*dx)+sq(this.me.y-a.y-l*dy));
        if (D > 49+ch.left*110) continue;
        this.beams.push({x:a.x,y:a.y,dx,dy,length:d,width:ch.radius??2.7,k});
        this.earliest = min(k,this.earliest);
        if (D < 25+(ch.radius||2.7)) this.incoming = min(k,this.incoming);
      }
    }
    // A possible shot is not yet a projectile. Plan to keep a sideways
    // escape against the muzzle and against a shot centered after a short turn.
    if (!this.me.camo && guard(this.me)<.43 && !kitGuard(this.me)) {
      for (const q of this.foes) {
        const t=q.t;
        if (!q.los || q.d>153 || q.ready>.26 || t.camo || t.charging) continue;
        const d=wrap(q.a+PI-t.angle);
        if (abs(d)>1.65) continue;
        for (let h=0;h<2;h++) {
          const aim=h===0 ? t.angle : q.a+PI;
          if (!h && (abs(d)<.055 || abs(d)>.5)) continue;
          const dt=max(q.ready,h?abs(d)/3.9:0);
          const sx=t.x+q.vx*min(.13,dt), sy=t.y+q.vy*min(.13,dt);
          const dx=cos(aim),dy=sin(aim);
          const len=this.m.ray(sx,sy,dx,dy,q.d+86);
          if (len<34) continue;
          const weight=(h ? 0.51:.33)*(this.me.shield ? 0.42:1)*(q.d>150 ? 0.52:1)*
            (t.power==='scatter'?1.35:1)*(1-dt*1.35);
          this.crossfire.push({x:sx,y:sy,dx,dy,length:len,width:weight,k:dt*30});
        }
      }
    }
    this.danger = this.earliest < 25 ? 2 : this.earliest <= MAX || this.crossfire.length ? 1 : 0;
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
      if (h>0 && guard(me) < .45 && !kitGuard(me)) {
        const d=clamp((me.x-x)*u+(me.y-y)*v,0,length);
        const b=sq(me.x-x-u*d)+sq(me.y-y-v*d);
        if (!beam && b<sq(129)) {
          // A shell that stays in our half restricts our own escape for many seconds.
          const near=clamp(1-sqrt(b)/129,0,1);
          const dwell=min(1,length/70);
          penalty+=near*dwell*(run<300 ? 19 : run<550 ? 9 : 5);
        }
        if (b < sq(30)) {
          const s=run+d;
          if (laser && b<sq(24) && s<bestDist+12) return -99;
          if (s < 86 && s<bestDist+15 && b<sq(25)) return -75;
          if (s<bestDist || bestDist>68) penalty+= (b<sq(22)?1:.5) * 65 * max(0,1-s/365);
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
        const time=turn+(beam?(rail ? 0.45:.35):total/speed);
        if (time < (t.aegis||0) || (!beam && time < (t.magnet||0)+.16 && t.magnet)) continue;
        const lead=min(.54,time) * (t.charging ? 0 : time<.3 ? .75 : .50);
        const px=rx+q.vx*lead,py=ry+q.vy*lead;
        const p1=clamp(px*u+py*v,0,length);
        const miss=sqrt(sq(px-p1*u)+sq(py-p1*v));
        const e0=sqrt(err);
        const e=min(e0+.12*lead*min(108,abs(q.vx*v-q.vy*u)),miss+.8);
        const w=rail?27:me.power==='frag'?45:19;
        if (e > w+45) {
          if (!beam && e0<101) cross+=1.8*min(1,length/73);
          continue;
        }
        const coeff=(t.camo ? .32 : 1) * (kitGuard(t) && !beam ? .24 : 1);
        let value=0;
        if (beam) {
          value = 96*max(0,1-sq(e/(w+5))) + (e0<w && miss<w ? 22 : 0);
          if (t.charging || abs(q.c*v-q.s*u)<.27) value*=1.28;
        } else {
          const weight = total<50 ? 180-total*1.9 : 16+78/(1+total/160);
          value = weight*(.72*max(0,1-sq(e/(w+5)))+.28*max(0,1-e/(w+45)));
          const direct=h===0;
          const slip=abs(u*q.s-v*q.c);
          if (e < w && e0 < w) value += 7;
          if (direct && total>82 && time>.54) value*=.87;
          if (total<150 && slip<.35 && e<10) value+=10;
          const density=clamp(1-e0/98,0,1);
          cross+=density*min(1,length/73)*max(0,1-total*.00068)*(t.camo ? 0.32:1)*12;
          if (miss<w && time<.24 && e0<24) value+=48;
          if (total < 90 && e > w) value*=.31;
          if (total>360) value*=1- .00076*(total-360);
          if (h>0 && length<23) value*=.73;
        }
        value*=coeff;
        if (value>top) {top=value; bestDist=total;}
        cross+=min(26,value)*.15;
      }
      if (rail || !(nx || ny)) break;
      x+=u*length+nx*(laser ? 0.03:.02); y+=v*length+ny*(laser ? 0.03:.02);
      const dot=2*(u*nx+v*ny);
      u-=dot*nx; v-=dot*ny;
      run+=length;
    }
    this.range=bestDist;
    return top+min(cross,beam?16:42)-penalty;
  }

  // Inside two cells, score how many of the target's immediate escapes fail.
  // Stop, drive and reverse each give a different set of possible silhouettes.
  private lock(q: Target) {
    const me=this.me, t=q.t, m=this.m;
    const scatter=me.power==='scatter';
    const offset=scatter && me.ammo===1 ? -.17 : 0;
    const direct=q.a-offset;
    const turn=wrap(direct-me.angle);
    if (abs(turn)>.43 || !this.armed || performance.now()>this.stop-1.05) {
      this.pressure=q.d<91 ? 2.8 : 1.65;
      this.barrel=direct;
      return true;
    }
    const step=.05;
    for (let j=0;j<9;j++) {
      const steer=j%3-1, drive=(j/3|0)-1;
      let x=t.x,y=t.y,a=t.angle;
      for (let k=0;k<21;k++) {
        const d=drive*5.4, r=steer*.195;
        if ((t.charging?.left||0)<=k*step) {
          x+=cos(a+r*.58)*d; y+=sin(a+r*.58)*d; a+=r;
          const depth=m.overlap(x,y,cos(a),sin(a));
          if (depth>0) {x+=m.nx*depth;y+=m.ny*depth;}
        }
        const i=j*21+k;
        this.lockX[i]=x; this.lockY[i]=y;this.lockC[i]=cos(a);this.lockS[i]=sin(a);
      }
    }
    const score=(a:number)=>{
      const mx=me.x+27.75*cos(a),my=me.y+27.75*sin(a);
      const u=cos(a+offset),v=sin(a+offset);
      if (m.ray(me.x,me.y,cos(a),sin(a),28.3)<28.3) return -1;
      const length=m.ray(mx,my,u,v,155);
      if (length<q.d-51) return -1;
      let sum=0;
      const ds=me.power==='homing'?8.05:7;
      for (let j=0;j<9;j++) {
        let best=0;
        for (let k=0;k<21;k++) {
          const i=j*21+k;
          const l=min(length,(k+1)*ds);
          const dx=mx+l*u-this.lockX[i],dy=my+l*v-this.lockY[i];
          if (dx*dx+dy*dy<sq(28)) {
            const X=dx*this.lockC[i]+dy*this.lockS[i],Y=abs(dx*this.lockS[i]-dy*this.lockC[i]);
            const edge=min(max(abs(X+.5)-17,Y-15.9),max(abs(X-12)-15,Y-5));
            best=max(best,clamp((2-edge)*.23,0,1.29)*(1-.017*k));
            if (best>1.17) break;
          }
          if (l===length) break;
        }
        sum+=best*(j===4?1.6:j===1||j===7?1.24:1);
      }
      return sum-6*abs(wrap(a-direct));
    };
    let best=-99,angle=direct;
    for (let i=-3;i<=3;i++) {
      const a=direct+i*.049;
      const v=score(a);
      if(v>best) {best=v;angle=a;}
    }
    if (best<.12) return false;
    this.pressure=2.6;
    this.barrel=angle;
    this.aim={angle,range:q.d-27.75,score:86+best*6,until:this.t+.075};
    const adj=clamp(wrap(angle-me.angle),-.0325,.0325);
    const now=score(me.angle+adj);
    if (now<best*.88 && now<10.3) return true;
    if (me.camo && q.d>72 && now<9.5 && me.camo.left>.33) return true;
    if (q.ready>.19 && q.d>74 && this.assault>0 && now<7.6 && !scatter && me.power!=='rapid') return true;
    if (now<2.8 && me.ammo<3 && this.t<69 && !me.power) return true;
    this.desired=adj/.0325;
    this.fire=true;
    this.nextScan=this.t+.21;
    return true;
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
      if (this.armed && safe && this.foes.some(q=>dist(q.t,p)<79) &&
        !this.friends.some(q=>dist(q,p)<68)) this.fire=true;
      return;
    }
    if (me.power==='mine') {
      this.fire=this.armed && !me.camo && this.nearest>70 &&
        (me.throttle>.4 || me.throttle>=0 && (!this.danger || this.earliest>15)) &&
        !this.friends.some(q=>dist(me,q)<87);
      return;
    }
    const q=this.foes.find(q=>q.los && q.d<126 && !q.t.camo && guard(q.t)<.18);
    if (q && this.nearest>0 && me.cooldown<.19 && (me.ammo||me.powerShots) &&
        me.power!=='rail' && me.power!=='laser' && this.lock(q)) return;
    if (me.cooldown>.32 || (!me.ammo&&!me.powerShots&&t<69.8&&me.ammoProgress<.72)) return;
    const beam=me.power==='laser'||me.power==='rail';
    const scatter=me.power==='scatter';
    const home=me.power==='homing';
    const urgent=this.nearest<134;
    const need = beam ? 48 : (me.camo?.left||0)>.4 ? 82 :
      (me.ammo<=2 && t<69 && !me.powerShots ? (me.ammo===1?110:88) :
       me.ammo<=4 && t<59 && !me.powerShots ? 64 : this.t<45 ? 44 : 33);
    const prev=this.aim;
    if (t>=this.nextScan || prev.until<t || urgent) {
      let best=-1e6, aim=me.angle, score=0, range=0;
      const evaluate=(a:number)=>{
        const delta=abs(wrap(a-me.angle));
        const r=this.rate(a,scatter&&me.ammo===1?-.17:0);
        const drift=abs(wrap(a-this.face));
        const precision=drift<.18 && this.exposure>0;
        const gain=(r+(precision?6:0))/(1+.47*max(0,delta-me.cooldown*3.6))-
          (beam||home?0:this.turnWeight*min(1.8,drift)*11)-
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
          if (!(i%12) && performance.now()>this.stop-1.05) break;
          const sign = i%2 ? 1 : -1;
          evaluate(me.angle + (Math.floor(i/2)+off)*sign*4.2/n);
        }
        const mid=aim;
        if (best>10) for (const delta of [-.012,.012,-.024,.024]) evaluate(mid+delta);
      }
      this.aim={angle:aim,score,range,until:t+.21};
      this.nextScan=t+(urgent ? 0.03:this.nearest>380 ? 0.16:.083);
    }
    const a=wrap(this.aim.angle-me.angle);
    const backwards=this.active && !beam && !home && abs(wrap(this.aim.angle-this.face))>1.3;
    if (this.aim.score>need*.8 && !backwards) {
      this.barrel=this.aim.angle;
      this.pressure=clamp(this.aim.score/55,.45,2) * (beam ? 2 : 1);
      if (this.targetItem && !urgent) this.pressure*=.13;
      if (this.aim.range>270 && !beam) this.pressure*=.58;
      if (abs(a)>1.65 && !beam && !urgent) this.pressure*=.25;
    }
    if (!this.armed) return;
    const delta=clamp(a,-.0325,.0325);
    const angle=me.angle+delta;
    let rate=this.rate(angle,scatter&&me.ammo===1?-.17:0);
    if (scatter && me.ammo>1) {
      const l=this.rate(angle,-.17),r=me.ammo>=3?this.rate(angle,.17):0;
      rate=min(rate,l,r)<-60 ? -80 : max(rate,l,r)+min(22,(l+r)*.25);
    }
    if (home && rate>=0 && abs(a)<.36 && !me.camo) rate+=65;
    const fast=rate>120 || urgent && rate>88;
    const matched=abs(a)<.043 || rate>this.aim.score*(this.nearest<140 ? 0.80:.68);
    if (rate<need || !(matched||fast)) return;
    if (this.active && !beam && !home && abs(wrap(angle-this.face))>1.32 && rate<108) return;
    if (q && q.d<90 && abs(wrap(angle-q.a))>.12 && !beam && !home && !scatter) return;
    if (this.targetItem && rate<83 && this.nearest>165 && !beam && !home) return;
    if (!beam && !home && rate<82 && this.aim.range>340 && me.ammo<6 && t<55) return;
    if (!beam && !home && rate<108) {
      const minRate=min(this.rate(angle,0,-.008),this.rate(angle,0,.008));
      if (minRate<-8 || rate+.56*minRate<need*1.20 || rate<73 && minRate<need*.48) return;
    }
    if (beam && (this.incoming<17 || this.earliest<7) && !me.shield && !kitGuard(me)) return;
    if (beam && (this.rate(angle,0,-.011)<0 || this.rate(angle,0,.011)<0)) return;
    this.fire=true;
    this.desired=delta/.0325;
    this.nextScan=t+.18;
  }

  // Risk against the hull and the gun in local coordinates. Hard hits dominate
  // tactical preferences. Clearance still matters on two otherwise safe paths.
  private risk(x: number, y: number, c: number, s: number, k: number, vx:number, vy:number) {
    const z=this.hazards[k];
    let risk=0;
    for (let i=0;i<z.n;i++) {
      let px=z.x[i]-x,py=z.y[i]-y;
      const r=z.r[i];
      const d2=px*px+py*py;
      if (d2>sq(51+r)) continue;
      if (d2<sq(37) && k<19) {
        const du=z.dx[i]-vx,dv=z.dy[i]-vy;
        const t=clamp((px*du+py*dv)/(du*du+dv*dv+.001),0,1);
        px-=du*t; py-=dv*t;
      }
      const X=px*c+py*s,Y=abs(py*c-px*s);
      const ax=max(0,abs(X+.5)-13.5);
      const ay=max(0,Y-12);
      let gap=sqrt(ax*ax+ay*ay)-4.7;
      if (X>12) gap=min(gap,sqrt(sq(max(0,X-23.7))+sq(max(0,Y-1.7)))-4);
      gap-=r;
      if (gap<.7) return 50000+2000*(MAX-k)+min(22,-gap)*12;
      risk+=.079*sq(max(0,14-gap))+.009*sq(max(0,30-gap));
      if (gap<5) risk+=(k<8?10:4)*sq(5-gap);
      if (gap<1.6) risk+=155;
    }
    if (k<34) for (let j=0;j<this.crossfire.length;j++) {
      const q=this.crossfire[j];
      if (k<q.k) continue;
      const run=27.75+4.667*(k-q.k);
      if (run>q.length) continue;
      const d2=sq(x-q.x-q.dx*run)+sq(y-q.y-q.dy*run);
      if (d2<sq(37)) {
        const d=sqrt(d2);
        risk+=q.width*(sq(37-d)*.032+max(0,20-d)*.78);
      }
    }
    for (const q of this.beams) if (k===q.k) {
      const dx=x-q.x,dy=y-q.y;
      const l=clamp(dx*q.dx+dy*q.dy,0,q.length);
      const R=sqrt(sq(dx-l*q.dx)+sq(dy-l*q.dy));
      const f=abs(q.dy*c-q.dx*s), g=abs(q.dy*s+q.dx*c);
      const muzzle=clamp(l+23.7*(q.dx*c+q.dy*s),0,q.length);
      const gun=sqrt(sq(dx+23.7*c-muzzle*q.dx)+sq(dy+23.7*s-muzzle*q.dy));
      const safe=min(R-14*f-12*g-2,gun-3)-q.width;
      if (safe<.85) return 50000+2000*(MAX-k)-410*safe;
      risk+=1.3*sq(max(0,13-safe));
    }
    for (const p of this.obs.mines) {
      if (p.life<k*STEP || p.armIn>k*STEP+.015 || (this.me.aegis||0)>k*STEP+.02) continue;
      const dd=sq(x-p.x)+sq(y-p.y);
      if (dd<sq(24) && this.m.clear(p.x,p.y,x,y)) return 50000+2000*(MAX-k);
      if (dd<sq(40)) risk+=(1600-dd)*.011;
    }
    return risk;
  }

  private advance(parent: Way, steer: number, drive: number, begin: number, n: number, id: number): Way {
    let x=parent.x, y=parent.y, a=parent.angle, cost=parent.cost;
    let danger=parent.danger;
    const m=this.m;
    const delta=steer*.13, step=drive*3.6;
    const first = begin===0;
    const decay = 1/(1+begin*.1);
    const myGuard=guard(this.me);
    const locked=this.me.charging?.left||0;
    const missile=this.chase;
    let hx=parent.hx,hy=parent.hy,hu=parent.hu,hv=parent.hv;
    let wx=parent.x,wy=parent.y;
    if (missile) {
      const i=cell(hx,hy), j=cell(wx,wy);
      if (m.links[i] && i!==j && !m.links[i].includes(j)) {
        const d=m.distances(j);
        for (const q of m.links[i]) if (d[q]<d[i]) {wx=cx(q);wy=cy(q);break;}
      }
    }
    for (let k=begin+1; k<=begin+n;k++) {
      const hold=k*STEP<locked;
      const d=hold ? 0 : k===1 && this.fire && !this.frag && this.me.power!=='mine'
        ? .75*delta+.0325*this.desired : delta;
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
            cost+=decay*(1.9+pen*3.1);
          }
        }
      }
      for (const t of this.obstacles) {
        if (abs(t.x-tx)>73||abs(t.y-ty)>73) continue;
        const px=t.x+t.vx*min(.17,k*STEP)-tx,py=t.y+t.vy*min(.17,k*STEP)-ty;
        if (px*px+py*py<sq(38)) {
          tx=x;ty=y;cost+=decay*4;
        }
      }
      const vx=tx-x,vy=ty-y;
      x=tx;y=ty;
      if (missile && k*STEP<=missile.life) {
        if (k===begin+4) {wx=x;wy=y;}
        if (missile.age+k*STEP>.9) {
          const a=atan2(hv,hu), b=a+clamp(wrap(atan2(wy-hy,wx-hx)-a),-.11667,.11667);
          hu=cos(b);hv=sin(b);
        }
        const len=161*STEP;
        const z=m.ray(hx,hy,hu,hv,len);
        hx+=hu*z;hy+=hv*z;
        if (z<len) {
          const dot=2*(hu*m.nx+hv*m.ny);
          hu-=dot*m.nx;hv-=dot*m.ny;
          hx+=hu*(len-z)+.02*m.nx;hy+=hv*(len-z)+.02*m.ny;
        }
        if (myGuard<k*STEP) {
          const d=sqrt(sq(x-hx)+sq(y-hy));
          if (d<21.8) {danger=50000+2000*(MAX-k);break;}
          const dot=((x-hx)*hu+(y-hy)*hv)/d;
          cost+=decay*(sq(max(0,37-d))*.31+max(0,dot-.5)*max(0,120-d)*.41);
        }
      }
      if (this.danger || this.obs.mines.length) {
        const r=this.risk(x,y,c,s,k,vx,vy);
        if (r>10000) {danger=r;break;}
        cost+=r/(1+.075*k);
      }
    }
    const k=begin+n, seconds=k*STEP;
    const gd=sqrt(sq(x-this.gx)+sq(y-this.gy));
    const offset=wrap(atan2(this.gy-y,this.gx-x)-a);
    const turn=min(abs(offset),PI-abs(offset));
    const diff=abs(wrap(this.barrel-a));
    const progress=this.goalWeight*(gd-this.initialD);
    cost+=decay*.22*progress;
    let pose=gd*this.goalWeight+turn*max(0,this.goalWeight)*11;
    if (this.goalWeight<0) pose=max(-320,pose);
    // Keep an escape direction and discourage staying against two walls.
    const corners=m.links[cell(x,y)]?.length??0;
    if (corners<2 && !this.targetItem) pose+=14;
    const edge=min(x,1280-x,y,640-y);
    const zone= .66*max(0,122-edge)+.14*max(0,245-edge)
      +.10*(abs(x-640)+abs(y-320)) - this.access[cell(x,y)];
    const area=this.centerWeight*zone;
    pose+=area;
    cost+=decay*.21*area;
    const face=abs(wrap(a-this.face));
    if (this.turnWeight>0) {
      const wrong=max(0,face-.29)*this.turnWeight;
      pose+=wrong*18;
      cost+=wrong*(this.pressure>0?13:24)*decay;
    }
    if (first) {
      if (drive!==this.lastDrive) cost+=1.3;
      if (steer*this.lastSteer<0) cost+=1.1;
      if (this.t<this.retreatUntil && drive!==this.escape) cost+=43;
    }
    cost+=abs(drive-parent.drive)*1.25*decay;
    if (drive===0 && this.goalWeight>.5) cost+=1.7*decay;
    if (this.pressure>0 && !this.fire) {
      const aimCost=min(diff,1.9)*this.pressure;
      cost+=aimCost*25*decay;
      pose+=aimCost*9;
    }
    for (const q of this.foes) {
      const ex=q.t.x-x,ey=q.t.y-y;
      if (abs(ex)>310||abs(ey)>310 || q.t.camo) continue;
      const D=sqrt(ex*ex+ey*ey);
      const inFront=-(ex*q.c+ey*q.s);
      const side=abs(ex*q.s-ey*q.c);
      if (D>310) continue;
      const exposed=q.los || D<114 && q.path<=3;
      const nearby=exposed || q.path<=4;
      if (!nearby) continue;
      const protectedNow=myGuard>min(1.05,seconds)+.29 || !!this.me.camo;
      const ownFront=abs(wrap(atan2(ey,ex)-a));
      const lethal = q.ready<min(seconds,.42)+.24;
      const them=guard(q.t)>.32 || kitGuard(q.t);
      const survive=this.me.shield || kitGuard(this.me);
      const focus=q.t.id===this.focus;
      let p=0;
      if (protectedNow) {
        if (exposed) pose+=.4*D;
      } else {
        const facing=clamp(.65+inFront/max(5,D)*.6,.15,1);
        const factor=(survive ? 0.29:1)*(lethal?1:.36)*(exposed?1:.44)*(this.assault>0 ? 0.5:1);
        const close=max(0,(them?218:158)-D);
        p+=close*(.11+.18*facing)*factor;
        if (inFront>5) {
          const gun=max(0,1-side/(50+D*.19));
          p+=factor*gun*max(0,(194-D)*.19);
          if (D<117 && side<45) p+=sq(117-D)*.05*factor;
          if (exposed && !survive && lethal && D<156 && side<48 &&
              (this.me.cooldown>.14 || ownFront>1.3 || this.me.ammo<1)) {
            p+=max(0,156-D)*.46*(1-side/48);
            pose+=sq(max(0,1.35-ownFront))*15;
          }
        }
        if (D<100 && them) p+=(150-D)*1.25;
        if (D<146 && ownFront>1.3) p+=(146-D)*.26*facing;
        if (this.fire && this.aim.range<70 && D<110) p*=.63;
      }
      if (focus && !this.targetItem && (exposed||q.path<=3)) {
        const turn=min(2.7,ownFront);
        if (!this.fire && !this.pressure) {
          pose+=turn*(exposed?22:14);
          p+=turn*(exposed?7:3);
        }
        if (exposed) {
          pose+=.86*max(0,this.spacing-D);
          if (D>this.spacing+40 && !this.fire) pose+=.18*(D-this.spacing);
          if (this.assault && D<114) p+=.56*max(0,D-48)*this.assault;
        }
      }
      cost+=p*decay;
    }
    // Reserve room on both sides of the hull. A lateral escape made by
    // pivoting with one track jammed is less predictable than a free turn.
    const walls=m.near[cell(x,y)];
    if (walls) {
      let space=0;
      for(let j=0;j<walls.length;j++) {
        const w=walls[j], dx=clamp(x,w.x1,w.x2)-x, dy=clamp(y,w.y1,w.y2)-y;
        const d2=dx*dx+dy*dy;
        if (d2<1600) space+=sq(40-sqrt(d2));
      }
      const wall=space*(this.danger ? 0.028:.019);
      cost+=wall*decay;
      pose+=wall;
    }
    // Be aware of waves beyond the current branch before pruning the beam.
    if (!danger && this.danger) {
      let future=0;
      for (let l=k+2;l<=min(MAX,k+14);l+=3) {
        const z=this.hazards[l];
        for (let i=0;i<z.n;i++) {
          const d2=sq(z.x[i]-x)+sq(z.y[i]-y);
          if (d2<sq(47)) future+=sq(47-sqrt(d2))/(l-k+1);
        }
      }
      pose+=future*.089;
    }
    const frag=this.sensedFrag;
    if (frag && myGuard<seconds+.25 && k<25) {
      const dt=min(seconds,.34);
      const d2=sq(frag.x+frag.vx*dt-x)+sq(frag.y+frag.vy*dt-y);
      if (d2<sq(109)) {
        const d=109-sqrt(d2);
        cost+=d*decay;
        pose+=d*1.72;
      }
    }
    // Beams are instantaneous. Encourage lateral movement already during
    // windup so the approach to a clear location survives branch pruning.
    for (const q of this.beams) if (k<q.k) {
      const px=x-q.x,py=y-q.y,l=clamp(px*q.dx+py*q.dy,0,q.length);
      const D=sqrt(sq(px-l*q.dx)+sq(py-l*q.dy));
      const left=q.k-k, width=q.width+22;
      const side=abs(q.dy*cos(a)-q.dx*sin(a));
      const canMove=3.6*left*min(1,side+.047*left);
      if (D<width+8) {
        pose+=max(0,width+4-D)*26 + max(0,width-D-canMove)*140;
        cost+=max(0,width-D)*5;
        pose-=side*min(8,left)*13;
      }
    }
    if (this.danger && myGuard<1.6) {
      const col=clamp(x/32-.5,0,38.999), row=clamp(y/32-.5,0,18.999);
      const j=(col|0)+40*(row|0), f=col-(col|0), g=row-(row|0);
      const q=this.heat;
      const field=((q[j]*(1-f)+q[j+1]*f)*(1-g)+(q[j+40]*(1-f)+q[j+41]*f)*g);
      cost+=field*decay*5.2;
      pose+=field*12;
    }
    if(this.cover && this.obstacles.length && k<18) {
      const d2=sq(x-this.cover.x)+sq(y-this.cover.y);
      if (d2<sq(91)) pose+=max(0,91-sqrt(d2));
    }
    const value=cost+danger+pose;
    const result=this.out[id];
    result.hx=hx;result.hy=hy;result.hu=hu;result.hv=hv;
    result.x=x; result.y=y; result.angle=a; result.cost=cost; result.value=value;
    result.steer=steer; result.drive=drive; result.danger=danger;
    result.first=first?id:parent.first;
    return result;
  }

  private safeLaunch(turn: number, drive: number) {
    const me=this.me, m=this.m;
    const a=me.angle+.0325*turn, c=cos(a), s=sin(a);
    const x=me.x+c*drive*.9, y=me.y+s*drive*.9;
    if (m.overlap(x,y,c,s)>.03 || m.ray(x,y,c,s,28.4)<28.4) return false;
    const scatter=me.power==='scatter';
    const mx=x+c*27.75, my=y+s*27.75;
    const lo=scatter?-1:0, hi=scatter?min(1,me.ammo-2):0;
    for (let i=lo; i<=hi; i++) {
      for (let j=-1;j<=1;j++) {
        const angle=a+.17*i+j*.012;
        let u=cos(angle),v=sin(angle),sx=mx,sy=my;
        let run=0;
        for (let h=0;h<5 && run<240;h++) {
          const len=m.ray(sx,sy,u,v,260-run);
          if (h>0) {
            const z=clamp((x-sx)*u+(y-sy)*v,0,len);
            const d2=sq(x-sx-z*u)+sq(y-sy-z*v);
            if (run>30 && h===1 && !scatter && this.nearest<65 &&
                this.foes.some(q=>q.d<65 && q.los && abs(wrap(q.a-a))<.095 && !q.t.camo)) break;
            if (d2<sq(39) && run+z<104) return false;
            if (d2<sq(40) && run+z<194 && this.aim.range>55) return false;
            if (d2<sq(67) && run+z<215 && this.aim.range>125 && this.density>1) return false;
          }
          if (this.friends.length) for (const t of this.friends) {
            const z=clamp((t.x-sx)*u+(t.y-sy)*v,0,len);
            if (run+z<155 && sq(t.x-sx-z*u)+sq(t.y-sy-z*v)<sq(30)) return false;
          }
          sx+=u*len+.02*m.nx; sy+=v*len+.02*m.ny;
          const dot=2*(m.nx*u+m.ny*v);
          u-=dot*m.nx;v-=dot*m.ny;run+=len;
        }
      }
    }
    return true;
  }

  // 交替使用两个对象池保存相邻深度的候选，将首个动作单独保留到搜索结束。
  // 临近计算预算时直接取最后一层里最安全的动作。
  private search() {
    const me=this.me;
    const root: Way={x:me.x,y:me.y,angle:me.angle,drive:this.lastDrive,steer:this.lastSteer,
      first:0,value:0,cost:0,danger:0,hx:this.chase?.x||0,hy:this.chase?.y||0,
      hu:(this.chase?.vx||0)/161,hv:(this.chase?.vy||0)/161};
    const near=this.danger===2, combat=this.nearest<200;
    const layers=near ? 11 : this.danger ? 9 : combat ? 4 : 3;
    const width=near ? (this.earliest<14?19:13) : this.danger ? 9 : 5;
    let start=0;
    const beam=this.keep, choices=this.picks;
    beam.length=0;beam.push(root);
    let best=root;
    for (let h=0;h<layers;h++) {
      const n=near ? (h===0 ? 2 : h<4 ? 4 : 6) : 5;
      const list=this.work;
      list.length=0;
      this.out=h===0 ? choices : this.paths[h&1];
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
          const child=this.advance(b,steer,drive,start,n,list.length);
          list.push(child);
          if (me.charging && (start+n)*STEP<me.charging.left) break;
        }
        if (performance.now()>this.stop) break;
      }
      start+=n;
      list.sort((a,b)=>a.value-b.value);
      best=list[0];
      if (best.danger || performance.now()>this.stop) break;
      beam.length=0;
      // Spread trajectories in position before filling in fine differences of heading.
      const ceiling=best.value+550;
      for (let pass=0; pass<2 && beam.length<width;pass++) {
      for (const c of list) {
        if (c.value>ceiling) break;
        if (c.danger) break;
        let distinct=true;
        for (const w of beam) {
          if (sq(c.x-w.x)+sq(c.y-w.y)+sq((pass?24:12)*(c.angle-w.angle))<sq(h===0?5:pass?10:23)) {distinct=false;break;}
        }
        if (distinct) beam.push(c);
        if (beam.length>=width) break;
      }
      }
    }
    return choices[best.first] || root;
  }

  override decide(ctx: PlayerContext): Decision {
    const start=performance.now();
    this.stop=start+2.55;
    const o=ctx.observe(), me=o.self;
    this.obs=o; this.me=me; this.t=o.match.elapsed;
    if (!this.m) {
      this.m=new Maze(o.map);
      for (let i=0;i<200;i++) {
        const adj=this.m.links[i];
        let space=2*adj.length;
        for (const j of adj) space+=this.m.links[j].length-1;
        this.access[i]=space*1.65;
      }
      return {segments:[{ticks:5}]};
    }
    this.targets();
    this.planRoute();
    this.prepare();
    this.desired=0;
    this.aimGun();
    const kit=me.kit?.type;
    this.use=kit==='camo' ? (!this.fire && (this.nearest<318 || !!this.chase)) :
      !!kit && (this.incoming<=5 || this.nearest<89 || (kit==='magnet' && this.incoming<14) ||
         this.beams.length>0 && kit==='aegis' || this.earliest<7 && this.density>3);
    const move=this.search();
    if (this.fire && me.power==='mine' && move.drive!==1 && !this.frag) this.fire=false;
    if (this.fire && !this.frag && me.power!=='mine' && me.power!=='rail' &&
        guard(me)<.8 && !this.safeLaunch(this.desired,move.drive)) {
      this.fire=false; this.nextScan=0;
    }
    this.lastDrive=move.drive;
    this.lastSteer=move.steer;
    let ticks=this.nearest<96 || this.earliest<=4 ? 3 : this.nearest<180||this.danger===2 ? 6 : 12;
    if (!this.fire && this.pressure>0 && me.cooldown<.1) {
      ticks=min(ticks,max(2,Math.ceil(abs(wrap(this.barrel-me.angle))/.0325)));
    }
    if (me.cooldown>.01 && me.cooldown<.12)
      ticks=min(ticks,max(1,Math.ceil(me.cooldown*120)-1));
    if (me.charging) ticks=min(ticks,max(1,Math.ceil(me.charging.left*120)));
    if(this.beams.length>0 || this.chase || this.earliest<18 || this.nearest<184) ticks=min(ticks,4);
    if (this.fire && !this.frag && me.power!=='mine') {
      return {segments:[{ticks:1,steer:this.desired,throttle:move.drive,fire:'once',use:this.use?'once':undefined},
        ...(ticks>1 ? [{ticks:ticks-1,steer:move.steer,throttle:move.drive}] : [])]};
    }
    return {segments:[{ticks,steer:move.steer,throttle:move.drive,fire:this.fire?'once':undefined,
      use:this.use?'once':undefined}]};
  }
}
