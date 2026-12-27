// 慢手机、慢电脑上给 AI 放宽思考时间，页面这一边（worker 那边是 slow-worker.ts，量快慢在 device-speed.ts）。
//
// 每次决策限时 10 毫秒，各家程序自己还掐着表，快到点就先不瞄准、不开炮。电脑慢三四倍，想得多的几家
// （比如 Claude Opus 5.6、Sonnet 5.6）一炮都开不出来，看着像变傻了。
//
// 做法：量出这台机器慢几倍，程序看的表和页面的 10 毫秒限时一起放宽同样的倍数，各家就想得一样多。
// 游戏本来就等 AI 答完才走下一步，所以很慢的机器上只是画面慢一点。快电脑上倍数是 1，什么都不变。
// npm run simulate 用的是同一个做法，在 scripts/slow-node.ts。
import { PlayerRuntime } from '../players/runtime.ts';

/** 不到这么慢就不放宽。 */
const IGNORE_BELOW = 1.3;
const MOST = 8;
/** 放宽了还是超时太多，再加一点，最多加到两倍。 */
const MISS_RATE = 0.08;
const BOOST_STEP = 1.3;
const MOST_BOOST = 2;

const speeds = new Map<Worker, number>();
let ease = 1,
  boost = 1,
  at = performance.now(),
  shown = at;

/** PlayerRuntime 看的表。10 毫秒限时、10 秒没回话算掉线，都照它算。 */
const clock = (): number => {
  const now = performance.now();
  shown += (now - at) / ease;
  at = now;
  return shown;
};

function settle(): void {
  if (!speeds.size) return;
  const sorted = [...speeds.values()].sort((a, b) => a - b);
  const slow = sorted[sorted.length >> 1] * boost;
  clock();
  ease = slow < IGNORE_BELOW ? 1 : Math.min(MOST, slow);
  for (const worker of speeds.keys()) worker.postMessage({ type: 'site-ease', ease });
  // 选人页的“慢电脑须知”（slow-note.ts）照这个写。
  dispatchEvent(new CustomEvent('tank-ease', { detail: ease }));
}

const RealWorker = globalThis.Worker;
globalThis.Worker = class extends RealWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    // 比游戏的 onmessage 先登记，测速这句话游戏看不到。观众上传的程序那个 worker 不报速度，也就收不到放宽。
    this.addEventListener('message', (event: MessageEvent) => {
      if (event.data?.type !== 'site-speed') return;
      event.stopImmediatePropagation();
      if (!(event.data.slow > 0)) return;
      speeds.set(this, event.data.slow);
      settle();
    });
  }
  override terminate(): void {
    speeds.delete(this);
    super.terminate();
  }
};

type Inside = { now: () => number; lastWall: number; sync(): void };
const proto = PlayerRuntime.prototype as unknown as Inside;
const originalSync = proto.sync;
proto.sync = function (this: Inside) {
  if (this.now !== clock) {
    this.now = clock;
    this.lastWall = clock();
  }
  originalSync.call(this);
};

// 每两秒看一次超时多不多。
let steps = 0,
  watched: PlayerRuntime | null = null,
  asked = 0,
  missed = 0;
const originalStep = PlayerRuntime.prototype.step;
PlayerRuntime.prototype.step = function (this: PlayerRuntime, dt?: number) {
  const advanced = originalStep.call(this, dt);
  if (advanced && ++steps % 240 === 0) {
    let requests = 0,
      misses = 0;
    for (const s of this.statistics.values()) {
      requests += s.requests;
      misses += s.deadlineMisses + s.busySkips;
    }
    if (watched === this && requests - asked >= 40 && (misses - missed) / (requests - asked) > MISS_RATE && boost < MOST_BOOST) {
      boost = Math.min(MOST_BOOST, boost * BOOST_STEP);
      settle();
    }
    watched = this;
    asked = requests;
    missed = misses;
  }
  return advanced;
};
