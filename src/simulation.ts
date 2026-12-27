import { Game } from './engine.ts';
import { hasBot } from './bots/index.ts';
import { PlayerRuntime } from './players/runtime.ts';
import { DECISION_BUDGET_MS, RETRY_TICKS, TICK_DT, TICK_RATE } from './players/decision.ts';
import type { DecisionRecord, DecisionStatistics } from './players/runtime.ts';
import type { BotConnectionFactory } from './players/connection.ts';
import { ReplayRecorder } from './replay.ts';
import type { RoundReplay } from './replay.ts';
import { RULES } from './rules.ts';
import { soleSurvivor } from './scoring.ts';
import type { GameConfig } from './types.ts';

export const SIMULATION_DT = TICK_DT;
export const SIMULATION_SCHEDULING = Object.freeze({
  version: 1,
  tickRate: TICK_RATE,
  decisionBudgetMs: DECISION_BUDGET_MS,
  retryTicks: RETRY_TICKS,
});
export type Outcome = 'win' | 'tie' | 'loss';
export interface SimulationPlan {
  /** Two to six registered bot IDs. Repeated IDs represent separate competitors. */
  bots: string[];
  /** Defaults to rounds for target 0, otherwise matches, for older programmatic callers. */
  mode?: 'rounds' | 'matches';
  count: number;
  seed: string;
  size: GameConfig['size'];
  density: GameConfig['density'];
  powerups: boolean;
  /** Zero selects endless play; matches in that mode stop at maxRounds. */
  target: GameConfig['target'];
  maxRounds: number;
  swapSides: boolean;
  /** Same fixed tank numbers for every entry. */
  contest?: boolean;
  /** Team number for each named entry, in `bots` order. */
  teams?: number[];
}
export interface SimulationResult {
  index: number;
  seed: string;
  swapped: boolean;
  /** Original plan bot index in each actual roster slot; absent in legacy duel results. */
  slotOrder?: number[];
  /** Outcome from the perspective of the first named bot, independent of roster position. */
  outcome: Outcome | 'capped';
  rounds: number;
  winnerId: number | null;
  /** Roster order, matching the replay's tank IDs. */
  scores: number[];
  kills: number[];
  simulatedSeconds: number;
  decisionStatistics?: DecisionStatistics[];
  /** At most one team still alive when the round ended; false means time ran out on a live fight. */
  finished?: boolean;
  /** Roster order: who was alive when the round ended. */
  alive?: boolean[];
  /** Roster order: how often each tank was destroyed, by anyone, over the sample's rounds. */
  deaths?: number[];
  /** Roster order: the rounds that ended with that tank's team the only one alive. See scoring.ts. */
  survivals?: number[];
}
export interface SimulationReport {
  format: 'tank-trouble-simulation';
  version: 1 | 2;
  execution: 'in-process' | 'node-workers' | 'browser-workers';
  scheduling?: typeof SIMULATION_SCHEDULING;
  environment: string;
  /** Requested wall-time multiplier for browser runs; absent in older reports means 1x. */
  browserSpeed?: number;
  sourceHash: string;
  plan: SimulationPlan;
  results: SimulationResult[];
  elapsedMs: number;
}

export function validateBrowserSpeed(speed: number): void {
  if (!Number.isFinite(speed) || speed < 1 || speed > 64)
    throw new Error('Browser speed must be a finite number between 1 and 64.');
}

export function simulationMode(plan: SimulationPlan): 'rounds' | 'matches' {
  return plan.mode ?? (plan.target === 0 ? 'rounds' : 'matches');
}

/** Rotate each named entry through every starting slot, preserving duel side alternation. */
export function simulationSlotOrder(plan: SimulationPlan, index: number): number[] {
  const count = plan.bots.length;
  const rotation = plan.swapSides ? index % count : 0;
  return Array.from({ length: count }, (_, slot) => (slot - rotation + count) % count);
}

