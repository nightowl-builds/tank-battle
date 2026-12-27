import { Worker } from 'node:worker_threads';
import { WorkerConnection } from '../src/players/worker-connection.ts';
import type { BotConnectionFactory } from '../src/players/connection.ts';
import { startWorker, stopWorker, takeSpeed } from './slow-node.ts';

/** Node isolation with exactly the same messages and deadline handling as browser workers. */
export function createNodeBotConnection(catalog?: URL): BotConnectionFactory {
  return (init, events) => {
    const worker = new Worker(new URL('./node-bot-worker.mjs', import.meta.url), {
      execArgv: [],
      workerData: { catalog: catalog?.href },
    });
    startWorker(worker);
    return new WorkerConnection(init, events, {
      listen(message, failure) {
        worker.on('message', (data) => {
          if (!takeSpeed(data)) message(data);
        });
        worker.on('error', (error) => failure(error.message));
        worker.on('exit', (code) => failure(`Bot worker exited with code ${code}.`));
        worker.on('messageerror', () => failure('Could not read bot worker message.'));
      },
      post(message) {
        worker.postMessage(message);
      },
      terminate() {
        stopWorker(worker);
        void worker.terminate();
      },
    });
  };
}
export const nodeBotConnection = createNodeBotConnection();
