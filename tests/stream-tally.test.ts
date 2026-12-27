import './helpers/page.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODE_GROUPS, lineupOf, modeOf, sideName } from '../src/stream/lineup.ts';
import {
  boards,
  champions,
  outlasting,
  ranks,
  sideWins,
  standings,
  type RoundRecord,
} from '../src/stream/tally.ts';

function round(
  seats: [key: string, side: number][],
  kills: number[],
  died: boolean[],
  survivor: number | null,
  group = 1,
): RoundRecord {
  return {
    id: 1,
    group,
    mode: 'test',
    seats: seats.map(([key, side]) => ({ key, label: key, side })),
    kills,
    died,
    survivor,
    seconds: 30,
    feed: [],
    misses: 0,
    at: '',
  };
}

test('every program on the surviving side gets the two points, and kills are a point each', () => {
  const rows = standings([
    round(
      [
        ['a', 0],
        ['b', 0],
        ['c', 1],
        ['d', 1],
      ],
      [2, 0, 1, 0],
      [false, true, true, true],
      0,
    ),
  ]);
  const of = (key: string) => rows.find((row) => row.key === key)!;
  assert.deepEqual([of('a').points, of('b').points, of('c').points, of('d').points], [4, 2, 1, 0]);
  assert.equal(of('b').wins, 1);
  assert.equal(of('c').losses, 1);
  assert.equal(rows[0].key, 'a');
  assert.equal(rows[0].rating, 100);
  assert.equal(of('b').rating, 50);
});

test('a round with nobody left alone is a draw for everyone', () => {
  const rows = standings([
    round(
      [
        ['a', 0],
        ['b', 1],
      ],
      [1, 1],
      [true, true],
      null,
    ),
  ]);
  assert.ok(rows.every((row) => row.draws === 1 && row.wins === 0 && row.points === 1));
  assert.deepEqual(ranks(rows), [1, 1]);
});

test('one program driving several tanks is one entry: kills added, the win counted once a round', () => {
  const rows = standings([
    round(
      [
        ['fable', 0],
        ['deepseek', 1],
        ['deepseek', 1],
        ['deepseek', 1],
      ],
      [0, 1, 0, 0],
      [true, true, false, false],
      1,
    ),
  ]);
  const fish = rows.find((row) => row.key === 'deepseek')!;
  assert.equal(fish.rounds, 1);
  assert.equal(fish.kills, 1);
  assert.equal(fish.deaths, 1);
  assert.equal(fish.points, 3);
});

test('level on points, kills per death and kills: the one who died less comes first', () => {
  const rows = standings([
    round(
      [
        ['died', 0],
        ['b', 0],
        ['clean', 1],
        ['d', 1],
      ],
      [1, 0, 1, 0],
      [true, true, false, true],
      null,
    ),
  ]);
  assert.deepEqual(
    rows.slice(0, 2).map((row) => row.key),
    ['clean', 'died'],
  );
  assert.deepEqual(ranks(rows).slice(0, 2), [1, 2]);
});

test('time up with several sides alive and others out: a point each for those alive, a loss for the rest', () => {
  const melee = round(
    [
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['d', 3],
    ],
    [1, 1, 0, 0],
    [false, false, true, true],
    null,
  );
  assert.deepEqual(outlasting(melee), [0, 1]);
  const rows = standings([melee]);
  const of = (key: string) => rows.find((row) => row.key === key)!;
  // A kill and the point for lasting; nothing for those put out.
  assert.deepEqual([of('a').points, of('b').points, of('c').points, of('d').points], [2, 2, 0, 0]);
  assert.deepEqual([of('a').draws, of('a').outlasts, of('a').losses], [1, 1, 0]);
  assert.deepEqual([of('c').draws, of('c').outlasts, of('c').losses], [0, 0, 1]);
  // It does not count as a round won: the score beside the names is still rounds won alone.
  assert.deepEqual(sideWins([melee], 4), { wins: [0, 0, 0, 0], draws: 1 });
});

test('time up with nobody out, or nobody left at all, is a plain draw worth nothing', () => {
  const seats: [string, number][] = [
    ['a', 0],
    ['b', 1],
    ['c', 2],
  ];
  const untouched = round(seats, [0, 0, 0], [false, false, false], null);
  const wiped = round(seats, [1, 1, 0], [true, true, true], null);
  // Two sides only: one of them out means the other has won, so this never arises.
  const duel = round(
    [
      ['a', 0],
      ['b', 1],
    ],
    [0, 0],
    [false, false],
    null,
  );
  for (const played of [untouched, wiped, duel]) assert.equal(outlasting(played), null);
  const rows = standings([untouched]);
  assert.ok(rows.every((row) => row.points === 0 && row.draws === 1 && row.outlasts === 0));
});

