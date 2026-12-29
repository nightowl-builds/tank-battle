// 复盘工具：把录像（.ttr.json）变成文字，因为录像本身是数据，不是画面。
//
//   review <录像文件或文件夹> [--me 程序名] [--out 文件]
//       每局时间线，每次死亡带死前回放，最后是汇总和死因
//   review --habits <录像文件或文件夹> [--only 名字,名字] [--out 文件]
//       每个程序的打法习惯
//   两种都可以加 --names 登记名=显示的名字,登记名=显示的名字（主办方做材料时用，换掉录像里某个程序显示的名字）
//
// 时间都从开打（倒数结束）算起，位置写成“第几列第几行”，距离的单位是格（1 格 64 像素）。
// 武器是从录像里推断的：看被打死前一刻，身边有谁的子弹、光束或地雷。
// 第六轮起按得分制写：杀一个 1 分，只剩一方活着时这一方加 2 分；到时间没打完的局不作废。
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface Point {
  x: number;
  y: number;
}
interface Tank extends Point {
  id: number;
  alive: boolean;
  team: number;
  color: string;
  angle: number;
  steer: number;
  throttle: number;
  controller: { kind: string; botId?: string };
  power?: string | null;
  /** 正在蓄力的激光或电磁炮：还剩几秒、光路的折点、光束半宽。 */
  charging?: { weapon?: 'laser' | 'rail'; left: number; radius?: number; path: Point[] };
}
interface Bullet extends Point {
  owner: number;
  bounces: number;
  age: number;
  vx: number;
  vy: number;
  kind?: 'homing' | 'frag' | 'shard';
  /** 被哪辆车的磁场吸着。 */
  held?: number;
  /** 刚被磁场放开，还有几秒打不到主人。 */
  grace?: number;
}
interface Mine extends Point {
  owner: number;
  armIn: number;
  life: number;
}
interface Frame {
  time: number;
  tanks: Tank[];
  bullets: Bullet[];
  mines: Mine[];
  /** 有 width 的是电磁炮的光束，没有的是激光。 */
  beams: { points: Point[]; color: string; width?: number }[];
}
interface ReplayEvent {
  time: number;
  tick: number;
  event: { type: string; id?: number; owner?: number; power?: string; auto?: boolean };
}
interface Replay {
  config: { players: { kind: string; botId?: string }[] };
  map: { seed: string; cols: number; rows: number };
  duration: number;
  winner: number | null;
  frames: Frame[];
  events: ReplayEvent[];
}
interface Segment {
  ticks: number;
  steer: number;
  throttle: number;
  fire?: 'once' | 'held';
  /** 打开身上带着的神圣护盾、磁场、迷彩。 */
  use?: 'once' | 'held';
}
/** 一条完整的决策记录：第几帧、谁、这次交的全部计划。只有 --save 新存的录像才有。 */
interface DecisionRecord {
  tick: number;
  id: number;
  segments: Segment[];
}

const CELL = 64;
const TANK_SPEED = 108;
const TURN_SPEED = 3.9;
const MINE_LIFE = 40;
/** 得分制：杀一个敌人的分，和只剩自己这一方活着时加的分。 */
const KILL_POINTS = 1;
const SURVIVE_POINTS = 2;
const WINDUP: Record<string, number> = { 激光: 0.35, 电磁炮: 0.45 };
/** 车身四角和炮管尖，车头朝 x 正方向，加上子弹半径就是子弹打得到的范围。 */
const OUTLINE: Point[] = [
  { x: -16, y: -14 },
  { x: 15, y: -14 },
  { x: 15, y: 14 },
  { x: -16, y: 14 },
  { x: 25, y: -3 },
  { x: 25, y: 3 },
];
const SHELL_RADIUS = 2.7;
const NAMES: Record<string, string> = {
  claude: 'Claude',
  'claude-r3': 'Claude',
  gpt: 'GPT',
  'gpt-r3': 'GPT',
  gemini: 'Gemini',
  'gemini-r3': 'Gemini',
  deepseek: 'DeepSeek',
  'deepseek-r3': 'DeepSeek',
  fable: 'Fable',
  laika: 'Laika',
  hard: 'Hard',
  medium: 'Medium',
  easy: 'Easy',
  contestant: '你的新版',
  previous: '你的上一版',
  // 第五、六轮的登记名
  opus: 'Opus 5.5',
  fable52: 'Fable 5.2',
  sol: 'Sol',
  astra: 'Astra',
};
const POWERS: Record<string, string> = {
  shield: '护盾',
  rapid: '连发',
  scatter: '三连发',
  laser: '激光',
  homing: '追踪弹',
  frag: '破片弹',
  mine: '地雷',
  aegis: '神圣护盾',
  camo: '迷彩',
  magnet: '磁场',
  rail: '电磁炮',
};
/** 神圣护盾、磁场、迷彩捡到后最多带几秒，到时间自己打开（游戏里是 rules.ts 的 KIT.hold）。 */
const KIT_HOLD = 5;

