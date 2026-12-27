import './helpers/page.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bind,
  keyName,
  keysLabel,
  moveAim,
  mouseClash,
  refusal,
  resetKeys,
  steerToward,
  usesMouse,
} from '../src/stream/humans.ts';

test('the mouse moves the aim farther on a field drawn smaller, and never past its reach', () => {
  // 1.5 map pixels for a screen pixel at one to one; twice as many on a field drawn at half size.
  assert.deepEqual(moveAim({ x: 0, y: 0 }, { x: 10, y: -4 }, 1), { x: 15, y: -6 });
  assert.deepEqual(moveAim({ x: 0, y: 0 }, { x: 10, y: 0 }, 0.5), { x: 30, y: 0 });
  // Out past the reach it stays at the reach, in the direction it was pushed.
  const far = moveAim({ x: 60, y: 0 }, { x: 0, y: 60 }, 1);
  assert.ok(Math.abs(Math.hypot(far.x, far.y) - 70) < 1e-9);
  assert.ok(far.y > far.x);
  // Before the field is drawn nothing moves.
  assert.deepEqual(moveAim({ x: 5, y: 5 }, { x: 10, y: 10 }, 0), { x: 5, y: 5 });
});

test('the mouse player drives to the pointer and stands still on it', () => {
  const tank = { x: 100, y: 100, angle: 0 };
  // Straight ahead and far: full speed, no turning.
  assert.deepEqual(steerToward(tank, { x: 300, y: 100 }), { steer: 0, throttle: 1 });
  // On the tank: still.
  assert.deepEqual(steerToward(tank, { x: 105, y: 104 }), { steer: 0, throttle: 0 });
  // Behind: turns round on the spot first.
  const behind = steerToward(tank, { x: -100, y: 101 });
  assert.equal(behind.throttle, 0);
  assert.equal(Math.abs(behind.steer), 1);
  // Below on the screen (y grows downward) is a turn to the right, the way the right key turns.
  assert.equal(steerToward(tank, { x: 100, y: 300 }).steer, 1);
  assert.equal(steerToward(tank, { x: 100, y: -100 }).steer, -1);
  // Slightly off: drives on while turning a little.
  const slight = steerToward(tank, { x: 300, y: 103 });
  assert.ok(slight.steer > 0 && slight.steer < 1);
  assert.ok(slight.throttle > 0.99);
  // Angles a whole turn round mean the same.
  assert.deepEqual(
    steerToward({ ...tank, angle: Math.PI * 4 }, { x: 300, y: 100 }),
    steerToward(tank, { x: 300, y: 100 }),
  );
  // Close by, it slows down so as not to drive past.
  const near = steerToward(tank, { x: 120, y: 100 });
  assert.ok(near.throttle > 0 && near.throttle < 0.5);
});

test('mouse buttons as keys, and 玩家3 beside a keyboard player who has one', () => {
  assert.equal(refusal('Mouse0'), null);
  assert.equal(refusal('Mouse2'), null);
  assert.match(refusal('Mouse1') ?? '', /左键、右键/);
  assert.equal(keyName('Mouse0'), '鼠标左键');
  assert.equal(keyName('Mouse2'), '鼠标右键');

  resetKeys(1);
  resetKeys(2);
  assert.equal(usesMouse(3), true);
  assert.equal(usesMouse(1), false);
  assert.equal(keysLabel(3), '鼠标');
  assert.equal(mouseClash(['human-1', 'human-3']), null);

  assert.equal(bind(1, 'fire', 'Mouse0'), null);
  assert.equal(usesMouse(1), true);
  assert.equal(keysLabel(1), 'WASD+鼠标');
  // The other keyboard player cannot take the same button.
  assert.match(bind(2, 'use', 'Mouse0') ?? '', /鼠标左键/);
  assert.match(mouseClash(['human-1', null, 'human-3']) ?? '', /不能一起上/);
  assert.equal(mouseClash(['human-1', 'gpt']), null);
  assert.equal(mouseClash(['human-2', 'human-3']), null);
  resetKeys(1);
});
