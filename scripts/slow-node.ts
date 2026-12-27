// 慢电脑放宽时间，npm run simulate 主程序这一边（每个 AI 自己的 worker 那边是 slow-node-worker.ts）。
// 和网页里的 src/page/slow-device.ts 是同一个做法：量出这台电脑慢几倍，程序看的表和 10 毫秒限时一起放宽
// 同样的倍数，各家就想得和在快电脑上一样多。快电脑上倍数是 1，什么都不变。
import type { Worker } from 'node:worker_threads';

/** 不到这么慢就不放宽。 */
const IGNORE_BELOW = 1.3;
const MOST = 8;
/** 放宽了还是超时太多，再加一点，最多加到两倍。 */
const MISS_RATE = 0.08;
const BOOST_STEP = 1.3;
const MOST_BOOST = 2;
/** 量快慢的那道题，同一台电脑上用 Node 跑比浏览器里快，只要 0.55 倍时间；标准是按浏览器定的，这里除回来。 */
const NODE_SHARE = 0.55;
/** 每一局每个 AI 都会报一次快慢，看最近这么多次的中间那个。 */
const REMEMBER = 12;

const live = new Set<Worker>();
const speeds: number[] = [];
let ease = 1,
  boost = 1,
  told = false,
  at = performance.now(),
  shown = at;

/** 对局看的表。10 毫秒限时、10 秒没回话算掉线，都照它算。 */
export const slowClock = (): number => {
  const now = performance.now();
  shown += (now - at) / ease;
  at = now;
  return shown;
};

function settle(): void {
  if (!speeds.length) return;
  const sorted = [...speeds].sort((a, b) => a - b);
  const slow = sorted[(sorted.length - 1) >> 1] * boost;
  slowClock();
  ease = slow < IGNORE_BELOW ? 1 : Math.min(MOST, slow);
  for (const worker of live) worker.postMessage({ type: 'site-ease', ease });
  if (ease > 1 && speeds.length > 1 && !told) {
    told = true;
    console.error('你的电脑有点慢，已经让 AI 每步多想一会儿。');
  }
}

export function startWorker(worker: Worker): void {
  live.add(worker);
}
export function stopWorker(worker: Worker): void {
  live.delete(worker);
}

/** worker 报来的快慢：接住就返回 true，不往下传给游戏。 */
export function takeSpeed(message: unknown): boolean {
  const said = message as { type?: unknown; slow?: unknown } | null;
  if (said?.type !== 'site-speed') return false;
  if (typeof said.slow === 'number' && said.slow > 0) {
    speeds.push(said.slow / NODE_SHARE);
    if (speeds.length > REMEMBER) speeds.shift();
    settle();
  }
  return true;
}

/** 每打完一场看一次超时多不多。 */
export function noteMisses(
  statistics: readonly { requests: number; deadlineMisses: number; busySkips: number }[] = [],
): void {
  let requests = 0,
    misses = 0;
  for (const each of statistics) {
    requests += each.requests;
    misses += each.deadlineMisses + each.busySkips;
  }
  if (requests < 40 || misses / requests <= MISS_RATE || boost >= MOST_BOOST) return;
  boost = Math.min(MOST_BOOST, boost * BOOST_STEP);
  settle();
}

/** 打完以后报一句；电脑够快就不说。 */
export const slowSummary = (): string =>
  ease > 1 ? `你这台慢 ${ease.toFixed(1)} 倍，已经让 AI 每步多想一会儿。` : '';