export function validateSimulationPlan(plan: SimulationPlan): void {
  if (!Array.isArray(plan.bots) || plan.bots.length < 2 || plan.bots.length > 6)
    throw new Error('Choose two to six registered bot IDs (no human controllers).');
  if (!plan.bots.every(hasBot))
    throw new Error('Choose registered bot IDs (no human controllers).');
  if (plan.mode !== undefined && !['rounds', 'matches'].includes(plan.mode))
    throw new Error('Simulation mode must be rounds or matches.');
  if (simulationMode(plan) === 'rounds' && plan.target !== 0)
    throw new Error('Independent rounds need target 0. Use matches for a win target.');
  if (!Number.isSafeInteger(plan.count) || plan.count < 1)
    throw new Error('The sample count must be a positive integer.');
  if (!Number.isSafeInteger(plan.maxRounds) || plan.maxRounds < 1)
    throw new Error('The round limit must be a positive integer.');
  if (![0, 3, 5, 10].includes(plan.target)) throw new Error('Target must be 0, 3, 5, or 10.');
  if (!['compact', 'classic', 'large', 'wide'].includes(plan.size))
    throw new Error('Unknown map size.');
  if (!['open', 'balanced', 'dense'].includes(plan.density))
    throw new Error('Unknown maze density.');
  if (typeof plan.seed !== 'string' || !plan.seed.length)
    throw new Error('Provide a nonempty seed.');
  if (`${plan.seed}:${plan.count - 1}`.toUpperCase().length > 128)
    throw new Error("The seed plus sample index must fit the replay format's 128-character limit.");
  if (typeof plan.powerups !== 'boolean' || typeof plan.swapSides !== 'boolean')
    throw new Error('Powerups and side swapping must be booleans.');
  if (
    plan.teams !== undefined &&
    (plan.teams.length !== plan.bots.length ||
      !plan.teams.every((team) => Number.isInteger(team) && team >= 0 && team < 6) ||
      new Set(plan.teams).size < 2)
  )
    throw new Error('Give one team number from 0 to 5 per bot, with at least two teams.');
}

/** Shared async stepping/recording driver; callers choose only transport and wall-clock pacing. */
export class BotSimulation {
  readonly game: Game;
  readonly runtime: PlayerRuntime;
  /** A completed replay is exposed for one step only, so callers can save and release it. */
  replay: RoundReplay | null = null;
  result: SimulationResult | null = null;
  private readonly recorder: ReplayRecorder | null;
  private steps = 0;
  private readonly deaths: number[];
  private readonly survivals: number[];
  readonly seed: string;
  readonly slotOrder: number[];
  /** Legacy name: true whenever the roster has a nonzero rotation. */
  readonly swapped: boolean;
  private stepping = false;

  constructor(
    readonly plan: SimulationPlan,
    readonly index: number,
    record = false,
    factory: BotConnectionFactory,
    now?: () => number,
  ) {
    validateSimulationPlan(plan);
    if (!Number.isSafeInteger(index) || index < 0 || index >= plan.count)
      throw new Error('Sample index is outside the plan.');
    this.seed = `${plan.seed}:${index}`;
    this.slotOrder = simulationSlotOrder(plan, index);
    this.swapped = this.slotOrder[0] !== 0;
    const ids = this.slotOrder.map((botIndex) => plan.bots[botIndex]);
    const { teams } = plan;
    this.game = new Game(
      {
        ...plan,
        players: ids.map((botId) => ({ kind: 'bot', botId })),
        ...(teams ? { teams: this.slotOrder.map((botIndex) => teams[botIndex]) } : {}),
      },
      this.seed,
    );
    this.runtime = new PlayerRuntime(this.game, factory, now);
    this.deaths = ids.map(() => 0);
    this.survivals = ids.map(() => 0);
    this.recorder = record ? new ReplayRecorder() : null;
    if (this.recorder) {
      this.recorder.enabled = true;
      this.runtime.decisionLog = [];
    }
    this.game.start();
    this.recorder?.observe(this.game, 0, this.game.drainEvents());
    if (!this.recorder) this.game.drainEvents();
  }

