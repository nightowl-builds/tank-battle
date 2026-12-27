// The picking screen and the fight: put any of the programs into the seats of a format, let them fight round
// after round, stop whenever, and show the table. It is laid out on a fixed 1920 × 1080 stage that is scaled to
// the window.
//
// Every round's numbers are kept under a session: the date, or ?session=…. They go to /api/stream, which
// src/page/local-records.ts answers from the browser's own storage. ?mute=1 starts without sound (M switches it).
//
// A program that breaks voids the round, and the round is played again (see voidRound).
//
// People can take seats too (humans.ts): 玩家1 on WASD, 玩家2 on the arrows, 玩家3 on the mouse. While a group
// with a person in it is being played, the keyboard is theirs: only P (pause) reaches the streamer, and every
// other key of the streamer's works once the round is paused. With someone on the mouse, it is locked in the
// game (Esc lets it go and pauses, P plays on), clicks are theirs too, and the buttons over the field stay
// away until the pause. Such a group is played at normal speed only.
import { Sound } from '../audio.ts';
import { Game, validateGameConfig } from '../engine.ts';
import { browserBotConnection } from '../players/browser-connection.ts';
import { PlayerRuntime } from '../players/index.ts';
import type { BotConnectionFactory } from '../players/connection.ts';
import { Renderer, tankIcon } from '../renderer.ts';
import { ReplayRecorder, serializeReplay, type RoundReplay } from '../replay.ts';
import { MAX_OVERTIME, RULES } from '../rules.ts';
import { soleSurvivor } from '../scoring.ts';
import type { GameEvent } from '../types.ts';
import {
  CAMPS,
  FIGHTERS,
  MODES,
  MODE_GROUPS,
  TEAMS,
  fighter,
  flagged,
  lineupOf,
  modeOf,
  seatSides,
  sideName,
  versionsOf,
  type Entry,
  type Mode,
} from './lineup.ts';
import {
  MIN_ROUNDS,
  boards,
  champions,
  outlasting,
  ranks,
  sideWins,
  standings,
  type Board,
  type BoardRow,
  type Met,
  type RoundRecord,
  type Standing,
} from './tally.ts';
import {
  ACTIONS,
  HUMANS,
  MOUSE_PLAYER,
  NAME_LIMIT,
  PersonConnection,
  SEAT_KEYS,
  MOUSE_STOP,
  bind,
  controlsOf,
  forgetMovement,
  humanName,
  humanOf,
  isHuman,
  isPlayerKey,
  keyName,
  keysLabel,
  mouseClash,
  releaseKeys,
  resetKeys,
  setHumanName,
  usesMouse,
  type Action,
} from './humans.ts';
import {
  choose as chooseProgram,
  customConnection,
  programIn,
  remove as removeProgram,
} from './custom-bots.ts';
import { CUSTOM_KEYS, CUSTOM_SLOTS, customOf, isCustom } from './custom-keys.ts';
import { openGuide } from './custom-guide.ts';
import './custom-bots.css';

const STAGE_WIDTH = 1920;
const STAGE_HEIGHT = 1080;
const TICK = 1 / 120;
/** How long a round's result stays up before the next round starts. */
const BREAK_MS = 3200;
const FEED_LINES = 7;
/** How far, in seconds, the game may fall behind the clock and still catch up. */
const MAX_OWED = 0.25;
/** How fast a round can be played, switched at any moment. The programs get the same time to think at any
 *  of them: the game waits for their decisions as it always does, so a faster round is the same round. */
const SPEEDS = [1, 1.5, 2, 3] as const;
/** What one press of 加时 adds to the round being played, in seconds. */
const OVERTIME_STEP = 10;
const API = '/api/stream';
const PREFS = 'tank-stream-picks';

const LENGTHS = [
  { key: 'open', name: '不限局数' },
  { key: 'first2', name: '三局两胜' },
  { key: 'first3', name: '五局三胜' },
  { key: 'n5', name: '打 5 局' },
  { key: 'n10', name: '打 10 局' },
] as const;
type Length = (typeof LENGTHS)[number]['key'];

const params = new URLSearchParams(location.search);
/** 自己的程序 (custom-bots.ts): programs a visitor chooses from their own computer. */
const customOn = true;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' }[c]};`,
  );
const chip = (color: string) => `<i class="chip" style="background:${color}"></i>`;
const flag = (side: number) =>
  `<i class="flag" style="background:${TEAMS[side]?.color ?? '#888'}"></i>`;

/** The date a night belongs to. It turns over at six in the morning, so reopening the page after midnight
 *  carries on with the same night instead of starting an empty one. */
function today(): string {
  const now = new Date(Date.now() - 6 * 3600 * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const stage = $('stage');
const scenes = { pick: $('pick'), fight: $('fight'), table: $('table') };
const renderer = new Renderer($<HTMLCanvasElement>('arena'));
renderer.broadcast = true;
renderer.labelScale = 1.2;
renderer.labelsAvoid = true;
const recorder = new ReplayRecorder();
recorder.enabled = true;
const sound = new Sound(params.get('mute') !== '1');

/** The night's name without a number: the date, or ?session=…. "新开一场" adds -2, -3 … to it. */
const sessionBase = (params.get('session') ?? '').trim() || today();
/** Where rounds are being saved: the newest session of that name (see load). */
let session = sessionBase;
let scale = 1;

// What is being picked.
let mode: Mode = MODES[0];
let seats: (string | null)[] = seatSides(mode).map(() => null);
let length: Length = 'open';

// The night so far, and the group of rounds being played.
let loaded = false;
let rounds: RoundRecord[] = [];
let group = 0;
let groupMode: Mode = mode;
let groupLength: Length = length;
let lineup: Entry[] = [];
/** The tanks of the group driven by people: tank → player number. Empty when only programs play. */
let people = new Map<number, number>();
const peoplePlaying = () => people.size > 0;
/** Someone in the group drives or shoots with the mouse (玩家3, or a mouse button among a player's keys). */
const mousePlaying = () => [...people.values()].some(usesMouse);
/** 玩家3's tank in the round on the field and its connection, whose aim is drawn over the field. */
let mouseLink: { tank: number; link: PersonConnection } | null = null;

// The round on the field.
let game: Game | null = null;
let runtime: PlayerRuntime | null = null;
let running = false;
let paused = false;
let between = false;
let stopAfter = false;
let pumping = false;
let speed: (typeof SPEEDS)[number] = 1;
let breakTimer = 0;
/** Rounds in a row that were thrown away because a program broke. */
let voided = 0;
let roundKills: number[] = [];
let feedText: string[] = [];
let tableView: 'group' | 'night' = 'group';
/** Which of the night's pages is up: "champions", or a format's key for its board. */
let nightPage = 'champions';
/** Rows a board shows; the rest are in 战绩表.md. */
const BOARD_ROWS = 13;
let noteTimer = 0;

// ---------------------------------------------------------------- stage

function fit() {
  scale = Math.min(innerWidth / STAGE_WIDTH, innerHeight / STAGE_HEIGHT);
  const left = (innerWidth - STAGE_WIDTH * scale) / 2;
  const top = (innerHeight - STAGE_HEIGHT * scale) / 2;
  stage.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
  // The canvas keeps its size on the stage, so nothing tells the renderer its pixels changed.
  renderer.resize();
}

/** When the screen last changed: enter is not taken for a moment after (see the keys). */
let shownAt = 0;

function show(scene: keyof typeof scenes) {
  // A group that ends while 接下来 is being written must not leave the keyboard in a box nobody sees.
  if (scene !== 'fight') {
    finishNext();
    unlockMouse();
  }
  shownAt = performance.now();
  for (const [name, element] of Object.entries(scenes)) element.hidden = name !== scene;
  if (scene === 'fight') renderer.resize();
}

// ---------------------------------------------------------------- picking

/**
 * A model that wrote its program anew has one card for both (lineup.ts REWRITES): which of the two that card
 * puts on the field, by the card's key. The new one until the arrow at its right says otherwise.
 */
const versions: Record<string, string> = {};
const versionShown = (card: string) => versions[card] ?? versionsOf(card)[0];

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS) ?? 'null') as {
      mode?: string;
      seats?: (string | null)[];
      length?: Length;
      versions?: Record<string, string>;
    } | null;
    if (!saved) return;
    mode = modeOf(saved.mode ?? '');
    for (const [card, key] of Object.entries(saved.versions ?? {}))
      if (versionsOf(card).includes(key)) versions[card] = key;
    const known = new Set([
      ...FIGHTERS.map((who) => who.key),
      ...SEAT_KEYS,
      ...(customOn ? CUSTOM_KEYS.filter((key) => programIn(customOf(key)!.number)) : []),
    ]);
    seats = seatSides(mode).map((_, seat) => {
      const key = saved.seats?.[seat];
      return key && known.has(key) ? key : null;
    });
    if (LENGTHS.some((option) => option.key === saved.length)) length = saved.length as Length;
  } catch {
    /* A fresh page is fine. */
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS, JSON.stringify({ mode: mode.key, seats, length, versions }));
  } catch {
    /* Only a convenience. */
  }
}

let toastTimer = 0;
/** A word to the streamer on any of the three screens; it goes by itself. */
function toast(text: string, seconds = 2) {
  const element = $('toast');
  element.textContent = text;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (element.hidden = true), seconds * 1000);
}

function note(text: string) {
  const element = $('pick-note');
  element.textContent = text;
  clearTimeout(noteTimer);
  if (text) noteTimer = window.setTimeout(() => (element.textContent = ''), 3500);
}

/** Changing the format keeps whoever was placed, in order, as far as the new seats go. */
function setMode(next: Mode) {
  const placed = seats.filter((key): key is string => key !== null);
  openGroup = null;
  mode = next;
  seats = seatSides(mode).map((_, seat) => placed[seat] ?? null);
  drawPick();
}

function fighterCard(key: string, extra = '', name = fighter(key).model) {
  const who = fighter(key);
  // A person shows which keys are theirs where a program shows its thinking level.
  const human = humanOf(key);
  const tag = human ? keysLabel(human.number) : isCustom(key) ? '上传' : who.effort;
  return `${tankIcon(who.color, 'tank-icon')}<span class="name">${escapeHtml(name)}</span>${
    tag ? `<b class="effort">${escapeHtml(tag)}</b>` : ''
  }${extra}`;
}

/** The little arrow at the right of a card with two programs, and its list: 新版, 旧版. */
function versionPicker(card: string): string {
  const options = versionsOf(card);
  if (options.length === 1) return '';
  const word = (key: string) => (key === card ? '旧版' : '新版');
  const list = options
    .map(
      (key) =>
        `<button type="button" role="menuitemradio" data-version="${key}" data-card="${card}" aria-checked="${key === versionShown(card)}">${word(key)}</button>`,
    )
    .join('');
  return `<div class="versions"><button type="button" class="version-pick" data-versions aria-expanded="false">${word(versionShown(card))}<i class="mode-arrow" aria-hidden="true"></i></button><div class="version-menu" role="menu" hidden>${list}</div></div>`;
}