test('teams: every program on a side still alive at time up gets the point', () => {
  const played = round(
    [
      ['a', 0],
      ['b', 0],
      ['c', 1],
      ['d', 1],
      ['e', 2],
      ['f', 2],
    ],
    [0, 0, 1, 0, 1, 0],
    [true, false, false, false, true, true],
    null,
  );
  assert.deepEqual(outlasting(played), [0, 1]);
  const rows = standings([played]);
  const points = Object.fromEntries(rows.map((row) => [row.key, row.points]));
  // a is dead but its side lives on through b, as with the two points for the last side standing.
  assert.deepEqual(points, { a: 1, b: 1, c: 2, d: 1, e: 1, f: 0 });
});

/** A round of a named format: `round` with its mode set. */
function played(mode: string, ...rest: Parameters<typeof round>): RoundRecord {
  return { ...round(...rest), mode };
}

test('the formats go up to six tanks, keep the keys records were saved under, and boards follow them', () => {
  assert.deepEqual(
    MODE_GROUPS.map((group) => group.modes.map((mode) => mode.key)),
    [
      ['1v1', '1v2', '1v3', '1v4', '1v5'],
      ['2v2', '2v3', '2v4'],
      ['3v3'],
      ['1v1v2', '1v1v3', '1v1v4', '1v2v2', '1v2v3', '2v2v2'],
      ['melee'],
    ],
  );
  assert.equal(modeOf('2v4').name, '二打四');
  assert.equal(modeOf('1v2v3').name, '一打二打三');
  assert.deepEqual(modeOf('1v1v4').sides, [1, 1, 4]);
  const one = (mode: string) =>
    played(
      mode,
      [
        ['a', 0],
        ['b', 1],
        ['c', 2],
      ],
      [0, 0, 0],
      [false, false, false],
      null,
    );
  assert.deepEqual(
    boards(['melee', '1v1v2', '2v4', '1v5', '3v3', '2v2v2', '1v1'].map(one)).map((b) => b.mode),
    ['1v1', '1v5', '2v4', '3v3', '1v1v2', '2v2v2', 'melee'],
  );
});

test('a team board ranks teams as they were made up, with what each program killed', () => {
  const mixed: [string, number][] = [
    ['opus', 0],
    ['kimi', 0],
    ['neon', 1],
    ['argon', 1],
  ];
  const night = [
    // opus + kimi beat neon + argon three times; opus does the killing.
    played('2v2', mixed, [2, 0, 1, 0], [false, true, true, true], 0),
    played('2v2', mixed, [1, 1, 0, 0], [false, false, true, true], 0),
    played('2v2', mixed, [2, 0, 0, 1], [false, true, true, true], 0),
    // The same two programs the other way round in the seats are the same team.
    played(
      '2v2',
      [
        ['kimi', 0],
        ['opus', 0],
        ['opus', 1],
        ['opus', 1],
      ],
      [0, 0, 1, 1],
      [true, true, false, false],
      1,
    ),
  ];
  const [board] = boards(night);
  assert.equal(board.kind, 'team');
  assert.equal(board.rounds, 4);
  const of = (id: string) => board.rows.find((row) => row.id === id)!;
  const pair = of('kimi+opus');
  assert.deepEqual(
    [pair.rounds, pair.wins, pair.losses, pair.kills, pair.points],
    [4, 3, 1, 6, 12],
  );
  assert.deepEqual(pair.members, [
    { key: 'opus', count: 1, kills: 5 },
    { key: 'kimi', count: 1, kills: 1 },
  ]);
  // Two tanks of one program are a team of their own, not the same entry as opus with kimi.
  const twins = of('opus+opus');
  assert.deepEqual(twins.members, [{ key: 'opus', count: 2, kills: 2 }]);
  assert.equal(twins.place, null);
  assert.equal(twins.rating, null);
  // Only teams with the rounds have a place; those without come after, however well they did.
  assert.deepEqual(
    board.rows.map((row) => [row.id, row.place]),
    [
      ['kimi+opus', 1],
      ['argon+neon', 2],
      ['opus+opus', null],
    ],
  );
  assert.deepEqual(
    champions(board).map((row) => row.id),
    ['kimi+opus'],
  );
});

