/** Shared data shapes. Distances use world pixels and durations use seconds unless noted. */
export interface Point {
  x: number;
  y: number;
}
export interface TankPose extends Point {
  /** Radians clockwise from +x (right), matching canvas coordinates. */
  angle: number;
}
export interface Rect extends Point {
  w: number;
  h: number;
}
export interface RoundedRect extends Rect {
  r: number;
}
export interface CollisionHit {
  /** Fraction of the attempted displacement at first contact, from 0 to 1. */
  t: number;
  nx: number;
  ny: number;
}
export interface WallContact {
  nx: number;
  ny: number;
  /** Pixels of separation needed along the world-space normal (nx, ny). */
  depth: number;
}
export interface TankWallContact extends WallContact {
  part: 'leftTrack' | 'rightTrack' | 'hull' | 'barrel';
  /** World-space point on the wall surface, used when one track pivots around contact. */
  point: Point;
}
/** Axis-aligned wall centerline; optional rectangle fields cache its rendered capsule bounds. */
export interface Wall {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  border?: boolean;
}
export interface WallCollision extends CollisionHit {
  wall: Wall;
}
export interface Cell {
  id: number;
  /** Grid column/row indices, not world-pixel positions. */
  x: number;
  y: number;
  /** Blocked edges in north, east, south, west order. */
  walls: [boolean, boolean, boolean, boolean];
}
export interface GameMap {
  cols: number;
  rows: number;
  width: number;
  height: number;
  cells: Cell[];
  walls: Wall[];
  seed: string;
}
export type MapSize = 'compact' | 'classic' | 'large' | 'wide';
export type MazeDensity = 'open' | 'balanced' | 'dense';
/** Zero selects endless play; other values are round wins needed to finish a match. */
export type WinTarget = 0 | 3 | 5 | 10;
export type Seed = string | number;
export type PowerupType =
  | 'shield'
  | 'rapid'
  | 'scatter'
  | 'laser'
  | 'homing'
  | 'frag'
  | 'mine'
  | 'aegis'
  | 'camo'
  | 'magnet'
  | 'rail';
/** Unset means an ordinary shell. */
export type ShellKind = 'homing' | 'frag' | 'shard';
/** Pickups that are not fired: they protect, hide or guard the tank that takes them. */
export type DefensivePower = 'shield' | 'aegis' | 'camo' | 'magnet';
/** The pickups a tank carries until it switches them on (see `KIT` in rules.ts). */
export type KitPower = 'aegis' | 'magnet' | 'camo';
/** A pickup a tank is carrying, not yet switched on. */
export interface Kit {
  type: KitPower;
  /** Seconds until it switches itself on. */
  left: number;
}
export type OffensivePower = Exclude<PowerupType, DefensivePower>;
export type GameState = 'ready' | 'countdown' | 'playing' | 'paused' | 'roundOver' | 'matchOver';
export type PlayerSlot = { kind: 'human' } | { kind: 'bot'; botId: string };
/** Normalized configuration; Game validates unknown input and migrates legacy saved rosters. */
export interface GameConfig {
  players: PlayerSlot[];
  size: MapSize;
  density: MazeDensity;
  target: WinTarget;
  powerups: boolean;
  /** Give every tank the same fixed movement and firing numbers. */
  contest?: boolean;
  /** Team number per roster slot; omitted means everyone for themselves. */
  teams?: number[];
}
/** Current held keyboard/touch actions; omitted actions are released, not unchanged. */
export interface PlayerInput {
  left?: boolean;
  right?: boolean;
  forward?: boolean;
  backward?: boolean;
  fire?: boolean;
  /** Switch on the pickup the tank is carrying. */
  use?: boolean;
}
/**
 * A laser or a railgun between the pull of its trigger and the beam. The path was fixed at the pull.
 */
export interface LaserCharge {
  /** Which weapon is winding up. Absent in recordings from before there was a railgun: a laser. */
  weapon?: 'laser' | 'rail';
  /** Seconds until the beam fires. */
  left: number;
  /** Direction of the beam as it leaves the muzzle, in radians. */
  angle: number;
  /** How far either side of the path the beam reaches, in pixels. Absent in old recordings. */
  radius?: number;
  /**
   * Where the beam will go, from the muzzle to the end of its reach. A laser's path runs wall to
   * wall, and when it fires it stops at the first living tank standing on it, its own shooter
   * counting after one ricochet. A railgun's is one straight line through every wall to the edge of
   * the map, and by the rules' `pierce` it hits every tank in it or only the nearest.
   * Read-only, so a tank as a program observes it is still a Tank to the code that takes one.
   */
  path: readonly Point[];
}
/**
 * Camouflage hides where a tank is from every other team, until it runs out or the tank fires.
 * Those teams are shown the tank exactly as it was when the camouflage began, with `camo.left` to
 * say that the picture is stale; `seen` is never given to them.
 */
