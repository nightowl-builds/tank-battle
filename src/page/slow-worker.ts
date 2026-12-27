// 慢机器放宽时间，AI worker 这一边（为什么、怎么放宽见 slow-device.ts）。
// 装程序时先量这台机器有多慢，报给页面；页面定好放宽几倍发回来，从那以后程序看到的表就走慢几倍。
// 要排在 bot.worker.ts 的最前面：这里的 message 监听得比它的 onmessage 先登记，才拦得住这句话。
import { howSlow } from './device-speed.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const real = performance.now.bind(performance);
let ease = 1,
  at = 0,
  shown = 0;

/** 程序看到的表：一直往前走，只是慢 ease 倍；中途改倍数也不会倒退、不会跳。 */
const eased = (): number => {
  const now = real();
  shown += (now - at) / ease;
  at = now;
  return shown;
};

scope.addEventListener('message', (event: MessageEvent) => {
  if (event.data?.type !== 'site-ease') return;
  event.stopImmediatePropagation();
  if (performance.now !== eased) {
    if (event.data.ease === 1) return;
    at = shown = real();
    performance.now = eased;
  } else eased();
  ease = event.data.ease;
});

scope.postMessage({ type: 'site-speed', slow: howSlow() });
