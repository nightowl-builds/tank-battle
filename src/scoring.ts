// Points scoring.
//
// A side is one program fighting alone, or a team: its members' kills are added together, and the
// bonus for surviving is the side's, given once however many of its tanks are still alive.

/** What an enemy killed is worth, and what it is worth to be the only side left when a round ends. */
export const POINTS = Object.freeze({ kill: 1, survive: 2 });

export interface Tally {
  /** Enemies killed. Killing oneself or a teammate is not a kill. */
  kills: number;
  /** Times any of the side's tanks was destroyed, by anyone. */
  deaths: number;
  /** Rounds that ended with this side the only one alive. Time running out on two sides, or the
   * last tanks taking each other out, is nobody's. */
  survivals: number;
}

export const pointsOf = (tally: Pick<Tally, 'kills' | 'survivals'>): number =>
  tally.kills * POINTS.kill + tally.survivals * POINTS.survive;

/** Kills for each death; a side that never died has its kills as the ratio. */
export const killRatio = (tally: Pick<Tally, 'kills' | 'deaths'>): number =>
  tally.kills / Math.max(1, tally.deaths);

/** The one team with a tank still alive, or null when several teams or none are left. */
export function soleSurvivor(tanks: readonly { alive: boolean; team: number }[]): number | null {
  const teams = new Set(tanks.filter((tank) => tank.alive).map((tank) => tank.team));
  return teams.size === 1 ? [...teams][0] : null;
}

/** Sorts the better side first: more points, then the better kill ratio, then more kills. */
export function byStanding(a: Tally, b: Tally): number {
  return pointsOf(b) - pointsOf(a) || killRatio(b) - killRatio(a) || b.kills - a.kills;
}
