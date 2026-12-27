import test from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/engine.ts';
import { frameFor } from '../src/players/sight.ts';
import { DecisionExecutor, validateDecision } from '../src/players/decision.ts';
import {
  DEFENCES,
  KIT,
  POWERUP_POOL,
  POWERUP_SPAWN,
  POWERUP_WEIGHTS,
  WEAPONS,
  drawPowerup,
} from '../src/rules.ts';
import { createTestGame } from './helpers/game.ts';
import type { PowerupType, Tank } from '../src/types.ts';

const bot = (botId: string) => ({ kind: 'bot' as const, botId });

function arena() {
  const game = createTestGame({ players: [bot('hard'), bot('hard')], powerups: true }, 'weapons');
  game.state = 'playing';
  game.runtime.sync();
  game.map.walls = game.map.walls.filter((wall) => wall.border);
  const [a, b] = game.tanks;
  Object.assign(a, { x: 100, y: 200, angle: 0, cooldown: 0 });
  Object.assign(b, { x: 300, y: 200, angle: Math.PI, cooldown: 0 });
  return { game, a, b };
}

function give(game: Game, power: PowerupType, x: number, y: number) {
  game.powerups.push({ x, y, type: power, life: 8 });
  game.updatePowerups(1 / 120);
}

/** Hand a tank an aegis, field or camouflage and have it switch it on at once. */
function switchOn(game: Game, power: 'aegis' | 'magnet' | 'camo', tank: Tank) {
  give(game, power, tank.x, tank.y);
  assert.equal(tank.kit?.type, power, 'taken, it is carried, not yet on');
  game.activate(tank, false);
}

/** Run the physics alone: no controller is asked anything, so each tank keeps the controls it has. */
function run(game: Game, seconds: number) {
  for (let i = 0; i < Math.round(seconds * 120); i++) Game.prototype.update.call(game, 1 / 120);
}

test('pickups spawn no faster than the configured pace', () => {
  const { game } = arena();
  game.tanks.forEach((tank, i) => Object.assign(tank, { x: 20 + i, y: 20 }));
  game.powerups = [];
  game.powerTimer = 0;
  game.updatePowerups(1 / 120);
  assert.equal(game.powerups.length, 1);
  assert.ok(game.powerTimer >= POWERUP_SPAWN.minGap && game.powerTimer <= POWERUP_SPAWN.maxGap);
  assert.ok(POWERUP_POOL.includes(game.powerups[0].type));
  game.powerups = Array.from({ length: POWERUP_SPAWN.maxOnMap }, (_, i) => ({
    x: 500 + i,
    y: 300,
    type: 'shield' as const,
    life: 8,
  }));
  game.powerTimer = 0;
  game.updatePowerups(1 / 120);
  assert.equal(game.powerups.length, POWERUP_SPAWN.maxOnMap, 'the map cap holds');
});

test('pickups are drawn by their weights: half as often at 0.5, three quarters at 0.75', () => {
  const drawn = new Map<string, number>();
  const draws = 33000;
  for (let i = 0; i < draws; i++) {
    const type = drawPowerup(i / draws);
    drawn.set(type, (drawn.get(type) ?? 0) + 1);
  }
  const share = (type: PowerupType) => (drawn.get(type) ?? 0) / (drawn.get('shield') ?? 1);
  for (const type of POWERUP_POOL)
    assert.ok(Math.abs(share(type) - (POWERUP_WEIGHTS[type] ?? 1)) < 0.001, type);
  const near = (value: number, wanted: number) => Math.abs(value - wanted) < 0.001;
  assert.ok(near(share('laser'), 0.5) && near(share('aegis'), 0.5) && near(share('camo'), 0.5));
  assert.ok(near(share('homing'), 0.75));
  assert.ok(near(share('magnet'), 1) && near(share('mine'), 1));
  assert.equal(drawPowerup(0), POWERUP_POOL[0]);
  assert.equal(drawPowerup(0.999999999), POWERUP_POOL.at(-1));
});

