// 上传的程序在这里跑。
//
// One worker a tank a round, as for every program (players/browser-connection.ts), speaking the same protocol
// (players/worker-host.ts), so the game times and checks an uploaded program exactly as any other: ten
// milliseconds a decision, a plan validated before it runs. The only difference is where the program comes
// from: the page sends its text first ({ type: 'code' }), and it is loaded here as a module.
//
// What a file must give (custom-guide/guide.md): a class, as its default export (or named
// ContestantBot), with decide(context) returning a plan or held controls. It does
// not have to extend AbstractPlayer; it is wrapped in one here, with the contest's numbers, which every tank
// on the stream gets anyway. `export const name = '…'` names it.
//
// This does what BotBrain does (players/bot-brain.ts) rather than use it: BotBrain brings in the catalog of
// every registered program (bots/index.ts), which this worker has no use for.
import { AbstractPlayer } from '../players/abstract-player.ts';
import { stampOf } from '../players/connection.ts';
import { MAX_DECISION_TICKS, RETRY_TICKS, TICK_RATE } from '../players/decision.ts';
import { observeWorld } from '../players/observation.ts';
import { randomGenerator } from '../random.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { RoundInit, WorldFrame } from '../players/connection.ts';
import type { Decision, PlayerContext, PlayerDecision } from '../players/types.ts';
import type { CustomReply, CustomRequest } from './custom-protocol.ts';

type Answer = Decision | PlayerDecision | Promise<Decision | PlayerDecision>;
interface Strategy {
  decide(context: PlayerContext): Answer;
}
type StrategyClass = new () => Strategy;

const scope = self as unknown as DedicatedWorkerGlobalScope;
const send = (reply: CustomReply) => scope.postMessage(reply);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Reads a program in: its class and the name it gives itself. Errors are worded for its author. */
async function load(source: string): Promise<{ Bot: StrategyClass; name: string | null }> {
  if (!source.trim()) throw new Error('程序是空的');
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let module: Record<string, unknown>;
  try {
    module = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`程序读不进来：${reason(error)}`, { cause: error });
  } finally {
    URL.revokeObjectURL(url);
  }
  const Bot = [module.default, module.ContestantBot].find((each) => typeof each === 'function') as
    StrategyClass | undefined;
  if (!Bot) throw new Error('程序里没找到坦克：要用 export default 导出一个 class');
  if (typeof (Bot.prototype as Partial<Strategy> | undefined)?.decide !== 'function')
    throw new Error('导出的 class 里要有 decide(context) 方法');
  const name =
    typeof module.name === 'string' ? [...module.name.trim()].slice(0, 12).join('') || null : null;
  return { Bot, name };
}

/** The uploaded strategy inside the game's own player type, with the contest's numbers. */
class Uploaded extends AbstractPlayer {
  constructor(private readonly inner: Strategy) {
    super(CONTEST_PROFILE);
  }
  override decide(context: PlayerContext): Answer {
    return this.inner.decide(context);
  }
}

let program: Promise<{ Bot: StrategyClass; name: string | null }> | null = null;
let round: { init: RoundInit; player: Uploaded; random: () => number } | null = null;
let sequence = 0;

/** As BotBrain.decide: a plan as returned, or held controls made into one plan of a reaction's length. */
async function decide(frame: WorldFrame): Promise<Decision> {
  if (!round) throw new Error('Worker not initialized.');
  const { init, player, random } = round;
  let snapshot: ReturnType<typeof observeWorld> | undefined;
  const value = await player.decide(
    Object.freeze({
      tick: frame.tick,
      tickRate: TICK_RATE,
      input: Object.freeze({}),
      observe: () => (snapshot ??= observeWorld(init, frame, random)),
    }),
  );
  // Invalid plans reach the game's own validation, which turns them into a short pause.
  if (!value || typeof value !== 'object' || 'segments' in value) return value as Decision;
  const reaction = player.profile.reaction;
  const interval = reaction ? reaction * (0.85 + random() * 0.3) : 0;
  const ticks = Math.min(
    MAX_DECISION_TICKS,
    Math.max(RETRY_TICKS, Math.ceil(interval * 30 - 1e-9) * RETRY_TICKS),
  );
  return {
    segments: [
      {
        ticks,
        steer: value.steer,
        throttle: value.throttle,
        ...(value.fire === true ? { fire: 'held' as const } : {}),
        ...(value.use === true ? { use: 'held' as const } : {}),
      },
    ],
  };
}

async function handle(message: CustomRequest) {
  try {
    if (message.type === 'code') {
      program = load(message.source);
      await program;
    } else if (message.type === 'check') {
      const { Bot, name } = await load(message.source);
      try {
        new Bot();
      } catch (error) {
        throw new Error(`坦克一造出来就出错了：${reason(error)}`, { cause: error });
      }
      send({ type: 'checked', name });
    } else if (message.type === 'init') {
      if (!program) throw new Error('没有收到程序');
      if (round) throw new Error('Worker already initialized.');
      const { Bot } = await program;
      let inner: Strategy;
      try {
        inner = new Bot();
      } catch (error) {
        throw new Error(`坦克一造出来就出错了：${reason(error)}`, { cause: error });
      }
      const player = new Uploaded(inner);
      round = { init: message.init, player, random: randomGenerator(message.init.seed) };
      send({
        type: 'ready',
        generation: message.init.generation,
        round: message.init.round,
        profile: player.profile,
      });
    } else if (message.type === 'observe') {
      let decision: Decision;
      try {
        decision = await decide(message.frame);
      } catch (error) {
        throw new Error(`decide 里报错：${reason(error)}`, { cause: error });
      }
      sequence++;
      send({ type: 'result', stamp: stampOf(message.frame), sequence, decision });
    } else throw new Error('Unknown worker message.');
  } catch (error) {
    send({ type: 'failure', reason: reason(error) });
  }
}

// One message at a time, in order: the program is read in before the round starts, and the page never
// sends an observation before the last one is answered.
let queue = Promise.resolve();
scope.onmessage = (event: MessageEvent<CustomRequest>) => {
  queue = queue.then(() => handle(event.data));
};
