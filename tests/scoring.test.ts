import test from 'node:test';
import assert from 'node:assert/strict';
import { POINTS, byStanding, killRatio, pointsOf, soleSurvivor } from '../src/scoring.ts';
import { runSimulation as driveSimulation } from '../src/simulation.ts';
import type { SimulationPlan, SimulationResult } from '../src/simulation.ts';
import { standings, summarizeResults } from '../src/simulation-statistics.ts';
import { InProcessConnection } from '../src/players/in-process-connection.ts';

const local = (
  init: Parameters<import('../src/players/connection.ts').BotConnectionFactory>[0],
  events: Parameters<import('../src/players/connection.ts').BotConnectionFactory>[1],
) => new InProcessConnection(init, events);

test('a kill is worth one point and outliving everyone else two', () => {
  assert.deepEqual({ ...POINTS }, { kill: 1, survive: 2 });
  assert.equal(pointsOf({ kills: 3, survivals: 0 }), 3);
  assert.equal(pointsOf({ kills: 0, survivals: 1 }), 2);
  assert.equal(pointsOf({ kills: 3, survivals: 2 }), 7);
  assert.equal(killRatio({ kills: 6, deaths: 4 }), 1.5);
  assert.equal(killRatio({ kills: 5, deaths: 0 }), 5, 'never dying leaves the kills as the ratio');
});

test('only a side left alone has outlived a round', () => {
  const tank = (team: number, alive: boolean) => ({ team, alive });
  assert.equal(soleSurvivor([tank(0, true), tank(1, false), tank(2, false)]), 0);
  assert.equal(soleSurvivor([tank(0, true), tank(1, true), tank(2, false)]), null, 'time ran out');
  assert.equal(soleSurvivor([tank(0, false), tank(1, false)]), null, 'they took each other out');
  // A team is one side, however many of its tanks are left.
  assert.equal(soleSurvivor([tank(0, false), tank(1, true), tank(1, true), tank(1, false)]), 1);
  assert.equal(soleSurvivor([tank(0, true), tank(1, true), tank(1, false)]), null);
});

test('sides are ranked by points, then kill ratio, then kills', () => {
  const sides = [
    { name: 'hides', kills: 0, deaths: 0, survivals: 2 },
    { name: 'fights', kills: 6, deaths: 4, survivals: 0 },
    { name: 'careful', kills: 4, deaths: 1, survivals: 1 },
    { name: 'reckless', kills: 6, deaths: 5, survivals: 0 },
  ];
  assert.deepEqual(
    [...sides].sort(byStanding).map((side) => side.name),
    ['careful', 'fights', 'reckless', 'hides'],
  );
});

const result = (fields: Partial<SimulationResult>): SimulationResult => ({
  index: 0,
  seed: 'x',
  swapped: false,
  outcome: 'tie',
  rounds: 1,
  winnerId: null,
  scores: [],
  kills: [],
  simulatedSeconds: 1,
  ...fields,
});

test('a free-for-all table follows each entry through the slots it started in', () => {
  const plan: SimulationPlan = {
    bots: ['easy', 'medium', 'hard'],
    count: 2,
    seed: 'POINTS',
    size: 'classic',
    density: 'balanced',
    powerups: true,
    target: 0,
    maxRounds: 1,
    swapSides: true,
  };
  const table = standings(
    [
      // Round one, entries in their own slots: hard kills both others and is left alone.
      result({ slotOrder: [0, 1, 2], kills: [0, 0, 2], deaths: [1, 1, 0], survivals: [0, 0, 1] }),
      // Round two, rotated: slot 0 is hard. Easy (slot 1) kills hard; time runs out on the rest.
      result({ slotOrder: [2, 0, 1], kills: [0, 1, 0], deaths: [1, 0, 0], survivals: [0, 0, 0] }),
    ],
    plan,
  );
  assert.deepEqual(
    table?.map(({ botIds, points, kills, deaths, survivals }) => ({
      side: botIds.join('+'),
      points,
      kills,
      deaths,
      survivals,
    })),
    [
      { side: 'hard', points: 4, kills: 2, deaths: 1, survivals: 1 },
      { side: 'easy', points: 1, kills: 1, deaths: 1, survivals: 0 },
      { side: 'medium', points: 0, kills: 0, deaths: 1, survivals: 0 },
    ],
  );
});

test('a team is one side: kills are added up and the bonus for surviving is given once', () => {
  const plan: SimulationPlan = {
    bots: ['hard', 'easy', 'medium', 'medium'],
    teams: [0, 1, 1, 1],
    count: 2,
    seed: 'TEAMS',
    size: 'classic',
    density: 'balanced',
    powerups: true,
    target: 0,
    maxRounds: 1,
    swapSides: false,
  };
  const table = standings(
    [
      // The three outlive the lone tank with two of them still alive: one bonus, not two.
      result({ kills: [1, 0, 1, 0], deaths: [1, 1, 0, 0], survivals: [0, 1, 1, 1] }),
      // The lone tank kills all three.
      result({ kills: [3, 0, 0, 0], deaths: [0, 1, 1, 1], survivals: [1, 0, 0, 0] }),
    ],
    plan,
  );
  assert.deepEqual(
    table?.map(({ botIds, points, kills, deaths, survivals }) => ({
      side: botIds.join('+'),
      points,
      kills,
      deaths,
      survivals,
    })),
    [
      { side: 'hard', points: 6, kills: 4, deaths: 1, survivals: 1 },
      { side: 'easy+medium+medium', points: 3, kills: 1, deaths: 4, survivals: 1 },
    ],
  );
  assert.equal(standings([result({ kills: [0, 0, 0, 0] })], plan), undefined, 'older reports');
});

test('played rounds record who died and who alone outlived them', async () => {
  const plan: SimulationPlan = {
    bots: ['hard', 'medium', 'easy'],
    count: 6,
    seed: 'POINTS-PLAYED',
    size: 'compact',
    density: 'open',
    powerups: true,
    target: 0,
    maxRounds: 1,
    swapSides: true,
  };
  const results: SimulationResult[] = [];
  for (let index = 0; index < plan.count; index++)
    results.push(await driveSimulation(plan, index, undefined, local, () => 0));
  for (const played of results) {
    assert.deepEqual(
      played.deaths,
      played.alive?.map((alive) => (alive ? 0 : 1)),
      'in one round a tank dies at most once',
    );
    const living = played.alive?.filter(Boolean).length;
    assert.deepEqual(
      played.survivals,
      played.alive?.map((alive) => (alive && living === 1 ? 1 : 0)),
      'and only a tank left alone has outlived it',
    );
    // An enemy's kill is some other tank's death; a tank that killed itself is nobody's kill.
    const kills = played.kills.reduce((sum, count) => sum + count, 0);
    const deaths = played.deaths?.reduce<number>((sum, count) => sum + count, 0) ?? 0;
    assert.ok(kills <= deaths);
  }
  const table = summarizeResults(results, plan).standings;
  assert.equal(table?.length, 3);
  const total = (pick: (played: SimulationResult) => number[] | undefined) =>
    results.reduce((sum, played) => sum + (pick(played) ?? []).reduce((a, b) => a + b, 0), 0);
  assert.equal(
    table?.reduce((sum, side) => sum + side.points, 0),
    total((played) => played.kills) * POINTS.kill +
      total((played) => played.survivals) * POINTS.survive,
  );
});