test('a laser winds up with its tank pinned, then fires, uses no ammo, and is spent', () => {
  const { game, a, b } = arena();
  give(game, 'laser', a.x, a.y);
  assert.equal(a.power, 'laser');
  assert.equal(a.powerShots, WEAPONS.laser.shots);
  const ammo = a.ammo;
  assert.equal(game.fire(a), true);
  assert.equal(a.charging?.left, WEAPONS.laser.windup, 'the trigger starts the wind-up');
  assert.equal(b.alive, true, 'nothing is hit yet');
  assert.equal(game.beams.length, 0);
  assert.equal(game.fire(a), false, 'a charging laser cannot be fired again');
  const pose = { x: a.x, y: a.y, angle: a.angle };
  Object.assign(a, { steer: 1, throttle: 1 });
  run(game, WEAPONS.laser.windup - 0.05);
  assert.deepEqual({ x: a.x, y: a.y, angle: a.angle }, pose, 'it neither drives nor turns');
  assert.equal(a.stuck, 0, 'being pinned is not being stuck');
  assert.equal(a.power, 'laser');
  assert.equal(b.alive, true);
  Object.assign(a, { steer: 0, throttle: 0 });
  run(game, 0.06);
  assert.equal(b.alive, false);
  assert.equal(a.charging, undefined);
  assert.equal(a.ammo, ammo);
  assert.equal(a.power, null);
  assert.equal(game.beams.length, 1);
  assert.equal(game.bullets.length, 0);
});

test('a charging laser keeps the path fixed when its trigger was pulled', () => {
  const { game, a, b } = arena();
  give(game, 'laser', a.x, a.y);
  game.fire(a);
  const path = a.charging!.path.map((point) => ({ ...point }));
  assert.ok(path.length >= 2);
  // Stepping off the path during the wind-up is enough to live.
  b.y += 120;
  run(game, WEAPONS.laser.windup + 0.01);
  assert.equal(b.alive, true);
  const beam = game.beams[0].points;
  // The beam is the fixed path, cut short only where a tank stood on it (here, possibly its shooter).
  assert.deepEqual(beam.slice(0, -1), path.slice(0, beam.length - 1));
  const from = path[beam.length - 2],
    to = path[beam.length - 1],
    end = beam[beam.length - 1];
  const along = Math.hypot(end.x - from.x, end.y - from.y) + Math.hypot(to.x - end.x, to.y - end.y);
  assert.ok(Math.abs(along - Math.hypot(to.x - from.x, to.y - from.y)) < 1e-6);
});

test('a laser still charging is lost with its tank, and a hold that runs out waits for the beam', () => {
  const { game, a, b } = arena();
  give(game, 'laser', a.x, a.y);
  game.fire(a);
  game.destroyTank(a, b.id);
  assert.equal(a.charging, undefined);
  run(game, WEAPONS.laser.windup + 0.05);
  assert.equal(b.alive, true);
  assert.equal(game.beams.length, 0);

  const next = arena();
  give(next.game, 'laser', next.a.x, next.a.y);
  next.game.fire(next.a);
  next.a.powerTime = 0.01;
  run(next.game, WEAPONS.laser.windup + 0.01);
  assert.equal(next.b.alive, false, 'the charge is a commitment the hold time cannot cancel');
});

test('a shield stops a laser', () => {
  const { game, a, b } = arena();
  b.shield = true;
  give(game, 'laser', a.x, a.y);
  game.fire(a);
  run(game, WEAPONS.laser.windup + 0.01);
  assert.equal(b.alive, true);
  assert.equal(b.shield, false);
});

test('everyone can see a charging laser and its path', () => {
  const { game, a, b } = arena();
  give(game, 'laser', a.x, a.y);
  game.fire(a);
  run(game, 0.1);
  const seen = game.getBotContext(b).enemies.find((tank) => tank.id === a.id)?.charging;
  assert.ok(seen);
  assert.ok(Math.abs(seen.left - (WEAPONS.laser.windup - 0.1)) < 1e-9);
  assert.deepEqual(seen.path, a.charging!.path);
});

test('a frag shell bursts into shards that can hit the shooter', () => {
  const { game, a } = arena();
  give(game, 'frag', a.x, a.y);
  game.fire(a);
  assert.equal(game.bullets[0].kind, 'frag');
  game.updateBullets(WEAPONS.frag.fuse + 0.01);
  assert.equal(game.bullets.length, WEAPONS.frag.shards);
  assert.ok(game.bullets.every((shell) => shell.kind === 'shard' && shell.bounces === 1));
});

