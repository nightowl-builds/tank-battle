// People at the keyboard: two seats on the picking screen, 玩家1 and 玩家2, that take any
// seat beside the programs, for the streamer and a guest at the same computer.
//
// The engine knows one human at most, so it is not told: a person's tank is entered as a bot ('medium', any
// registered one would do) and the stream's connection factory answers that tank's requests from the keyboard
// instead of starting a worker (PersonConnection). Every plan is one tick of whatever keys are held, so a key
// acts on the next tick, as a human's would. Nothing in the engine or the other pages changes.
//
// A person is recorded as `human-<n>:<name>`, so a guest renamed later is a different row on the night's
// boards, not merged into whoever had that seat before. A seat on the picking screen holds just `human-<n>`.
//
// Each player can change their keys on the picking screen.
// Remembered on this computer. Only letters, digits, arrows, the number pad and the plain punctuation keys
// can be taken (see refusal), and the two keyboard players never share a key.
//
// 玩家3 is on the mouse: the left
// button fires and the right one uses. 玩家1 and 玩家2 may give an action a mouse button as well (one person
// alone: WASD to drive, the buttons to fire and use); then 玩家3 cannot play with them (mouseClash).
// 玩家3 steers with an aim that goes along with the tank, like a stick: moving the mouse moves the aim around
// the tank, no further out than MOUSE_REACH, and the tank turns to it and drives. A small move sideways is a
// turn; pulling the mouse back onto the tank stops it. (Steering to the pointer's place on the page is worse: the
// pointer must be above the tank to go up, and it slips off the page mid-turn. main.ts locks the mouse in.)
// The gun is fixed to the tank, so where it drives is where it aims.
import { stampOf } from '../players/connection.ts';
import { HUMAN_PROFILE } from '../players/player.ts';
import type { ConnectionEvents, PlayerConnection, WorldFrame } from '../players/connection.ts';
import type { PlayerInput } from '../types.ts';

export const ACTIONS = [
  ['forward', '前进'],
  ['backward', '后退'],
  ['left', '左转'],
  ['right', '右转'],
  ['fire', '开火'],
  ['use', '用道具'],
] as const;
export type Action = (typeof ACTIONS)[number][0];
type Controls = Record<Action, string[]>;

/** The three seats for people: two on the keyboard, one on the mouse. */
export const HUMANS = [
  { number: 1, name: '玩家1', color: '#ff5ca8', mouse: false },
  { number: 2, name: '玩家2', color: '#7ed321', mouse: false },
  { number: 3, name: '玩家3', color: '#9b5cff', mouse: true },
] as const;
/** 玩家3, who drives with the mouse and has no keys. */
export const MOUSE_PLAYER = 3;

/** The keyboard players' own keys until changed: left and right of one keyboard. */
const KEY_DEFAULTS: readonly Readonly<Record<Action, readonly string[]>>[] = [
  {
    forward: ['KeyW'],
    backward: ['KeyS'],
    left: ['KeyA'],
    right: ['KeyD'],
    fire: ['Space'],
    use: ['KeyE'],
  },
  {
    forward: ['ArrowUp'],
    backward: ['ArrowDown'],
    left: ['ArrowLeft'],
    right: ['ArrowRight'],
    fire: ['Enter', 'NumpadEnter'],
    use: ['Slash'],
  },
];

export const SEAT_KEYS = HUMANS.map((human) => `human-${human.number}`);
export const NAME_LIMIT = 8;

const HUMAN_KEY = /^human-([123])(?::(.*))?$/su;
export const isHuman = (key: string) => HUMAN_KEY.test(key);
export function humanOf(key: string) {
  const match = HUMAN_KEY.exec(key);
  if (!match) return null;
  const human = HUMANS[Number(match[1]) - 1];
  return { ...human, name: match[2] ?? humanName(human.number) };
}