  async step(): Promise<SimulationResult | null> {
    if (this.result) return this.result;
    if (this.stepping) throw new Error('Simulation steps must not overlap.');
    this.stepping = true;
    try {
      while (!this.runtime.step(SIMULATION_DT)) {
        if (this.runtime.isDisposed) throw new Error('Simulation was disposed.');
        await this.runtime.whenUnblocked();
      }
      this.steps++;
      for (const [id, state] of this.game.players) {
        if (state.status === 'failed')
          throw new Error(`Bot in slot ${id} failed: ${state.failure ?? 'unknown error'}`);
      }
      const events = this.game.drainEvents();
      this.replay = this.recorder?.observe(this.game, SIMULATION_DT, events) ?? null;
      const game = this.game;
      // What points scoring needs beyond kills: who died, and which side alone outlived each round.
      for (const event of events) {
        if (event.type === 'destroy') this.deaths[event.id]++;
        if (event.type === 'roundEnd') {
          const team = soleSurvivor(game.tanks);
          for (const tank of game.tanks) if (tank.team === team) this.survivals[tank.id]++;
        }
      }
      const ended = game.state === 'roundOver' || game.state === 'matchOver';
      if (
        ended &&
        (simulationMode(this.plan) === 'rounds' ||
          game.state === 'matchOver' ||
          game.round >= this.plan.maxRounds)
      ) {
        const capped = simulationMode(this.plan) === 'matches' && game.state !== 'matchOver';
        const winnerId = capped ? null : (game.winner?.id ?? null);
        const living = game.tanks.filter((tank) => tank.alive);
        this.result = {
          index: this.index,
          seed: this.seed,
          swapped: this.swapped,
          slotOrder: [...this.slotOrder],
          outcome: capped
            ? 'capped'
            : winnerId === null
              ? 'tie'
              : game.tanks[winnerId].team === game.tanks[this.slotOrder.indexOf(0)].team
                ? 'win'
                : 'loss',
          rounds: game.round,
          winnerId,
          scores: [...game.scores],
          kills: [...game.kills],
          simulatedSeconds: this.steps * SIMULATION_DT,
          decisionStatistics: this.game.tanks.map((t) => ({
            ...this.runtime.statistics.get(t.id)!,
          })),
          finished: new Set(living.map((tank) => tank.team)).size <= 1,
          alive: game.tanks.map((tank) => tank.alive),
          deaths: [...this.deaths],
          survivals: [...this.survivals],
        };
        this.runtime.dispose();
      }
      // Each round may last the full limit plus its countdown and settling time.
      if (this.steps > this.plan.maxRounds * 120 * (RULES.roundDuration + 10))
        throw new Error('Simulation exceeded its physics-step limit.');
      return this.result;
    } catch (error) {
      this.dispose();
      throw error;
    } finally {
      this.stepping = false;
    }
  }

  /** The plans accepted since the last call, so each saved round gets only its own. */
  takeDecisions(): DecisionRecord[] {
    const records = this.runtime.decisionLog ?? [];
    if (this.runtime.decisionLog) this.runtime.decisionLog = [];
    return records;
  }

  dispose(): void {
    this.runtime.dispose();
    this.recorder?.discard();
    this.replay = null;
  }
}

/** Advance without real-time pacing, awaiting only controller initialization and decision boundaries. */
export async function runSimulation(
  plan: SimulationPlan,
  index: number,
  onReplay: ((replay: RoundReplay, decisions: DecisionRecord[]) => void) | undefined,
  factory: BotConnectionFactory,
  now?: () => number,
): Promise<SimulationResult> {
  const simulation = new BotSimulation(plan, index, Boolean(onReplay), factory, now);
  try {
    while (!simulation.result) {
      await simulation.step();
      if (simulation.replay) onReplay?.(simulation.replay, simulation.takeDecisions());
    }
    return simulation.result;
  } finally {
    simulation.dispose();
  }
}