/** Opens the list of a card's programs, or closes it when it is open; null closes whichever is open. */
function toggleVersions(button: HTMLElement | null) {
  for (const other of scenes.pick.querySelectorAll<HTMLElement>('[data-versions]')) {
    const open = other === button && other.getAttribute('aria-expanded') === 'false';
    other.setAttribute('aria-expanded', String(open));
    (other.nextElementSibling as HTMLElement).hidden = !open;
  }
}

/** The player being renamed on the picking screen, whose card holds a text box meanwhile. */
let renaming: number | null = null;

/** 真人: the people's cards, each with 改名 and, but for 玩家3 on the
 *  mouse, 按键 (their keys). */
function humanCamp(onStage: (key: string) => number): string {
  const cards = HUMANS.map(({ number, color }) => {
    const key = SEAT_KEYS[number - 1];
    if (renaming === number)
      return `<li class="card human renaming">${tankIcon(color, 'tank-icon')}<input class="rename-input" data-rename-input="${number}" maxlength="${NAME_LIMIT}" spellcheck="false" aria-label="玩家${number}的名字" value="${escapeHtml(humanName(number))}" /></li>`;
    const used = onStage(key) > 0;
    const keys =
      number === MOUSE_PLAYER
        ? ''
        : `<button class="rename" type="button" data-keys="${number}">按键</button>`;
    const rename = `<button class="rename" type="button" data-rename="${number}">改名</button>`;
    return `<li class="card human${used ? ' used' : ''}" data-drag="pool" data-key="${key}">${fighterCard(key, used ? '<i class="on-stage">已上</i>' : '')}${rename}${keys}</li>`;
  });
  return `<section class="camp"><h2>真人<small>键盘、鼠标</small></h2><ul>${cards.join('')}</ul></section>`;
}

/**
 * 自己的程序 (custom-bots.ts): a card a place, dragged on like any program once a file is in it, with 换 and
 * 删; an empty place has only 上传.
 */
function customCamp(onStage: (key: string) => number): string {
  const cards = CUSTOM_SLOTS.map(({ number, color }) => {
    const key = CUSTOM_KEYS[number - 1];
    if (!programIn(number))
      return `<li class="card custom empty">${tankIcon(color, 'tank-icon')}<span class="name">自己的程序${number}</span><button class="rename" type="button" data-custom-load="${number}">上传</button></li>`;
    const count = onStage(key);
    const badge = count ? `<i class="on-stage">${count > 1 ? `×${count}` : '已上'}</i>` : '';
    return `<li class="card custom${count ? ' used' : ''}" data-drag="pool" data-key="${key}">${fighterCard(key, badge)}<button class="rename" type="button" data-custom-load="${number}">换</button><button class="rename" type="button" data-custom-remove="${number}">删</button></li>`;
  });
  return `<section class="camp"><h2>自己的程序<button class="guide-open" type="button" data-custom-guide>怎么写？</button></h2><ul>${cards.join('')}</ul></section>`;
}

/**
 * The file boxes behind 上传 and 换, one a place. They stay outside the picking screen, which is drawn anew
 * at every change, so a box is still there when its file comes back from the browser's picker.
 */
const programFiles = CUSTOM_SLOTS.map(({ number }) => {
  const box = document.createElement('input');
  box.type = 'file';
  // .txt too: a program an AI wrote is most easily kept from Notepad (custom-guide/guide.md).
  box.accept = '.js,.mjs,.txt,text/javascript,text/plain';
  box.hidden = true;
  box.dataset.customFile = String(number);
  box.addEventListener('change', () => {
    const file = box.files?.[0];
    box.value = '';
    if (!file) return;
    note('正在读程序…');
    chooseProgram(number, file).then(
      ({ name, kept }) => {
        note('');
        toast(
          kept
            ? `${name} 能用了，拖上场就能打`
            : `${name} 能用，但浏览器存不下它，刷新页面后要重新上传`,
          kept ? 3 : 8,
        );
        drawPick();
      },
      (error: unknown) => {
        // Longer than a note stays up: the author needs to read what is wrong.
        note('');
        toast(
          `这个程序用不了：${error instanceof Error ? error.message : String(error)}（点“怎么写？”看说明）`,
          10,
        );
      },
    );
  });
  document.body.append(box);
  return box;
});

function finishRename(save: boolean) {
  if (renaming === null) return;
  const input = scenes.pick.querySelector<HTMLInputElement>('[data-rename-input]');
  if (save && input) setHumanName(renaming, input.value);
  renaming = null;
  drawPick();
}

function seatMarkup(seat: number) {
  const key = seats[seat];
  if (!key)
    return `<div class="seat" data-seat="${seat}"><span class="seat-empty">拖到这里</span></div>`;
  return `<div class="seat filled" data-seat="${seat}">
      <div class="seat-fill" data-drag="seat" data-seat="${seat}">${fighterCard(key)}</div>
      <button class="seat-x" type="button" data-clear="${seat}" aria-label="拿下来">×</button>
    </div>`;
}

/** The group of formats whose list is open under its button (lineup.ts MODE_GROUPS), if any. */
let openGroup: string | null = null;

/**
 * The format buttons: one a group, showing the format chosen in it or the group's "一打？", with a little
 * arrow in its corner; a click opens the group's list under it. A group of one format is a plain button.
 */
function drawModes() {
  $('modes').innerHTML = MODE_GROUPS.map((group) => {
    if (group.modes.length === 1) {
      const only = group.modes[0];
      return `<button type="button" data-mode="${only.key}" aria-pressed="${only.key === mode.key}">${only.name}</button>`;
    }
    const chosen = group.modes.find((option) => option.key === mode.key);
    const open = openGroup === group.key;
    const list = open
      ? `<div class="mode-menu" role="menu">${group.modes
          .map(
            (option) =>
              `<button type="button" role="menuitemradio" data-mode="${option.key}" aria-checked="${option.key === mode.key}">${option.name}</button>`,
          )
          .join('')}</div>`
      : '';
    return `<div class="mode-group${open ? ' open' : ''}"><button type="button" class="mode-pick" data-group="${group.key}" aria-pressed="${Boolean(chosen)}" aria-expanded="${open}">${chosen?.name ?? group.name}<i class="mode-arrow" aria-hidden="true"></i></button>${list}</div>`;
  }).join('');
}

/** Opens a group's list, or closes it when it is the one open; null closes whichever is open. */
function toggleGroup(key: string | null) {
  const next = key === openGroup ? null : key;
  if (next === openGroup) return;
  openGroup = next;
  drawModes();
}

function drawPick() {
  $('pick-title').textContent = mode.melee ? '混战 · 各自为战' : mode.name;
  drawModes();
  const sides = seatSides(mode);
  if (mode.melee) {
    $('sides').innerHTML = `<section class="side-box melee"><div class="side-seats">${seats
      .map((_, seat) => seatMarkup(seat))
      .join('')}</div></section>`;
  } else {
    const boxes = mode.sides.map((count, side) => {
      const indexes = sides.flatMap((owner, seat) => (owner === side ? [seat] : []));
      const head = flagged(mode)
        ? `<h2>${flag(side)}${TEAMS[side].name}<small>${count} 家</small></h2>`
        : `<h2>${side === 0 ? '左边' : '右边'}</h2>`;
      return `<section class="side-box" style="--seats:${count}">${head}<div class="side-seats">${indexes
        .map(seatMarkup)
        .join('')}</div></section>`;
    });
    $('sides').innerHTML = boxes.join('<b class="versus">VS</b>');
  }
  $('sides').dataset.sides = String(mode.melee ? 1 : mode.sides.length);
  const onStage = (key: string) => seats.filter((placed) => placed === key).length;
  const camps = CAMPS.map(
    (camp) => `<section class="camp">
        <h2>${escapeHtml(camp.name)}<small>${camp.members.length} 家</small></h2>
        <ul>${camp.members
          .map((card) => {
            const key = versionShown(card);
            const count = onStage(key);
            const badge = count
              ? `<i class="on-stage">${count > 1 ? `×${count}` : '已上'}</i>`
              : '';
            // The card's name is the model's; which of its programs is meant is said at the arrow.
            return `<li class="card${count ? ' used' : ''}" data-drag="pool" data-key="${key}">${fighterCard(key, badge + versionPicker(card), fighter(card).model)}</li>`;
          })
          .join('')}</ul>
      </section>`,
  );
  // The fifth family, the tank to write yourself (bots/my-tank.ts), goes under GPT's column.
  const [mine] = camps.splice(4);
  camps[1] = `<div class="camp-column">${camps[1]}${mine}</div>`;
  // The people go under the first family.
  camps[0] = `<div class="camp-column">${camps[0]}${humanCamp(onStage)}</div>`;
  // 自己的程序 go under Gemini, the next shortest column.
  if (customOn) camps[2] = `<div class="camp-column">${camps[2]}${customCamp(onStage)}</div>`;
  $('pool').innerHTML = camps.join('');
  const input = scenes.pick.querySelector<HTMLInputElement>('[data-rename-input]');
  if (input) {
    input.focus();
    input.select();
  }
  $('lengths').innerHTML = LENGTHS.map(
    (option) =>
      `<button type="button" data-length="${option.key}" aria-pressed="${option.key === length}">${option.name}</button>`,
  ).join('');
  const played = rounds.length;
  $('night').textContent = played ? `今晚总榜（${played} 局）` : '今晚总榜';
  $<HTMLButtonElement>('night').disabled = played === 0;
  savePrefs();
}

function placeInFirstEmpty(key: string) {
  const seat = seats.indexOf(null);
  // Every seat taken: nothing happens. A person already seated stays where they are: one keyboard, one tank.
  if (seat < 0 || (isHuman(key) && seats.includes(key))) return;
  seats[seat] = key;
  drawPick();
}

/** Dragging with pointer events, which also work in OBS's browser source (native drag-and-drop may not). */
interface Drag {
  pointer: number;
  source: 'pool' | 'seat';
  key: string;
  from: number;
  x: number;
  y: number;
  ghost: HTMLElement | null;
  over: HTMLElement | null;
}
let drag: Drag | null = null;

function stagePoint(event: PointerEvent) {
  const rect = stage.getBoundingClientRect();
  return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale };
}

function seatUnder(event: PointerEvent): HTMLElement | null {
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  return (hit?.closest('[data-seat]:not([data-drag])') as HTMLElement | null) ?? null;
}

scenes.pick.addEventListener('pointerdown', (event) => {
  const target = event.target as HTMLElement;
  if (target.closest('button, input')) return;
  const handle = target.closest('[data-drag]') as HTMLElement | null;
  if (!handle || event.button !== 0) return;
  const source = handle.dataset.drag as Drag['source'];
  const from = Number(handle.dataset.seat ?? -1);
  const key = source === 'pool' ? (handle.dataset.key as string) : (seats[from] as string);
  drag = {
    pointer: event.pointerId,
    source,
    key,
    from,
    x: event.clientX,
    y: event.clientY,
    ghost: null,
    over: null,
  };
  scenes.pick.setPointerCapture(event.pointerId);
  event.preventDefault();
});

