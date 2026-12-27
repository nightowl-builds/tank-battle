// Who can be put on the field, the formats, and the line-up a set of seats makes.
import { customOf, customRecordKey } from './custom-keys.ts';
import { humanOf, recordKey } from './humans.ts';

export interface Fighter {
  /** The registered program, for example "opus56" (src/bots/index.ts). */
  key: string;
  short: string;
  model: string;
  color: string;
  effort: string;
}

/**
 * 选人页上的坦克：登记名（src/bots/index.ts）、短名、全名、车身颜色、思考档位、哪一家。
 * 加一个选手：先在 src/bots/index.ts 登记，再在这里加一行。颜色挑和别人分得开的。
 */
const ENTRANTS = [
  ['fable52', 'Fable', 'Claude Fable 5.2', '#f2b705', 'Max', 'Claude'],
  ['opus56', 'Opus 5.6', 'Claude Opus 5.6', '#f7afa1', 'Max', 'Claude'],
  ['sonnet56', 'Sonnet 5.6', 'Claude Sonnet 5.6', '#f6f43a', 'Max', 'Claude'],
  ['opus', 'Opus 5.5', 'Claude Opus 5.5', '#f2842e', 'Max', 'Claude'],
  ['astra63', 'Astra 6.3', 'GPT-6.3 Astra', '#f2dcff', 'Max', 'GPT'],
  ['astra62', 'Astra 6.2', 'GPT-6.2 Astra', '#c2b3f5', 'Max', 'GPT'],
  ['sol62', 'Sol 6.2', 'GPT-6.2 Sol', '#a3d977', 'Max', 'GPT'],
  ['astra', 'Astra 6', 'GPT-6 Astra', '#ffffff', 'Max', 'GPT'],
  ['sol', 'Sol 6.1', 'GPT-6.1 Sol', '#10a37f', 'Max', 'GPT'],
  ['neon', 'Neon', 'Gemini 4 Neon', '#19c3e6', 'XHigh', 'Gemini'],
  ['argon', 'Argon', 'Gemini 4 Argon', '#9b59e6', 'High', 'Gemini'],
  ['hydrogen', 'Hydrogen', 'Gemini 4 Hydrogen', '#e056c1', 'XHigh', 'Gemini'],
  ['carbon', 'Carbon', 'Gemini 4 Carbon', '#90105c', 'High', 'Gemini'],
  ['deepseek1214', 'DeepSeek 1214', 'DeepSeek V4.1 Flash 1214', '#1930ff', 'Max', '国产'],
  ['deepseek', 'DeepSeek', 'DeepSeek V4.1 Flash', '#2f80ed', 'Max', '国产'],
  ['glm', 'GLM', 'GLM-5.3', '#9aa7b8', 'Max', '国产'],
  ['qwen', 'Qwen', 'Qwen4 Max Preview', '#5b4fd6', 'XHigh', '国产'],
  ['kimi', 'Kimi', 'Kimi K3.1 Pro', '#2f3640', 'Max', '国产'],
  ['doubao', '豆包', 'Doubao Seed 2.1 Pro', '#e5484d', 'High', '国产'],
  ['my-tank', '我的坦克', '我的坦克', '#c98a4b', '', '源码里的'],
] as const;

/**
 * 同一家有新、旧两份程序时，写在这里：新的登记名 → 旧的登记名。两份都要在上面有一行，新的那行最后一格写别的
 * 名字（比如 '新版'），就不会多出一张卡片；旧的那张卡片右边会多一个小箭头，用来选新版还是旧版。
 */
const REWRITES: Readonly<Record<string, string>> = {};

/** The programs behind a card of the picking screen, the newest first: one, or the rewrite and the old one. */
export function versionsOf(key: string): readonly string[] {
  return [...Object.keys(REWRITES).filter((made) => REWRITES[made] === key), key];
}

export const FIGHTERS: readonly Fighter[] = ENTRANTS.map(([key, short, model, color, effort]) => ({
  key,
  short,
  model,
  color,
  effort,
}));

/** 选人页一家一栏；第五栏“源码里的”放在 GPT 那一栏下面（main.ts drawPick）。 */
export const CAMPS: readonly { name: string; members: readonly string[] }[] = [
  'Claude',
  'GPT',
  'Gemini',
  '国产',
  '源码里的',
].map((name) => ({
  name,
  members: ENTRANTS.filter((entrant) => entrant[5] === name).map((entrant) => entrant[0]),
}));

/** A program of the list, or a person at the keyboard (humans.ts), by the key a seat or a record holds. */
export function fighter(key: string): Fighter {
  const human = humanOf(key);
  if (human) return { key, short: human.name, model: human.name, color: human.color, effort: '' };
  // A program chosen from this computer (custom-bots.ts).
  const custom = customOf(key);
  if (custom)
    return { key, short: custom.name, model: custom.name, color: custom.color, effort: '' };
  const found = FIGHTERS.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`名单里没有 ${key}`);
  return found;
}

export interface Mode {
  key: string;
  name: string;
  /** Seats on each side. */
  sides: readonly number[];
  /** Everyone for themselves: seats may be left empty, and each tank is its own side. */
  melee?: boolean;
}

/** Most tanks a round can have: the game's own limit (engine.ts validateGameConfig). */
export const MAX_TANKS = 6;