test('a row keeps what it did against each opposition it met', () => {
  const weak: [string, number][] = [
    ['opus', 0],
    ['glm', 1],
    ['kimi', 1],
    ['kimi', 1],
  ];
  const strong: [string, number][] = [
    ['opus', 0],
    ['fable', 1],
    ['neon', 1],
    ['argon', 1],
  ];
  const [board] = boards([
    played('1v3', weak, [3, 0, 0, 0], [false, true, true, true], 0),
    played('1v3', weak, [2, 0, 0, 1], [true, true, true, false], 1),
    played('1v3', strong, [1, 1, 0, 0], [true, false, true, false], 1),
  ]);
  const [opus] = board.rows;
  assert.deepEqual([opus.rounds, opus.points], [3, 8]);
  // Met most often first; a program with two tanks on the other side is there twice.
  assert.deepEqual(
    opus.against.map((met) => [
      met.id,
      met.sides,
      met.rounds,
      met.wins,
      met.losses,
      met.kills,
      met.points,
    ]),
    [
      ['glm+kimi+kimi', [['glm', 'kimi', 'kimi']], 2, 1, 1, 5, 7],
      ['argon+fable+neon', [['argon', 'fable', 'neon']], 1, 0, 1, 1, 1],
    ],
  );
  // Three sides: the other two teams are each kept whole.
  const [trio] = boards([
    played(
      '2v2v2',
      [
        ['a', 0],
        ['b', 0],
        ['c', 1],
        ['d', 1],
        ['e', 2],
        ['f', 2],
      ],
      [1, 1, 0, 0, 0, 0],
      [false, false, true, true, true, true],
      0,
    ),
  ]);
  const first = trio.rows.find((row) => row.id === 'a+b')!;
  assert.deepEqual(first.against[0].sides, [
    ['c', 'd'],
    ['e', 'f'],
  ]);
});

test('one against several ranks only the one that fought alone; each format has its own board', () => {
  const night = [
    played(
      '1v3',
      [
        ['fable', 0],
        ['glm', 1],
        ['glm', 1],
        ['kimi', 1],
      ],
      [3, 0, 0, 0],
      [false, true, true, true],
      0,
    ),
    played(
      '1v1',
      [
        ['fable', 0],
        ['opus', 1],
      ],
      [0, 1],
      [true, false],
      1,
    ),
    played(
      'melee',
      [
        ['a', 0],
        ['b', 1],
        ['c', 2],
      ],
      [1, 1, 0],
      [false, false, true],
      null,
    ),
  ];
  const all = boards(night);
  assert.deepEqual(
    all.map((board) => [board.mode, board.kind]),
    [
      ['1v1', 'program'],
      ['1v3', 'solo'],
      ['melee', 'program'],
    ],
  );
  const solo = all[1];
  assert.deepEqual(
    solo.rows.map((row) => [row.id, row.points]),
    [['fable', 5]],
  );
  // The duel's loss is no part of how fable did alone against three.
  assert.equal(solo.rows[0].rounds, 1);
  // The melee's point for lasting counts on its board as in a group's table.
  const melee = all[2];
  assert.deepEqual(
    melee.rows.map((row) => [row.id, row.points]),
    [
      ['a', 2],
      ['b', 2],
      ['c', 0],
    ],
  );
  // Nobody has three rounds of anything yet, so no board has a champion.
  assert.ok(all.every((board) => champions(board).length === 0));
});

test('side wins and draws over a group', () => {
  const seats: [string, number][] = [
    ['a', 0],
    ['b', 1],
  ];
  const played = [
    round(seats, [1, 0], [false, true], 0),
    round(seats, [0, 1], [true, false], 1),
    round(seats, [1, 0], [false, true], 0),
    round(seats, [0, 0], [false, false], null),
  ];
  assert.deepEqual(sideWins(played, 2), { wins: [2, 1], draws: 1 });
});

test('line-ups: every seat for a team format, two or more for a melee, repeats numbered', () => {
  assert.equal(
    typeof lineupOf(modeOf('2v2'), ['opus', null, 'neon', 'argon']),
    'string',
  );
  const melee = lineupOf(modeOf('melee'), ['opus', null, 'neon', null, null, null]);
  assert.ok(Array.isArray(melee));
  assert.deepEqual(
    melee.map((entry) => entry.side),
    [0, 1],
  );
  const fish = lineupOf(modeOf('1v3'), [
    'fable52',
    'deepseek',
    'deepseek',
    'deepseek',
  ]);
  assert.ok(Array.isArray(fish));
  assert.deepEqual(
    fish.map((entry) => entry.label),
    [
      'Claude Fable 5.2',
      'DeepSeek V4.1 Flash 一号',
      'DeepSeek V4.1 Flash 二号',
      'DeepSeek V4.1 Flash 三号',
    ],
  );
  assert.equal(sideName(modeOf('1v3'), fish, 1), 'DeepSeek');
  const mixed = lineupOf(modeOf('2v2'), ['opus', 'kimi', 'neon', 'argon']);
  assert.ok(Array.isArray(mixed));
  assert.equal(sideName(modeOf('2v2'), mixed, 0), '红队');
});