export interface Camouflage {
  /** Seconds left. */
  left: number;
  /** The tank as other teams still see it. Only the tank itself and its own team are given this. */
  seen?: Omit<Tank, 'camo'>;
}
export interface Tank extends TankPose {
  /** Stable roster index used by score arrays and projectile ownership throughout the match. */
  id: number;
  name: string;
  color: string;
  /** Teammates share round wins. Their shells can still hit each other. */
  team: number;
  alive: boolean;
  controller: PlayerSlot;
  /** Seconds until another volley is eligible. */
  cooldown: number;
  /** Unspent bullets, capped at the ammo capacity even during unlimited ammo. */
  ammo: number;
  /** Fractional progress toward the next bullet; discarded when the reserve is full. */
  ammoProgress: number;
  shield: boolean;
  power: OffensivePower | null;
  powerTime: number;
  /** Uses left of a one-shot weapon; zero for timed powers and when no weapon is held. */
  powerShots: number;
  /** A laser on its way to firing; absent otherwise. The tank cannot move or turn meanwhile. */
  charging?: LaserCharge;
  /** Seconds left of an aegis, during which nothing destroys this tank; absent without one. */
  aegis?: number;
  /** Camouflage in effect; absent otherwise. */
  camo?: Camouflage;
  /** Seconds left of this tank's magnetic field, which holds shells circling it; absent without one. */
  magnet?: number;
  /** The aegis, magnetic field or camouflage this tank carries, not yet switched on; absent without. */
  kit?: Kit;
  vx: number;
  vy: number;
  tread: number;
  leftTread: number;
  rightTread: number;
  /** Controls applied at the last physics boundary, held until replaced or invalidated. */
  steer: number;
  throttle: number;
  fire: boolean;
  /** The control that switches on what the tank carries. Absent in recordings from before it. */
  use?: boolean;
  /** Short-lived movement/rotation blockage sensor used by bot escape strategies. */
  stuck: number;
  previousX: number;
  previousY: number;
  /** Kills in this round; Game.kills and observation.match.kills retain match-long totals. */
  kills: number;
}
export interface Bullet extends Point {
  vx: number;
  vy: number;
  /** Firing tank ID; shells remain active and can earn kills after their owner is eliminated. */
  owner: number;
  life: number;
  age: number;
  bounces: number;
  trail: Point[];
  dead: boolean;
  kind?: ShellKind;
  /** Seconds until a frag shell bursts into shards. */
  fuse?: number;
  /** A frag shell whose owner has let go of the trigger since firing it: their next shot bursts it. */
  primed?: boolean;
  /** ID of the tank whose magnetic field holds this shell; the shell cannot hit that tank. */
  held?: number;
  /** Which way round that tank a held shell circles: 1 with the angle growing, -1 against. */
  spin?: 1 | -1;
  /** Seconds for which a shell a magnetic field has let go still cannot hit its owner. */
  grace?: number;
  /** Where a homing shell is currently steering, and seconds until it re-plans its route. */
  waypoint?: Point;
  replanIn?: number;
}
/** Controller-visible ballistics omit rendering trails and the simulation's cleanup flag. */
export type BulletObservation = Omit<Bullet, 'trail' | 'dead' | 'waypoint' | 'replanIn'>;
/** A dropped mine. It goes off once armed and touched, hurting anything in its blast radius. */
export interface Mine extends Point {
  owner: number;
  armIn: number;
  life: number;
}
/** Visual trace of a laser or railgun shot; the hit is resolved the moment it fires. */
export interface Beam {
  points: Point[];
  life: number;
  color: string;
  /** Full width of a railgun's beam, in pixels. Absent for a laser, which is drawn as a thin line. */
  width?: number;
}
export interface Powerup extends Point {
  type: PowerupType;
  life: number;
}
export interface Track extends TankPose {
  life: number;
}
export interface Particle extends Point {
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
  size: number;
}
export interface ShotPrediction {
  id: number;
  /** Total path length in pixels, including travel before any ricochets. */
  distance: number;
}
export type ShotTank = Pick<Tank, 'id' | 'x' | 'y' | 'angle'>;
/** Compile-time immutability; observation builders also clone and freeze data at runtime. */
export type DeepReadonly<T> = T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;
export type ReadonlyGameMap = DeepReadonly<GameMap>;
export interface ShotScene {
  map: ReadonlyGameMap;
  tanks: readonly DeepReadonly<Tank>[];
}
/** Transient notifications drained by the browser after simulation steps; not a replay log. */
export type GameEvent =
  | { type: 'map' | 'score' | 'state' | 'go' | 'bounce' | 'blast' }
  // 'charge' is a laser's trigger being pulled; its 'fire' follows when the beam leaves.
  // 'block' is an aegis stopping a hit on that tank.
  | { type: 'fire' | 'shield' | 'charge' | 'block'; id: number }
  // A carried pickup switched on: by the tank's `use` control, or by itself (`auto`) when held too long.
  | { type: 'activate'; id: number; power: KitPower; auto: boolean }
  | { type: 'playerStatus'; id: number; status: 'ready' | 'failed' }
  | { type: 'countdown'; count: number }
  | { type: 'destroy'; id: number; owner: number }
  | { type: 'roundEnd'; winner: number | null; match: boolean }
  | { type: 'pickup'; id: number; power: PowerupType };
