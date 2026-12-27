// 自己的程序。
//
// Two places on the picking screen for programs chosen from this computer (自己的程序1, 自己的程序2), each a
// .js file. A file is checked in a worker of its own the moment it is chosen (custom-bot.worker.ts), so a
// mistake shows then and not as a broken round; it is then kept in this browser (localStorage) until removed
// or replaced. Nothing is sent anywhere: the program runs in this browser only, and only for its owner.
//
// On the field a program's tank goes in as a registered bot ('medium'), as a person's does, and the stream's
// connection factory starts its worker instead (customConnection). It plays by the same clock and the same
// ten milliseconds as every other program. Keys, colours and names are in custom-keys.ts.
import { WorkerConnection } from '../players/worker-connection.ts';
import type { BotConnectionFactory } from '../players/connection.ts';
import { CUSTOM_SLOTS, customNames } from './custom-keys.ts';
import type { CustomReply, CustomRequest } from './custom-protocol.ts';

/** Bigger than any of the arena's programs (the largest is about 0.3 MB). */
const MAX_BYTES = 1024 * 1024;
const CHECK_MS = 8000;
const STORE = 'tank-stream-custom';

interface Program {
  name: string;
  /** The file it came from. */
  file: string;
  source: string;
}

let programs: (Program | null)[] = CUSTOM_SLOTS.map(() => null);
try {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? '[]') as unknown;
  if (Array.isArray(saved))
    programs = CUSTOM_SLOTS.map((_, index) => {
      const each = saved[index] as Partial<Program> | null;
      return each &&
        typeof each.name === 'string' &&
        typeof each.file === 'string' &&
        typeof each.source === 'string'
        ? { name: each.name, file: each.file, source: each.source }
        : null;
    });
} catch {
  /* None kept. */
}
const publishNames = () =>
  programs.forEach((program, index) => (customNames[index] = program?.name ?? null));
publishNames();

/** False when the browser would not keep them (too big for its storage): they last until the page reloads. */
function save(): boolean {
  publishNames();
  try {
    localStorage.setItem(STORE, JSON.stringify(programs));
    return true;
  } catch {
    return false;
  }
}

export const programIn = (number: number): Readonly<Program> | null => programs[number - 1] ?? null;

function startWorker(name: string) {
  return new Worker(new URL('./custom-bot.worker.ts', import.meta.url), { type: 'module', name });
}

/** Reads a program in, as a round would, without playing: its own name, or why it cannot play. */
function check(source: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const worker = startWorker('custom-check');
    const finish = (done: () => void) => {
      clearTimeout(timer);
      worker.terminate();
      done();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error('程序读了 8 秒还没读完，是不是一读进来就在死循环'))),
      CHECK_MS,
    );
    worker.onmessage = (event: MessageEvent<CustomReply>) => {
      const reply = event.data;
      if (reply.type === 'checked') finish(() => resolve(reply.name));
      else if (reply.type === 'failure') finish(() => reject(new Error(reply.reason)));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish(() => reject(new Error(event.message || '程序读不进来')));
    };
    worker.postMessage({ type: 'check', source } satisfies CustomRequest);
  });
}

/**
 * Puts a chosen file in a place. Returns the program's name and whether the browser will keep it; throws,
 * in words for its author, when it cannot play.
 */
export async function choose(number: number, file: File): Promise<{ name: string; kept: boolean }> {
  if (file.size > MAX_BYTES)
    throw new Error(`文件太大（${Math.round(file.size / 1024)} KB），要 1 MB 以内`);
  // A program copied whole out of a chat with an AI comes inside its ```js … ``` marks: those go.
  const source = (await file.text())
    .replace(/^\uFEFF?\s*```[\w-]*[ \t]*\r?\n/, '')
    .replace(/\r?\n```\s*$/, '\n');
  const own = await check(source);
  const fallback = file.name.replace(/\.(m?js|txt)$/i, '');
  const name = [...(own ?? fallback).replace(/[\p{C}<>]/gu, '').trim()].slice(0, 12).join('');
  programs[number - 1] = { name: name || `自己的程序${number}`, file: file.name, source };
  return { name: programs[number - 1]!.name, kept: save() };
}

export function remove(number: number) {
  programs[number - 1] = null;
  save();
}

/**
 * The connection for the tank of program `number`: its own worker, sent the program first, then the round as
 * every program's worker is (WorkerConnection). A place emptied meanwhile plays nothing and says so.
 */
export function customConnection(number: number): BotConnectionFactory {
  return (init, events) => {
    const worker = startWorker(`custom-${number}-${init.playerId}`);
    const post = (message: CustomRequest) => worker.postMessage(message);
    post({ type: 'code', source: programIn(number)?.source ?? '' });
    return new WorkerConnection(init, events, {
      listen(message, failure) {
        worker.onmessage = (event) => message(event.data);
        worker.onerror = (event) => {
          event.preventDefault();
          failure(event.message || '程序崩了');
        };
        worker.onmessageerror = () => failure('读不懂程序发回来的消息');
      },
      post,
      terminate() {
        worker.terminate();
      },
    });
  };
}