const COUNT_NAMES = ['', '一', '二', '三', '四', '五', '六'];

/** A format by its seats on each side: [2, 3] is "2v3", 二打三. The keys are what records were saved under. */
const format = (sides: readonly number[]): Mode => ({
  key: sides.join('v'),
  name: sides.map((count) => COUNT_NAMES[count]).join('打'),
  sides,
});

/** Three teams, the smallest first, at least one of more than one tank (one each is the melee). */
function threeTeams(): Mode[] {
  const made: Mode[] = [];
  for (let a = 1; a <= MAX_TANKS; a++)
    for (let b = a; a + b <= MAX_TANKS; b++)
      for (let c = Math.max(b, 2); a + b + c <= MAX_TANKS; c++) made.push(format([a, b, c]));
  return made;
}

export interface ModeGroup {
  key: string;
  /** On its button while none of its formats is chosen. */
  name: string;
  modes: readonly Mode[];
}

/**
 * The formats as the picking screen offers them: one button a group, which opens a list of its formats
 *. A group of one format
 * is a plain button. Everything up to MAX_TANKS: 三打 is only 三打三, since 三打四 would be seven tanks.
 * 二打一 is not offered: it is 一打二 with the sides swapped, and would only split its board in two.
 */
export const MODE_GROUPS: readonly ModeGroup[] = [
  { key: 'one', name: '一打？', modes: [1, 2, 3, 4, 5].map((count) => format([1, count])) },
  { key: 'two', name: '二打？', modes: [2, 3, 4].map((count) => format([2, count])) },
  { key: 'three', name: '三打三', modes: [format([3, 3])] },
  { key: 'teams', name: '？打？打？', modes: threeTeams() },
  {
    key: 'melee',
    name: '混战',
    modes: [{ key: 'melee', name: '混战', sides: [1, 1, 1, 1, 1, 1], melee: true }],
  },
];

export const MODES: readonly Mode[] = MODE_GROUPS.flatMap((group) => group.modes);

export function modeOf(key: string): Mode {
  return MODES.find((mode) => mode.key === key) ?? MODES[0];
}

/** Team flags. The tanks keep their own colours, so a flag is what shows who is with whom. */
export const TEAMS: readonly { name: string; color: string }[] = [
  { name: '红队', color: '#e5383b' },
  { name: '蓝队', color: '#2f6bf0' },
  { name: '绿队', color: '#1fa463' },
];

/** Flags are needed only where a side has more than one tank. */
export const flagged = (mode: Mode) => !mode.melee && mode.sides.some((count) => count > 1);

/** The side of each seat, in seat order. */
export function seatSides(mode: Mode): number[] {
  return mode.sides.flatMap((count, side) => Array<number>(count).fill(side));
}

/** One tank of a line-up: whose program, its side, and the names it carries. */
export interface Entry {
  key: string;
  side: number;
  color: string;
  /** On the tank: the model, numbered when one program drives several tanks. */
  label: string;
  /** In the side panel and the kill feed. */
  short: string;
}

const NUMBERS = ['一号', '二号', '三号', '四号', '五号', '六号'];

/** "#rrggbb" at a bit over half its brightness. */
const darker = (color: string) =>
  `#${[1, 3, 5]
    .map((at) => Math.round(Number.parseInt(color.slice(at, at + 2), 16) * 0.58))
    .map((part) => part.toString(16).padStart(2, '0'))
    .join('')}`;

/**
 * The tanks a set of seats puts on the field, or what is still missing. A melee plays with the seats that
 * are filled (at least two); every other format needs every seat. In a melee each tank is its own side.
 */
export function lineupOf(mode: Mode, seats: readonly (string | null)[]): Entry[] | string {
  const sides = seatSides(mode);
  // A person's seat, and a program chosen from this computer, is recorded under the name it has now (see
  // humans.ts, custom-keys.ts).
  const filled = seats.flatMap((key, seat) =>
    key ? [{ key: customRecordKey(recordKey(key)), side: sides[seat] }] : [],
  );
  if (mode.melee ? filled.length < 2 : filled.length < sides.length)
    return mode.melee ? '混战至少要两家' : '还有空位没放人';
  const entries = filled.map(({ key, side }, tank) => ({ key, side: mode.melee ? tank : side }));
  return entries.map(({ key, side }, tank) => {
    const who = fighter(key);
    const same = entries.filter((entry) => entry.key === key).length;
    const order = entries.slice(0, tank + 1).filter((entry) => entry.key === key).length;
    const number = same > 1 ? ` ${NUMBERS[order - 1]}` : '';
    // A model's new and old program on the field together: the old one is darker, or they would look the same.
    const outdated = entries.some((entry) => REWRITES[entry.key] === key);
    const color = outdated ? darker(who.color) : who.color;
    return { key, side, color, label: who.model + number, short: who.short + number };
  });
}

/** What a side is called: its program's name when it is all one program, or else its team's. */
export function sideName(mode: Mode, entries: readonly Entry[], side: number): string {
  const members = entries.filter((entry) => entry.side === side);
  if (mode.melee || members.length === 1) return members[0]?.short ?? '';
  // Several tanks of one program, as in Fable against three DeepSeeks: the side is that program.
  if (members.every((entry) => entry.key === members[0].key)) return fighter(members[0].key).short;
  return TEAMS[side]?.name ?? `${side + 1} 队`;
}
