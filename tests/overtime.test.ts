import test from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/engine.ts';
import { HUMAN_PROFILE } from '../src/players/player.ts';
import { MAX_OVERTIME, RULES } from '../src/rules.ts';

/** Stationary tanks that never fire, each its own team: the round can only end by the clock. */
function arena() {
  const game = new Game({ powerups: false }, 'overtime');
  game.state = 'playing';
  game.map.walls = [];
  for (const tank of game.tanks) {
    Object.assign(tank, { x: 100, y: 100 + tank.id * 100, angle: 0, cooldown: 0 });
    game.playerReady(tank.id, HUMAN_PROFILE);
  }
  return game;
}

function advance(game: Game, seconds: number, step = 1 / 120) {
  for (let elapsed = 0; elapsed < seconds - 1e-9; elapsed += step) {
    game.update(Math.min(step, seconds - elapsed));
  }
}

test('time added to a round keeps it going past the limit, and the next round starts without it', () => {
  const game = arena();
  game.elapsed = RULES.roundDuration - 1;
  assert.equal(game.addOvertime(10), true);
  advance(game, 5);
  assert.equal(game.state, 'playing');
  assert.ok(game.elapsed > RULES.roundDuration);
  advance(game, 7);
  assert.notEqual(game.state, 'playing');
  assert.equal(game.winner, null);
  game.prepareRound('next');
  assert.equal(game.overtime, 0);
});

test('time added in the moment after the limit, while the round is settling, takes the ending back', () => {
  const game = arena();
  game.elapsed = RULES.roundDuration;
  advance(game, 0.3);
  assert.equal(game.state, 'playing');
  assert.equal(game.addOvertime(10), true);
  advance(game, 2);
  assert.equal(game.state, 'playing');
});

test('no more time than the most allowed, none for a round already decided or not being played', () => {
  const game = arena();
  assert.equal(game.addOvertime(MAX_OVERTIME), true);
  assert.equal(game.addOvertime(10), false);
  assert.equal(game.overtime, MAX_OVERTIME);

  const decided = arena();
  for (const tank of decided.tanks.slice(1)) tank.alive = false;
  assert.equal(decided.addOvertime(10), false);

  const waiting = arena();
  waiting.state = 'countdown';
  assert.equal(waiting.addOvertime(10), false);
});
