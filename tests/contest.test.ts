import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGameConfig } from '../src/engine.ts';
import { CONTEST_PROFILE } from '../src/rules.ts';
import { createTestGame } from './helpers/game.ts';

const bot = (botId: string) => ({ kind: 'bot' as const, botId });
const roster = [bot('hard'), bot('hard'), bot('easy'), bot('easy')];

test('contest games ignore the numbers a bot asks for', () => {
  const game = createTestGame({ players: [bot('easy'), bot('hard')], contest: true }, 'fair');
  game.runtime.sync();
  game.state = 'playing';
  game.runtime.sync();
  for (const id of [0, 1])
    assert.deepEqual({ ...game.players.get(id)?.profile }, { ...CONTEST_PROFILE });
});

test('ordinary games still use each bot its own numbers', () => {
  const game = createTestGame({ players: [bot('easy'), bot('hard')] }, 'unfair');
  game.runtime.sync();
  game.state = 'playing';
  game.runtime.sync();
  assert.notEqual(game.players.get(0)?.profile?.speed, game.players.get(1)?.profile?.speed);
});

test('team settings are validated', () => {
  assert.deepEqual(
    validateGameConfig({ players: roster, teams: [0, 1, 1, 1] }).teams,
    [0, 1, 1, 1],
  );
  assert.equal(validateGameConfig({ players: roster, teams: [0, 0, 0, 0] }).teams, undefined);
  assert.equal(validateGameConfig({ players: roster, teams: [0, 1] }).teams, undefined);
  assert.equal(validateGameConfig({ players: roster }).teams, undefined);
});

function teamGame() {
  const game = createTestGame({ players: roster, teams: [0, 1, 1, 1], powerups: false }, 'teams');
  game.state = 'playing';
  game.runtime.sync();
  return game;
}

test('teammates are not enemies, and everyone else is', () => {
  const game = teamGame();
  assert.deepEqual(
    game.getBotContext(game.tanks[1]).enemies.map((tank) => tank.id),
    [0],
  );
  assert.deepEqual(
    game.getBotContext(game.tanks[0]).enemies.map((tank) => tank.id),
    [1, 2, 3],
  );
});

test('a team round ends when one team is left and all its members score', () => {
  const game = teamGame();
  game.destroyTank(game.tanks[0], 1);
  for (let i = 0; i < 120 && game.state === 'playing'; i++) game.update(1 / 120);
  assert.equal(game.state, 'roundOver');
  assert.deepEqual(game.scores, [0, 1, 1, 1]);
});

test('the round continues while two teams are alive, even after losses', () => {
  const game = teamGame();
  game.destroyTank(game.tanks[1], 0);
  game.destroyTank(game.tanks[2], 0);
  for (let i = 0; i < 120; i++) game.update(1 / 120);
  assert.equal(game.state, 'playing');
  assert.equal(game.kills[0], 2);
});

test('hitting a teammate earns no kill', () => {
  const game = teamGame();
  game.destroyTank(game.tanks[2], 1);
  assert.equal(game.tanks[2].alive, false);
  assert.equal(game.kills[1], 0);
});

test('homing shells do not chase teammates', () => {
  const game = teamGame();
  for (const cell of game.map.cells) cell.walls = [false, false, false, false];
  game.map.walls = game.map.walls.filter((wall) => wall.border);
  Object.assign(game.tanks[1], { x: 96, y: 96 });
  Object.assign(game.tanks[2], { x: 96, y: 160 });
  Object.assign(game.tanks[3], { x: 96, y: 224 });
  Object.assign(game.tanks[0], { x: 600, y: 96 });
  const shell = {
    x: 160,
    y: 96,
    vx: 161,
    vy: 0,
    owner: 1,
    life: 8,
    age: 2,
    bounces: 0,
    trail: [],
    dead: false,
    kind: 'homing' as const,
  };
  game.steerHoming(shell, 1 / 120);
  assert.ok(shell.vx > 150, 'keeps heading for the only enemy instead of turning back');
});
