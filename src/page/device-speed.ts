// 量这台机器比作者的电脑慢几倍（1 = 一样快）。在每个 AI 自己的 worker 里、开局装程序时量一次：
// 几个 AI 同时在装，手机核少、互相抢的慢也一起量进去了。算的东西照着坦克程序的样子：一步一步走、查格子、三角函数。

/** 我们的电脑（Core Ultra 7 270HX Plus，Edge）跑一份要多少毫秒。改了 portion 就要重量。
 *  一份要够长：苹果、火狐浏览器的表最细只到 1 毫秒。 */
const REFERENCE_MS = 4.8;
const RUNS = 6;
const WARM_RUNS = 1;

const cells = new Uint8Array(4096);
for (let i = 0, r = 7; i < cells.length; i++) {
  r = (r * 1103515245 + 12345) & 0x7fffffff;
  cells[i] = (r >> 16) % 5 === 0 ? 1 : 0;
}

function portion(seed: number): number {
  let x = 100 + seed,
    y = 200,
    a = seed,
    seen = 0;
  for (let i = 0; i < 160000; i++) {
    const c = Math.cos(a),
      s = Math.sin(a);
    x += c * 2;
    y += s * 2;
    if (cells[(((x >> 3) & 63) << 6) | ((y >> 3) & 63)]) a = Math.PI - a + 0.1;
    else a += 0.01;
    if (Math.sqrt((x - 300) * (x - 300) + (y - 200) * (y - 200)) < 160) seen++;
  }
  return seen + x * 1e-9;
}

/** 中间那一次的毫秒数。 */
export function portionMs(): number {
  const took: number[] = [];
  let sink = 0;
  for (let i = 0; i < RUNS; i++) {
    const from = performance.now();
    sink += portion(i);
    if (i >= WARM_RUNS) took.push(performance.now() - from);
  }
  took.sort((p, q) => p - q);
  // sink 永远是有限的数；用上它，浏览器才不会把上面整段算式省掉。
  return Number.isFinite(sink) ? took[took.length >> 1] : 0;
}

export const howSlow = (): number => portionMs() / REFERENCE_MS;
