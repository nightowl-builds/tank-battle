import { HUMAN_PROFILE } from './players/player.ts';

// Geometry, physics, and worker queries share these values: pixels, pixels/second, and seconds.
export const CELL = 64;
export const PLAYER_SPEED = HUMAN_PROFILE.speed;
export const SHELL_SPEED = 140;
export const SHELL_LIFETIME = 7.5;
export const RULES = Object.freeze({
  cellSize: CELL,
  playerSpeed: PLAYER_SPEED,
  shellSpeed: SHELL_SPEED,
  shellLifetime: SHELL_LIFETIME,
  maxAmmo: 10,
  // Rounds are fought out: 120 seconds.
  // Unlimited ammo still starts at 70 seconds (120 - 50), which the contest programs rely on.
  roundDuration: 120,
  infiniteAmmoDuration: 50,
});
/**
 * The most that can be added to one round's limit in all (the live stream's 加时, see Game.addOvertime).
 * It is not in RULES, which the contest programs read: for them a round is still `roundDuration` long.
 */
export const MAX_OVERTIME = 180;

/** In contest games every tank drives and shoots with these numbers, whatever a bot asks for. */
export const CONTEST_PROFILE = Object.freeze({
  speed: 108,
  turn: 3.9,
  reaction: 0.11,
  error: 0.012,
  cooldown: 0.46,
});
/** How often pickups appear, in seconds. Change the pace of the game here. */
export const POWERUP_SPAWN = Object.freeze({
  first: 8,
  minGap: 12,
  maxGap: 16,
  maxOnMap: 2,
  life: 16,
});
/** The pickups in play; remove an entry to take that pickup out of the game. */
export const POWERUP_POOL = Object.freeze([
  'shield',
  'rapid',
  'scatter',
  'laser',
  'homing',
  'frag',
  'mine',
  'aegis',
  'camo',
  'magnet',
  'rail',
] as const);
/**
 * How often each pickup appears beside the others: one at 0.5 is drawn half as often as one at 1.
 * A pickup with no entry here counts as 1.
 */
export const POWERUP_WEIGHTS: Readonly<Partial<Record<(typeof POWERUP_POOL)[number], number>>> =
  Object.freeze({
    laser: 0.5,
    aegis: 0.5,
    camo: 0.5,
    homing: 0.75,
    rail: 0.25,
  });
/** The pickup that a random number from 0 up to, but not including, 1 draws by those weights. */
export function drawPowerup(roll: number): (typeof POWERUP_POOL)[number] {
  const weight = (type: (typeof POWERUP_POOL)[number]) => POWERUP_WEIGHTS[type] ?? 1;
  let left = roll * POWERUP_POOL.reduce((sum, type) => sum + weight(type), 0);
  for (const type of POWERUP_POOL) if ((left -= weight(type)) < 0) return type;
  return POWERUP_POOL[POWERUP_POOL.length - 1];
}
/** Rapid and scatter last this long; the one-shot weapons are lost if unused for `holdTime`. */
export const POWER_TIME = 7;
export const WEAPONS = Object.freeze({
  holdTime: 12,
  // Pulling the trigger fixes the beam's path; it fires `windup` seconds later, and until then the
  // tank can neither move nor turn. Everyone can see a charging laser's path and time left.
  laser: { shots: 1, range: 1400, bounces: 6, beamLife: 0.45, windup: 0.35 },
  homing: { shots: 1, speed: SHELL_SPEED * 1.15, delay: 0.9, life: 8, turn: 3.5 },
  // A frag shell bursts by itself after `fuse` seconds. Its owner can burst it sooner: once the
  // trigger has been let go, the owner's next shot bursts the shell instead of firing anything.
  frag: { shots: 1, fuse: 3, shards: 12, shardSpeed: 190, shardLife: 0.9 },
  mine: { shots: 3, armTime: 0.8, trigger: 22, radius: 52, life: 40 },
  // A railgun fires one straight beam that no wall stops and nothing turns, from the muzzle to the
  // edge of the map. It winds up like a laser: the line is fixed when the trigger is pulled, the
  // tank is pinned, and everyone can see the line. Its beam reaches `radius` pixels either side of
  // that line, four times a laser's 2.7. With `pierce` every tank standing in the beam is hit,
  // friend or foe; without it, only the nearest.
  rail: { shots: 1, windup: 0.45, radius: 10.8, beamLife: 0.45, pierce: true },
});

/** The pickups that are not fired. Times are in seconds. */
export const DEFENCES = Object.freeze({
  // Nothing destroys a tank for this long after it takes an aegis: shells, shards, lasers and mine
  // blasts are all stopped, and a shell that hits is used up. It leaves the tank's weapon alone.
  aegis: { time: 3 },
  // For this long, or until the tank fires anything, every other team is shown the tank as it was
  // the moment it took the camouflage. Homing shells do not chase a camouflaged tank.
  camo: { time: 5 },
  // For `time` seconds a magnetic field takes hold of every shell that could hit its tank, within
  // `reach` pixels and with no wall in between. A held shell becomes the tank's own, cannot hit that
  // tank, and is turned at up to `turn` radians a second toward circling it `orbit` pixels out
  // (`pull` is how hard it is drawn to that distance); it still bounces off walls. When the field
  // ends or loses it, the shell flies straight on as if the tank had just fired it, and for `grace`
  // seconds more it still cannot hit that tank, ricochet or not: time to get clear. See magnet.ts.
  magnet: { time: 5, reach: 70, orbit: 34, turn: 9, pull: 1.6, grace: 1.5 },
});

/**
 * The aegis, the magnetic field and the camouflage are not switched on when taken: the tank carries
 * the one it took and switches it on with its `use` control (a plan segment's `use`, like `fire`).
 * It carries one at a time; taking another of these three throws the one it had away. One not used
 * within `hold` seconds switches itself on. Everyone can see what a tank is carrying.
 */
export const KIT = Object.freeze({
  hold: 5,
  types: Object.freeze(['aegis', 'magnet', 'camo'] as const),
});

/** One bullet every 2 / 1.5 / 1 / 0.5 seconds as each 20-second round stage begins. */
export function ammoRefillInterval(elapsed: number): number {
  return Math.max(0.5, 2 - Math.floor(elapsed / 20) * 0.5);
}