test('letting go of the trigger and firing again bursts a frag shell in flight', () => {
  const { game, a, b } = arena();
  Object.assign(b, { x: 300, y: 420 });
  give(game, 'frag', a.x, a.y);
  a.fire = true;
  run(game, 1 / 120);
  assert.equal(game.bullets.length, 1);
  const shell = game.bullets[0];
  assert.equal(shell.kind, 'frag');
  assert.equal(shell.primed, undefined, 'the trigger is still down');
  a.fire = false;
  run(game, 1 / 120);
  assert.equal(shell.primed, true);
  assert.equal(game.getBotContext(b).bullets[0].primed, true, 'and everyone can see that');
  assert.equal(game.fire(a), false, 'but the gun is still cooling down');
  run(game, 1);
  assert.equal(game.bullets.length, 1, 'left alone it flies on until its fuse');
  const ammo = a.ammo;
  assert.equal(game.fire(a), true);
  assert.equal(a.ammo, ammo, 'this shot fires nothing of its own');
  assert.ok(a.cooldown > 0);
  run(game, 1 / 120);
  assert.equal(game.bullets.length, WEAPONS.frag.shards);
  assert.ok(game.bullets.every((bullet) => bullet.kind === 'shard'));
});

test('a trigger held down since the frag shell left never bursts it early', () => {
  const { game, a, b } = arena();
  Object.assign(b, { x: 300, y: 420 });
  give(game, 'frag', a.x, a.y);
  a.fire = true;
  run(game, 1.5);
  const frags = game.bullets.filter((shell) => shell.kind === 'frag');
  assert.equal(frags.length, 1, 'the frag shell is still whole');
  assert.ok(game.bullets.length > 1, 'and ordinary shells followed it');
});

test('a homing shell turns toward the enemy after its straight flight', () => {
  const { game, a, b } = arena();
  for (const cell of game.map.cells) cell.walls = [false, false, false, false];
  Object.assign(b, { x: 300, y: 450 });
  a.angle = 0;
  give(game, 'homing', a.x, a.y);
  game.fire(a);
  const shell = game.bullets[0];
  assert.equal(shell.kind, 'homing');
  const speed = Math.hypot(shell.vx, shell.vy);
  for (let i = 0; i < 100; i++) game.updateBullets(1 / 120);
  assert.ok(Math.abs(shell.vy) < 8, 'flies nearly straight during the delay');
  for (let i = 0; i < 120; i++) game.updateBullets(1 / 120);
  assert.ok(Math.abs(shell.vy) > 8, 'then turns along a route to the target');
  assert.ok(Math.abs(Math.hypot(shell.vx, shell.vy) - speed) < 1e-6, 'steering keeps its speed');
});

test('mines arm, then explode on contact and credit the layer', () => {
  const { game, a, b } = arena();
  give(game, 'mine', a.x, a.y);
  assert.equal(a.powerShots, WEAPONS.mine.shots);
  game.fire(a);
  assert.equal(game.mines.length, 1);
  assert.equal(a.powerShots, WEAPONS.mine.shots - 1);
  const mine = game.mines[0];
  Object.assign(mine, { x: 500, y: 400 });
  Object.assign(b, { x: 500, y: 400 });
  game.updateMines(1 / 120);
  assert.equal(b.alive, true, 'an unarmed mine does nothing');
  game.updateMines(WEAPONS.mine.armTime);
  assert.equal(b.alive, false);
  assert.equal(game.mines.length, 0);
  assert.equal(game.kills[a.id], 1, 'the mine layer gets the kill');
});

test('an aegis stops shells, lasers and blasts for its time, and leaves weapon and shield alone', () => {
  const { game, a, b } = arena();
  give(game, 'laser', b.x, b.y);
  b.shield = true;
  switchOn(game, 'aegis', b);
  assert.equal(b.aegis, DEFENCES.aegis.time);
  assert.equal(b.power, 'laser', 'the weapon in hand stays');
  game.drainEvents();
  // A laser, then an ordinary shell, then a blast.
  give(game, 'laser', a.x, a.y);
  game.fire(a);
  run(game, WEAPONS.laser.windup + 0.01);
  assert.equal(b.alive, true);
  const end = game.beams[0].points.at(-1)!;
  assert.ok(Math.hypot(end.x - b.x, end.y - b.y) < 30, 'the beam still stops at the tank');
  a.cooldown = 0;
  assert.equal(game.fire(a), true);
  assert.equal(game.bullets.length, 1);
  run(game, 1.4);
  assert.equal(b.alive, true);
  assert.equal(game.bullets.length, 0, 'the shell that hit is used up');
  game.hitTank(b, a.id);
  assert.equal(b.alive, true);
  assert.equal(b.shield, true, 'the one-hit shield is not spent while the aegis holds');
  const blocks = game.drainEvents().filter((event) => event.type === 'block');
  assert.equal(blocks.length, 3);
  assert.ok(blocks.every((event) => 'id' in event && event.id === b.id));
  const seen = game.getBotContext(a).enemies.find((tank) => tank.id === b.id);
  assert.ok(seen?.aegis !== undefined && seen.aegis > 0, 'everyone can see who has an aegis');
  // Once it has run out the tank is as breakable as ever: first the shield goes, then the tank.
  run(game, DEFENCES.aegis.time);
  assert.equal(b.aegis, undefined);
  game.hitTank(b, a.id);
  assert.equal(b.shield, false);
  game.hitTank(b, a.id);
  assert.equal(b.alive, false);
});

