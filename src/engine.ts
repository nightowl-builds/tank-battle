// Pure simulation: no DOM, canvas, audio, or frame-rate dependent movement.
import {
  tankWall,
  tankWallContact,
  tankWallContacts,
  TRACK_SPACING,
  TANK_BOUND_RADIUS,
  tanksOverlap,
  sweepTank,
  muzzlePosition,
  SHELL_RADIUS,
} from './geometry.ts';
import { angleDiff, clamp, distance } from './math.ts';
import { hasBot } from './bots/index.ts';
import { CONTESTANTS } from './contestants.ts';
import { observeWorld } from './players/observation.ts';
import { frameFor } from './players/sight.ts';
import { magnetSteer, spinOf } from './magnet.ts';
import { validateProfile } from './players/profile.ts';
import { randomGenerator } from './random.ts';
import {
  CELL,
  SHELL_SPEED,
  SHELL_LIFETIME,
  RULES,
  MAX_OVERTIME,
  CONTEST_PROFILE,
  POWERUP_SPAWN,
  POWER_TIME,
  WEAPONS,
  DEFENCES,
  KIT,
  ammoRefillInterval,
  drawPowerup,
} from './rules.ts';
import { cellAt, findPath, firstWall, lineOfSight, predictShot } from './queries.ts';
import type {
  ControlStamp,
  DecisionEnvelope,
  PlayerState,
  WorldFrame,
} from './players/connection.ts';
import type { PlayerProfile } from './players/types.ts';
import { HUMAN_PROFILE } from './players/player.ts';
import type { BotContext } from './bots/types.ts';
import type {
  Beam,
  Bullet,
  Cell,
  GameConfig,
  GameEvent,
  GameMap,
  GameState,
  MapSize,
  MazeDensity,
  Particle,
  PlayerSlot,
  Point,
  Mine,
  Powerup,
  ReadonlyGameMap,
  Seed,
  ShotPrediction,
  ShotScene,
  ShotTank,
  Tank,
  Track,
  Wall,
} from './types.ts';

export { clamp, angleDiff, distance } from './math.ts';
export { CELL, PLAYER_SPEED, SHELL_SPEED, SHELL_LIFETIME } from './rules.ts';
export { randomGenerator } from './random.ts';
export { cellAt, neighbors, findPath, firstWall } from './queries.ts';
export const COLORS = CONTESTANTS.map((contestant) => contestant.color);
export const NAMES = CONTESTANTS.map((contestant) => contestant.name);
export const DEFAULT_CONFIG: GameConfig = {
  players: [{ kind: 'human' }, { kind: 'bot', botId: 'medium' }, { kind: 'bot', botId: 'medium' }],
  size: 'classic',
  density: 'balanced',
  target: 5,
  powerups: true,
};

/**
 * Normalize untrusted saved settings into a fresh 2–6 tank roster with at most one human.
 * Explicit rosters take precedence over legacy opponent settings; invalid bots become Medium.
 */
export function validateGameConfig(value: unknown): GameConfig {
  const source: Record<string, unknown> =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value } : {};
  const raw: Record<string, unknown> = {
    ...DEFAULT_CONFIG,
    ...source,
  };
  let slots: unknown[] = DEFAULT_CONFIG.players;
  if ('players' in source) {
    slots = Array.isArray(source.players) ? source.players : DEFAULT_CONFIG.players;
  } else if ('opponents' in source || 'difficulties' in source) {
    // Read v1 preferences, then persist only the normalized roster representation.
    const count = clamp(
      Math.round(Number('opponents' in source ? source.opponents : 2) || 1),
      1,
      5,
    );
    const ids: unknown[] = Array.isArray(raw.difficulties) ? raw.difficulties : [];
    slots = [
      { kind: 'human' },
      ...Array.from({ length: count }, (_, i) => ({ kind: 'bot', botId: ids[i] })),
    ];
  }
  let hasHuman = false;
  const players = Array.from({ length: clamp(slots.length, 2, 6) }, (_, i): PlayerSlot => {
    const slot = slots[i];
    if (typeof slot === 'object' && slot !== null && 'kind' in slot) {
      if (slot.kind === 'human' && !hasHuman) {
        hasHuman = true;
        return { kind: 'human' };
      }
      if (slot.kind === 'bot' && 'botId' in slot && hasBot(slot.botId)) {
        return { kind: 'bot', botId: slot.botId };
      }
    }
    return { kind: 'bot', botId: 'medium' };
  });
  const target = Number(raw.target);
  const teams = Array.isArray(raw.teams) ? raw.teams : null;
  const validTeams =
    teams !== null &&
    teams.length === players.length &&
    teams.every((team) => Number.isInteger(team) && team >= 0 && team < 6) &&
    new Set(teams).size > 1;
  return {
    ...(raw.contest === true ? { contest: true } : {}),
    ...(validTeams ? { teams: [...(teams as number[])] } : {}),
    players,
    target: target === 0 || target === 3 || target === 5 || target === 10 ? target : 5,
    size:
      raw.size === 'compact' ||
      raw.size === 'classic' ||
      raw.size === 'large' ||
      raw.size === 'wide'
        ? raw.size
        : 'classic',
    density:
      raw.density === 'open' || raw.density === 'balanced' || raw.density === 'dense'
        ? raw.density
        : 'balanced',
    powerups: Boolean(raw.powerups),
  };
}

/** Build a connected seeded maze; density adds openings after constructing a spanning tree. */
export function generateMap(
  size: MapSize = 'classic',
  density: MazeDensity = 'balanced',
  seed: Seed = String(Date.now()),
): GameMap {
  seed = String(seed).toUpperCase();
  const [cols, rows] = { compact: [10, 7], classic: [12, 8], large: [15, 10], wide: [20, 10] }[
    size
  ] || [12, 8];
  const rng = randomGenerator(seed);
  const cells: Cell[] = Array.from({ length: cols * rows }, (_, id) => ({
    id,
    x: id % cols,
    y: Math.floor(id / cols),
    walls: [true, true, true, true],
  }));
  const around = (cell: Cell) =>
    [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ]
      .map(([dx, dy], d) => ({ d, cell: cells[(cell.y + dy) * cols + cell.x + dx] }))
      .filter(({ cell: c }) => c && Math.abs(c.x - cell.x) + Math.abs(c.y - cell.y) === 1);
  const visited = new Set([0]);
  const stack = [cells[0]];
  while (stack.length) {
    const current = stack[stack.length - 1];
    const options = around(current).filter((o) => !visited.has(o.cell.id));
    if (!options.length) {
      stack.pop();
      continue;
    }
    const next = options[Math.floor(rng() * options.length)];
    current.walls[next.d] = false;
    next.cell.walls[(next.d + 2) % 4] = false;
    visited.add(next.cell.id);
    stack.push(next.cell);
  }
  const openness = { open: 0.65, balanced: 0.3, dense: 0.08 }[density] ?? 0.3;
  for (const cell of cells) {
    for (const { d, cell: next } of around(cell)) {
      if ((d === 1 || d === 2) && cell.walls[d] && rng() < openness) {
        cell.walls[d] = false;
        next.walls[(d + 2) % 4] = false;
      }
    }
  }
  const walls: Wall[] = [];
  const add = (x1: number, y1: number, x2: number, y2: number, border = false) =>
    walls.push({
      x1,
      y1,
      x2,
      y2,
      x: Math.min(x1, x2) - 3,
      y: Math.min(y1, y2) - 3,
      w: Math.abs(x2 - x1) + 6,
      h: Math.abs(y2 - y1) + 6,
      border,
    });
  for (const c of cells) {
    if (c.walls[0]) add(c.x * CELL, c.y * CELL, (c.x + 1) * CELL, c.y * CELL, c.y === 0);
    if (c.walls[3]) add(c.x * CELL, c.y * CELL, c.x * CELL, (c.y + 1) * CELL, c.x === 0);
    if (c.x === cols - 1) add(cols * CELL, c.y * CELL, cols * CELL, (c.y + 1) * CELL, true);
    if (c.y === rows - 1) add(c.x * CELL, rows * CELL, (c.x + 1) * CELL, rows * CELL, true);
  }
  return {
    cols,
    rows,
    width: cols * CELL,
    height: rows * CELL,
    cells,
    walls,
    seed: String(seed).toUpperCase(),
  };
}