const NAMES = 'tank-stream-humans';
let names: string[] = [];
try {
  const saved = JSON.parse(localStorage.getItem(NAMES) ?? '[]') as unknown;
  if (Array.isArray(saved)) names = saved.map((name) => (typeof name === 'string' ? name : ''));
} catch {
  /* The default names. */
}

export function humanName(number: number): string {
  return names[number - 1]?.trim() || HUMANS[number - 1].name;
}

/** A guest's own name in place of 玩家2, say. Remembered on this computer; empty goes back to the default. */
export function setHumanName(number: number, name: string) {
  names[number - 1] = [...name.trim()].slice(0, NAME_LIMIT).join('');
  try {
    localStorage.setItem(NAMES, JSON.stringify(names));
  } catch {
    /* Only for this page then. */
  }
}

/** What a seat's `human-<n>` is recorded as for the group being started: the name it has now. */
export const recordKey = (seatKey: string) => {
  const human = humanOf(seatKey);
  return human ? `human-${human.number}:${human.name}` : seatKey;
};

// ---------------------------------------------------------------- keys

const KEYS = 'tank-stream-keys';
const defaults = (number: number): Controls =>
  Object.fromEntries(
    ACTIONS.map(([action]) => [action, [...KEY_DEFAULTS[number - 1][action]]]),
  ) as Controls;

/**
 * Keys a player may take. No Shift, Ctrl, Alt or Win: Ctrl+W closes the window and five Shifts bring up
 * Windows' sticky-keys box over the stream. No F keys (F5 reloads, F11 is full screen), no Esc or Tab, no
 * media keys, and not P, the streamer's pause, which is the one key that works while people play.
 * The mouse's left and right buttons can be taken too, as Mouse0 and Mouse2 (MouseEvent.button).
 */
const TAKEABLE =
  /^(Key[A-Z]|Digit\d|Numpad(\d|Enter|Add|Subtract|Multiply|Divide|Decimal)|Arrow(Up|Down|Left|Right)|Space|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote|IntlBackslash|IntlRo|IntlYen|Mouse[02])$/;

/** Why a key cannot be a player's, or null when it can. */
export function refusal(code: string): string | null {
  if (code === 'KeyP') return 'P 是暂停键，不能用';
  if (TAKEABLE.test(code)) return null;
  if (code.startsWith('Mouse')) return '鼠标只能用左键、右键';
  if (/^(Shift|Control|Alt|Meta|OS)/.test(code))
    return 'Shift、Ctrl、Alt、Win 会碰到系统快捷键，不能用';
  if (/^F\d{1,2}$/.test(code)) return 'F1～F12 不能用（F5 会刷新页面，F11 是全屏）';
  return '这个键不能用，换一个字母、数字、方向键或小键盘的键';
}

function valid(controls: unknown): controls is Controls {
  if (typeof controls !== 'object' || controls === null) return false;
  const codes = ACTIONS.map(([action]) => (controls as Record<string, unknown>)[action]);
  if (
    !codes.every(
      (list) =>
        Array.isArray(list) &&
        list.length > 0 &&
        list.every((code) => typeof code === 'string' && refusal(code) === null),
    )
  )
    return false;
  const flat = (codes as string[][]).flat();
  return new Set(flat).size === flat.length;
}

let controls: Controls[] = [defaults(1), defaults(2)];
try {
  const saved = JSON.parse(localStorage.getItem(KEYS) ?? 'null') as unknown;
  if (Array.isArray(saved)) {
    const read = [0, 1].map((index) =>
      valid(saved[index]) ? (saved[index] as Controls) : defaults(index + 1),
    );
    const first = new Set(Object.values(read[0]).flat());
    // Two sets that came to share a key cannot both stand: the second goes back to its own.
    if (
      Object.values(read[1])
        .flat()
        .some((code) => first.has(code))
    )
      read[1] = defaults(2);
    controls = read;
  }
} catch {
  /* The default keys. */
}