test('camouflage shows other teams the tank as it was, and its own side the truth', () => {
  const game = createTestGame(
    { players: [bot('hard'), bot('hard'), bot('hard')], teams: [0, 0, 1], powerups: true },
    'camouflage',
  );
  game.state = 'playing';
  game.runtime.sync();
  game.map.walls = game.map.walls.filter((wall) => wall.border);
  const [hider, mate, foe] = game.tanks;
  Object.assign(hider, { x: 100, y: 200, angle: 0, cooldown: 0 });
  Object.assign(mate, { x: 100, y: 400, angle: 0 });
  Object.assign(foe, { x: 500, y: 200, angle: Math.PI });
  const before = game.snapshot();
  assert.equal(frameFor(before, foe.id), before, 'with nothing hidden the frame is sent as it is');
  switchOn(game, 'camo', hider);
  assert.equal(hider.camo?.left, DEFENCES.camo.time);
  Object.assign(hider, { x: 300, y: 330, angle: 1 });
  run(game, 1);
  const where = (tank: { x: number; y: number; angle: number } | undefined) =>
    tank && { x: tank.x, y: tank.y, angle: tank.angle };
  const seenByFoe = game.getBotContext(foe).tanks[hider.id];
  assert.deepEqual(where(seenByFoe), { x: 100, y: 200, angle: 0 }, 'a foe sees the old picture');
  assert.ok(Math.abs((seenByFoe.camo?.left ?? 0) - (DEFENCES.camo.time - 1)) < 1e-6);
  assert.equal(seenByFoe.camo?.seen, undefined, 'and is told only that it is stale');
  assert.deepEqual(where(game.getBotContext(foe).enemies[0]), { x: 100, y: 200, angle: 0 });
  const truth = { x: hider.x, y: hider.y, angle: hider.angle };
  assert.deepEqual(where(game.getBotContext(mate).tanks[hider.id]), truth, 'its team sees it');
  const self = game.getBotContext(hider).self;
  assert.deepEqual(where(self), truth);
  assert.deepEqual(where(self.camo?.seen), { x: 100, y: 200, angle: 0 }, 'and what foes see');
  // Firing gives the tank away at once.
  assert.equal(game.fire(hider), true);
  assert.equal(hider.camo, undefined);
  assert.deepEqual(where(game.getBotContext(foe).tanks[hider.id]), truth);
});

test('camouflage runs out by itself, ends with the tank, and homing shells do not chase it', () => {
  const { game, a, b } = arena();
  switchOn(game, 'camo', b);
  run(game, DEFENCES.camo.time - 0.1);
  assert.ok(b.camo, 'still hidden just before its time is up');
  run(game, 0.12);
  assert.equal(b.camo, undefined);
  switchOn(game, 'camo', b);
  game.destroyTank(b, a.id);
  assert.equal(b.camo, undefined, 'a wreck hides nothing');
  assert.equal(game.getBotContext(a).tanks[b.id].alive, false);

  const next = arena();
  for (const cell of next.game.map.cells) cell.walls = [false, false, false, false];
  Object.assign(next.b, { x: 300, y: 450 });
  switchOn(next.game, 'camo', next.b);
  give(next.game, 'homing', next.a.x, next.a.y);
  next.game.fire(next.a);
  const shell = next.game.bullets[0];
  for (let i = 0; i < 220; i++) next.game.updateBullets(1 / 120);
  assert.ok(Math.abs(shell.vy) < 8, 'the shell flies on straight: it has nobody to chase');
});

