// 玩家3's tank as the stream page drives it: pointer events in, one tick of plan out. humans.ts listens on the
// window, so the window's listeners are caught here before it is loaded.
import './helpers/page.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectionEvents, PlanEnvelope, WorldFrame } from '../src/players/connection.ts';

type Listener = (event: unknown) => void;
const listeners = new Map<string, Listener[]>();
(globalThis as Record<string, unknown>).addEventListener = (type: string, listener: Listener) =>
  listeners.set(type, [...(listeners.get(type) ?? []), listener]);
const fire = (type: string, event: object) =>
  listeners.get(type)?.forEach((each) => each({ type, ...event }));
const mouse = (type: string, buttons: number, movementX = 0, movementY = 0) =>
  fire(type, { pointerType: 'mouse', buttons, movementX, movementY });

const { PersonConnection, forgetMovement } = await import('../src/stream/humans.ts');

/** 玩家3 on a field drawn at one screen pixel to the map pixel, its tank at (100, 100) facing right. */
function connect() {
  const plans: PlanEnvelope[] = [];
  const events: ConnectionEvents = {
    ready() {},
    decision: (envelope) => plans.push(envelope),
    failed() {},
  };
  const connection = new PersonConnection(events, 3, 0, () => 1);
  let tick = 0;
  const step = () => {
    connection.observe({
      generation: 1,
      round: 1,
      epoch: 1,
      tick: ++tick,
      tanks: [{ id: 0, x: 100, y: 100, angle: 0, alive: true }],
      bullets: [],
      powerups: [],
      mines: [],
      match: {},
    } as unknown as WorldFrame);
    return (plans.at(-1)?.decision as { segments: Record<string, unknown>[] }).segments[0];
  };
  return { connection, step };
}

test('玩家3 steers with an aim that the mouse moves around the tank', () => {
  // Moves before the round are no steering.
  mouse('pointermove', 0, 500, 0);
  const { connection, step } = connect();
  assert.deepEqual(step(), { ticks: 1, steer: 0, throttle: 0 });

  // Pushed ahead: drives straight on, and the aim goes no further out than its reach.
  mouse('pointermove', 0, 200, 0);
  assert.deepEqual(step(), { ticks: 1, steer: 0, throttle: 1 });
  assert.deepEqual(connection.aim, { x: 70, y: 0 });

  // A small move down the screen out there is a turn to the right, the way the right key turns.
  mouse('pointermove', 0, 0, 20);
  const turn = step();
  assert.equal(turn.steer, 1);
  assert.ok((turn.throttle as number) > 0.8);
  assert.ok(Math.abs(Math.hypot(connection.aim.x, connection.aim.y) - 70) < 1e-9);

  // Pulled back onto the tank: stands still.
  mouse('pointermove', 0, -43, -18);
  assert.deepEqual(step(), { ticks: 1, steer: 0, throttle: 0 });

  // Moves made while the mouse was out of the game are dropped.
  mouse('pointermove', 0, 0, -300);
  forgetMovement();
  assert.deepEqual(step(), { ticks: 1, steer: 0, throttle: 0 });
});

test('玩家3: left button fires, right button uses', async () => {
  const { step } = connect();

  // Held: fires every tick it is held.
  mouse('pointerdown', 1);
  assert.equal(step().fire, 'held');
  assert.equal(step().fire, 'held');
  mouse('pointerup', 0);
  assert.equal(step().fire, undefined);

  // A click quicker than a tick still fires once, and only once.
  mouse('pointerdown', 1);
  mouse('pointerup', 0);
  assert.equal(step().fire, 'held');
  assert.equal(step().fire, undefined);

  // The right button pressed while the left is held comes as a move.
  mouse('pointerdown', 1);
  mouse('pointermove', 3);
  const both = step();
  assert.equal(both.fire, 'held');
  assert.equal(both.use, 'held');
  mouse('pointerup', 0);

  // A click long before the next tick (the one that started the round, say) is not a shot.
  mouse('pointerdown', 1);
  mouse('pointerup', 0);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(step().fire, undefined);

  // Losing the window lets everything go.
  mouse('pointerdown', 2);
  fire('blur', {});
  assert.equal(step().use, undefined);
});