/**
 * Authoritative, DOM-free match state. Controllers submit commands; update() never runs AI.
 * Positions use world pixels, dt uses seconds, and the browser runtime normally steps at 120 Hz.
 */
export class Game {
  events: GameEvent[] = [];
  config: GameConfig;
  rng: () => number;
  /** Match-long round wins, indexed by roster/tank ID. */
  scores: number[];
  /** Match-long opponent eliminations, separate from each Tank's per-round kills. */
  kills: number[];
  round = 0;
  state: GameState = 'ready';
  resumeState: GameState = 'playing';
  particles: Particle[] = [];
  tracks: Track[] = [];
  shake = 0;
  // prepareRound initializes the map before the constructor returns.
  map!: GameMap;
  tanks: Tank[] = [];
  /** Connection status and profiles only; bot instances belong to their worker realms. */
  players = new Map<number, PlayerState>();
  generation = 0;
  epoch = 0;
  tick = 0;
  private readonly pendingDecisions = new Map<number, DecisionEnvelope>();
  private readonly observationRandom = new Map<number, () => number>();
  bullets: Bullet[] = [];
  powerups: Powerup[] = [];
  mines: Mine[] = [];
  beams: Beam[] = [];
  elapsed = 0;
  /** Seconds added to this round's time limit (the live stream's 加时); zero everywhere else. */
  overtime = 0;
  powerTimer: number = POWERUP_SPAWN.first;
  settleTimer: number | null = null;
  winner: Tank | null = null;
  timer = 0;
  lastCount = -1;