test('a magnetic field takes a shell aimed at its tank and sets it circling', () => {
  const { game, a, b } = arena();
  switchOn(game, 'magnet', b);
  assert.equal(b.magnet, DEFENCES.magnet.time);
  game.fire(a);
  const shell = game.bullets[0];
  const speed = Math.hypot(shell.vx, shell.vy);
  run(game, 1.8);
  assert.equal(b.alive, true);
  assert.equal(shell.dead, false);
  assert.equal(shell.held, b.id);
  assert.equal(shell.owner, b.id, 'a held shell is the field tank’s own');
  assert.ok(Math.abs(Math.hypot(shell.x - b.x, shell.y - b.y) - DEFENCES.magnet.orbit) < 5);
  assert.ok(Math.abs(Math.hypot(shell.vx, shell.vy) - speed) < 1e-6, 'at the speed it came in');
  const context = game.getBotContext(a);
  assert.equal(context.bullets[0].held, b.id, 'everyone can see which shells a field holds');
  assert.equal(context.bullets[0].spin, shell.spin);
  assert.ok((context.enemies[0].magnet ?? 0) > 0);
  // Anyone else who touches a held shell is hit, and the field's tank has the kill.
  Object.assign(a, { x: shell.x, y: shell.y });
  run(game, 2 / 120);
  assert.equal(a.alive, false);
  assert.equal(game.kills[b.id], 1);
});

test('when the field ends its shells fly straight on, along the circle’s tangent, as new', () => {
  const { game, a, b } = arena();
  switchOn(game, 'magnet', b);
  game.fire(a);
  const shell = game.bullets[0];
  run(game, DEFENCES.magnet.time - 0.05);
  assert.equal(shell.held, b.id);
  for (let i = 0; i < 12 && shell.held !== undefined; i++) run(game, 1 / 120);
  assert.equal(b.magnet, undefined);
  assert.equal(shell.held, undefined);
  assert.equal(shell.spin, undefined);
  assert.equal(shell.owner, b.id);
  assert.equal(shell.bounces, 0, 'like a shell its new owner has just fired');
  assert.ok(shell.life > 7);
  const away = Math.hypot(shell.x - b.x, shell.y - b.y);
  const outward = ((shell.x - b.x) * shell.vx + (shell.y - b.y) * shell.vy) / (away * 140);
  assert.ok(Math.abs(outward) < 0.15, 'it leaves along the tangent');
  const heading = Math.atan2(shell.vy, shell.vx);
  run(game, 0.3);
  assert.ok(Math.abs(Math.atan2(shell.vy, shell.vx) - heading) < 1e-9, 'and then flies straight');
  assert.equal(b.alive, true);
  // For a moment longer it cannot hit the tank that held it, even after a ricochet.
  assert.ok(shell.grace !== undefined && shell.grace > DEFENCES.magnet.grace - 0.5);
  assert.equal(game.getBotContext(a).bullets[0].grace, shell.grace, 'which everyone can see');
  Object.assign(shell, { x: b.x - 50, y: b.y, vx: 140, vy: 0, bounces: 2 });
  run(game, 0.7);
  assert.equal(b.alive, true, 'it passes through its tank while the grace lasts');
  assert.equal(shell.dead, false);
  run(game, DEFENCES.magnet.grace);
  assert.equal(shell.grace, undefined);
  Object.assign(shell, { x: b.x - 50, y: b.y, vx: 140, vy: 0, life: 5 });
  run(game, 0.5);
  assert.equal(b.alive, false, 'after that it is as dangerous to its owner as any ricochet');
});

test('a field leaves its tank’s own fresh shells alone, and does not reach through a wall', () => {
  const { game, a, b } = arena();
  switchOn(game, 'magnet', b);
  game.fire(b);
  const own = game.bullets[0];
  run(game, 0.3);
  assert.equal(own.held, undefined);
  assert.ok(Math.abs(own.vy) < 6, 'its own shell flies out untouched');
  // A wall between the tank and a passing shell: near enough, but out of the field's sight.
  game.map.walls.push({ x1: 340, y1: 120, x2: 340, y2: 280 });
  const passing = { x: 348, y: 250, vx: 0, vy: -140, owner: a.id, life: 5, age: 1, bounces: 0 };
  game.bullets.push({ ...passing, trail: [], dead: false });
  const beyond = game.bullets[game.bullets.length - 1];
  run(game, 0.5);
  assert.equal(beyond.held, undefined);
  assert.equal(beyond.owner, a.id);
  assert.equal(beyond.vx, 0, 'it passes by on the far side as if no field were there');
});