interface Death {
  victim: number;
  killer: number;
  at: number;
  tick: number;
  weapon: string;
  bounces: number | null;
  distance: number;
  /** 致命一击的来龙去脉：谁、什么时候打的、飞了多久。 */
  shot: string;
  /** 粗判的类别，用来分类统计。 */
  verdict: string;
  /** 粗判的说明，带数字。 */
  verdictText: string;
}

interface Round {
  file: string;
  replay: Replay;
  go: number;
  names: string[];
  ids: string[];
  finished: boolean;
  winnerTeam: number | null;
  deaths: Death[];
  decisions: DecisionRecord[] | null;
}

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function cellName(point: Point) {
  return `第 ${Math.floor(point.x / CELL) + 1} 列第 ${Math.floor(point.y / CELL) + 1} 行`;
}

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distanceToSegment(point: Point, a: Point, b: Point) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

/** The last snapshot taken strictly before this moment (the one at the moment already shows the hit). */
function frameBefore(frames: Frame[], time: number) {
  let low = 0;
  let high = frames.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (frames[mid].time < time - 1e-6) low = mid;
    else high = mid - 1;
  }
  return low;
}

interface Hit {
  weapon: string;
  bounces: number | null;
  shell?: Bullet;
  mine?: Mine;
}

/** What killed a tank, judged from what was next to it just before. */
function weaponOf(replay: Replay, at: number, victim: number, killer: number): Hit {
  const index = frameBefore(replay.frames, at);
  const target = replay.frames[index].tanks[victim];
  const killerColor = replay.frames[0].tanks[killer]?.color;
  // A beam hits the moment it leaves the muzzle, so it shows up in the snapshots right after. One with
  // a width is a railgun's, which goes through walls and is not turned by them.
  const firedThen = replay.events.some(
    ({ time, event }) => event.type === 'fire' && event.id === killer && Math.abs(time - at) < 0.02,
  );
  for (const frame of replay.frames.slice(index, index + 3)) {
    for (const beam of frame.beams) {
      if (beam.color !== killerColor) continue;
      let closest = Infinity;
      for (let i = 1; i < beam.points.length; i++)
        closest = Math.min(closest, distanceToSegment(target, beam.points[i - 1], beam.points[i]));
      if (closest < 34 + (beam.width ?? 0) / 2 || firedThen)
        return beam.width
          ? { weapon: '电磁炮', bounces: null }
          : { weapon: '激光', bounces: beam.points.length - 2 };
    }
  }
  const frame = replay.frames[index];
  const mine = frame.mines.find((item) => item.owner === killer && distance(item, target) < 60);
  let bullet: Bullet | undefined;
  let best = 50;
  for (const shell of frame.bullets) {
    if (shell.owner !== killer) continue;
    const gap = distance(shell, target);
    if (gap < best) {
      best = gap;
      bullet = shell;
    }
  }
  if (bullet) {
    const kind = bullet.kind === 'homing' ? '追踪弹' : bullet.kind === 'shard' ? '破片' : bullet.kind === 'frag' ? '破片弹' : '普通子弹';
    // 磁场里转着的、和刚被磁场甩出来的子弹，都算磁场那辆车的。
    const magnet = bullet.held !== undefined ? '（磁场里转着的）' : bullet.grace !== undefined ? '（磁场甩出来的）' : '';
    return { weapon: kind + magnet, bounces: bullet.bounces, shell: bullet };
  }
  if (mine) return { weapon: '地雷', bounces: null, mine };
  return { weapon: '不明', bounces: null };
}

interface Trace extends Point {
  frame: number;
  vx: number;
  vy: number;
  bounces: number;
}

/** The fatal shell's path, oldest first: its birth time (now minus age) tells it apart in earlier snapshots. */
function traceShell(replay: Replay, index: number, shell: Bullet): Trace[] {
  const frames = replay.frames;
  const born = frames[index].time - shell.age;
  const trace: Trace[] = [{ frame: index, x: shell.x, y: shell.y, vx: shell.vx, vy: shell.vy, bounces: shell.bounces }];
  let current: Point = shell;
  for (let i = index - 1; i >= 0 && frames[i].time >= born - 0.05; i--) {
    let earlier: Bullet | undefined;
    let best = 40;
    for (const other of frames[i].bullets) {
      if (other.owner !== shell.owner || other.kind !== shell.kind) continue;
      if (Math.abs(frames[i].time - other.age - born) > 0.04) continue;
      const gap = distance(other, current);
      if (gap < best) {
        best = gap;
        earlier = other;
      }
    }
    if (!earlier) break;
    trace.unshift({ frame: i, x: earlier.x, y: earlier.y, vx: earlier.vx, vy: earlier.vy, bounces: earlier.bounces });
    current = earlier;
  }
  return trace;
}