function saveKeys() {
  try {
    localStorage.setItem(KEYS, JSON.stringify(controls));
  } catch {
    /* Only for this page then. */
  }
}

export const controlsOf = (number: number): Readonly<Controls> => controls[number - 1];

/** Every key a player drives with now: while people play, these belong to them and not to the streamer. */
export const isPlayerKey = (code: string) =>
  controls.some((set) => Object.values(set).some((codes) => codes.includes(code)));

/**
 * Gives a player's action a key. A key the same player had for another action swaps with this one; a key
 * of the other player's is refused. Returns why it was refused, or null.
 */
export function bind(number: number, action: Action, code: string): string | null {
  const why = refusal(code);
  if (why) return why;
  const other = controls[2 - number];
  const taken = ACTIONS.find(([key]) => other[key].includes(code));
  if (taken) return `${humanName(3 - number)}的“${taken[1]}”在用 ${keyName(code)}，换一个`;
  const mine = controls[number - 1];
  const clash = ACTIONS.find(([key]) => key !== action && mine[key].includes(code));
  if (clash) mine[clash[0]] = mine[action];
  mine[action] = [code];
  saveKeys();
  return null;
}

export function resetKeys(number: number) {
  const own = defaults(number);
  const other = new Set(Object.values(controls[2 - number]).flat());
  // The other player may have taken one of these keys meanwhile: then theirs go back to their own as well.
  if (
    Object.values(own)
      .flat()
      .some((code) => other.has(code))
  )
    controls[2 - number] = defaults(3 - number);
  controls[number - 1] = own;
  saveKeys();
}

const KEY_NAMES: Readonly<Record<string, string>> = {
  Space: '空格',
  Enter: '回车',
  NumpadEnter: '小键盘回车',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: '退格',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  IntlBackslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  NumpadAdd: '小键盘 +',
  NumpadSubtract: '小键盘 -',
  NumpadMultiply: '小键盘 *',
  NumpadDivide: '小键盘 /',
  NumpadDecimal: '小键盘 .',
  Mouse0: '鼠标左键',
  Mouse2: '鼠标右键',
};