  constructor(config: Partial<GameConfig> = DEFAULT_CONFIG, seed?: Seed) {
    this.events = [];
    this.config = this.validateConfig(config);
    this.rng = randomGenerator(seed ?? Date.now());
    this.scores = Array(this.config.players.length).fill(0);
    this.kills = Array(this.config.players.length).fill(0);
    this.round = 0;
    this.state = 'ready';
    this.particles = [];
    this.tracks = [];
    this.shake = 0;
    this.prepareRound(seed);
  }
  validateConfig(config: unknown): GameConfig {
    return validateGameConfig(config);
  }
  /** The configured human slot, or null for spectator matches; slot zero has no special role. */
  get humanId(): number | null {
    const id = this.config.players.findIndex((slot) => slot.kind === 'human');
    return id === -1 ? null : id;
  }
  /** The last 20 seconds of each round allow firing without spending reserve ammunition. */
  get infiniteAmmo(): boolean {
    return this.elapsed + 1e-9 >= RULES.roundDuration - RULES.infiniteAmmoDuration;
  }
  /**
   * Lets this round run longer (the live stream's 加时). Only while it is being played and still undecided:
   * once one team is left the round is settling for its winner, and more time would change nothing.
   */
  addOvertime(seconds: number): boolean {
    if (this.state !== 'playing' || !(seconds > 0)) return false;
    if (this.overtime + seconds > MAX_OVERTIME) return false;
    const teams = new Set(this.tanks.filter((tank) => tank.alive).map((tank) => tank.team));
    if (teams.size <= 1) return false;
    this.overtime += seconds;
    // The time may have run out a moment ago, with the round already settling to its end.
    if (this.elapsed < RULES.roundDuration + this.overtime) this.settleTimer = null;
    return true;
  }
  emit(event: GameEvent) {
    this.events.push(event);
  }
  /** Consume UI/audio notifications without calling browser code inside simulation updates. */
  drainEvents() {
    const events = this.events;
    this.events = [];
    return events;
  }
  seed() {
    return Math.floor(this.rng() * 2176782336)
      .toString(36)
      .padStart(6, '0')
      .toUpperCase();
  }
  /** Rebuild round entities and invalidate old controls while retaining match scores and kills. */
  prepareRound(seed?: Seed) {
    this.generation++;
    this.invalidateControls();
    this.tick = 0;
    this.observationRandom.clear();
    this.players = new Map();
    this.map = generateMap(this.config.size, this.config.density, seed ?? this.seed());
    this.bullets = [];
    this.powerups = [];
    this.mines = [];
    this.beams = [];
    this.particles = [];
    this.tracks = [];
    this.elapsed = 0;
    this.overtime = 0;
    this.powerTimer = POWERUP_SPAWN.first;
    this.settleTimer = null;
    this.shake = 0;
    const spawnCells = [];
    const first = Math.floor(this.rng() * this.map.cells.length);
    spawnCells.push(first);
    while (spawnCells.length < this.config.players.length) {
      let best = -1,
        score = -1;
      for (let id = 0; id < this.map.cells.length; id++) {
        if (spawnCells.includes(id)) continue;
        const cell = this.map.cells[id];
        const separation = Math.min(
          ...spawnCells.map((s) => {
            const c = this.map.cells[s];
            return Math.hypot(cell.x - c.x, cell.y - c.y);
          }),
        );
        const value = separation + this.rng() * 0.4;
        if (value > score) {
          best = id;
          score = value;
        }
      }
      spawnCells.push(best);
    }
    this.tanks = spawnCells.map((id, i) => {
      const c = this.map.cells[id];
      return {
        id: i,
        name: this.config.players[i].kind === 'human' ? 'You' : NAMES[i],
        color: COLORS[i],
        team: this.config.teams?.[i] ?? i,
        x: (c.x + 0.5) * CELL,
        y: (c.y + 0.5) * CELL,
        angle: -Math.PI / 2 + this.rng() * Math.PI * 2,
        alive: true,
        cooldown: 0.4,
        ammo: RULES.maxAmmo,
        ammoProgress: 0,
        shield: false,
        power: null,
        powerTime: 0,
        powerShots: 0,
        vx: 0,
        vy: 0,
        tread: 0,
        leftTread: 0,
        rightTread: 0,
        steer: 0,
        throttle: 0,
        fire: false,
        stuck: 0,
        previousX: 0,
        previousY: 0,
        kills: 0,
        controller: { ...this.config.players[i] },
      };
    });
    for (const tank of this.tanks) {
      this.players.set(tank.id, {
        status: 'connecting',
        profile: tank.controller.kind === 'human' ? HUMAN_PROFILE : null,
        sequence: 0,
        observationTick: -1,
      });
    }
    this.emit({ type: 'map' });
  }
  /** Begin a new match, preserving the ready-state preview maze and clearing all match totals. */
  start() {
    if (this.state !== 'ready') this.prepareRound();
    this.scores.fill(0);
    this.kills.fill(0);
    for (const tank of this.tanks) tank.kills = 0;
    this.round = 1;
    this.beginCountdown();
    this.emit({ type: 'score' });
  }
  beginCountdown() {
    this.invalidateControls();
    this.state = 'countdown';
    this.timer = 2.4;
    this.lastCount = -1;
    this.emit({ type: 'state' });
  }
  /** Toggle a pausable match state; either transition invalidates held and in-flight commands. */
  pause() {
    this.invalidateControls();
    if (this.state === 'paused') {
      this.state = this.resumeState;
      this.emit({ type: 'state' });
      return;
    }
    if (['playing', 'countdown', 'roundOver'].includes(this.state)) {
      this.resumeState = this.state;
      this.state = 'paused';
      this.emit({ type: 'state' });
    }
  }
  /**
   * Advance one physics step by dt seconds, clamped to [0, 0.04].
   * Accepted commands become active at the playing-step boundary; no controller is awaited.
   */
  update(dt: number) {
    dt = clamp(dt, 0, 0.04);
    if (dt === 0) return;
    if (this.state === 'ready' || this.state === 'paused' || this.state === 'matchOver') return;
    this.updateEffects(dt);
    if (this.state === 'countdown') {
      this.timer -= dt;
      const count = Math.ceil(this.timer / 0.8);
      if (count !== this.lastCount) {
        this.lastCount = count;
        this.emit({ type: 'countdown', ...{ count } });
      }
      if (this.timer <= 0) {
        this.state = 'playing';
        this.emit({ type: 'state' });
        this.emit({ type: 'go' });
      }
      return;
    }
    if (this.state === 'roundOver') {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.round++;
        this.prepareRound();
        this.beginCountdown();
      }
      return;
    }
    // All tanks consume queued controls before movement; replies cannot alter an update midway.
    this.applyPendingDecisions();
    this.tick++;
    this.elapsed += dt;
    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      tank.cooldown = Math.max(0, tank.cooldown - dt);
      if (this.infiniteAmmo || tank.ammo >= RULES.maxAmmo) {
        tank.ammo = RULES.maxAmmo;
        tank.ammoProgress = 0;
      } else {
        tank.ammoProgress += dt / ammoRefillInterval(this.elapsed);
        const restored = Math.floor(tank.ammoProgress + 1e-9);
        tank.ammo = Math.min(RULES.maxAmmo, tank.ammo + restored);
        tank.ammoProgress =
          tank.ammo === RULES.maxAmmo ? 0 : Math.max(0, tank.ammoProgress - restored);
      }
      if (tank.aegis !== undefined && (tank.aegis -= dt) <= 1e-9) delete tank.aegis;
      if (tank.magnet !== undefined && (tank.magnet -= dt) <= 1e-9) delete tank.magnet;
      if (tank.camo && (tank.camo.left -= dt) <= 1e-9) delete tank.camo;
      // What it carries goes on when the tank uses it, or by itself once held for KIT.hold seconds.
      if (tank.kit) {
        if (tank.use) this.activate(tank, false);
        else if ((tank.kit.left -= dt) <= 1e-9) this.activate(tank, true);
      }
      // A charging laser is kept until its beam has left, however little hold time remained.
      if (tank.powerTime > 0 && !tank.charging) {
        tank.powerTime -= dt;
        if (tank.powerTime <= 0) {
          tank.power = null;
          tank.powerShots = 0;
        }
      }
      const oldX = tank.x,
        oldY = tank.y,
        oldAngle = tank.angle;
      const profile = this.players.get(tank.id)?.profile;
      // A worker may still be initializing; its tank stays present and vulnerable without moving.
      if (!profile) {
        tank.vx = 0;
        tank.vy = 0;
        continue;
      }
      // A charging laser pins its tank where the trigger was pulled, whatever its controls ask.
      const steer = tank.charging ? 0 : tank.steer,
        throttle = tank.charging ? 0 : tank.throttle;
      const rotated = this.turnTank(tank, steer * profile.turn * dt);
      const driveX = tank.x,
        driveY = tank.y;
      this.moveTank(
        tank,
        Math.cos(tank.angle) * throttle * profile.speed * dt,
        Math.sin(tank.angle) * throttle * profile.speed * dt,
      );
      tank.vx = (tank.x - oldX) / dt;
      tank.vy = (tank.y - oldY) / dt;
      const moved = Math.hypot(tank.x - oldX, tank.y - oldY);
      const rotation = tank.angle - oldAngle;
      const heading = oldAngle + rotation / 2;
      const forward = (tank.x - oldX) * Math.cos(heading) + (tank.y - oldY) * Math.sin(heading);
      tank.leftTread = (tank.leftTread + forward + (rotation * TRACK_SPACING) / 2) % 5;
      tank.rightTread = (tank.rightTread + forward - (rotation * TRACK_SPACING) / 2) % 5;
      tank.tread += moved;
      if (tank.tread >= 8) {
        tank.tread = 0;
        this.tracks.push({ x: tank.x, y: tank.y, angle: tank.angle, life: 9 });
      }
      const driven = Math.hypot(tank.x - driveX, tank.y - driveY);
      if ((throttle && driven < 0.1) || (steer && !rotated)) tank.stuck += dt;
      else tank.stuck = Math.max(0, tank.stuck - dt);
      if (tank.charging) this.chargeLaser(tank, profile.cooldown, dt);
      else if (tank.fire) this.fire(tank);
      else this.primeFrags(tank);
    }
    this.updateBullets(dt);
    this.updateMines(dt);
    if (this.config.powerups) this.updatePowerups(dt);
    const alive = this.tanks.filter((t) => t.alive);
    const livingTeams = new Set(alive.map((t) => t.team)).size;
    const timeUp = this.elapsed >= RULES.roundDuration + this.overtime;
    if (livingTeams <= 1 || timeUp) {
      if (this.settleTimer === null) this.settleTimer = 0.65;
      this.settleTimer -= dt;
      if (this.settleTimer <= 0)
        this.finishRound(timeUp && livingTeams > 1 ? null : alive[0] || null);
    }
  }
  /** Test the full visible silhouette against walls and all other living tanks. */
  canPlaceTank(tank: Readonly<Tank>): boolean {
    return (
      !this.map.walls.some((w) => tankWall(tank, w)) &&
      !this.tanks.some((t) => t.id !== tank.id && t.alive && tanksOverlap(t, tank))
    );
  }
  /** Attempt a turn in radians with bounded wall separation; a blocked turn may progress partly. */
  turnTank(tank: Tank, angle: number): boolean {
    if (!angle) return true;
    const steps = Math.ceil(Math.abs(angle) / 0.04);
    const step = angle / steps;
    for (let i = 0; i < steps; i++) {
      const pose = { ...tank, angle: tank.angle + step };
      if (!this.canPlaceTank(pose)) {
        // Resolve only the small overlap created by this rotation. This lets
        // a tank pivot away from wall contact without clipping or teleporting
        // through a wall, or displacing another tank.
        const maxShift = TANK_BOUND_RADIUS * Math.abs(step) * 2 + 0.01;
        if (!this.separateFromWalls(pose, tank, maxShift)) return false;
      }
      tank.x = pose.x;
      tank.y = pose.y;
      tank.angle = pose.angle;
    }
    return true;
  }
  private separateFromWalls(pose: Tank, origin: Readonly<Point>, maxShift: number): boolean {
    for (let pass = 0; pass < 6; pass++) {
      let corrected = false;
      for (const wall of this.map.walls) {
        const contact = tankWallContact(pose, wall);
        if (!contact) continue;
        pose.x += contact.nx * (contact.depth + 0.001);
        pose.y += contact.ny * (contact.depth + 0.001);
        corrected = true;
        if (distance(pose, origin) > maxShift) return false;
      }
      if (!corrected) break;
    }
    return this.canPlaceTank(pose);
  }
  /** Move by world-pixel deltas, allowing collision-safe sliding and free-track contact pivots. */
  moveTank(tank: Tank, dx: number, dy: number): void {
    const length = Math.hypot(dx, dy);
    if (!length) return;
    const drive = dx * Math.cos(tank.angle) + dy * Math.sin(tank.angle);
    const alongTracks = Math.abs(dx * Math.sin(tank.angle) - dy * Math.cos(tank.angle)) < 1e-7;
    // Small steps bound contact pivots as well as preventing tunneling.
    const steps = Math.max(1, Math.ceil(length / 0.8));
    for (let i = 0; i < steps; i++) {
      const sx = alongTracks ? (Math.cos(tank.angle) * drive) / steps : dx / steps;
      const sy = alongTracks ? (Math.sin(tank.angle) * drive) / steps : dy / steps;
      const pose = { ...tank, x: tank.x + sx, y: tank.y + sy };
      if (this.canPlaceTank(pose)) {
        tank.x = pose.x;
        tank.y = pose.y;
        continue;
      }
      if (alongTracks && this.pivotOnTrack(tank, pose, drive / steps)) continue;
      if (this.canPlaceTank({ ...tank, x: tank.x + sx })) tank.x += sx;
      if (this.canPlaceTank({ ...tank, y: tank.y + sy })) tank.y += sy;
    }
  }
  private pivotOnTrack(tank: Tank, blocked: Tank, travel: number): boolean {
    const contacts = this.map.walls.flatMap((wall) => tankWallContacts(blocked, wall));
    const left = contacts.some((c) => c.part === 'leftTrack');
    const right = contacts.some((c) => c.part === 'rightTrack');
    if (left === right || contacts.some((c) => c.part === 'barrel' || c.part === 'hull'))
      return false;
    const contact = contacts.find((c) => c.part === (left ? 'leftTrack' : 'rightTrack'))!;
    // One track stalls at contact; the other keeps driving. Rotate around
    // the wall's actual surface, then validate the entire visible silhouette.
    const turn = ((left ? -1 : 1) * travel) / TRACK_SPACING;
    const c = Math.cos(turn),
      s = Math.sin(turn);
    const rx = tank.x - contact.point.x,
      ry = tank.y - contact.point.y;
    const pose = {
      ...tank,
      angle: tank.angle + turn,
      x: contact.point.x + rx * c - ry * s,
      y: contact.point.y + rx * s + ry * c,
    };
    if (
      !this.canPlaceTank(pose) &&
      !this.separateFromWalls(pose, { ...pose }, Math.abs(travel) * 0.5 + 0.001)
    )
      return false;
    tank.x = pose.x;
    tank.y = pose.y;
    tank.angle = pose.angle;
    return true;
  }
  /** Switch on the aegis, magnetic field or camouflage the tank carries; `auto` when held too long. */
  activate(tank: Tank, auto: boolean) {
    const kit = tank.kit;
    if (!kit) return;
    delete tank.kit;
    if (kit.type === 'aegis') tank.aegis = DEFENCES.aegis.time;
    else if (kit.type === 'magnet') tank.magnet = DEFENCES.magnet.time;
    else {
      // Other teams go on seeing the tank as it is at this moment.
      const seen: Tank = structuredClone(tank);
      delete seen.camo;
      tank.camo = { left: DEFENCES.camo.time, seen };
    }
    this.emit({ type: 'activate', ...{ id: tank.id, power: kit.type, auto } });
  }
  /** Try to fire; anything that does fire gives a camouflaged tank away. */
  fire(tank: Tank): boolean {
    const fired = this.shoot(tank);
    if (fired) delete tank.camo;
    return fired;
  }
  /** Try one volley, respecting profile availability, muzzle clearance, cooldown, and ammunition. */
  private shoot(tank: Tank): boolean {
    if (tank.cooldown > 0 || !tank.alive || tank.charging) return false;
    const profile = this.players.get(tank.id)?.profile;
    if (!profile) return false;
    // With a frag shell of its own in flight and the trigger let go since, this shot bursts the
    // shell where it is and fires nothing else.
    const frags = this.bullets.filter(
      (shell) => shell.kind === 'frag' && shell.owner === tank.id && shell.primed,
    );
    if (frags.length) {
      for (const shell of frags) shell.fuse = 0;
      tank.cooldown = profile.cooldown;
      return true;
    }
    // One-shot weapons do not use up ordinary ammunition.
    const special = tank.powerShots > 0;
    if (!special && !this.infiniteAmmo && tank.ammo <= 0) return false;
    if (tank.power === 'mine') {
      this.mines.push({
        x: tank.x - Math.cos(tank.angle) * 22,
        y: tank.y - Math.sin(tank.angle) * 22,
        owner: tank.id,
        armIn: WEAPONS.mine.armTime,
        life: WEAPONS.mine.life,
      });
      this.spendWeapon(tank, profile.cooldown);
      this.emit({ type: 'fire', ...{ id: tank.id } });
      return true;
    }
    const muzzle = muzzlePosition(tank);
    // Never clamp a shell back into its own hull. A blocked muzzle cannot fire; only a railgun's
    // can, since no wall stops its beam.
    if (
      tank.power !== 'rail' &&
      firstWall(this.map, tank.x, tank.y, muzzle.x - tank.x, muzzle.y - tank.y)
    )
      return false;
    const error = profile.error ? (this.rng() - 0.5) * 2 * profile.error : 0;
    if (special) {
      const angle = tank.angle + error;
      if (tank.power === 'rail') {
        // The line is fixed here and now; the beam fills it once the wind-up has run out.
        tank.charging = {
          weapon: 'rail',
          left: WEAPONS.rail.windup,
          angle,
          radius: WEAPONS.rail.radius,
          path: this.railPath(muzzle, angle),
        };
        this.emit({ type: 'charge', ...{ id: tank.id } });
        return true;
      }
      if (tank.power === 'laser' && WEAPONS.laser.windup > 0) {
        // The path is fixed here and now; the beam follows it once the wind-up has run out.
        tank.charging = {
          weapon: 'laser',
          left: WEAPONS.laser.windup,
          angle,
          radius: SHELL_RADIUS,
          path: this.traceLaser(muzzle, angle).points,
        };
        this.emit({ type: 'charge', ...{ id: tank.id } });
        return true;
      }
      if (tank.power === 'laser') this.fireLaser(tank, muzzle, angle);
      else {
        const homing = tank.power === 'homing';
        const speed = homing ? WEAPONS.homing.speed : SHELL_SPEED;
        this.bullets.push({
          ...muzzle,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          owner: tank.id,
          life: homing ? WEAPONS.homing.life : SHELL_LIFETIME,
          age: 0,
          bounces: 0,
          trail: [],
          dead: false,
          kind: homing ? 'homing' : 'frag',
          ...(homing ? {} : { fuse: WEAPONS.frag.fuse }),
        });
      }
      this.spendWeapon(tank, profile.cooldown);
      this.burst(muzzle.x, muzzle.y, '#f2d980', 4, 35, 0.18);
      this.emit({ type: 'fire', ...{ id: tank.id } });
      return true;
    }
    const spread = tank.power === 'scatter' ? [-0.17, 0, 0.17] : [0];
    const volley = this.infiniteAmmo ? spread : spread.slice(0, tank.ammo);
    for (const offset of volley) {
      const angle = tank.angle + offset + error;
      const dx = Math.cos(angle),
        dy = Math.sin(angle);
      this.bullets.push({
        ...muzzle,
        vx: dx * SHELL_SPEED,
        vy: dy * SHELL_SPEED,
        owner: tank.id,
        life: SHELL_LIFETIME,
        age: 0,
        bounces: 0,
        trail: [],
        dead: false,
      });
    }
    if (!this.infiniteAmmo) tank.ammo -= volley.length;
    tank.cooldown = tank.power === 'rapid' ? 0.13 : profile.cooldown;
    this.burst(muzzle.x, muzzle.y, '#f2d980', 4, 35, 0.18);
    this.emit({ type: 'fire', ...{ id: tank.id } });
    return true;
  }
  /** Use one charge of a one-shot weapon, dropping the weapon when it runs out. */
  spendWeapon(tank: Tank, cooldown: number) {
    tank.cooldown = cooldown;
    tank.powerShots--;
    if (tank.powerShots <= 0) {
      tank.power = null;
      tank.powerShots = 0;
      tank.powerTime = 0;
    }
  }
  /** Count a charging beam down, then fire it along the path fixed when its trigger was pulled. */
  private chargeLaser(tank: Tank, cooldown: number, dt: number) {
    const charging = tank.charging!;
    charging.left -= dt;
    if (charging.left > 1e-9) return;
    delete tank.charging;
    const muzzle = muzzlePosition(tank);
    if (charging.weapon === 'rail') this.fireRail(tank, muzzle, charging.angle);
    else this.fireLaser(tank, muzzle, charging.angle);
    this.spendWeapon(tank, cooldown);
    this.burst(muzzle.x, muzzle.y, '#f2d980', 4, 35, 0.18);
    this.emit({ type: 'fire', ...{ id: tank.id } });
  }
  /** Letting go of the trigger arms this tank's flying frag shells: its next shot bursts them. */
  private primeFrags(tank: Tank) {
    for (const shell of this.bullets)
      if (shell.kind === 'frag' && shell.owner === tank.id) shell.primed = true;
  }
  /**
   * Where a laser goes from a muzzle: wall to wall until its reach or its ricochets run out. Given
   * its shooter, the beam also stops at the first living tank in the way, returned as the target;
   * the shooter itself can only be that tank after one ricochet.
   */
  traceLaser(
    from: Readonly<Point>,
    angle: number,
    shooter: Readonly<Tank> | null = null,
  ): { points: Point[]; target: Tank | null } {
    const points: Point[] = [{ x: from.x, y: from.y }];
    let { x, y } = from;
    let vx = Math.cos(angle),
      vy = Math.sin(angle),
      remaining: number = WEAPONS.laser.range;
    for (let bounce = 0; bounce <= WEAPONS.laser.bounces; bounce++) {
      const dx = vx * remaining,
        dy = vy * remaining;
      const wall = firstWall(this.map, x, y, dx, dy);
      let target: Tank | null = null,
        first = wall ? wall.t : 1;
      if (shooter)
        for (const other of this.tanks) {
          if (!other.alive || (other.id === shooter.id && bounce === 0)) continue;
          const t = sweepTank(x, y, dx, dy, other);
          if (t !== null && t < first) {
            target = other;
            first = t;
          }
        }
      points.push({ x: x + dx * first, y: y + dy * first });
      if (target) return { points, target };
      if (!wall) break;
      x += dx * wall.t + wall.nx * 0.03;
      y += dy * wall.t + wall.ny * 0.03;
      const normal = vx * wall.nx + vy * wall.ny;
      vx -= 2 * normal * wall.nx;
      vy -= 2 * normal * wall.ny;
      remaining *= 1 - wall.t;
    }
    return { points, target: null };
  }
  /** A railgun's line: straight from the muzzle, through every wall, to the edge of the map. */
  railPath(from: Readonly<Point>, angle: number): Point[] {
    const vx = Math.cos(angle),
      vy = Math.sin(angle);
    const reach = (at: number, speed: number, size: number) =>
      speed > 0 ? (size - at) / speed : speed < 0 ? -at / speed : Infinity;
    const length = Math.max(
      0,
      Math.min(reach(from.x, vx, this.map.width), reach(from.y, vy, this.map.height)),
    );
    return [
      { x: from.x, y: from.y },
      { x: from.x + vx * length, y: from.y + vy * length },
    ];
  }
  /**
   * Fire a railgun: a thick straight beam that no wall stops. Every living tank standing in it is
   * hit, friend or foe, unless the rules have it stop at the nearest. It cannot hit its shooter.
   */
  fireRail(tank: Tank, from: Readonly<Point>, angle: number) {
    const points = this.railPath(from, angle);
    const dx = points[1].x - from.x,
      dy = points[1].y - from.y;
    const struck = this.tanks
      .filter((other) => other.alive && other.id !== tank.id)
      .map((other) => ({
        other,
        at: sweepTank(from.x, from.y, dx, dy, other, WEAPONS.rail.radius),
      }))
      .filter((hit): hit is { other: Tank; at: number } => hit.at !== null)
      .sort((a, b) => a.at - b.at);
    if (!WEAPONS.rail.pierce && struck.length) {
      struck.length = 1;
      points[1] = { x: from.x + dx * struck[0].at, y: from.y + dy * struck[0].at };
    }
    for (const { other } of struck) this.hitTank(other, tank.id);
    this.beams.push({
      points,
      life: WEAPONS.rail.beamLife,
      color: tank.color,
      width: WEAPONS.rail.radius * 2,
    });
  }
  /** Fire a ricocheting beam at once and hit the first tank on it, possibly the shooter. */
  fireLaser(tank: Tank, from: Readonly<Point>, angle: number) {
    const { points, target } = this.traceLaser(from, angle, tank);
    if (target) this.hitTank(target, tank.id);
    this.beams.push({ points, life: WEAPONS.laser.beamLife, color: tank.color });
  }
  /**
   * An aegis stops the hit and stays; a shield absorbs it and is gone; otherwise the tank is
   * destroyed and the owner credited.
   */
  hitTank(target: Tank, owner: number) {
    if (target.aegis !== undefined) {
      this.burst(target.x, target.y, '#f5c542', 8, 85, 0.35);
      this.emit({ type: 'block', ...{ id: target.id } });
    } else if (target.shield) {
      target.shield = false;
      this.burst(target.x, target.y, '#b7d5d9', 17, 95, 0.5);
      this.emit({ type: 'shield', ...{ id: target.id } });
    } else this.destroyTank(target, owner);
  }
  /** After a short straight flight, turn toward the nearest enemy along a route through the maze. */
  steerHoming(shell: Bullet, dt: number) {
    if (shell.age < WEAPONS.homing.delay) return;
    let target: Tank | null = null,
      best = Infinity;
    const team = this.tanks[shell.owner]?.team;
    for (const tank of this.tanks) {
      // A camouflaged tank cannot be chased: the shell's turns would point to where it is.
      if (!tank.alive || tank.id === shell.owner || tank.team === team || tank.camo) continue;
      const d = distance(tank, shell);
      if (d < best) {
        best = d;
        target = tank;
      }
    }
    if (!target) return;
    shell.replanIn = (shell.replanIn ?? 0) - dt;
    if (shell.replanIn <= 0 || !shell.waypoint) {
      shell.replanIn = 0.1;
      const path = findPath(
        this.map,
        cellAt(this.map, shell.x, shell.y),
        cellAt(this.map, target.x, target.y),
      );
      const next = path.length > 2 ? this.map.cells[path[1]] : null;
      shell.waypoint = next
        ? { x: (next.x + 0.5) * CELL, y: (next.y + 0.5) * CELL }
        : { x: target.x, y: target.y };
    }
    const heading = Math.atan2(shell.vy, shell.vx);
    const wanted = Math.atan2(shell.waypoint.y - shell.y, shell.waypoint.x - shell.x);
    const turn = clamp(
      angleDiff(wanted, heading),
      -WEAPONS.homing.turn * dt,
      WEAPONS.homing.turn * dt,
    );
    const speed = Math.hypot(shell.vx, shell.vy);
    shell.vx = Math.cos(heading + turn) * speed;
    shell.vy = Math.sin(heading + turn) * speed;
  }
  /** Replace a frag shell with a ring of short-lived shards that can hit anyone, shooter included. */
  burstFrag(shell: Bullet): Bullet[] {
    shell.dead = true;
    this.burst(shell.x, shell.y, '#f4d384', 18, 130, 0.45);
    this.emit({ type: 'blast' });
    return Array.from({ length: WEAPONS.frag.shards }, (_, i) => {
      const angle = (i / WEAPONS.frag.shards) * Math.PI * 2;
      return {
        x: shell.x,
        y: shell.y,
        vx: Math.cos(angle) * WEAPONS.frag.shardSpeed,
        vy: Math.sin(angle) * WEAPONS.frag.shardSpeed,
        owner: shell.owner,
        life: WEAPONS.frag.shardLife,
        age: 0,
        bounces: 1,
        trail: [],
        dead: false,
        kind: 'shard' as const,
      };
    });
  }
  /** Arm, expire, and detonate mines; a blast reaches tanks in range unless a wall is in the way. */
  updateMines(dt: number) {
    for (const mine of this.mines) {
      mine.armIn = Math.max(0, mine.armIn - dt);
      mine.life -= dt;
      if (mine.armIn > 0) continue;
      const touched = this.tanks.some(
        (tank) => tank.alive && distance(tank, mine) < WEAPONS.mine.trigger,
      );
      if (!touched) continue;
      mine.life = 0;
      for (const tank of this.tanks) {
        if (
          tank.alive &&
          distance(tank, mine) < WEAPONS.mine.radius &&
          lineOfSight(mine, tank, this.map)
        )
          this.hitTank(tank, mine.owner);
      }
      this.burst(mine.x, mine.y, '#f4d384', 24, 150, 0.55);
      this.burst(mine.x, mine.y, '#e4663f', 14, 110, 0.5);
      this.shake = Math.max(this.shake, 2);
      this.emit({ type: 'blast' });
    }
    this.mines = this.mines.filter((mine) => mine.life > 0);
  }
  /** The tank whose magnetic field has hold of a shell at this instant, if any. */
  private holderOf(shell: Bullet, fields: readonly Tank[]): Tank | null {
    const reaches = (tank: Tank) =>
      distance(tank, shell) < DEFENCES.magnet.reach &&
      !firstWall(this.map, tank.x, tank.y, shell.x - tank.x, shell.y - tank.y, 0);
    // A field keeps what it holds for as long as it reaches it.
    const current = fields.find((tank) => tank.id === shell.held);
    if (current && reaches(current)) return current;
    let nearest: Tank | null = null;
    for (const tank of fields) {
      // A field takes only what could hit its tank: not the tank's own shell before a ricochet.
      if (shell.owner === tank.id && shell.bounces === 0) continue;
      if (reaches(tank) && (!nearest || distance(tank, shell) < distance(nearest, shell)))
        nearest = tank;
    }
    return nearest;
  }
  /** A magnetic field makes a shell its tank's own, then turns it toward circling that tank. */
  private hold(shell: Bullet, holder: Tank, dt: number) {
    if (shell.held !== holder.id) {
      shell.held = holder.id;
      shell.owner = holder.id;
      shell.spin = spinOf(shell, holder);
      // It answers to its new owner: a frag shell must be primed afresh, a homing shell re-aimed.
      delete shell.grace;
      delete shell.primed;
      delete shell.waypoint;
      delete shell.replanIn;
    }
    Object.assign(shell, magnetSteer(shell, holder, shell.spin ?? 1, dt));
  }
  /**
   * A shell leaving a magnetic field flies straight on, as if its new owner had just fired it, and
   * for a moment longer cannot hit that owner even off a wall.
   */
  private letGo(shell: Bullet) {
    // Sending a shell off counts as firing it: a camouflaged tank that does is given away.
    const holder = shell.held === undefined ? undefined : this.tanks[shell.held];
    if (holder) delete holder.camo;
    delete shell.held;
    delete shell.spin;
    shell.grace = DEFENCES.magnet.grace;
    shell.bounces = 0;
    shell.age = 0;
    shell.life =
      shell.kind === 'homing'
        ? WEAPONS.homing.life
        : shell.kind === 'shard'
          ? WEAPONS.frag.shardLife
          : SHELL_LIFETIME;
  }
  /** Sweep each shell over dt seconds, resolving hits and the remaining travel after ricochets. */
  updateBullets(dt: number) {
    const shards: Bullet[] = [];
    const fields = this.tanks.filter((tank) => tank.alive && tank.magnet !== undefined);
    for (const shell of this.bullets) {
      const holder =
        fields.length || shell.held !== undefined ? this.holderOf(shell, fields) : null;
      if (holder) this.hold(shell, holder, dt);
      else if (shell.held !== undefined) this.letGo(shell);
      else if (shell.grace !== undefined && (shell.grace -= dt) <= 1e-9) delete shell.grace;
      shell.age += dt;
      // A held shell does not use up its life: it flies again, as new, once its field lets go.
      if (!holder) shell.life -= dt;
      if (shell.kind === 'homing' && !holder) this.steerHoming(shell, dt);
      if (shell.kind === 'frag') {
        shell.fuse = (shell.fuse ?? 0) - dt;
        if (shell.fuse <= 0) {
          shards.push(...this.burstFrag(shell));
          continue;
        }
      }
      shell.trail.push({ x: shell.x, y: shell.y });
      if (shell.trail.length > 7) shell.trail.shift();
      let remaining = dt;
      for (let bounce = 0; bounce < 5 && remaining > 1e-6 && !shell.dead; bounce++) {
        const dx = shell.vx * remaining,
          dy = shell.vy * remaining;
        const wall = firstWall(this.map, shell.x, shell.y, dx, dy);
        let target: Tank | null = null,
          hitTime = wall ? wall.t : 1.01;
        for (const tank of this.tanks) {
          // No shell hits its own tank before a ricochet or while a field's grace lasts, nor ever
          // the tank whose field holds it.
          if (
            !tank.alive ||
            (tank.id === shell.owner && (shell.bounces === 0 || shell.grace !== undefined)) ||
            tank.id === shell.held
          )
            continue;
          const t = sweepTank(shell.x, shell.y, dx, dy, tank);
          if (t !== null && t < hitTime) {
            target = tank;
            hitTime = t;
          }
        }
        if (target) {
          shell.x += dx * hitTime;
          shell.y += dy * hitTime;
          shell.dead = true;
          this.hitTank(target, shell.owner);
        } else if (wall) {
          shell.x += dx * wall.t + wall.nx * 0.02;
          shell.y += dy * wall.t + wall.ny * 0.02;
          const normalSpeed = shell.vx * wall.nx + shell.vy * wall.ny;
          shell.vx -= 2 * normalSpeed * wall.nx;
          shell.vy -= 2 * normalSpeed * wall.ny;
          // Ricochets inside a magnetic field are not counted against the shell.
          if (!holder) shell.bounces++;
          remaining *= 1 - wall.t;
          if (shell.bounces > 18) shell.dead = true;
          this.burst(shell.x, shell.y, '#f5e4a1', 2, 36, 0.17);
          this.emit({ type: 'bounce' });
        } else {
          shell.x += dx;
          shell.y += dy;
          remaining = 0;
        }
      }
      if (
        shell.life <= 0 ||
        shell.x < -5 ||
        shell.y < -5 ||
        shell.x > this.map.width + 5 ||
        shell.y > this.map.height + 5
      )
        shell.dead = true;
    }
    this.bullets = this.bullets.filter((b) => !b.dead).concat(shards);
  }
  /**
   * Eliminate a living tank once. Opponent kills credit the shell owner even after its death;
   * self-hits and unknown owners earn no kills, and round wins are awarded separately.
   */
  destroyTank(tank: Tank, owner: number) {
    if (!tank.alive) return;
    this.playerClosed(tank.id);
    tank.alive = false;
    // A laser still charging dies with its tank, a wreck hides nothing, and what it carried is lost.
    delete tank.charging;
    delete tank.camo;
    delete tank.kit;
    if (owner !== tank.id && this.tanks[owner] && this.tanks[owner].team !== tank.team) {
      this.tanks[owner].kills++;
      this.kills[owner]++;
    }
    this.burst(tank.x, tank.y, tank.color, 28, 125, 0.8);
    this.burst(tank.x, tank.y, '#f4d384', 16, 150, 0.6);
    this.shake = 2;
    this.emit({ type: 'destroy', ...{ id: tank.id, owner } });
    this.emit({ type: 'score' });
  }
  /** Award a survival win, breaking draws with a unique round-kill leader. */
  finishRound(winner: Tank | null) {
    if (!winner) {
      const mostKills = Math.max(...this.tanks.map((tank) => tank.kills));
      const leaders = this.tanks.filter((tank) => tank.kills === mostKills);
      if (leaders.length === 1) winner = leaders[0];
    }
    this.invalidateControls();
    // The round is decided; a laser caught mid-charge never fires.
    for (const tank of this.tanks) delete tank.charging;
    if (winner)
      for (const tank of this.tanks) if (tank.team === winner.team) this.scores[tank.id]++;
    this.winner = winner;
    this.state =
      winner && this.config.target > 0 && this.scores[winner.id] >= this.config.target
        ? 'matchOver'
        : 'roundOver';
    this.timer = 3.2;
    this.emit({
      type: 'roundEnd',
      ...{ winner: winner?.id ?? null, match: this.state === 'matchOver' },
    });
    this.emit({ type: 'score' });
    this.emit({ type: 'state' });
  }
  lineOfSight(a: Readonly<Point>, b: Readonly<Point>, map: ReadonlyGameMap = this.map): boolean {
    return lineOfSight(a, b, map);
  }
  shotTarget(
    tank: Readonly<ShotTank>,
    angle: number,
    maxBounces = 0,
    scene: ShotScene = this,
  ): ShotPrediction | null {
    return predictShot(tank, angle, maxBounces, scene);
  }
  controlStamp(): ControlStamp {
    return { generation: this.generation, round: this.round, epoch: this.epoch, tick: this.tick };
  }
  /** Copy completed dynamic state for transport; exclude visual trails and static map/rules. */
  snapshot(): WorldFrame {
    return structuredClone({
      ...this.controlStamp(),
      tanks: this.tanks,
      bullets: this.bullets.map(
        ({ x, y, vx, vy, owner, life, age, bounces, kind, fuse, primed, held, spin, grace }) => ({
          x,
          y,
          vx,
          vy,
          owner,
          life,
          age,
          bounces,
          ...(kind ? { kind } : {}),
          ...(fuse === undefined ? {} : { fuse }),
          ...(primed ? { primed } : {}),
          ...(held === undefined ? {} : { held, spin }),
          ...(grace === undefined ? {} : { grace }),
        }),
      ),
      powerups: this.powerups,
      mines: this.mines,
      match: {
        round: this.round,
        elapsed: this.elapsed,
        scores: this.scores,
        kills: this.kills,
        target: this.config.target,
        state: this.state,
      },
    });
  }
  /** Build a detached query context for tools/tests without running a bot or using physics RNG. */
  getBotContext(tank: Tank): BotContext {
    let random = this.observationRandom.get(tank.id);
    if (!random) {
      random = randomGenerator(this.map.seed + ':' + this.round + ':' + tank.id);
      this.observationRandom.set(tank.id, random);
    }
    return observeWorld(
      {
        generation: this.generation,
        round: this.round,
        playerId: tank.id,
        botId: '',
        seed: '',
        map: this.map,
        rules: RULES,
      },
      frameFor(this.snapshot(), tank.id),
      random,
    );
  }
  /** Validate a connection profile; failed or closed slots cannot be revived in place. */
  playerReady(id: number, profile: Readonly<PlayerProfile>) {
    const state = this.players.get(id);
    if (!state || state.status === 'failed' || state.status === 'closed') return;
    state.profile = validateProfile(this.config.contest ? CONTEST_PROFILE : profile);
    state.status = 'ready';
    this.emit({ type: 'playerStatus', id, status: 'ready' });
  }
  /** Stop controls and report failure once while leaving the tank alive in the match. */
  playerFailed(id: number, reason: string) {
    const state = this.players.get(id);
    if (!state || state.status === 'failed' || state.status === 'closed') return;
    state.status = 'failed';
    state.failure = reason;
    this.clearPlayerControls(id);
    this.emit({ type: 'playerStatus', id, status: 'failed' });
  }
  playerClosed(id: number) {
    const state = this.players.get(id);
    if (state && state.status !== 'failed') state.status = 'closed';
    this.clearPlayerControls(id);
  }
  /**
   * Queue sanitized controls from a current living connection; return false for stale ordering,
   * future observation ticks, or invalid lifecycle stamps. Acceptance does not move the tank.
   */
  submitDecision(id: number, envelope: DecisionEnvelope): boolean {
    const state = this.players.get(id);
    if (
      !state ||
      state.status !== 'ready' ||
      !this.tanks[id]?.alive ||
      this.state !== 'playing' ||
      envelope.generation !== this.generation ||
      envelope.round !== this.round ||
      envelope.epoch !== this.epoch ||
      !Number.isSafeInteger(envelope.sequence) ||
      envelope.sequence <= state.sequence ||
      !Number.isSafeInteger(envelope.tick) ||
      envelope.tick < state.observationTick ||
      envelope.tick > this.tick
    )
      return false;
    state.sequence = envelope.sequence;
    state.observationTick = envelope.tick;
    const value = envelope.decision;
    this.pendingDecisions.set(id, {
      ...envelope,
      decision: {
        steer:
          typeof value?.steer === 'number' && Number.isFinite(value.steer)
            ? clamp(value.steer, -1, 1)
            : 0,
        throttle:
          typeof value?.throttle === 'number' && Number.isFinite(value.throttle)
            ? clamp(value.throttle, -1, 1)
            : 0,
        fire: value?.fire === true,
        use: value?.use === true,
      },
    });
    return true;
  }
  private applyPendingDecisions() {
    for (const [id, envelope] of this.pendingDecisions) {
      if (
        envelope.epoch !== this.epoch ||
        envelope.generation !== this.generation ||
        !this.tanks[id]?.alive ||
        this.players.get(id)?.status !== 'ready'
      )
        continue;
      Object.assign(this.tanks[id], envelope.decision);
    }
    this.pendingDecisions.clear();
    for (const tank of this.tanks) if (tank.stuck > 1.5) tank.stuck = 0;
  }
  private clearPlayerControls(id: number) {
    this.pendingDecisions.delete(id);
    const tank = this.tanks[id];
    if (tank) {
      tank.steer = 0;
      tank.throttle = 0;
      tank.fire = false;
      tank.use = false;
    }
  }
  /** An epoch change rejects late replies even when the round's worker instance is retained. */
  private invalidateControls() {
    this.epoch++;
    this.pendingDecisions.clear();
    for (const tank of this.tanks) this.clearPlayerControls(tank.id);
  }
  updatePowerups(dt: number) {
    this.powerTimer -= dt;
    if (this.powerTimer <= 0 && this.powerups.length < POWERUP_SPAWN.maxOnMap) {
      const candidates = this.map.cells.filter((c) =>
        this.tanks.every(
          (t) => !t.alive || Math.hypot(t.x - (c.x + 0.5) * CELL, t.y - (c.y + 0.5) * CELL) > 55,
        ),
      );
      const c = candidates[Math.floor(this.rng() * candidates.length)];
      if (c)
        this.powerups.push({
          x: (c.x + 0.5) * CELL,
          y: (c.y + 0.5) * CELL,
          type: drawPowerup(this.rng()),
          life: POWERUP_SPAWN.life,
        });
      this.powerTimer =
        POWERUP_SPAWN.minGap + this.rng() * (POWERUP_SPAWN.maxGap - POWERUP_SPAWN.minGap);
    }
    for (const p of this.powerups) {
      p.life -= dt;
      const tank = this.tanks.find((t) => t.alive && distance(t, p) < 26);
      if (!tank) continue;
      if (p.type === 'shield') tank.shield = true;
      // Carried until used; it replaces whichever of the three the tank was carrying.
      else if (p.type === 'aegis' || p.type === 'magnet' || p.type === 'camo')
        tank.kit = { type: p.type, left: KIT.hold };
      else if (p.type === 'rapid' || p.type === 'scatter') {
        tank.power = p.type;
        tank.powerTime = POWER_TIME;
        tank.powerShots = 0;
      } else {
        tank.power = p.type;
        tank.powerTime = WEAPONS.holdTime;
        tank.powerShots = WEAPONS[p.type].shots;
      }
      p.life = 0;
      this.burst(p.x, p.y, '#e4c56f', 10, 70, 0.4);
      this.emit({ type: 'pickup', ...{ id: tank.id, power: p.type } });
    }
    this.powerups = this.powerups.filter((p) => p.life > 0);
  }
  burst(x: number, y: number, color: string, count: number, speed: number, life: number) {
    for (let i = 0; i < count; i++) {
      const a = this.rng() * Math.PI * 2,
        s = speed * (0.25 + this.rng() * 0.75);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        life: life * (0.5 + this.rng() * 0.5),
        maxLife: life,
        color,
        size: 1.5 + this.rng() * 3,
      });
    }
  }
  updateEffects(dt: number) {
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 1 - dt * 3;
      p.vy *= 1 - dt * 3;
      p.life -= dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
    for (const beam of this.beams) beam.life -= dt;
    this.beams = this.beams.filter((beam) => beam.life > 0);
    for (const t of this.tracks) t.life -= dt;
    this.tracks = this.tracks.filter((t) => t.life > 0).slice(-700);
    this.shake = Math.max(0, this.shake - dt * 18);
  }
}