/** How far the tank's outline reaches on either side of its centre, measured along (nx, ny). */
function spanAcross(tank: Tank, nx: number, ny: number): [number, number] {
  const cos = Math.cos(tank.angle);
  const sin = Math.sin(tank.angle);
  let low = Infinity;
  let high = -Infinity;
  for (const point of OUTLINE) {
    const value = (point.x * cos - point.y * sin) * nx + (point.x * sin + point.y * cos) * ny;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return [low - SHELL_RADIUS, high + SHELL_RADIUS];
}

/** Was this tank already in the shell's last straight stretch, and could it have left in time? */
function judgeStraight(round: Round, trace: Trace[], victim: number, hitTime: number) {
  const frames = round.replay.frames;
  let last = trace.length - 1;
  while (last > 0 && trace[last - 1].bounces === trace[last].bounces) last--;
  const start = trace[last];
  const seconds = Math.max(0, hitTime - frames[start.frame].time);
  const tank = frames[start.frame].tanks[victim];
  const speed = Math.hypot(start.vx, start.vy) || 1;
  const ux = start.vx / speed;
  const uy = start.vy / speed;
  const ahead = (tank.x - start.x) * ux + (tank.y - start.y) * uy;
  // Where the shell's line crosses the tank, against the tank's outline measured across that line.
  const line = (start.x - tank.x) * -uy + (start.y - tank.y) * ux;
  const [low, high] = spanAcross(tank, -uy, ux);
  if (ahead < 0 || line < low || line > high) {
    const off = ahead < 0 ? Math.hypot(tank.x - start.x, tank.y - start.y) : Math.min(Math.abs(line - low), Math.abs(line - high));
    return {
      seconds,
      verdict: '开进弹道',
      verdictText: `最后一段直线开始时车不在弹道上（差 ${round1(off / CELL)} 格），是后来开进去的`,
    };
  }
  // 向左右开出弹道：先把车身转到和弹道垂直（前进后退都行），再开出离得近的那一边。
  const across = Math.atan2(ux, -uy);
  const turned = Math.abs(Math.atan2(Math.sin(tank.angle - across), Math.cos(tank.angle - across)));
  const turn = Math.min(turned, Math.PI - turned);
  const need = turn / TURN_SPEED + Math.min(high - line, line - low) / TANK_SPEED;
  return {
    seconds,
    verdict: need <= seconds ? '时间够没躲' : '来不及',
    verdictText: `最后一段直线开始时车已在弹道上，躲开要约 ${round2(need)} 秒，实际有 ${round2(seconds)} 秒（没算墙）`,
  };
}

function describeShot(round: Round, hit: Hit, index: number, victim: number, killer: number, hitTime: number) {
  const { replay, go, names } = round;
  const who = names[killer];
  if (hit.weapon === '激光' || hit.weapon === '电磁炮') {
    // 光束有前摇：按下开火那一刻线就定死，蓄力完才射出。看线定住时车在不在线上、后来挪了多远。
    const pulled = replay.events
      .filter(({ time, event }) => event.type === 'charge' && event.id === killer && time < hitTime && time > hitTime - 1)
      .at(-1);
    const bounced = hit.bounces ? `，折了 ${hit.bounces} 次` : '';
    if (!pulled) {
      return {
        shot: `${who} 的${hit.weapon}${bounced}。录像里没找到它按下开火的那一刻。`,
        verdict: hit.weapon,
        verdictText: `${hit.weapon}射出前有 ${WINDUP[hit.weapon]} 秒蓄力，线在按下那一刻就定死`,
      };
    }
    const lockIndex = replay.frames.findIndex((frame) => frame.time >= pulled.time);
    const locked = replay.frames.slice(lockIndex, index + 1).find((frame) => frame.tanks[killer].charging);
    const path = locked?.tanks[killer].charging?.path ?? [];
    const reach = (locked?.tanks[killer].charging?.radius ?? 2.7) + 17;
    const offLine = (tank: Point) => {
      let closest = Infinity;
      for (let i = 1; i < path.length; i++) closest = Math.min(closest, distanceToSegment(tank, path[i - 1], path[i]));
      return closest;
    };
    const then = replay.frames[Math.max(0, lockIndex)].tanks[victim];
    const last = replay.frames[index].tanks[victim];
    const wait = round2(hitTime - pulled.time);
    const moved = round1(distance(then, last) / CELL);
    const shot = `${who} 在 ${round1(pulled.time - go)} 秒按下${hit.weapon}，线从那一刻定死，蓄力 ${wait} 秒后射出${bounced}${hit.weapon === '电磁炮' ? '，穿墙直线' : ''}。`;
    if (path.length < 2) return { shot, verdict: hit.weapon, verdictText: '录像里没记下这条线' };
    return offLine(then) > reach
      ? {
          shot,
          verdict: `开进${hit.weapon}的线`,
          verdictText: `线定住时车不在线上（离线 ${round1(offLine(then) / CELL)} 格），是蓄力的 ${wait} 秒里自己开进去的`,
        }
      : {
          shot,
          verdict: `在${hit.weapon}的线上没躲开`,
          verdictText: `线定住时车就在线上，蓄力的 ${wait} 秒里只挪了 ${moved} 格，没出去`,
        };
  }
  if (hit.mine) {
    const age = MINE_LIFE - hit.mine.life;
    return {
      shot: `${who} 放的地雷，在 ${cellName(hit.mine)}，放下 ${round1(age)} 秒，爆炸前车离雷 ${round1(distance(hit.mine, replay.frames[index].tanks[victim]) / CELL)} 格。`,
      verdict: '地雷',
      verdictText: '地雷位置一直看得见',
    };
  }
  if (!hit.shell) {
    return {
      shot: '录像里没找到致命的子弹（多半是贴脸开火，开火到命中不到一张快照的时间）。',
      verdict: '来不及',
      verdictText: '开火到命中不到 1/30 秒',
    };
  }
  const trace = traceShell(replay, index, hit.shell);
  const born = replay.frames[index].time - hit.shell.age;
  const flight = hitTime - born;
  const origin = trace[0];
  const verb = hit.shell.kind === 'shard' ? '的破片弹在这里炸开' : '打出';
  if (hit.shell.kind === 'homing') {
    return {
      shot: `${who} 在 ${round1(born - go)} 秒从 ${cellName(origin)} ${verb}，飞了 ${round1(flight)} 秒，反弹 ${hit.shell.bounces} 次。`,
      verdict: '追踪弹',
      verdictText: '追踪弹会自己拐弯',
    };
  }
  const judged = judgeStraight(round, trace, victim, hitTime);
  return {
    shot: `${who} 在 ${round1(born - go)} 秒从 ${cellName(origin)} ${verb}，飞了 ${round1(flight)} 秒，反弹 ${hit.shell.bounces} 次，最后一段直线飞了 ${round2(judged.seconds)} 秒。`,
    verdict: judged.verdict,
    verdictText: judged.verdictText,
  };
}

function controlName(steer: number, throttle: number) {
  const drive = throttle > 0.05 ? '前进' : throttle < -0.05 ? '后退' : '';
  const turn = steer > 0.05 ? '右转' : steer < -0.05 ? '左转' : '';
  return drive + turn || '不动';
}

/** 死前 2 秒车在干什么。录像每秒 30 张快照，转向和油门只记到快照时刻；开火事件是全的。 */
function lastSeconds(round: Round, death: Death) {
  const { replay, go } = round;
  const time = death.at + go;
  const frames = replay.frames.filter((frame) => frame.time >= time - 2 && frame.time < time);
  if (frames.length === 0) return '死前 2 秒：录像里没有这段。';
  const runs: { label: string; start: number }[] = [];
  for (const frame of frames) {
    const tank = frame.tanks[death.victim];
    const label = controlName(tank.steer, tank.throttle);
    if (runs.at(-1)?.label !== label) runs.push({ label, start: frame.time - time });
  }
  const steps = runs.map((run, i) => `${round2(run.start)}～${round2(runs[i + 1]?.start ?? 0)} 秒${run.label}`);
  const fires = replay.events
    .filter(({ time: at, event }) => event.type === 'fire' && event.id === death.victim && at >= time - 2 && at <= time)
    .map(({ time: at }) => `${round2(at - time)}`);
  let moved = 0;
  for (let i = 1; i < frames.length; i++) moved += distance(frames[i - 1].tanks[death.victim], frames[i].tanks[death.victim]);
  const from = frames[0].tanks[death.victim];
  const to = frames[frames.length - 1].tanks[death.victim];
  return `死前 2 秒：从 ${cellName(from)} 到 ${cellName(to)}，走了 ${round1(moved / CELL)} 格。操作（负数是死前多少秒）：${steps.join('；')}。开火：${fires.length ? `${fires.join('、')} 秒` : '没有'}。`;
}

function describePlan(segments: Segment[]) {
  const parts = segments.slice(0, 6).map((segment) => {
    const fire = segment.fire === 'once' ? '开火一次' : segment.fire === 'held' ? '按住开火' : '';
    const use = segment.use ? '，按 use 开随身道具' : '';
    return `${segment.ticks} 帧${controlName(segment.steer, segment.throttle)}${fire}${use}`;
  });
  return parts.join('，') + (segments.length > 6 ? `……共 ${segments.length} 段` : '');
}

/** 完整决策记录里死前 2 秒的计划，只有 --save 新存的录像才有。 */
function lastDecisions(round: Round, death: Death) {
  if (!round.decisions) return null;
  const mine = round.decisions.filter((record) => record.id === death.victim && record.tick <= death.tick);
  if (mine.length === 0) return '决策记录：这段时间没有交过计划。';
  const window = death.tick - 240;
  let first = mine.findIndex((record) => record.tick >= window);
  if (first < 0) first = mine.length - 1;
  else if (first > 0) first--;
  const records = mine.slice(first);
  const shown = records.slice(-12);
  const lines = shown.map((record) => `${round2((record.tick - death.tick) / 120)} 秒：${describePlan(record.segments)}`);
  return `决策记录（死前 2 秒内 ${records.length} 条${records.length > shown.length ? `，只列最后 ${shown.length} 条` : ''}）：${lines.join(' / ')}`;
}

function readDecisions(file: string): DecisionRecord[] | null {
  const companion = file.replace(/\.ttr\.json$/, '.decisions.json');
  if (!existsSync(companion)) return null;
  const parsed = JSON.parse(readFileSync(companion, 'utf8')) as { decisions: DecisionRecord[] };
  return parsed.decisions;
}

function load(file: string): Round {
  const replay = JSON.parse(readFileSync(file, 'utf8')) as Replay;
  const go = replay.events.find(({ event }) => event.type === 'go')?.time ?? 0;
  const ids = replay.config.players.map((player) => player.botId ?? player.kind);
  const baseNames = ids.map((id) => NAMES[id] ?? id);
  const names = baseNames.map((name, slot) =>
    baseNames.filter((other) => other === name).length > 1 ? `${name}#${slot + 1}` : name,
  );
  const last = replay.frames[replay.frames.length - 1];
  const aliveTeams = new Set(last.tanks.filter((tank) => tank.alive).map((tank) => tank.team));
  const finished = aliveTeams.size <= 1;
  const winnerTeam = finished && aliveTeams.size === 1 ? [...aliveTeams][0] : null;
  const round: Round = { file, replay, go, names, ids, finished, winnerTeam, deaths: [], decisions: readDecisions(file) };
  for (const { time, tick, event } of replay.events) {
    if (event.type !== 'destroy' || event.id === undefined || event.owner === undefined) continue;
    const hit = weaponOf(replay, time, event.id, event.owner);
    const index = frameBefore(replay.frames, time);
    const frame = replay.frames[index];
    round.deaths.push({
      victim: event.id,
      killer: event.owner,
      at: time - go,
      tick,
      weapon: hit.weapon,
      bounces: hit.bounces,
      distance: distance(frame.tanks[event.id], frame.tanks[event.owner]) / CELL,
      ...describeShot(round, hit, index, event.id, event.owner, time),
    });
  }
  return round;
}

function files(target: string): string[] {
  if (statSync(target).isFile()) return [target];
  return readdirSync(target)
    .filter((name) => name.endsWith('.ttr.json'))
    .sort()
    .map((name) => path.join(target, name));
}

function teamName(round: Round, team: number) {
  const members = round.replay.frames[0].tanks.filter((tank) => tank.team === team).map((tank) => round.names[tank.id]);
  return members.length > 1 ? `${members.join('、')}（同队）` : members[0];
}

function describeDeath(round: Round, death: Death) {
  const { names } = round;
  const victimTeam = round.replay.frames[0].tanks[death.victim].team;
  const killerTeam = round.replay.frames[0].tanks[death.killer]?.team;
  const how = `${death.weapon}${death.bounces ? `，反弹 ${death.bounces} 次` : ''}`;
  if (death.killer === death.victim) return `${names[death.victim]} 被自己打死：${how}`;
  const verb = killerTeam === victimTeam ? '误伤打死队友' : '打死';
  return `${names[death.killer]} ${verb} ${names[death.victim]}：${how}，两车相距 ${round1(death.distance)} 格`;
}

function timeline(round: Round, index: number, me: string | null) {
  const { replay, go, names } = round;
  const lines: string[] = [];
  const length = round1(replay.duration - go);
  const result = !round.finished
    ? '到时间还有几方活着，没人加“活到最后”的分'
    : round.winnerTeam === null
      ? '同归于尽，没人活到最后'
      : `${teamName(round, round.winnerTeam)} 活到最后，加 ${SURVIVE_POINTS} 分`;
  lines.push(`## 第 ${index + 1} 局（${path.basename(round.file)}）`);
  lines.push(`地图种子 ${replay.map.seed}；${names.join('、')}；打了 ${length} 秒；${result}`);
  // 这一局各方的得分：队员杀的人加在一起，活到最后的那 2 分全队只加一次。
  const sides = [...new Set(replay.frames[0].tanks.map((tank) => tank.team))];
  const scores = sides.map((team) => {
    const kills = round.deaths.filter((death) => {
      const first = replay.frames[0].tanks;
      return death.killer !== death.victim && first[death.killer]?.team === team && first[death.victim].team !== team;
    }).length;
    return `${teamName(round, team)} ${kills * KILL_POINTS + (round.winnerTeam === team ? SURVIVE_POINTS : 0)}`;
  });
  lines.push(`这一局得分：${scores.join('，')}`);
  const start = replay.frames[0];
  lines.push(`出生：${start.tanks.map((tank) => `${names[tank.id]} ${cellName(tank)}`).join('，')}`);
  // 死前操作只看要看的那一家；不指定或这局没有它时，每家都列。
  const focus = me && round.ids.includes(me) ? me : null;
  const deaths = [...round.deaths];
  for (const { time, event } of replay.events) {
    const at = round1(time - go);
    if (event.type === 'pickup' && event.id !== undefined) {
      const frame = replay.frames[frameBefore(replay.frames, time)];
      lines.push(`- ${at} 秒 ${names[event.id]} 捡到${POWERS[event.power ?? ''] ?? event.power}（${cellName(frame.tanks[event.id])}）`);
    } else if (event.type === 'shield' && event.id !== undefined) {
      lines.push(`- ${at} 秒 ${names[event.id]} 的护盾挡下一次攻击`);
    } else if (event.type === 'block' && event.id !== undefined) {
      lines.push(`- ${at} 秒 ${names[event.id]} 的神圣护盾挡下一次攻击`);
    } else if (event.type === 'activate' && event.id !== undefined) {
      const how = event.auto ? `带满 ${KIT_HOLD} 秒没用，自动打开` : '自己按下打开';
      lines.push(`- ${at} 秒 ${names[event.id]} 的${POWERS[event.power ?? ''] ?? event.power}${how}`);
    } else if (event.type === 'charge' && event.id !== undefined) {
      const holder = replay.frames[frameBefore(replay.frames, time)].tanks[event.id];
      const weapon = holder.power === 'rail' ? '电磁炮' : '激光';
      lines.push(`- ${at} 秒 ${names[event.id]} 按下${weapon}，开始蓄力 ${WINDUP[weapon]} 秒（${cellName(holder)}）`);
    } else if (event.type === 'destroy') {
      const death = deaths.shift();
      if (!death) continue;
      lines.push(`- ${at} 秒 ${describeDeath(round, death)}`);
      lines.push(`  - 致命一击：${death.shot}`);
      lines.push(`  - 粗判（${death.verdict}）：${death.verdictText}。`);
      if (focus && round.ids[death.victim] !== focus) continue;
      lines.push(`  - ${lastSeconds(round, death)}`);
      const decisions = lastDecisions(round, death);
      if (decisions) lines.push(`  - ${decisions}`);
    }
  }
  const shots = replay.frames[0].tanks.map(() => 0);
  const pickups = replay.frames[0].tanks.map(() => 0);
  for (const { event } of replay.events) {
    if (event.type === 'fire' && event.id !== undefined) shots[event.id]++;
    if (event.type === 'pickup' && event.id !== undefined) pickups[event.id]++;
  }
  const parts = replay.frames[0].tanks.map((tank) => {
    const death = round.deaths.find((item) => item.victim === tank.id);
    const life = death ? `活了 ${round1(death.at)} 秒` : '活到最后';
    return `${names[tank.id]} 开火 ${shots[tank.id]} 次，捡 ${pickups[tank.id]} 个道具，${life}`;
  });
  lines.push(`各家：${parts.join('；')}`);
  return lines.join('\n');
}

interface Tally {
  rounds: number;
  wins: number;
  voided: number;
  kills: number;
  deaths: number;
  selfKills: number;
  teamKills: number;
  lifeTotal: number;
  earlyDeaths: number;
  shots: number;
  pickups: Record<string, number>;
  /** 带着的神圣护盾、磁场、迷彩：自己按开的、到时间自动开的。 */
  usedByHand: number;
  usedByTimer: number;
  killWeapons: Record<string, number>;
  deathCauses: Record<string, number>;
  verdicts: Record<string, number>;
  idleFrames: number;
  aliveFrames: number;
  nearestTotal: number;
  nearestSamples: number;
}

function blankTally(): Tally {
  return {
    rounds: 0,
    wins: 0,
    voided: 0,
    kills: 0,
    deaths: 0,
    selfKills: 0,
    teamKills: 0,
    lifeTotal: 0,
    earlyDeaths: 0,
    shots: 0,
    pickups: {},
    usedByHand: 0,
    usedByTimer: 0,
    killWeapons: {},
    deathCauses: {},
    verdicts: {},
    idleFrames: 0,
    aliveFrames: 0,
    nearestTotal: 0,
    nearestSamples: 0,
  };
}

function bump(record: Record<string, number>, key: string) {
  record[key] = (record[key] ?? 0) + 1;
}

/** Adds one round to the totals by program name, merging every slot the program played in. */
function addRound(totals: Map<string, Tally>, round: Round, movement: boolean) {
  const { replay, go } = round;
  const first = replay.frames[0];
  for (const tank of first.tanks) {
    const key = NAMES[round.ids[tank.id]] ?? round.ids[tank.id];
    const entry = totals.get(key) ?? blankTally();
    totals.set(key, entry);
    entry.rounds++;
    if (!round.finished) entry.voided++;
    else if (round.winnerTeam === tank.team) entry.wins++;
    const death = round.deaths.find((item) => item.victim === tank.id);
    entry.lifeTotal += death ? death.at : replay.duration - go;
    if (death) {
      entry.deaths++;
      if (death.at < 20) entry.earlyDeaths++;
      const killer = death.killer === tank.id ? '自己' : round.names[death.killer];
      bump(entry.deathCauses, `${killer}·${death.weapon}`);
      bump(entry.verdicts, death.verdict);
    }
    for (const kill of round.deaths.filter((item) => item.killer === tank.id)) {
      if (kill.victim === tank.id) entry.selfKills++;
      else if (first.tanks[kill.victim].team === tank.team) entry.teamKills++;
      else {
        entry.kills++;
        bump(entry.killWeapons, kill.weapon);
      }
    }
    for (const { event } of replay.events) {
      if (event.id !== tank.id) continue;
      if (event.type === 'fire') entry.shots++;
      if (event.type === 'pickup') bump(entry.pickups, POWERS[event.power ?? ''] ?? String(event.power));
      if (event.type === 'activate') {
        if (event.auto) entry.usedByTimer++;
        else entry.usedByHand++;
      }
    }
    if (!movement) continue;
    for (let i = 1; i < replay.frames.length; i += 1) {
      const before = replay.frames[i - 1].tanks[tank.id];
      const now = replay.frames[i].tanks[tank.id];
      if (!now.alive || replay.frames[i].time < go) continue;
      entry.aliveFrames++;
      if (distance(before, now) < 0.5) entry.idleFrames++;
      if (i % 6 !== 0) continue;
      let nearest = Infinity;
      for (const other of replay.frames[i].tanks)
        if (other.alive && other.team !== now.team) nearest = Math.min(nearest, distance(other, now));
      if (Number.isFinite(nearest)) {
        entry.nearestTotal += nearest / CELL;
        entry.nearestSamples++;
      }
    }
  }
}

function top(record: Record<string, number>, count = 4) {
  const entries = Object.entries(record).sort((a, b) => b[1] - a[1]);
  return entries.length ? entries.slice(0, count).map(([key, value]) => `${key} ${value}`).join('，') : '无';
}

function percent(part: number, whole: number) {
  return whole ? `${Math.round((100 * part) / whole)}%` : '—';
}

const VERDICT_NOTE =
  '死法粗判：子弹只看最后一段直线，“开进弹道”指那时车不在弹道上，“时间够没躲”指车已在弹道上，而且来得及转向开走，“来不及”指时间不够；弹道其实从开火起就算得出来，这里没算，也没算墙有没有挡路。激光和电磁炮看的是按下开火、线定住的那一刻：“开进线”指那时车不在线上，“在线上没躲开”指那时车已在线上。';
const SCORE_NOTE = `得分＝击杀×${KILL_POINTS}＋活到最后×${SURVIVE_POINTS}。“活到最后”指一局结束时只剩它这一方活着；到时间还有几方活着、或者同归于尽，谁都不加。组队的局，这 ${SURVIVE_POINTS} 分是全队共一份，这张表在每个队员名下都记了一次，算队伍的分时别重复加。KD＝击杀÷死亡，一次没死就按击杀数算。`;

function ratio(kills: number, deaths: number) {
  return round2(kills / Math.max(1, deaths));
}

function summary(totals: Map<string, Tally>, me: string | null) {
  const lines = ['## 汇总', '', '| 程序 | 局数 | 得分 | 击杀 | 死亡 | KD | 活到最后 | 到时间没打完 | 自杀 | 打死队友 | 平均存活 | 开打 20 秒内死 | 每局开火 |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  const ranked = [...totals].sort(
    ([, a], [, b]) => b.kills * KILL_POINTS + b.wins * SURVIVE_POINTS - (a.kills * KILL_POINTS + a.wins * SURVIVE_POINTS) || ratio(b.kills, b.deaths) - ratio(a.kills, a.deaths),
  );
  for (const [name, entry] of ranked) {
    lines.push(
      `| ${name} | ${entry.rounds} | ${entry.kills * KILL_POINTS + entry.wins * SURVIVE_POINTS} | ${entry.kills} | ${entry.deaths} | ${ratio(entry.kills, entry.deaths)} | ${entry.wins} | ${entry.voided} | ${entry.selfKills} | ${entry.teamKills} | ${round1(entry.lifeTotal / entry.rounds)} 秒 | ${entry.earlyDeaths} | ${round1(entry.shots / entry.rounds)} |`,
    );
  }
  lines.push('', SCORE_NOTE, '', VERDICT_NOTE);
  // Only one program's details when asked for one that actually played; otherwise everyone's.
  const wanted = me ? (NAMES[me] ?? me) : null;
  const focus = wanted && totals.has(wanted) ? wanted : null;
  for (const [name, entry] of totals) {
    if (focus && name !== focus) continue;
    lines.push('', `**${name}** 的死因：${top(entry.deathCauses, 8)}`);
    lines.push(`**${name}** 的死法粗判：${top(entry.verdicts, 6)}`);
    lines.push(`**${name}** 的击杀方式：${top(entry.killWeapons, 8)}；捡到的道具：${top(entry.pickups, 7)}`);
  }
  return lines.join('\n');
}

function habits(totals: Map<string, Tally>, rounds: number, only: string[] | null) {
  const shown = [...totals].filter(([name]) => !only || only.includes(name));
  const lines = [
    '# 打法习惯',
    '',
    `统计了 ${rounds} 局。离敌人的距离和原地不动只算活着的时候。`,
    '',
    '| 程序 | 局数 | 每局得分 | 每局击杀 | KD | 活到最后 | 平均存活 | 开打 20 秒内死 | 自杀 | 打死队友 | 离最近敌人平均 | 原地不动 | 每局开火 | 每局捡道具 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [name, entry] of shown) {
    const pickups = Object.values(entry.pickups).reduce((sum, value) => sum + value, 0);
    const points = entry.kills * KILL_POINTS + entry.wins * SURVIVE_POINTS;
    lines.push(
      `| ${name} | ${entry.rounds} | ${round2(points / entry.rounds)} | ${round2(entry.kills / entry.rounds)} | ${ratio(entry.kills, entry.deaths)} | ${percent(entry.wins, entry.rounds)} | ${round1(entry.lifeTotal / entry.rounds)} 秒 | ${percent(entry.earlyDeaths, entry.rounds)} | ${entry.selfKills} | ${entry.teamKills} | ${entry.nearestSamples ? round1(entry.nearestTotal / entry.nearestSamples) : '—'} 格 | ${percent(entry.idleFrames, entry.aliveFrames)} | ${round1(entry.shots / entry.rounds)} | ${round1(pickups / entry.rounds)} |`,
    );
  }
  lines.push('', SCORE_NOTE, '', '## 各程序细节', '', VERDICT_NOTE);
  for (const [name, entry] of shown) {
    lines.push('', `**${name}**`);
    lines.push(`- 最常捡的道具：${top(entry.pickups, 7)}`);
    lines.push(`- 带着的神圣护盾、磁场、迷彩：自己按开 ${entry.usedByHand} 次，带满 ${KIT_HOLD} 秒自动开 ${entry.usedByTimer} 次`);
    lines.push(`- 击杀方式：${top(entry.killWeapons, 7)}`);
    lines.push(`- 死因：${top(entry.deathCauses, 8)}`);
    lines.push(`- 死法粗判：${top(entry.verdicts, 6)}`);
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0) return null;
    const [value] = args.splice(index, 2).slice(1);
    return value ?? null;
  };
  const wantsHabits = args.includes('--habits');
  if (wantsHabits) args.splice(args.indexOf('--habits'), 1);
  const me = option('--me');
  const out = option('--out');
  const only = option('--only')?.split(',') ?? null;
  // --names 登记名=显示的名字,…：换掉某个程序显示的名字
  for (const pair of option('--names')?.split(',') ?? []) {
    const at = pair.indexOf('=');
    if (at > 0) NAMES[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const target = args[0];
  if (!target) {
    console.log('用法：review <录像文件或文件夹> [--me 程序名] [--out 文件]；review --habits <文件夹> [--only 名字,名字]');
    process.exit(1);
  }
  const replays = files(path.resolve(target));
  if (replays.length === 0) {
    console.log('这里没有录像文件（.ttr.json）。');
    process.exit(1);
  }
  // One round at a time: a folder of raw replays is hundreds of MB and must not all sit in memory.
  const totals = new Map<string, Tally>();
  const timelines: string[] = [];
  replays.forEach((file, index) => {
    const round = load(file);
    if (!wantsHabits) timelines.push(timeline(round, index, me));
    addRound(totals, round, wantsHabits);
  });
  const text = wantsHabits
    ? habits(totals, replays.length, only)
    : [`# 复盘：${replays.length} 局`, ...timelines, summary(totals, me)].join('\n\n');
  if (out) {
    writeFileSync(out, `${text}\n`, 'utf8');
    console.log(`已写入 ${out}`);
  } else {
    console.log(text);
  }
}

main();