test('held shells still bounce off walls, go round the tank in a corridor, and outlive it there', () => {
  const { game, a, b } = arena();
  // A corridor one cell wide with the field's tank in the middle of it.
  game.map.walls.push(
    { x1: 150, y1: 168, x2: 450, y2: 168 },
    { x1: 150, y1: 232, x2: 450, y2: 232 },
  );
  switchOn(game, 'magnet', b);
  game.fire(a);
  const shell = game.bullets[0];
  let left = false,
    right = false;
  for (let i = 0; i < 4.4 * 120; i++) {
    run(game, 1 / 120);
    assert.ok(
      shell.y > 173.6 && shell.y < 226.4,
      `the shell stays between the walls (y ${shell.y})`,
    );
    if (shell.held === b.id && shell.x < b.x - 20) left = true;
    if (shell.held === b.id && shell.x > b.x + 20) right = true;
  }
  assert.equal(shell.dead, false, 'ricochets inside the field do not wear the shell out');
  assert.equal(shell.bounces, 0);
  assert.ok(left && right, 'it has been on both sides of the tank');
  assert.equal(b.alive, true);
  // The tank dying lets its shells go at once.
  game.destroyTank(b, a.id);
  run(game, 1 / 120);
  assert.equal(shell.held, undefined);
});

test('an aegis, field or camouflage is carried when taken, and goes on when the tank uses it', () => {
  const { game, a, b } = arena();
  give(game, 'aegis', b.x, b.y);
  assert.deepEqual(b.kit, { type: 'aegis', left: KIT.hold });
  assert.equal(b.aegis, undefined, 'taking it does not switch it on');
  const seen = game.getBotContext(a).enemies.find((tank) => tank.id === b.id);
  assert.equal(seen?.kit?.type, 'aegis', 'everyone can see what a tank carries');
  game.drainEvents();
  run(game, 1);
  assert.ok(Math.abs((b.kit?.left ?? 0) - (KIT.hold - 1)) < 1e-6, 'its time runs down');
  b.use = true;
  run(game, 1 / 120);
  assert.equal(b.kit, undefined);
  assert.equal(b.aegis, DEFENCES.aegis.time);
  assert.deepEqual(
    game.drainEvents().filter((event) => event.type === 'activate'),
    [{ type: 'activate', id: b.id, power: 'aegis', auto: false }],
  );
  // Using with nothing carried does nothing.
  run(game, 1 / 120);
  assert.equal(game.drainEvents().filter((event) => event.type === 'activate').length, 0);
});

test('a carried pickup goes on by itself after KIT.hold seconds, and taking another throws it away', () => {
  const { game, a, b } = arena();
  give(game, 'magnet', b.x, b.y);
  game.drainEvents();
  run(game, KIT.hold - 0.05);
  assert.equal(b.magnet, undefined, 'not yet');
  run(game, 0.1);
  assert.equal(b.kit, undefined);
  assert.equal(b.magnet !== undefined && b.magnet > DEFENCES.magnet.time - 0.1, true);
  const switched = game.drainEvents().find((event) => event.type === 'activate');
  assert.deepEqual(switched, { type: 'activate', id: b.id, power: 'magnet', auto: true });
  // One at a time: a new one takes the old one's place, and its own full time.
  give(game, 'aegis', a.x, a.y);
  run(game, 2);
  give(game, 'camo', a.x, a.y);
  assert.deepEqual(
    a.kit,
    { type: 'camo', left: KIT.hold },
    'the aegis is gone, the camouflage held',
  );
  // Weapons and the one-hit shield are not carried this way and do not push it out.
  give(game, 'laser', a.x, a.y);
  give(game, 'shield', a.x, a.y);
  assert.equal(a.kit?.type, 'camo');
  assert.equal(a.power, 'laser');
  assert.equal(a.shield, true);
  // A tank that dies loses what it carried.
  game.destroyTank(a, b.id);
  assert.equal(a.kit, undefined);
});

test('sending held shells off counts as firing: it gives a camouflaged tank away', () => {
  const { game, a, b } = arena();
  switchOn(game, 'camo', b);
  switchOn(game, 'magnet', b);
  game.fire(a);
  const shell = game.bullets[0];
  run(game, 1.8);
  assert.equal(shell.held, b.id);
  assert.ok(b.camo, 'holding shells is not firing');
  b.magnet = 0.02;
  run(game, 0.05);
  assert.equal(shell.held, undefined);
  assert.equal(b.camo, undefined, 'letting them go is');
});

