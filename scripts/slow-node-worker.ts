// 慢电脑放宽时间，npm run simulate 里每个 AI 自己的 worker 这一边（主程序那边是 slow-node.ts）。
// 要在装坦克程序之前载入：从这里往后，程序看到的表就是 eased，主程序说放宽几倍，它就走慢几倍。
import { parentPort } from 'node:worker_threads';
import { howSlow } from '../src/page/device-speed.ts';

const real = performance.now.bind(performance);
let ease = 1,
  at = real(),
  shown = at;

/** 程序看到的表：一直往前走，只是慢 ease 倍；中途改倍数也不会倒退、不会跳。 */
const eased = (): number => {
  const now = real();
  shown += (now - at) / ease;
  at = now;
  return shown;
};

/** 量这台电脑有多慢，报给主程序。量完才换上自己的表。 */
export function reportSpeed(): void {
  parentPort!.postMessage({ type: 'site-speed', slow: howSlow() });
}

/** 主程序发来的放宽倍数：接住就返回 true，不往下传给游戏。 */
export function takeEase(message: unknown): boolean {
  const said = message as { type?: unknown; ease?: unknown } | null;
  if (said?.type !== 'site-ease') return false;
  eased();
  ease = Number(said.ease);
  return true;
}

performance.now = eased;