/** A key as printed on it, in words a streamer reads at a glance. */
export function keyName(code: string): string {
  if (KEY_NAMES[code]) return KEY_NAMES[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `小键盘 ${code.slice(6)}`;
  return code;
}

/** Whether a person drives or shoots with the mouse: 玩家3, or a keyboard player given a mouse button. */
export function usesMouse(number: number): boolean {
  if (number === MOUSE_PLAYER) return true;
  return Object.values(controlsOf(number)).some((codes) =>
    codes.some((code) => code.startsWith('Mouse')),
  );
}

/** The tag on a player's card: their four driving keys when each is one character (WASD), else words. */
export function keysLabel(number: number): string {
  if (number === MOUSE_PLAYER) return '鼠标';
  const set = controlsOf(number);
  const driving = [set.forward, set.left, set.backward, set.right].map((codes) => codes[0]);
  const shown = driving.map(keyName);
  const keys = driving.every((code) => code.startsWith('Arrow'))
    ? '方向键'
    : shown.every((name) => [...name].length === 1)
      ? shown.join('')
      : '自定按键';
  return usesMouse(number) && keys !== '自定按键' ? `${keys}+鼠标` : keys;
}

/**
 * Why the people in these seats cannot play together, or null: 玩家3's buttons are the mouse's, so a
 * keyboard player who was given a mouse button cannot sit beside 玩家3.
 */
export function mouseClash(seats: readonly (string | null)[]): string | null {
  const seated = new Set<number | undefined>(
    seats.map((key) => (key ? humanOf(key)?.number : undefined)),
  );
  if (!seated.has(MOUSE_PLAYER)) return null;
  const clash = [1, 2].find((number) => seated.has(number) && usesMouse(number));
  return clash
    ? `${humanName(MOUSE_PLAYER)}用鼠标，${humanName(clash)}的按键里也有鼠标键，两个不能一起上（在${humanName(clash)}的“按键”里换掉）`
    : null;
}

// ---------------------------------------------------------------- driving

/** Keys held now. Keys pressed while text is being typed are the text's, and do not drive anything. */
const held = new Set<string>();
const typing = (target: EventTarget | null) =>
  target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
addEventListener(
  'keydown',
  (event) => {
    if (!typing(event.target)) held.add(event.code);
  },
  true,
);
addEventListener('keyup', (event) => held.delete(event.code), true);

/**
 * The mouse: which buttons are down (MouseEvent.buttons: 1 left, 2 right) and how far it has moved since 玩家3
 * last read it, in screen pixels (movementX/Y, which keep coming with the mouse locked in the page). Every
 * pointer event carries all the buttons down, and a second button pressed while one is held comes as a move,
 * not a press, so each event just overwrites them.
 */
let buttons = 0;
let movedX = 0;
let movedY = 0;
/**
 * Buttons pressed since they were last read, so a click quicker than a tick of the game still fires once.
 * Only for a moment: the click that started the round, or one in a pause, is not a shot later on.
 */
let tapped = 0;
let tappedAt = 0;
const TAP_MS = 60;
const readMouse = (event: PointerEvent) => {
  if (event.pointerType !== 'mouse') return;
  const fresh = event.buttons & ~buttons;
  if (fresh) {
    tapped |= fresh;
    tappedAt = performance.now();
  }
  buttons = event.buttons;
  if (event.type === 'pointermove') {
    movedX += event.movementX || 0;
    movedY += event.movementY || 0;
  }
};
for (const type of ['pointerdown', 'pointermove', 'pointerup'] as const)
  addEventListener(type, readMouse, true);
addEventListener('pointercancel', () => (buttons = 0), true);

/** Mouse movement so far is not 玩家3's steering: the mouse was out of the game meanwhile (a pause). */
export function forgetMovement() {
  movedX = 0;
  movedY = 0;
}

function takeMovement() {
  const moved = { x: movedX, y: movedY };
  forgetMovement();
  return moved;
}

// A key let go while the window had no focus never reports it: everything is let go instead.
const releaseAll = () => {
  held.clear();
  buttons = 0;
  tapped = 0;
  forgetMovement();
};
addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', releaseAll);

export const releaseKeys = releaseAll;

function pressed(code: string): boolean {
  const bit = code === 'Mouse0' ? 1 : code === 'Mouse2' ? 2 : 0;
  if (!bit) return held.has(code);
  const quick = (tapped & bit) !== 0 && performance.now() - tappedAt < TAP_MS;
  tapped &= ~bit;
  return quick || (buttons & bit) !== 0;
}

export function inputOf(number: number): PlayerInput {
  const set = controlsOf(number);
  const down = (codes: readonly string[]) => codes.some(pressed);
  return {
    forward: down(set.forward),
    backward: down(set.backward),
    left: down(set.left),
    right: down(set.right),
    fire: down(set.fire),
    use: down(set.use),
  };
}

/** With the aim this close to it, in map pixels, 玩家3's tank stands still (it is about 40 long). */
export const MOUSE_STOP = 16;
/** Closer than this past MOUSE_STOP, it drives slower: a little push is a slow crawl. */
const MOUSE_SLOW = 24;
/** How far out from the tank the aim can go, in map pixels: under two tanks. Moving the mouse on outward
 *  does nothing more, so a move sideways out there is a turn. */
export const MOUSE_REACH = 70;
/** Map pixels the aim moves for a pixel the mouse moves on the field as drawn: a bit more, so a small move
 *  of the hand is already a turn (a quarter turn is about a tenth of the field's width). */
const MOUSE_GAIN = 1.5;
/** How far, in radians, it turns in a tick at full steer is about 3.9 / 120; aiming at twice that keeps the
 *  tick its plan arrives late by from carrying it past the pointer and back. */
const MOUSE_AIM = 0.065;

/**
 * One tick of driving to a point: turn to face it, drive while roughly facing it (none while it is more
 * than a quarter turn off, so an aim behind turns the tank round first), stand still on it.
 */
export function steerToward(
  tank: { readonly x: number; readonly y: number; readonly angle: number },
  target: { readonly x: number; readonly y: number },
): { steer: number; throttle: number } {
  const dx = target.x - tank.x,
    dy = target.y - tank.y;
  const distance = Math.hypot(dx, dy);
  if (distance < MOUSE_STOP) return { steer: 0, throttle: 0 };
  let off = Math.atan2(dy, dx) - tank.angle;
  off -= Math.round(off / (Math.PI * 2)) * Math.PI * 2;
  return {
    steer: Math.max(-1, Math.min(1, off / MOUSE_AIM)),
    throttle: Math.max(0, Math.cos(off)) * Math.min(1, (distance - MOUSE_STOP) / MOUSE_SLOW),
  };
}

/**
 * 玩家3's aim after a move of the mouse (in screen pixels, on a field drawn `pixelScale` screen pixels to the
 * map pixel): where it is from the tank, in map pixels, kept within MOUSE_REACH.
 */
export function moveAim(
  aim: { readonly x: number; readonly y: number },
  moved: { readonly x: number; readonly y: number },
  pixelScale: number,
): { x: number; y: number } {
  if (!(pixelScale > 0)) return { x: aim.x, y: aim.y };
  const x = aim.x + (moved.x * MOUSE_GAIN) / pixelScale,
    y = aim.y + (moved.y * MOUSE_GAIN) / pixelScale;
  const out = Math.hypot(x, y);
  return out > MOUSE_REACH ? { x: (x / out) * MOUSE_REACH, y: (y / out) * MOUSE_REACH } : { x, y };
}

/**
 * A person's tank, answering every request at once with one tick of the keys held, or for 玩家3 of the
 * mouse's aim (`aim`, from the tank in map pixels; it starts on the tank, so the tank waits for the mouse).
 * `pixelScale` is the field's screen pixels to the map pixel as drawn.
 */
export class PersonConnection implements PlayerConnection {
  private sequence = 0;
  private closed = false;
  aim = { x: 0, y: 0 };

  constructor(
    private readonly events: ConnectionEvents,
    private readonly number: number,
    private readonly playerId: number,
    private readonly pixelScale: () => number,
  ) {
    // Contest rounds give every tank the contest profile whatever is reported here.
    events.ready(HUMAN_PROFILE);
    // Moves before the round began (the click that started it, the break between rounds) steer nothing.
    forgetMovement();
  }
  private drive(frame: WorldFrame) {
    if (this.number === MOUSE_PLAYER) {
      this.aim = moveAim(this.aim, takeMovement(), this.pixelScale());
      const tank = frame.tanks.find((each) => each.id === this.playerId);
      return {
        ...(tank
          ? steerToward(tank, { x: tank.x + this.aim.x, y: tank.y + this.aim.y })
          : { steer: 0, throttle: 0 }),
        fire: pressed('Mouse0'),
        use: pressed('Mouse2'),
      };
    }
    const input = inputOf(this.number);
    return {
      steer: Number(input.right) - Number(input.left),
      throttle: Number(input.forward) - Number(input.backward),
      fire: input.fire,
      use: input.use,
    };
  }
  observe(frame: WorldFrame) {
    if (this.closed) return;
    const { steer, throttle, fire, use } = this.drive(frame);
    this.events.decision({
      ...stampOf(frame),
      sequence: ++this.sequence,
      decision: {
        segments: [
          {
            ticks: 1,
            steer,
            throttle,
            ...(fire ? { fire: 'held' as const } : {}),
            ...(use ? { use: 'held' as const } : {}),
          },
        ],
      },
    });
  }
  invalidate() {}
  advance() {}
  dispose() {
    this.closed = true;
  }
}