scenes.pick.addEventListener('pointermove', (event) => {
  if (!drag || event.pointerId !== drag.pointer) return;
  if (!drag.ghost) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.innerHTML = fighterCard(drag.key);
    stage.append(ghost);
    drag.ghost = ghost;
    if (drag.source === 'seat')
      scenes.pick.querySelector(`.seat[data-seat="${drag.from}"]`)?.classList.add('lifted');
  }
  const point = stagePoint(event);
  drag.ghost.style.transform = `translate(${point.x - 40}px, ${point.y - 28}px)`;
  const over = seatUnder(event);
  if (over !== drag.over) {
    drag.over?.classList.remove('hover');
    over?.classList.add('hover');
    drag.over = over;
  }
});

function endDrag(event: PointerEvent, cancelled: boolean) {
  if (!drag || event.pointerId !== drag.pointer) return;
  const done = drag;
  drag = null;
  done.ghost?.remove();
  done.over?.classList.remove('hover');
  scenes.pick.querySelector('.lifted')?.classList.remove('lifted');
  if (cancelled) return;
  if (!done.ghost) {
    // A click: a fighter from the list goes to the first empty seat.
    if (done.source === 'pool') placeInFirstEmpty(done.key);
    return;
  }
  const target = seatUnder(event);
  const to = target ? Number(target.dataset.seat) : -1;
  if (done.source === 'pool') {
    if (to >= 0) {
      // A person dragged in again moves from the seat they had.
      if (isHuman(done.key)) seats = seats.map((key) => (key === done.key ? null : key));
      seats[to] = done.key;
    }
  } else if (to < 0) {
    seats[done.from] = null;
  } else if (to !== done.from) {
    [seats[to], seats[done.from]] = [seats[done.from], seats[to]];
  }
  drawPick();
}

scenes.pick.addEventListener('pointerup', (event) => endDrag(event, false));
scenes.pick.addEventListener('pointercancel', (event) => endDrag(event, true));

scenes.pick.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  const modeButton = target.closest('[data-mode]') as HTMLElement | null;
  if (modeButton) setMode(modeOf(modeButton.dataset.mode ?? ''));
  const groupButton = target.closest('[data-group]') as HTMLElement | null;
  if (groupButton) toggleGroup(groupButton.dataset.group ?? null);
  const versionsButton = target.closest('[data-versions]') as HTMLElement | null;
  if (versionsButton) toggleVersions(versionsButton);
  const version = target.closest('[data-version]') as HTMLElement | null;
  if (version) {
    versions[version.dataset.card as string] = version.dataset.version as string;
    drawPick();
  }
  const clear = target.closest('[data-clear]') as HTMLElement | null;
  if (clear) {
    seats[Number(clear.dataset.clear)] = null;
    drawPick();
  }
  const lengthButton = target.closest('[data-length]') as HTMLElement | null;
  if (lengthButton) {
    length = lengthButton.dataset.length as Length;
    drawPick();
  }
  const rename = target.closest('[data-rename]') as HTMLElement | null;
  if (rename) {
    finishRename(true);
    renaming = Number(rename.dataset.rename);
    drawPick();
  }
  const keys = target.closest('[data-keys]') as HTMLElement | null;
  if (keys) openKeys(Number(keys.dataset.keys));
  const load = target.closest('[data-custom-load]') as HTMLElement | null;
  if (load) programFiles[Number(load.dataset.customLoad) - 1]?.click();
  if (target.closest('[data-custom-guide]')) openGuide(scenes.pick);
  const drop = target.closest('[data-custom-remove]') as HTMLElement | null;
  if (drop) {
    const number = Number(drop.dataset.customRemove);
    removeProgram(number);
    // Its seats are emptied too: there is nothing left to put on the field.
    seats = seats.map((key) => (key === CUSTOM_KEYS[number - 1] ? null : key));
    drawPick();
  }
});

// An open list of formats closes at a press anywhere but on a format button, as menus do (Esc too, below), and
// so does a card's list of versions.
addEventListener('pointerdown', (event) => {
  const target = event.target as HTMLElement | null;
  if (openGroup && !target?.closest?.('.mode-group')) toggleGroup(null);
  if (!target?.closest?.('.versions')) toggleVersions(null);
});

// The name box: enter puts the name on, Esc leaves it as it was, clicking elsewhere puts it on too.
scenes.pick.addEventListener('keydown', (event) => {
  if (!(event.target instanceof HTMLInputElement)) return;
  event.stopPropagation();
  if (event.isComposing) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    finishRename(true);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    finishRename(false);
  }
});
scenes.pick.addEventListener('focusout', (event) => {
  if (event.target instanceof HTMLInputElement) finishRename(true);
});

// 按键: a player's keys, one action at a time. Click an action, press
// the key. A key the other player has is refused, and so is any key that could do harm (humans.ts refusal);
// one of the player's own swaps with the action it had. While the panel is up it has the whole keyboard.
const keysPanel = $('keys-panel');
/** Whose keys are being changed, the action waiting for its key, and what the last key pressed met. */
let keysFor: number | null = null;
let waiting: Action | null = null;
let keysNote = '';

function drawKeys() {
  if (keysFor === null) return;
  const number = keysFor;
  const set = controlsOf(number);
  const rows = ACTIONS.map(([action, label]) => {
    const shown = waiting === action ? '按一个键…' : set[action].map(keyName).join('、');
    return `<button type="button" class="keys-row${waiting === action ? ' waiting' : ''}" data-bind="${action}"><span>${label}</span><b>${escapeHtml(shown)}</b></button>`;
  });
  keysPanel.innerHTML = `<div class="keys-box">
      <h2>${chip(HUMANS[number - 1].color)}${escapeHtml(humanName(number))} 的按键</h2>
      <p class="keys-hint">${waiting ? '现在按想用的键，或者点一下鼠标左键、右键（Esc 不改了）' : '点一行，再按想用的键'}</p>
      <div class="keys-rows">${rows.join('')}</div>
      <p class="keys-note" role="status">${escapeHtml(keysNote)}</p>
      <footer>
        <button class="ghost-button" type="button" data-keys-reset>恢复默认</button>
        <button class="go-button" type="button" data-keys-done>好了</button>
      </footer>
    </div>`;
}

function openKeys(number: number) {
  finishRename(true);
  keysFor = number;
  waiting = null;
  keysNote = '';
  keysPanel.hidden = false;
  drawKeys();
}

function closeKeys() {
  keysFor = null;
  waiting = null;
  keysPanel.hidden = true;
  drawPick();
}

function bindWaiting(code: string) {
  if (keysFor === null || waiting === null) return;
  const why = bind(keysFor, waiting, code);
  keysNote = why ?? '';
  if (!why) waiting = null;
  drawKeys();
}

keysPanel.addEventListener('click', (event) => {
  if (keysFor === null) return;
  const target = event.target as HTMLElement;
  const row = target.closest('[data-bind]') as HTMLElement | null;
  // An action waiting for its key takes the left button too, clicked on its own row
  // or anywhere in the box but the buttons at its foot or another action's row (which picks that one).
  if (
    waiting &&
    target !== keysPanel &&
    !target.closest('[data-keys-reset], [data-keys-done]') &&
    (!row || row.dataset.bind === waiting)
  ) {
    bindWaiting('Mouse0');
    return;
  }
  if (row) {
    waiting = row.dataset.bind as Action;
    keysNote = '';
  } else if (target.closest('[data-keys-reset]')) {
    resetKeys(keysFor);
    waiting = null;
    keysNote = '已经恢复成默认的键';
  } else if (target.closest('[data-keys-done]') || target === keysPanel) {
    closeKeys();
    return;
  }
  drawKeys();
});

