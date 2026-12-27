import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'tank-bot' });
// 慢电脑放宽时间：要排在装坦克程序之前，见 slow-node.ts。
const slow = await loader.import('./slow-node-worker.ts', import.meta.url);
if (workerData.catalog) await loader.import(workerData.catalog, import.meta.url);
const { serveBotWorker } = await loader.import('../src/players/worker-host.ts', import.meta.url);
slow.reportSpeed();
serveBotWorker(
  (handler) =>
    parentPort.on('message', (message) => {
      if (!slow.takeEase(message)) handler(message);
    }),
  (reply) => parentPort.postMessage(reply),
);