test('a plan’s use is checked like fire, and pressed on the first tick or every tick', () => {
  assert.equal(validateDecision({ segments: [{ ticks: 3, use: 'once' }] }).segments[0].use, 'once');
  assert.equal(validateDecision({ segments: [{ ticks: 3 }] }).segments[0].use, undefined);
  assert.throws(() => validateDecision({ segments: [{ ticks: 3, use: true }] }), /use/);
  const executor = new DecisionExecutor();
  executor.accept(
    0,
    validateDecision({
      segments: [
        { ticks: 2, use: 'once' },
        { ticks: 2, use: 'held' },
      ],
    }),
    0,
  );
  assert.deepEqual(
    [0, 1, 2, 3].map((tick) => executor.controls(0, tick).use),
    [true, false, true, true],
  );
});

test('a railgun winds up pinned, then fires one thick beam straight through walls', () => {
  const { game, a, b } = arena();
  // A wall between them, and the target a little beside the line: a laser would be stopped by the
  // one and would miss the other.
  game.map.walls.push({ x1: 200, y1: 100, x2: 200, y2: 300 });
  Object.assign(b, { x: 300, y: 218, angle: 0 });
  give(game, 'rail', a.x, a.y);
  assert.equal(a.power, 'rail');
  const ammo = a.ammo;
  assert.equal(game.fire(a), true);
  const charging = a.charging!;
  assert.equal(charging.weapon, 'rail');
  assert.equal(charging.left, WEAPONS.rail.windup);
  assert.equal(charging.radius, WEAPONS.rail.radius);
  assert.equal(charging.path.length, 2, 'one straight line');
  assert.ok(Math.abs(charging.path[1].x - game.map.width) < 1, 'to the edge of the map');
  assert.deepEqual(game.getBotContext(b).enemies[0].charging, charging, 'which everyone can see');
  Object.assign(a, { steer: 1, throttle: 1 });
  run(game, WEAPONS.rail.windup - 0.05);
  assert.deepEqual({ x: a.x, y: a.y, angle: a.angle }, { x: 100, y: 200, angle: 0 }, 'pinned');
  assert.equal(b.alive, true);
  Object.assign(a, { steer: 0, throttle: 0 });
  run(game, 0.06);
  assert.equal(b.alive, false, 'through the wall, and wide enough to catch a tank beside the line');
  assert.equal(a.power, null);
  assert.equal(a.ammo, ammo);
  assert.equal(game.beams[0].width, WEAPONS.rail.radius * 2);
  assert.equal(game.bullets.length, 0);
});

test('a railgun hits every tank in its beam, and can fire with its muzzle against a wall', () => {
  const game = createTestGame(
    { players: [bot('hard'), bot('hard'), bot('hard')], powerups: true },
    'railgun',
  );
  game.state = 'playing';
  game.runtime.sync();
  game.map.walls = game.map.walls.filter((wall) => wall.border);
  const [a, near, far] = game.tanks;
  Object.assign(a, { x: 100, y: 200, angle: 0, cooldown: 0 });
  Object.assign(near, { x: 300, y: 200, angle: 0 });
  Object.assign(far, { x: 500, y: 200, angle: 0 });
  // The wall stands between the tank's middle and its muzzle: no other weapon could fire here.
  game.map.walls.push({ x1: 121, y1: 150, x2: 121, y2: 250 });
  near.aegis = DEFENCES.aegis.time;
  give(game, 'rail', a.x, a.y);
  assert.equal(game.fire(a), true);
  run(game, WEAPONS.rail.windup + 0.01);
  assert.equal(near.alive, true, 'an aegis holds');
  assert.equal(far.alive, false, 'but does not shelter the tank behind it');
  assert.equal(game.kills[a.id], 1);
  assert.equal(a.alive, true, 'the shooter is never in its own beam');
  assert.ok(
    Math.abs(game.beams[0].points[1].x - game.map.width) < 1,
    'the beam runs on to the edge',
  );
});

test('special weapons appear in observations for controllers', () => {
  const { game, a, b } = arena();
  give(game, 'mine', a.x, a.y);
  game.fire(a);
  const context = game.getBotContext(b);
  assert.equal(context.mines.length, 1);
  assert.equal(context.mines[0].owner, a.id);
});