// Before every other handler: the key pressed is the one being asked for, or closes the panel.
addEventListener(
  'keydown',
  (event) => {
    if (keysFor === null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (waiting === null) {
      if (event.code === 'Escape' || event.code === 'Enter') closeKeys();
      return;
    }
    if (event.code === 'Escape') {
      waiting = null;
      keysNote = '';
      drawKeys();
    } else bindWaiting(event.code);
  },
  true,
);
// The right button, anywhere on the panel, while an action waits for its key.
keysPanel.addEventListener('contextmenu', () => bindWaiting('Mouse2'));
// The middle button is refused, with the reason (humans.ts refusal).
keysPanel.addEventListener('auxclick', (event) => {
  if (event.button === 1) bindWaiting('Mouse1');
});

$('random').addEventListener('click', () => {
  // A card once, with the version it shows: a model with two programs is not drawn twice as often.
  const left = CAMPS.flatMap((camp) => camp.members)
    .map(versionShown)
    .filter((key) => !seats.includes(key));
  seats = seats.map((key) => {
    if (key || left.length === 0) return key;
    return left.splice(Math.floor(Math.random() * left.length), 1)[0];
  });
  drawPick();
});
$('clear').addEventListener('click', () => {
  seats = seats.map(() => null);
  drawPick();
});
$('night').addEventListener('click', () => {
  nightPage = 'champions';
  showTable('night');
});
$('go').addEventListener('click', startGroup);

// ---------------------------------------------------------------- fighting

function groupRounds(): RoundRecord[] {
  return rounds.filter((round) => round.group === group);
}

function sideCount(): number {
  return groupMode.melee ? lineup.length : groupMode.sides.length;
}

function startGroup() {
  // The night's rounds are still being read: a group started now would take a number already used.
  if (!loaded) return;
  const clash = mouseClash(seats);
  if (clash) {
    note(clash);
    return;
  }
  const made = lineupOf(mode, seats);
  if (typeof made === 'string') {
    note(made);
    scenes.pick.querySelectorAll('.seat:not(.filled)').forEach((seat) => {
      seat.classList.remove('missing');
      void (seat as HTMLElement).offsetWidth;
      seat.classList.add('missing');
    });
    return;
  }
  sound.unlock();
  openGroup = null;
  drawModes();
  lineup = made;
  people = new Map(
    lineup.flatMap((entry, tank) => {
      const human = humanOf(entry.key);
      return human ? [[tank, human.number] as const] : [];
    }),
  );
  groupMode = mode;
  groupLength = length;
  group = Math.max(group, ...rounds.map((round) => round.group)) + 1;
  stopAfter = false;
  voided = 0;
  // A speed chosen for one slow pairing should not carry over, unnoticed, to the next line-up.
  speed = 1;
  show('fight');
  $('fight-mode').textContent = groupMode.melee ? `${lineup.length} 车混战` : groupMode.name;
  startRound();
  // 开打 was a click or enter, which a page needs before it may lock the mouse in.
  lockMouse();
}

function startRound() {
  runtime?.dispose();
  const teamed = !groupMode.melee;
  game = new Game(
    validateGameConfig({
      // A person's tank goes in as a registered bot, and the factory below drives it from the keyboard; so
      // does a program chosen from this computer, which the factory starts from its file.
      players: lineup.map(({ key }) => ({
        kind: 'bot',
        botId: isHuman(key) || isCustom(key) ? 'medium' : key,
      })),
      size: 'wide',
      density: 'balanced',
      target: 0,
      powerups: true,
      contest: true,
      ...(teamed ? { teams: lineup.map((entry) => entry.side) } : {}),
    }),
    `STREAM-${session}-${Date.now()}`,
  );
  mouseLink = null;
  const connect: BotConnectionFactory = (init, events) => {
    const program = customOf(lineup[init.playerId]?.key ?? '');
    if (program) return customConnection(program.number)(init, events);
    const number = people.get(init.playerId);
    if (!number) return browserBotConnection(init, events);
    // 玩家3 turns the mouse's movement into map pixels at the size the field is drawn.
    const link = new PersonConnection(events, number, init.playerId, () => renderer.pixelScale);
    if (number === MOUSE_PLAYER) mouseLink = { tank: init.playerId, link };
    return link;
  };
  runtime = new PlayerRuntime(game, connect);
  renderer.tankLabels = lineup.map((entry) => entry.label);
  renderer.labelBadges = flagged(groupMode)
    ? lineup.map((entry) => TEAMS[entry.side]?.color ?? null)
    : null;
  roundKills = lineup.map(() => 0);
  feedText = [];
  between = false;
  paused = false;
  running = true;
  $('banner').hidden = true;
  $('paused').hidden = true;
  scenes.fight.classList.remove('is-paused');
  game.start();
  dressTanks();
  recorder.observe(game, 0, []);
  runtime.sync();
  drawFight();
  void pump();
}

function dressTanks() {
  game?.tanks.forEach((tank, id) => {
    tank.color = lineup[id].color;
    tank.name = lineup[id].short;
  });
}

function shortChip(id: number) {
  const entry = lineup[id];
  return `${chip(entry.color)}<span>${escapeHtml(entry.short)}</span>`;
}

/** A line of the kill feed; each fades by itself (see stream.css), so lines are added, never redrawn. */
function addFeed(markup: string) {
  const feed = $('feed');
  const line = document.createElement('li');
  line.innerHTML = markup;
  feed.append(line);
  while (feed.children.length > FEED_LINES) feed.firstElementChild?.remove();
}

function handleEvents(events: readonly GameEvent[]) {
  let changed = false;
  for (const event of events) {
    sound.play(event, null);
    if (event.type === 'map') dressTanks();
    if (event.type === 'destroy' && game) {
      const { id, owner } = event;
      const known = Boolean(lineup[owner]);
      const self = owner === id || !known;
      const friendly = !self && game.tanks[owner].team === game.tanks[id].team;
      if (!self && !friendly) roundKills[owner]++;
      const at = Math.max(0, Math.round(game.elapsed));
      if (self) {
        feedText.push(`${at} 秒 ${lineup[id].short} 自杀`);
        addFeed(`${shortChip(id)}<b class="verb">自杀</b>`);
      } else if (friendly) {
        feedText.push(`${at} 秒 ${lineup[owner].short} 误伤队友 ${lineup[id].short}`);
        addFeed(`${shortChip(owner)}<b class="verb">误伤队友</b>${shortChip(id)}`);
      } else {
        feedText.push(`${at} 秒 ${lineup[owner].short} 打死 ${lineup[id].short}`);
        addFeed(`${shortChip(owner)}<b class="verb">打死</b>${shortChip(id)}`);
      }
      changed = true;
    }
  }
  if (changed) drawRoster();
}

function drawFight() {
  const played = groupRounds().length;
  $('fight-round').textContent = `第 ${played + 1} 局`;
  $('feed').replaceChildren();
  drawScore();
  drawRoster();
  drawFightButtons();
  drawTools();
}

/** The speed buttons, and the speed shown beside the clock whenever it is not the normal one. */
function drawTools() {
  // People cannot play a round played faster than they can react.
  $('speeds').hidden = peoplePlaying();
  $('speeds').innerHTML = SPEEDS.map(
    (option) =>
      `<button type="button" data-speed="${option}" aria-pressed="${option === speed}">${option}×</button>`,
  ).join('');
  const shown = $('fight-speed');
  shown.hidden = speed === 1;
  shown.textContent = `${speed}×`;
}

function setSpeed(next: number) {
  const option = SPEEDS.find((candidate) => candidate === next);
  if (!option || (peoplePlaying() && option !== 1)) return;
  speed = option;
  drawTools();
}

/** One step faster or slower along SPEEDS. */
function stepSpeed(by: number) {
  const at = SPEEDS.indexOf(speed) + by;
  if (at >= 0 && at < SPEEDS.length) setSpeed(SPEEDS[at]);
}

/** 加时: the round being played gets OVERTIME_STEP more seconds, as often as asked, up to MAX_OVERTIME. */
function addOvertime() {
  if (!game || !running || between) return;
  if (game.overtime + OVERTIME_STEP > MAX_OVERTIME) {
    toast(`这一局已经加满 ${MAX_OVERTIME} 秒了`);
    return;
  }
  if (!game.addOvertime(OVERTIME_STEP)) return;
  const clock = $('fight-clock');
  clock.classList.remove('bump');
  void clock.offsetWidth;
  clock.classList.add('bump');
}

$('overtime').addEventListener('click', addOvertime);
$('speeds').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest('[data-speed]') as HTMLElement | null;
  if (button) setSpeed(Number(button.dataset.speed));
});

function drawScore() {
  const { wins, draws } = sideWins(groupRounds(), sideCount());
  const name = (side: number) => sideName(groupMode, lineup, side);
  const mark = (side: number) => {
    if (flagged(groupMode)) return flag(side);
    const entry = lineup.find((candidate) => candidate.side === side);
    return entry ? chip(entry.color) : '';
  };
  const drawNote = draws ? `<span class="score-draws">平 ${draws}</span>` : '';
  if (sideCount() === 2) {
    $('fight-score').innerHTML = `<span class="score-side">${mark(0)}${escapeHtml(name(0))}</span>
      <b class="score-big">${wins[0]}<i>:</i>${wins[1]}</b>
      <span class="score-side">${escapeHtml(name(1))}${mark(1)}</span>${drawNote}`;
  } else {
    $('fight-score').innerHTML = `${wins
      .map(
        (count, side) =>
          `<span class="score-many">${mark(side)}${escapeHtml(name(side))}<b>${count}</b></span>`,
      )
      .join('')}${drawNote}`;
  }
}

/**
 * Kills and deaths of one tank over the group so far, the round being played included: a kill or a death
 * shows the moment it happens. Between rounds the finished round is already among the records.
 */
function groupKd(id: number): [kills: number, deaths: number] {
  let kills = 0;
  let deaths = 0;
  for (const round of groupRounds()) {
    kills += round.kills[id] ?? 0;
    if (round.died[id]) deaths++;
  }
  if (!between && game) {
    kills += roundKills[id] ?? 0;
    if (game.tanks[id]?.alive === false) deaths++;
  }
  return [kills, deaths];
}

/** Who is on the field, side by side under the score: dead tanks greyed out, each with its KD for the group. */
function drawRoster() {
  const alive = (id: number) => game?.tanks[id]?.alive ?? true;
  const member = (entry: Entry, id: number) => {
    const [kills, deaths] = groupKd(id);
    return `<span class="member${alive(id) ? '' : ' dead'}">
      ${tankIcon(entry.color, 'tank-icon')}<span class="who"><span class="name">${escapeHtml(entry.label)}</span><span class="kd"><i>KD</i><b>${kills}</b>/${deaths}</span></span>
    </span>`;
  };
  // Four tanks or fewer leave room for bigger names, which phones need.
  $('fight-roster').dataset.size = lineup.length <= 4 ? 'big' : 'small';
  if (groupMode.melee) {
    $('fight-roster').innerHTML = lineup.map(member).join('');
    return;
  }
  const groups = groupMode.sides.map((_, side) => {
    const members = lineup.flatMap((entry, id) => (entry.side === side ? [member(entry, id)] : []));
    return `<span class="team">${flagged(groupMode) ? flag(side) : ''}${members.join('')}</span>`;
  });
  $('fight-roster').innerHTML = groups.join('<b class="versus">VS</b>');
}

function drawFightButtons() {
  // With people playing, space fires and S drives: pause is P, and S works once paused.
  const pauseKey = peoplePlaying() ? '（P）' : '（空格）';
  const stopKey = peoplePlaying() && !paused ? '' : '（S）';
  $('pause').textContent = `${paused ? '继续' : between ? '先停在这儿' : '暂停'}${pauseKey}`;
  // Between rounds the round just played already counts, so stopping only skips the next one.
  $('stop').textContent = `${
    between
      ? stopAfter
        ? '马上出战绩表'
        : '不打下一局了'
      : stopAfter
        ? '马上停，这局不算'
        : '打完这局停'
  }${stopKey}`;
  $('fight-status').textContent = stopAfter ? '最后一局' : groupLimitText();
}

function groupLimitText(): string {
  const option = LENGTHS.find((candidate) => candidate.key === groupLength);
  return option && option.key !== 'open' ? option.name : '';
}

function showBanner(round: RoundRecord) {
  const banner = $('banner');
  const outlasted = outlasting(round);
  if (outlasted) {
    // Time ran out on several sides, with others already out: each of those still alive gets a point.
    const names = outlasted.map((side) => escapeHtml(sideName(groupMode, lineup, side)));
    banner.innerHTML = `<b>时间到</b><span>${names.join('、')} 活到最后，${flagged(groupMode) ? '每家' : '各'}加 1 分</span>`;
  } else if (round.survivor === null) {
    const anyoneLeft = round.died.some((died) => !died);
    banner.innerHTML = `<b>平局</b><span>${anyoneLeft ? '打满时间，一个都没少' : '全军覆没'}</span>`;
  } else {
    const side = round.survivor;
    const members = lineup.filter((entry) => entry.side === side);
    const mark = flagged(groupMode) ? flag(side) : chip(members[0]?.color ?? '#888');
    const who = sideName(groupMode, lineup, side);
    const sub =
      members.length > 1
        ? `<span>${members.map((entry) => escapeHtml(entry.label)).join(' + ')}</span>`
        : '';
    banner.innerHTML = `<b>${mark}${escapeHtml(who)} 胜</b>${sub}`;
  }
  banner.hidden = false;
}

function summarize(finished: Game, replay: RoundReplay): RoundRecord {
  const go = replay.events.find(({ event }) => event.type === 'go')?.time ?? 0;
  const misses = finished.tanks.reduce((total, tank) => {
    const decisions = runtime?.statistics.get(tank.id);
    return (
      total +
      (decisions ? decisions.deadlineMisses + decisions.busySkips + decisions.invalidPlans : 0)
    );
  }, 0);
  return {
    id: rounds.length + 1,
    group,
    mode: groupMode.key,
    seats: lineup.map((entry) => ({ key: entry.key, label: entry.label, side: entry.side })),
    kills: [...roundKills],
    died: finished.tanks.map((tank) => !tank.alive),
    survivor: soleSurvivor(finished.tanks),
    seconds: Math.round(replay.duration - go),
    feed: [...feedText],
    misses,
    ...(finished.overtime ? { overtime: finished.overtime } : {}),
    at: new Date().toISOString(),
  };
}

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const reply = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(reply.error ?? String(response.status));
  return reply;
}

function finishRound(finished: Game, replay: RoundReplay) {
  const record = summarize(finished, replay);
  rounds.push(record);
  between = true;
  voided = 0;
  breakTimer = window.setTimeout(afterBreak, BREAK_MS);
  showBanner(record);
  drawScore();
  drawRoster();
  drawFightButtons();
  if (record.misses > 40)
    console.warn(`第 ${record.id} 局决策超时 ${record.misses} 次，电脑可能跟不上`);
  // Shell trails are most of a recording, and nothing that plays these back on video draws them.
  for (const snapshot of replay.frames) for (const shell of snapshot.bullets) shell.trail = [];
  void post('round', { session, record, replay: serializeReplay(replay) })
    .then((saved) => {
      Object.assign(record, saved as RoundRecord);
      return post('table', { session, markdown: tablesMarkdown() });
    })
    .catch((error: unknown) => {
      toast(`这局没存上：${error instanceof Error ? error.message : '原因不明'}`, 8);
    });
}

/**
 * 自己的程序: what its author needs to see after a round, which for the arena's programs goes to the console
 * only: why it broke, and how often it was too slow (a plan not in within ten milliseconds is four ticks of
 * standing still).
 */
function customNotes(players: PlayerRuntime, failed?: [number, string]) {
  const notes: string[] = [];
  lineup.forEach((entry, id) => {
    if (!isCustom(entry.key)) return;
    if (failed?.[0] === id) {
      const reason = failed[1].startsWith('Bot did not reply')
        ? '10 秒没交计划，是不是死循环了'
        : failed[1];
      notes.push(`${entry.short}：${reason}`);
    }
    const misses = players.statistics.get(id)?.deadlineMisses ?? 0;
    if (misses)
      notes.push(`${entry.short} 这局有 ${misses} 次没在 10 毫秒内交计划，那几下原地没动`);
  });
  if (notes.length) toast(notes.join('；'), 12);
}

/**
 * A program broke, or the round could not go on: the round counts for nothing and is played again. Twice in
 * a row ends the group instead, so a program that breaks every time cannot hold the stream up.
 */
function voidRound(reason: string) {
  voided++;
  between = true;
  paused = false;
  $('paused').hidden = true;
  scenes.fight.classList.remove('is-paused');
  runtime?.dispose();
  runtime = null;
  const banner = $('banner');
  banner.innerHTML = `<b>这局不算</b><span>${escapeHtml(reason)}${voided >= 2 ? '' : '，马上重打'}</span>`;
  banner.hidden = false;
  drawFightButtons();
  breakTimer = window.setTimeout(afterBreak, BREAK_MS);
}

/** After the break: the next round, or the table when the group is over. */
function afterBreak() {
  between = false;
  const played = groupRounds();
  const { wins } = sideWins(played, sideCount());
  const best = Math.max(0, ...wins);
  const over =
    stopAfter ||
    voided >= 2 ||
    (groupLength === 'first2' && best >= 2) ||
    (groupLength === 'first3' && best >= 3) ||
    (groupLength === 'n5' && played.length >= 5) ||
    (groupLength === 'n10' && played.length >= 10);
  if (over) endGroup();
  else startRound();
}

function endGroup() {
  running = false;
  between = false;
  paused = false;
  clearTimeout(breakTimer);
  $('paused').hidden = true;
  scenes.fight.classList.remove('is-paused');
  runtime?.dispose();
  runtime = null;
  game = null;
  if (groupRounds().length === 0) {
    show('pick');
    drawPick();
    if (voided >= 2) note('有程序连着出错两次，这一组先停了，换一家再打');
    return;
  }
  showTable('group');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the round on its own, paced to the clock, rather than a few ticks per drawn frame: while a program is
 * thinking the game waits for it, and waiting until the next frame for every decision made six programs play
 * at under half speed. Here a decision is waited for only as long as it takes, and then play goes on at once.
 * If the programs cannot keep up, the game falls behind by at most MAX_OWED and then slows instead.
 */
async function pump() {
  if (pumping) return;
  pumping = true;
  let paced: Game | null = null;
  let owed = 0;
  let last = performance.now();
  let batch = last;
  try {
    while (running && !paused && !between && game && runtime) {
      const now = performance.now();
      if (game !== paced) {
        paced = game;
        owed = 0;
        last = now;
      }
      // At a higher speed the same game is simply owed more of itself for every second that passes.
      owed = Math.min(owed + ((now - last) / 1000) * speed, MAX_OWED * speed);
      last = now;
      if (owed < TICK) {
        await sleep(((TICK - owed) / speed) * 1000);
        batch = performance.now();
        continue;
      }
      const active = game;
      const players = runtime;
      const advanced = players.step(TICK);
      const events = active.drainEvents();
      handleEvents(events);
      const completed = recorder.observe(active, advanced ? TICK : 0, events);
      if (completed) {
        finishRound(active, completed);
        customNotes(players);
        break;
      }
      const failed = [...active.players].find(([, player]) => player.status === 'failed');
      if (failed) {
        console.warn(`${lineup[failed[0]].short} 的程序出错了：${failed[1].failure ?? '原因不明'}`);
        customNotes(players, [failed[0], failed[1].failure ?? '原因不明']);
        voidRound(`${lineup[failed[0]].short} 的程序出错了`);
        break;
      }
      if (advanced) owed -= TICK;
      else {
        await players.whenUnblocked();
        batch = performance.now();
      }
      // Catching up never holds the page for long: drawing and the programs' replies need turns too.
      if (performance.now() - batch > 12) {
        await sleep(0);
        batch = performance.now();
      }
    }
  } catch (error) {
    // Nothing should throw here, but a round frozen on air with no way on is worse than a round thrown away.
    console.error(error);
    if (running && !between) voidRound('这一局出了故障');
  } finally {
    pumping = false;
  }
}

function drawClock() {
  if (!game) return;
  const left = Math.max(0, Math.ceil(RULES.roundDuration + game.overtime - game.elapsed));
  const text = game.state === 'countdown' ? '准备' : `还剩 ${left} 秒`;
  const clock = $('fight-clock');
  if (clock.textContent !== text) clock.textContent = text;
  clock.dataset.late = String(left <= 10 && game.state === 'playing');
}

function frame(time: number) {
  if (game && !scenes.fight.hidden) {
    renderer.draw(game, time / 1000);
    drawClock();
  }
  requestAnimationFrame(frame);
}

// 玩家3's aim, drawn on the field in 玩家3's colour for the player and the viewers alike (the mouse itself is
// locked away, below): a ring where it is, a dashed line from the tank while it is far enough out to drive.
renderer.overlay = (ctx, field) => {
  const tank = mouseLink && field === game ? field.tanks[mouseLink.tank] : undefined;
  if (!mouseLink || !tank?.alive) return;
  const { x, y } = mouseLink.link.aim;
  // Against the edge of the map the aim may point past it; it is drawn on the edge, where it can be seen.
  const inside = (value: number, size: number) => Math.max(6, Math.min(size - 6, value));
  const ax = inside(tank.x + x, field.map.width),
    ay = inside(tank.y + y, field.map.height);
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = HUMANS[MOUSE_PLAYER - 1].color;
  if (Math.hypot(x, y) >= MOUSE_STOP) {
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(tank.x, tank.y);
    ctx.lineTo(ax, ay);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = 1;
  // A white rim under the ring, so it still shows lying on 玩家3's own purple tank (where it rests at a stop).
  ctx.beginPath();
  ctx.arc(ax, ay, 9, 0, Math.PI * 2);
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.lineWidth = 3;
  ctx.strokeStyle = HUMANS[MOUSE_PLAYER - 1].color;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(ax, ay, 2.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
};

// While someone plays with the mouse it stays locked in the game: the pointer is hidden and only moves the
// aim. Esc lets it go, as browsers always do, and the round waits; P plays on and locks it again. A pause or
// the end of the group lets it go too. Locking needs a click or a key, so it happens on 开打, on P, or on a
// click on the field.
const mouseLocked = () => document.pointerLockElement === stage;

function lockMouse() {
  if (!mousePlaying() || mouseLocked() || scenes.fight.hidden) return;
  const refused = () => toast('点一下战场，鼠标就回到游戏里', 4);
  try {
    const asked: unknown = stage.requestPointerLock();
    if (asked instanceof Promise) asked.catch(refused);
  } catch {
    refused();
  }
}

function unlockMouse() {
  if (document.pointerLockElement) document.exitPointerLock();
}

document.addEventListener('pointerlockchange', () => {
  // The mouse moved about outside the game meanwhile, or is about to: none of it is steering.
  forgetMovement();
  if (mouseLocked()) {
    toast('鼠标锁在游戏里了 · 按 Esc 放开鼠标（会暂停）', 4);
    return;
  }
  if (!scenes.fight.hidden && mousePlaying() && running && !paused) {
    togglePause();
    toast('鼠标放开了，先暂停 · 按 P 接着打', 4);
  }
});

function togglePause() {
  if (!running) return;
  paused = !paused;
  if (paused) unlockMouse();
  else lockMouse();
  scenes.fight.classList.toggle('is-paused', paused);
  // Between rounds there is nothing to freeze: the result simply stays up until space is pressed again,
  // for as long as the streamer wants to talk about it.
  $('paused').hidden = !paused || between;
  drawFightButtons();
  if (between) {
    clearTimeout(breakTimer);
    if (!paused) afterBreak();
    return;
  }
  if (!paused) void pump();
}

function stopPressed() {
  if (!running) return;
  if (!stopAfter) {
    stopAfter = true;
    drawFightButtons();
    return;
  }
  // Pressed again: stop now, and the unfinished round counts for nothing.
  endGroup();
}

$('pause').addEventListener('click', togglePause);
$('stop').addEventListener('click', stopPressed);

// ---------------------------------------------------------------- the table

function lineupWords(entries: readonly Entry[], groupOf: Mode): string {
  if (groupOf.melee) return entries.map((entry) => entry.label).join('、');
  return groupOf.sides
    .map((_, side) =>
      entries
        .filter((entry) => entry.side === side)
        .map((entry) => entry.label)
        .join(' + '),
    )
    .join(' 对 ');
}

function rowsMarkup(rows: readonly Standing[], night: boolean) {
  const places = ranks(rows);
  return rows
    .map((row, index) => {
      const who = fighter(row.key);
      const rank = places[index];
      const medal = rank <= 3 ? ` top top-${rank}` : '';
      return `<div class="rank-row${medal}" style="--i:${index}">
          <b class="rank-no">${rank}</b>
          <span class="rank-name">${chip(who.color)}${escapeHtml(who.model)}</span>
          <span class="rank-bar"><i style="--share:${(row.rating / 100).toFixed(3)}"></i><em>${row.rating.toFixed(1)}</em></span>
          <span class="rank-num">${row.average.toFixed(2)}</span>
          <span class="rank-num">${row.wins} / ${row.draws} / ${row.losses}</span>
          <span class="rank-num">${row.kills}</span>
          <span class="rank-num">${row.deaths}</span>
          <span class="rank-num">${row.points}</span>
          ${night ? `<span class="rank-num">${row.rounds}</span>` : ''}
        </div>`;
    })
    .join('');
}

const SCORING_NOTE =
  '得分：打死一个敌人 1 分；一局结束时只剩自己一队有车活着，这一队每家加 2 分；<br />打满时间还有几队活着、别的队已经被打光，活着的每家加 1 分。';
const COUNT_WORDS: Record<number, string> = { 2: '两辆', 3: '三辆', 4: '四辆', 5: '五辆' };

function setHeads(heads: readonly string[]) {
  $('table-head').innerHTML = heads.map((name) => `<span>${name}</span>`).join('');
}

/** The table of the group just played: every program in it, the team's two points given to each. */
function drawGroupTable() {
  const list = groupRounds();
  const rows = standings(list);
  scenes.table.dataset.kind = 'program';
  scenes.table.style.setProperty('--rows-total', String(rows.length));
  // One against one fits on a line by name; a bigger line-up is named by its format, and the boxes below
  // say who was on each side.
  const singles = !groupMode.melee && groupMode.sides.every((count) => count === 1);
  const named = groupMode.melee
    ? `${lineup.length} 车混战`
    : singles
      ? lineupWords(lineup, groupMode)
      : groupMode.name;
  $('table-kicker').textContent = `本组战绩 · 坦克大战`;
  $('table-title').textContent = `${named} · 共 ${list.length} 局`;
  $('table-tabs').hidden = true;
  $('table-sides').innerHTML = groupMode.melee ? '' : sidesMarkup(list);
  setHeads(['名次', '选手', '评分', '场均得分', '胜 / 平 / 负', '击杀', '阵亡', '总得分']);
  $('table-rows').innerHTML = rowsMarkup(rows, false);
  $('table-note').innerHTML = `${SCORING_NOTE}<br />评分 = 场均得分 ÷ 第一名的场均得分 × 100。`;
}

/** Who a board's row is, as it is shown: a program, or a team with what each of its programs killed. */
function rowName(row: BoardRow, kind: Board['kind']): string {
  const first = fighter(row.members[0].key);
  if (kind !== 'team') return `${chip(first.color)}${escapeHtml(first.model)}`;
  // A team of one program is that program, as the arena's teams were.
  if (row.members.length === 1)
    return `${chip(first.color)}${escapeHtml(first.model)}<small>${COUNT_WORDS[row.members[0].count] ?? ''}</small>`;
  return row.members
    .map((member) => {
      const who = fighter(member.key);
      const several = member.count > 1 ? `×${member.count}` : '';
      return `<span class="mate">${chip(who.color)}${escapeHtml(who.short)}${several}<small>${member.kills} 杀</small></span>`;
    })
    .join('<i class="plus">+</i>');
}

/** The same in plain words, for 战绩表.md. */
function rowWords(row: BoardRow, kind: Board['kind']): string {
  const first = fighter(row.members[0].key);
  if (kind !== 'team') return first.model;
  // A team of one tank, as the one of 一打一打二: just its name.
  if (row.members.length === 1 && row.members[0].count === 1) return first.model;
  if (row.members.length === 1)
    return `${first.model}（${COUNT_WORDS[row.members[0].count] ?? `${row.members[0].count} 辆`}）`;
  return row.members
    .map((member) => {
      const several = member.count > 1 ? `×${member.count}` : '';
      return `${fighter(member.key).short}${several} ${member.kills} 杀`;
    })
    .join(' + ');
}

/** The programs of one side of an opposition, a program driving several tanks named once: ["Opus ×2"]. */
function sideParts(keys: readonly string[]): { key: string; text: string }[] {
  return [...new Set(keys)].map((key) => {
    const count = keys.filter((other) => other === key).length;
    return { key, text: `${fighter(key).short}${count > 1 ? ` ×${count}` : ''}` };
  });
}

/** An opposition as it is shown: one program a side reads as a list, teams as "A + B 和 C + D". */
function metName(met: Met): string {
  if (met.sides.length === 0) return '自己打自己';
  const teams = met.sides.some((keys) => keys.length > 1);
  return met.sides
    .map((keys) =>
      sideParts(keys)
        .map(
          ({ key, text }) =>
            `<span class="mate">${chip(fighter(key).color)}${escapeHtml(text)}</span>`,
        )
        .join('<i class="plus">+</i>'),
    )
    .join(teams ? '<i class="plus">和</i>' : '<i class="apart"></i>');
}

/** The same in plain words, for 战绩表.md. */
function metWords(met: Met): string {
  if (met.sides.length === 0) return '自己打自己';
  const teams = met.sides.some((keys) => keys.length > 1);
  return met.sides
    .map((keys) =>
      sideParts(keys)
        .map(({ text }) => text)
        .join(' + '),
    )
    .join(teams ? ' 和 ' : '、');
}

/** Rows opened to show whom they have met, as "format:row"; they stay open while the night goes on. */
const openRows = new Set<string>();

/** Under an opened row: each opposition it met, with its numbers against that one under the same heads. */
function metMarkup(row: BoardRow): string {
  return `<div class="rank-mets" data-mets="${escapeHtml(row.id)}">${row.against
    .map(
      (met) => `<div class="rank-met">
          <i class="met-versus">对</i>
          <span class="met-name">${metName(met)}</span>
          <span class="rank-num">${(met.points / met.rounds).toFixed(2)}</span>
          <span class="rank-num">${met.wins} / ${met.draws} / ${met.losses}</span>
          <span class="rank-num">${met.kills}</span>
          <span class="rank-num">${met.deaths}</span>
          <span class="rank-num">${met.points}</span>
          <span class="rank-num">${met.rounds}</span>
        </div>`,
    )
    .join('')}</div>`;
}

function boardRowsMarkup(board: Board): string {
  const shown = board.rows.slice(0, BOARD_ROWS);
  const lines = shown.map((row, index) => {
    const medal = row.place !== null && row.place <= 3 ? ` top top-${row.place}` : '';
    const open = openRows.has(`${board.mode}:${row.id}`);
    const rating =
      row.rating === null
        ? `<span class="rank-wait">打满 ${MIN_ROUNDS} 局才排名</span>`
        : `<span class="rank-bar"><i style="--share:${(row.rating / 100).toFixed(3)}"></i><em>${row.rating.toFixed(1)}</em></span>`;
    return `<div class="rank-row${medal}${row.place === null ? ' unplaced' : ''}${open ? ' open' : ''}" data-row="${escapeHtml(row.id)}" style="--i:${index}">
        <b class="rank-no">${row.place ?? '–'}</b>
        <span class="rank-name">${rowName(row, board.kind)}<i class="caret"></i></span>
        ${rating}
        <span class="rank-num">${row.average.toFixed(2)}</span>
        <span class="rank-num">${row.wins} / ${row.draws} / ${row.losses}</span>
        <span class="rank-num">${row.kills}</span>
        <span class="rank-num">${row.deaths}</span>
        <span class="rank-num">${row.points}</span>
        <span class="rank-num">${row.rounds}</span>
      </div>${open ? metMarkup(row) : ''}`;
  });
  const left = board.rows.length - shown.length;
  if (left > 0)
    lines.push(
      `<p class="rows-more">还有 ${left} ${board.kind === 'team' ? '支队伍' : '家'}没列出，全部在 战绩表.md 里</p>`,
    );
  return lines.join('');
}

/** The first page of the night: each format's champion, or who leads while nobody has the rounds yet. */
function championRowsMarkup(all: readonly Board[]): string {
  return all
    .map((board, index) => {
      const top = champions(board);
      const shown = top[0] ?? board.rows[0];
      const who = top.length
        ? `${top.map((row) => `<span class="champ">${rowName(row, board.kind)}</span>`).join('')}${top.length > 1 ? '<small>并列</small>' : ''}`
        : `<span class="champ waiting">${rowName(shown, board.kind)}</span><small>暂时领先，打满 ${MIN_ROUNDS} 局才算</small>`;
      return `<div class="rank-row champ-row${top.length ? ' top top-1' : ' unplaced'}" data-page="${board.mode}" style="--i:${index}">
          <b class="champ-mode">${escapeHtml(modeOf(board.mode).name)}</b>
          <span class="rank-name">${who}</span>
          <span class="rank-num">${shown.average.toFixed(2)}</span>
          <span class="rank-num">${shown.wins} / ${shown.draws} / ${shown.losses}</span>
          <span class="rank-num">${shown.rounds}</span>
          <span class="rank-num">${board.rounds}</span>
        </div>`;
    })
    .join('');
}

/** The night: a page of champions, then a board for each format played, switched with the tabs or ← →. */
function drawNightTable() {
  const all = boards(rounds);
  const pages = ['champions', ...all.map((board) => board.mode)];
  if (!pages.includes(nightPage)) nightPage = 'champions';
  const board = all.find((candidate) => candidate.mode === nightPage);
  const table = scenes.table;
  table.dataset.kind = board ? board.kind : 'champions';
  $('table-kicker').textContent = `坦克大战 · ${sessionBase}`;
  $('table-sides').innerHTML = '';
  $('table-tabs').hidden = false;
  $('table-tabs').innerHTML = pages
    .map((page) => {
      const name = page === 'champions' ? '各项冠军' : modeOf(page).name;
      return `<button type="button" data-page="${page}" aria-pressed="${page === nightPage}">${escapeHtml(name)}</button>`;
    })
    .join('');
  if (!board) {
    table.style.setProperty('--rows-total', String(all.length));
    $('table-title').textContent = `今晚各项冠军 · 共 ${rounds.length} 局`;
    setHeads(['赛制', '冠军', '场均得分', '胜 / 平 / 负', '上场局数', '这项共打']);
    $('table-rows').innerHTML = championRowsMarkup(all);
    $('table-note').innerHTML =
      `每种赛制单独排名，都按场均得分排；打满 ${MIN_ROUNDS} 局才有名次。<br />二打几、三打三、三队的按队伍排；一打几只排单挑的那一方。`;
    return;
  }
  table.style.setProperty('--rows-total', String(Math.min(board.rows.length, BOARD_ROWS)));
  $('table-title').textContent = `${modeOf(board.mode).name}榜 · 共 ${board.rounds} 局`;
  setHeads([
    '名次',
    board.kind === 'team' ? '队伍' : board.kind === 'solo' ? '单挑方' : '选手',
    '评分',
    '场均得分',
    '胜 / 平 / 负',
    '击杀',
    '阵亡',
    '总得分',
    '局数',
  ]);
  $('table-rows').innerHTML = boardRowsMarkup(board);
  $('table-note').innerHTML = boardNote(board);
}

/** How a board's points are made and how it is ranked, said for the kind of board it is. */
function boardNote(board: Board): string {
  const format = modeOf(board.mode);
  const ranking = `按场均得分排，打满 ${MIN_ROUNDS} 局才有名次；评分 = 场均 ÷ 第一名 × 100。点一行，看它打过谁。`;
  if (board.kind === 'team') {
    const lasting = format.sides.length > 2 ? '打满时间还活着、别的队已经被打光，加 1 分。' : '';
    return `队伍得分：全队每打死一个敌人 1 分；一局结束时只剩自己一队有车活着，加 2 分；<br />${lasting}同一个组合算一支队，名字后面是各自打死的数。<br />${ranking}`;
  }
  if (board.kind === 'solo')
    return `得分：打死一个敌人 1 分；把对面全打光、自己还活着，加 2 分。只排单挑的那一方。<br />${ranking}`;
  const lasting = format.melee
    ? '<br />打满时间还有几家活着、别家已经被打光，活着的各加 1 分。'
    : '';
  return `得分：打死一个敌人 1 分；一局结束时只剩自己还活着，加 2 分。${lasting}<br />${ranking}`;
}

/** Shows the group's table or the night's. `arrive` plays the rows coming in; a change of page does not. */
function showTable(view: 'group' | 'night', arrive = true) {
  // Coming from the group just played, the night opens on that format's board.
  if (view === 'night' && tableView === 'group' && !scenes.table.hidden && lineup.length)
    nightPage = groupMode.key;
  tableView = view;
  const night = view === 'night';
  const table = scenes.table;
  table.dataset.view = view;
  if (night) drawNightTable();
  else drawGroupTable();
  $('again').hidden = night || lineup.length === 0;
  $('toggle-night').textContent = night
    ? lineup.length && groupRounds().length
      ? '本组战绩（N）'
      : '回到选人（N）'
    : '今晚总榜（N）';
  disarmFresh();
  $('fresh').hidden = !night || rounds.length === 0;
  show('table');
  // Rows come in from the bottom up and the bars grow, as on the arena's final table.
  table.classList.remove('play');
  if (arrive) {
    void table.offsetWidth;
    table.classList.add('play');
  }
}

/** Another page of the night: a tab or a champion's row clicked, or ← → pressed. */
function turnNightPage(to: string | number) {
  if (tableView !== 'night') return;
  if (typeof to === 'string') nightPage = to;
  else {
    const pages = ['champions', ...boards(rounds).map((board) => board.mode)];
    const at = pages.indexOf(nightPage) + to;
    nightPage = pages[(at + pages.length) % pages.length];
  }
  showTable('night', false);
}

for (const id of ['table-tabs', 'table-rows'])
  $(id).addEventListener('click', (event) => {
    const page = ((event.target as HTMLElement).closest('[data-page]') as HTMLElement | null)
      ?.dataset.page;
    if (page) turnNightPage(page);
  });

// A click on a board's row opens it to show whom it has met, and another closes it. Several can be open at
// once, which is the point: the one who beat five of the weakest beside the one who met five of the strongest.
$('table-rows').addEventListener('click', (event) => {
  if (tableView !== 'night') return;
  const id = ((event.target as HTMLElement).closest('[data-row]') as HTMLElement | null)?.dataset
    .row;
  if (!id) return;
  const name = `${nightPage}:${id}`;
  if (!openRows.delete(name)) openRows.add(name);
  showTable('night', false);
  // With many rows open the list is longer than the page: keep what was just opened in sight.
  const opened = [...$('table-rows').querySelectorAll<HTMLElement>('[data-mets]')].find(
    (element) => element.dataset.mets === id,
  );
  opened?.scrollIntoView({ block: 'nearest' });
});

function sidesMarkup(list: readonly RoundRecord[]) {
  const sides = sideCount();
  const { wins, draws } = sideWins(list, sides);
  const best = Math.max(...wins);
  const boxes = Array.from({ length: sides }, (_, side) => {
    const members = lineup.filter((entry) => entry.side === side);
    const mark = flagged(groupMode) ? flag(side) : chip(members[0]?.color ?? '#888');
    const names = members
      .map((entry) => `<span>${chip(entry.color)}${escapeHtml(entry.label)}</span>`)
      .join('');
    const lead =
      wins[side] === best && best > 0 && wins.filter((count) => count === best).length === 1;
    return `<div class="side-result${lead ? ' lead' : ''}">
        <h3>${mark}${escapeHtml(sideName(groupMode, lineup, side))}<b>${wins[side]}</b></h3>
        ${members.length > 1 ? `<p>${names}</p>` : ''}
      </div>`;
  });
  return `${boxes.join('')}${draws ? `<div class="side-result draws"><h3>平局<b>${draws}</b></h3></div>` : ''}`;
}

$('again').addEventListener('click', () => {
  if (!lineup.length) return;
  stopAfter = false;
  voided = 0;
  // A best-of that is already decided would stop again after one round; carrying on means no limit.
  groupLength = 'open';
  show('fight');
  startRound();
});
$('repick').addEventListener('click', () => {
  show('pick');
  drawPick();
});
$('toggle-night').addEventListener('click', () => {
  if (tableView === 'group') showTable('night');
  else if (lineup.length && groupRounds().length) showTable('group');
  else {
    show('pick');
    drawPick();
  }
});

// "清零，新开一场": the night's table starts again from nothing, for when the rounds so far were a rehearsal.
// Nothing is deleted; the new rounds go into a folder of their own (…-2, …-3). It takes two clicks.
let freshArmed = 0;

function disarmFresh() {
  clearTimeout(freshArmed);
  freshArmed = 0;
  $('fresh').textContent = '清零，新开一场';
}

async function sessionNames(): Promise<string[]> {
  const response = await fetch(`${API}/sessions?base=${encodeURIComponent(sessionBase)}`, {
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(String(response.status));
  return ((await response.json()) as { sessions?: string[] }).sessions ?? [];
}

async function startFreshSession() {
  let next: string;
  try {
    const taken = new Set([...(await sessionNames()), session]);
    let number = 2;
    while (taken.has(`${sessionBase}-${number}`)) number++;
    next = `${sessionBase}-${number}`;
    // Writing its (empty) tables makes the folder, so reopening the page carries on with the new one.
    await post('table', { session: next, markdown: tablesMarkdown([], next) });
  } catch {
    $('fresh').textContent = '没连上页面服务，没开成';
    return;
  }
  session = next;
  rounds = [];
  group = 0;
  lineup = [];
  show('pick');
  drawPick();
  note('新的一场开始了，总榜从零算；之前的成绩还留在文件夹里');
}

$('fresh').addEventListener('click', () => {
  if (!freshArmed) {
    $('fresh').textContent = '再点一次：总榜清零';
    freshArmed = window.setTimeout(disarmFresh, 4000);
    return;
  }
  disarmFresh();
  void startFreshSession();
});

/** Every table of the night as Markdown, written to 战绩表.md after each round. */
function tablesMarkdown(all: readonly RoundRecord[] = rounds, name = session): string {
  const head =
    '| 名次 | 选手 | 评分 | 场均得分 | 胜/平/负 | 击杀 | 阵亡 | 总得分 | 上场局数 |\n|---|---|---|---|---|---|---|---|---|';
  const table = (list: readonly RoundRecord[]) => {
    const rows = standings(list);
    const places = ranks(rows);
    return [
      head,
      ...rows.map(
        (row, index) =>
          `| ${places[index]} | ${fighter(row.key).model} | ${row.rating.toFixed(1)} | ${row.average.toFixed(2)} | ${row.wins}/${row.draws}/${row.losses} | ${row.kills} | ${row.deaths} | ${row.points} | ${row.rounds} |`,
      ),
    ].join('\n');
  };
  const night = boards(all);
  const wdl = (row: BoardRow) => `${row.wins}/${row.draws}/${row.losses}`;
  const lines = [
    `# 战绩 ${name}`,
    '',
    '得分：打死一个敌人 1 分；一局结束时只剩自己一队有车活着，这一队每家加 2 分；打满时间还有几队活着、别的队已经被打光，活着的每家加 1 分。评分 = 场均得分 ÷ 第一名的场均得分 × 100。',
    '',
    `每种赛制单独排名，都按场均得分排，打满 ${MIN_ROUNDS} 局才有名次。二打几、三打三、三队的按队伍排（同一个组合算一支队，得分是全队的）；一打几只排单挑的那一方。`,
    '',
    `## 今晚各项冠军（共 ${all.length} 局）`,
    '',
    '| 赛制 | 冠军 | 场均得分 | 胜/平/负 | 上场局数 | 这项共打 |\n|---|---|---|---|---|---|',
    ...night.map((board) => {
      const top = champions(board);
      const shown = top[0] ?? board.rows[0];
      const who = top.length
        ? top.map((row) => rowWords(row, board.kind)).join('、')
        : `（还没人打满 ${MIN_ROUNDS} 局，暂时领先：${rowWords(shown, board.kind)}）`;
      return `| ${modeOf(board.mode).name} | ${who} | ${shown.average.toFixed(2)} | ${wdl(shown)} | ${shown.rounds} | ${board.rounds} |`;
    }),
  ];
  for (const board of night) {
    const unit = board.kind === 'team' ? '队伍' : board.kind === 'solo' ? '单挑方' : '选手';
    lines.push(
      '',
      `## ${modeOf(board.mode).name}榜（${board.rounds} 局）`,
      '',
      `| 名次 | ${unit} | 评分 | 场均得分 | 胜/平/负 | 击杀 | 阵亡 | 总得分 | 局数 |\n|---|---|---|---|---|---|---|---|---|`,
      ...board.rows.map(
        (row) =>
          `| ${row.place ?? '不排'} | ${rowWords(row, board.kind)} | ${row.rating === null ? '—' : row.rating.toFixed(1)} | ${row.average.toFixed(2)} | ${wdl(row)} | ${row.kills} | ${row.deaths} | ${row.points} | ${row.rounds} |`,
      ),
      '',
      '打过谁（每批对手：局数，胜/平/负，场均得分）：',
      '',
      ...board.rows.map(
        (row) =>
          `- ${rowWords(row, board.kind)}：${row.against
            .map(
              (met) =>
                `对 ${metWords(met)} ${met.rounds} 局 ${met.wins}/${met.draws}/${met.losses} 场均 ${(met.points / met.rounds).toFixed(2)}`,
            )
            .join('；')}`,
      ),
    );
  }
  for (const number of [...new Set(all.map((round) => round.group))]) {
    const list = all.filter((round) => round.group === number);
    const first = list[0];
    const groupOf = modeOf(first.mode);
    const entries = first.seats.map((seat) => ({
      key: seat.key,
      side: seat.side,
      color: '',
      label: seat.label,
      short: seat.label,
    }));
    const sides = groupOf.melee ? entries.length : groupOf.sides.length;
    const { wins, draws } = sideWins(list, sides);
    const score = Array.from(
      { length: sides },
      (_, side) => `${sideName(groupOf, entries, side)} ${wins[side]}`,
    ).join('，');
    lines.push(
      '',
      `## 第 ${number} 组：${groupOf.name} · ${lineupWords(entries, groupOf)}（${list.length} 局）`,
      '',
      `胜局：${score}${draws ? `，平 ${draws}` : ''}`,
      '',
      table(list),
      '',
      '逐局：',
      '',
      ...list.map((round) => {
        const outlasted = outlasting(round);
        const result = outlasted
          ? `时间到，${outlasted.map((side) => sideName(groupOf, entries, side)).join('、')} 活到最后`
          : round.survivor === null
            ? '平'
            : `${sideName(groupOf, entries, round.survivor)} 胜`;
        return `- 第 ${round.id} 局 ${round.seconds} 秒${round.overtime ? `（加时 ${round.overtime} 秒）` : ''} ${result}${round.feed.length ? `：${round.feed.join('，')}` : ''}${round.misses ? `（决策超时 ${round.misses} 次）` : ''}`;
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- keys and start

addEventListener('keydown', (event) => {
  const field = !scenes.fight.hidden;
  // Tab would walk the keyboard onto a button, and the next space or enter would press it.
  if (event.code === 'Tab' && !(event.target instanceof HTMLInputElement)) event.preventDefault();
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
  // Writing 接下来 or a name: every letter belongs to the text (their own handlers stop them; this is the
  // safety net).
  if (
    event.target instanceof HTMLTextAreaElement ||
    event.target instanceof HTMLInputElement ||
    !nextEdit.hidden
  )
    return;
  if (field && event.code === 'KeyP') {
    togglePause();
    return;
  }
  // People are playing: the keyboard is theirs, and none of the streamer's other keys may go off under a
  // player's fingers (M is beside 玩家2's keys, R beside 玩家1's). Pausing with P gives them all back.
  if (field && peoplePlaying() && running && !paused) {
    if (isPlayerKey(event.code)) event.preventDefault();
    return;
  }
  // A player's last shots, enter for 玩家2, can land on the table or the picking screen as it comes up.
  if (event.code === 'Enter' && field === false && performance.now() - shownAt < 1500) {
    event.preventDefault();
    return;
  }
  if (event.code === 'KeyM') {
    sound.enabled = !sound.enabled;
    if (sound.enabled) sound.unlock();
    toast(sound.enabled ? '声音：开' : '声音：关');
    return;
  }
  if (event.code === 'KeyR') {
    const hide = !stage.classList.contains('buttons-hidden');
    setButtonsHidden(hide);
    toast(hide ? '按钮：不显示（R 恢复）' : '按钮：显示');
    return;
  }
  if (!scenes.fight.hidden) {
    if (event.code === 'Space') {
      event.preventDefault();
      // With people playing, space is 玩家1's fire even in a pause: only P carries on.
      if (!peoplePlaying()) togglePause();
    } else if (event.code === 'KeyS') stopPressed();
    else if (event.code === 'KeyW') {
      // Without this the W itself would land in the box that just took the keyboard.
      event.preventDefault();
      editNext();
    } else if (event.code === 'KeyT') addOvertime();
    else if (event.code === 'ArrowUp' || event.code === 'ArrowDown') {
      event.preventDefault();
      stepSpeed(event.code === 'ArrowUp' ? 1 : -1);
    } else if (/^(Digit|Numpad)[123]$/.test(event.code)) setSpeed(Number(event.code.slice(-1)));
  } else if (!scenes.pick.hidden) {
    if (event.code === 'Enter') {
      event.preventDefault();
      startGroup();
    } else if (event.code === 'Escape') {
      toggleGroup(null);
      toggleVersions(null);
    }
  } else if (!scenes.table.hidden) {
    if (event.code === 'Enter') {
      // Without this, enter would also press whichever button was clicked last.
      event.preventDefault();
      if (!$('again').hidden) $('again').click();
    } else if (event.code === 'Escape') $('repick').click();
    else if (event.code === 'KeyN') $('toggle-night').click();
    else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
      event.preventDefault();
      turnNightPage(event.code === 'ArrowRight' ? 1 : -1);
    }
  }
});
// A clicked button keeps the keyboard, and space or enter would then press it again on top of what the
// key is for here. Buttons give the keyboard back at once.
addEventListener('click', (event) => {
  (event.target as HTMLElement).closest('button')?.blur();
});
addEventListener('resize', fit);
addEventListener('pagehide', () => runtime?.dispose());
// A slip of the right button would put the browser's menu on air.
addEventListener('contextmenu', (event) => event.preventDefault());
// Someone on the mouse is playing: a click is a shot, never a press of whatever is under the pointer (the
// pause and stop buttons over the field, 接下来 beside it). Pausing with P gives clicks back. Their last shots
// can land on the table or the picking screen as it comes up, so clicks wait a moment there as enter does.
// humans.ts reads the buttons on the window itself, which still sees every press.
const clicksBelongToPlayers = () =>
  mousePlaying() && (scenes.fight.hidden ? performance.now() - shownAt < 1500 : !paused);
for (const type of [
  'pointerdown',
  'mousedown',
  'mouseup',
  'click',
  'auxclick',
  'dblclick',
] as const)
  addEventListener(
    type,
    (event) => {
      if (!clicksBelongToPlayers()) return;
      event.preventDefault();
      event.stopPropagation();
      // The mouse got out of the game somehow (locking was refused): a click on the field puts it back.
      if (event.type === 'pointerdown' && !scenes.fight.hidden) lockMouse();
    },
    true,
  );
// The pause and stop buttons sit over the field, so they show only while the mouse is moving, but not
// while it is a player's.
let pointerTimer = 0;
addEventListener('pointermove', () => {
  // Not locked in (refused, or not yet clicked back): the pointer shows as a cross so it can be found and
  // clicked back onto the field.
  stage.classList.toggle(
    'mouse-free',
    !scenes.fight.hidden && mousePlaying() && !paused && !mouseLocked(),
  );
  if (!scenes.fight.hidden && mousePlaying() && !paused) {
    stage.classList.remove('pointer-active');
    return;
  }
  stage.classList.add('pointer-active');
  clearTimeout(pointerTimer);
  pointerTimer = window.setTimeout(() => stage.classList.remove('pointer-active'), 2500);
});
// R puts the streamer's buttons away for good (pause and stop, overtime and speed), and R again brings them
// back. Every key works all the same. Remembered on this computer, so a reload keeps them away.
const HIDE_BUTTONS = 'tank-stream-hide-buttons';
function setButtonsHidden(hide: boolean) {
  stage.classList.toggle('buttons-hidden', hide);
  try {
    localStorage.setItem(HIDE_BUTTONS, hide ? '1' : '');
  } catch {
    /* Only a convenience. */
  }
}
try {
  stage.classList.toggle('buttons-hidden', localStorage.getItem(HIDE_BUTTONS) === '1');
} catch {
  /* Shown, as before. */
}

// 接下来, the column right of the field: the match-ups still to come. W on the field turns the column
// into a text box, one match-up a line; Esc, or clicking anywhere else, puts it up. The round goes on
// meanwhile, and no other key does anything while the box is open, so typing S or a space stops nothing.
// Remembered on this computer, so a reload keeps the list.
const NEXT = 'tank-stream-next';
const nextColumn = $('next');
const nextList = $('next-list');
const nextEdit = $<HTMLTextAreaElement>('next-edit');
let nextLines: string[] = [];
try {
  nextLines = JSON.parse(localStorage.getItem(NEXT) ?? '[]') as string[];
  if (!Array.isArray(nextLines)) nextLines = [];
} catch {
  nextLines = [];
}

function renderNext() {
  nextList.innerHTML = nextLines.length
    ? nextLines
        .map((line, index) => `<li><b>${index + 1}</b><span>${escapeHtml(line)}</span></li>`)
        .join('')
    : '<li class="empty">等弹幕点将</li>';
}

function editNext() {
  if (!nextEdit.hidden) return;
  // Keys held as the box opens would be let go inside it, unseen: a tank must not keep driving on them.
  releaseKeys();
  nextEdit.value = nextLines.length ? `${nextLines.join('\n')}\n` : '';
  nextList.hidden = true;
  nextEdit.hidden = false;
  nextColumn.classList.add('editing');
  nextEdit.focus();
  nextEdit.setSelectionRange(nextEdit.value.length, nextEdit.value.length);
  // No hint in the corner: it sat on the field.
}

function finishNext() {
  if (nextEdit.hidden) return;
  nextLines = nextEdit.value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  try {
    localStorage.setItem(NEXT, JSON.stringify(nextLines));
  } catch {
    /* It still shows until the page reloads. */
  }
  nextEdit.hidden = true;
  nextList.hidden = false;
  nextColumn.classList.remove('editing');
  renderNext();
  nextEdit.blur();
}

nextEdit.addEventListener('keydown', (event) => {
  // The page's own keys must not see what is typed here. Esc while the input method is still choosing a
  // word only closes its list.
  event.stopPropagation();
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    finishNext();
  }
});
nextEdit.addEventListener('blur', finishNext);
// A click on the column opens it too, which is the way while people are playing and W is 玩家1's.
nextColumn.addEventListener('click', editNext);
renderNext();

async function load() {
  try {
    // The newest session of the night: the date's own, or the last one "新开一场" made.
    const names = await sessionNames();
    if (names.length) session = names[names.length - 1];
    const response = await fetch(`${API}?session=${encodeURIComponent(session)}`, {
      cache: 'no-store',
    });
    if (response.ok) rounds = ((await response.json()) as { rounds: RoundRecord[] }).rounds ?? [];
  } catch {
    note('读不到今晚的记录，这次打的局照样会存');
  }
  group = Math.max(0, ...rounds.map((round) => round.group));
  loaded = true;
  drawPick();
}

// ?debug=1: the round's clock and each program's decision counts, for checking the computer keeps up; and
// streamFail(tank) breaks a program on purpose, to see the round thrown away and played again.
if (params.has('debug'))
  Object.assign(window, {
    streamDebug: () => ({
      session,
      elapsed: game?.elapsed ?? 0,
      state: game?.state,
      rounds: rounds.length,
      voided,
      decisions: runtime ? [...runtime.statistics.entries()] : [],
      tanks: game?.tanks.map((tank) => [Math.round(tank.x), Math.round(tank.y), tank.alive]),
    }),
    streamFail: (tank = 0) => game?.playerFailed(tank, '测试：故意弄坏'),
  });

loadPrefs();
fit();
drawPick();
void load();
requestAnimationFrame(frame);
