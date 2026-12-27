// The live stream's numbers: what one round leaves behind, and the tables made from many of them.
// Scored as the arena was (scoring.ts): an enemy killed is a point; being on the only side with a tank left
// when the round ends is two. Every program on that side gets the two, since each is its own entry here.
//
// One rule is the stream's own: when time runs out with several sides alive and others
// already out, those still alive outlasted the others, so each gets one point (OUTLAST) and the others have
// lost. In the arena that round was a draw worth nothing to anyone. It only arises with three sides or more.
import { POINTS } from '../scoring.ts';

/** Points for being alive when time runs out, with other sides already out. */
export const OUTLAST = 1;

/** One tank of a round: whose program, the name it carried, and its side (the engine's team number). */
export interface SeatRecord {
  key: string;
  label: string;
  side: number;
}

export interface RoundRecord {
  /** Order in the session, from 1; given by the server when the round is saved. */
  id: number;
  /** Rounds played one after another with the same line-up share a group number. */
  group: number;
  mode: string;
  seats: SeatRecord[];
  /** Enemy tanks each tank killed; itself and teammates do not count. */
  kills: number[];
  died: boolean[];
  /** The only side with a tank left when the round ended; null when time ran out or nobody was left. */
  survivor: number | null;
  seconds: number;
  /** Who killed whom, in order, as shown in the kill feed. */
  feed: string[];
  /** Decisions that were late, skipped or invalid; many of them mean the computer could not keep up. */
  misses: number;
  /** Seconds the streamer added to the round's time limit, when any. */
  overtime?: number;
  /** The recording, once saved. */
  file?: string;
  at: string;
}

/**
 * The sides still alive when time ran out, when there were several of them and at least one other side was
 * already out; otherwise null (a side won alone, nobody was left, or nobody had been put out).
 */
export function outlasting(round: RoundRecord): number[] | null {
  if (round.survivor !== null) return null;
  const sides = new Set(round.seats.map((seat) => seat.side));
  const alive = new Set(round.seats.flatMap((seat, tank) => (round.died[tank] ? [] : [seat.side])));
  return alive.size >= 2 && alive.size < sides.size ? [...alive].sort((a, b) => a - b) : null;
}

export interface Standing {
  key: string;
  rounds: number;
  wins: number;
  /** Rounds with no winner; those it outlasted others in (see `outlasts`) are among them. */
  draws: number;
  losses: number;
  /** Rounds it was alive in when time ran out, with other sides already out: OUTLAST points each. */
  outlasts: number;
  kills: number;
  deaths: number;
  points: number;
  average: number;
  /** The average beside the best one's, out of 100, as the arena's final tables were scored. */
  rating: number;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/**
 * Everyone who played in these rounds, best first: by average points, then kills per death, then kills, as
 * the arena tables do; then fewer deaths. The arena counts no deaths as one, so 1 kill 0 deaths and 1 kill
 * 1 death would otherwise be level and come out in either order, the one never killed sometimes second.
 */
export function standings(rounds: readonly RoundRecord[]): Standing[] {
  const table = new Map<string, Standing>();
  for (const round of rounds) {
    const outlasted = outlasting(round);
    for (const key of new Set(round.seats.map((seat) => seat.key))) {
      const row = table.get(key) ?? {
        key,
        rounds: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        outlasts: 0,
        kills: 0,
        deaths: 0,
        points: 0,
        average: 0,
        rating: 0,
      };
      const tanks = round.seats.flatMap((seat, tank) => (seat.key === key ? [tank] : []));
      row.rounds++;
      row.kills += sum(tanks.map((tank) => round.kills[tank] ?? 0));
      row.deaths += tanks.filter((tank) => round.died[tank]).length;
      const on = (sides: readonly number[]) =>
        tanks.some((tank) => sides.includes(round.seats[tank].side));
      if (outlasted) {
        // Alive at the end beside others: level with them, a point up on those already out.
        if (on(outlasted)) {
          row.draws++;
          row.outlasts++;
        } else row.losses++;
      } else if (round.survivor === null) row.draws++;
      else if (on([round.survivor])) row.wins++;
      else row.losses++;
      table.set(key, row);
    }
  }
  const rows = [...table.values()];
  for (const row of rows) {
    row.points = row.kills * POINTS.kill + row.wins * POINTS.survive + row.outlasts * OUTLAST;
    row.average = row.points / Math.max(1, row.rounds);
  }
  const ratio = (row: Standing) => row.kills / Math.max(1, row.deaths);
  rows.sort(
    (a, b) =>
      b.average - a.average || ratio(b) - ratio(a) || b.kills - a.kills || a.deaths - b.deaths,
  );
  const best = rows[0]?.average ?? 0;
  for (const row of rows) row.rating = best > 0 ? (row.average / best) * 100 : 0;
  return rows;
}

/** Places in a sorted table: those level on everything the table is sorted by share a place. */
export function ranks(rows: readonly Standing[]): number[] {
  const level = (a: Standing, b: Standing) =>
    a.average === b.average && a.kills === b.kills && a.deaths === b.deaths;
  const places: number[] = [];
  rows.forEach((row, index) => {
    places.push(index > 0 && level(row, rows[index - 1]) ? places[index - 1] : index + 1);
  });
  return places;
}

// ---------------------------------------------------------------- the night's boards
//
// One table of everything played in a night says nothing: the formats do not give the same points (one tank
// against five can make seven a round, the five at most three each), and nobody has played the same number
// of rounds. So the night has a board for each format, and who a row is depends on it:
//   - a duel or a melee: each program;
//   - a team format (2v2, 2v4, 3v3, 1v2v3 …): each team as it was made up, "opus + kimi" being one entry and
//     "opus + opus" another. A round is won by the team; splitting it between the programs would have the
//     weak one ride on the strong one's wins and the strong one answer for the weak one's losses;
//   - one against several: only the one that fought alone, since the many have the numbers on their side.
// Every board is ranked by average points a round, and a row has a place only after MIN_ROUNDS rounds.

/** Rounds a row needs before it is given a place: one lucky round does not make a champion. */
export const MIN_ROUNDS = 3;

/**
 * The order boards are shown in, the order the picking screen offers the formats (lineup.ts MODE_GROUPS):
 * two sides before three, side by side by how many tanks ("1v5" before "2v2"), the melee last.
 */
function formatOrder(a: string, b: string): number {
  if (a === 'melee' || b === 'melee') return Number(a === 'melee') - Number(b === 'melee');
  const x = a.split('v').map(Number);
  const y = b.split('v').map(Number);
  if (x.length !== y.length) return x.length - y.length;
  const at = x.findIndex((count, index) => count !== y[index]);
  return (at < 0 ? 0 : x[at] - y[at]) || a.localeCompare(b);
}

export interface BoardMember {
  key: string;
  /** Tanks of this program in the row's line-up: two for a team of the same program twice. */
  count: number;
  kills: number;
}

/**
 * What a row did against one opposition: the same programs on the other side, or sides. A place on a board
 * says nothing of who was beaten to get it (five of the weakest, or five of the strongest), and with the
 * streamer choosing every line-up no sum would put that right, so the board shows it instead.
 */
export interface Met {
  /** The opposing sides, each its programs in order joined by "+", joined by "|". */
  id: string;
  /** The programs of each opposing side; a duel or a melee has one program a side. */
  sides: string[][];
  rounds: number;
  wins: number;
  draws: number;
  losses: number;
  outlasts: number;
  kills: number;
  deaths: number;
  points: number;
}

export interface BoardRow {
  /** A program's key, or a team's programs in alphabetical order joined by "+". */
  id: string;
  /** The program, or the team's programs, the one with most kills first. */
  members: BoardMember[];
  /** Every opposition it met, the one met most often first. */
  against: Met[];
  /** Rounds played. A team that met its own double in a round played it twice. */
  rounds: number;
  wins: number;
  draws: number;
  losses: number;
  outlasts: number;
  kills: number;
  deaths: number;
  points: number;
  average: number;
  /** Place among the rows with MIN_ROUNDS rounds, shared by those level; null with fewer rounds. */
  place: number | null;
  /** The average beside the best placed row's, out of 100; null without a place. */
  rating: number | null;
}

export interface Board {
  /** The format: "1v1", "2v2", "melee" … */
  mode: string;
  kind: 'program' | 'team' | 'solo';
  /** Rounds of this format played in the night. */
  rounds: number;
  /** Placed rows best first, then those still short of MIN_ROUNDS, best first. */
  rows: BoardRow[];
}

function kindOf(round: RoundRecord): Board['kind'] {
  const sizes = new Map<number, number>();
  for (const seat of round.seats) sizes.set(seat.side, (sizes.get(seat.side) ?? 0) + 1);
  const counts = [...sizes.values()];
  if (counts.every((count) => count === 1)) return 'program';
  return counts.length === 2 && counts.includes(1) ? 'solo' : 'team';
}

/** Who has a row on a round's board, each with the tanks that are theirs. */
function unitsOf(round: RoundRecord, kind: Board['kind']): { id: string; tanks: number[] }[] {
  const tanksOf = (mine: (seat: SeatRecord) => boolean) =>
    round.seats.flatMap((seat, tank) => (mine(seat) ? [tank] : []));
  if (kind === 'program')
    return [...new Set(round.seats.map((seat) => seat.key))].map((key) => ({
      id: key,
      tanks: tanksOf((seat) => seat.key === key),
    }));
  const teams = [...new Set(round.seats.map((seat) => seat.side))].map((side) => {
    const tanks = tanksOf((seat) => seat.side === side);
    const id = tanks
      .map((tank) => round.seats[tank].key)
      .sort()
      .join('+');
    return { id, tanks };
  });
  return kind === 'team' ? teams : teams.filter((team) => team.tanks.length === 1);
}

/** The night's boards, one for each format that was played. */
export function boards(rounds: readonly RoundRecord[]): Board[] {
  const modes = [...new Set(rounds.map((round) => round.mode))].sort(formatOrder);
  return modes.map((mode) => {
    const played = rounds.filter((round) => round.mode === mode);
    const kind = kindOf(played[0]);
    const table = new Map<string, BoardRow>();
    for (const round of played) {
      const outlasted = outlasting(round);
      for (const { id, tanks } of unitsOf(round, kind)) {
        const row = table.get(id) ?? {
          id,
          members: [],
          against: [],
          rounds: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          outlasts: 0,
          kills: 0,
          deaths: 0,
          points: 0,
          average: 0,
          place: null,
          rating: null,
        };
        // Who it was up against: every tank that is not its own, side by side.
        const others = new Map<number, string[]>();
        round.seats.forEach((seat, tank) => {
          if (tanks.includes(tank)) return;
          others.set(seat.side, [...(others.get(seat.side) ?? []), seat.key]);
        });
        const sides = [...others.values()]
          .map((keys) => keys.sort())
          .sort((a, b) => a.join('+').localeCompare(b.join('+')));
        const metId = sides.map((keys) => keys.join('+')).join('|');
        let met = row.against.find((candidate) => candidate.id === metId);
        if (!met) {
          met = {
            id: metId,
            sides,
            rounds: 0,
            wins: 0,
            draws: 0,
            losses: 0,
            outlasts: 0,
            kills: 0,
            deaths: 0,
            points: 0,
          };
          row.against.push(met);
        }
        const deaths = tanks.filter((tank) => round.died[tank]).length;
        let kills = 0;
        for (const key of new Set(tanks.map((tank) => round.seats[tank].key))) {
          const theirs = tanks.filter((tank) => round.seats[tank].key === key);
          const killed = sum(theirs.map((tank) => round.kills[tank] ?? 0));
          let member = row.members.find((candidate) => candidate.key === key);
          if (!member) row.members.push((member = { key, count: theirs.length, kills: 0 }));
          member.kills += killed;
          kills += killed;
        }
        const on = (alive: readonly number[]) =>
          tanks.some((tank) => alive.includes(round.seats[tank].side));
        const result = outlasted
          ? on(outlasted)
            ? 'outlast'
            : 'loss'
          : round.survivor === null
            ? 'draw'
            : on([round.survivor])
              ? 'win'
              : 'loss';
        // The row's own numbers, and the same again for the opposition it met this round.
        for (const tally of [row, met]) {
          tally.rounds++;
          tally.kills += kills;
          tally.deaths += deaths;
          if (result === 'win') tally.wins++;
          else if (result === 'loss') tally.losses++;
          else tally.draws++;
          if (result === 'outlast') tally.outlasts++;
        }
        table.set(id, row);
      }
    }
    const rows = [...table.values()];
    const pointsOf = (tally: { kills: number; wins: number; outlasts: number }) =>
      tally.kills * POINTS.kill + tally.wins * POINTS.survive + tally.outlasts * OUTLAST;
    for (const row of rows) {
      row.points = pointsOf(row);
      row.average = row.points / row.rounds;
      row.members.sort((a, b) => b.kills - a.kills || a.key.localeCompare(b.key));
      for (const met of row.against) met.points = pointsOf(met);
      row.against.sort((a, b) => b.rounds - a.rounds || a.id.localeCompare(b.id));
    }
    const ratio = (row: BoardRow) => row.kills / Math.max(1, row.deaths);
    const placed = (row: BoardRow) => row.rounds >= MIN_ROUNDS;
    rows.sort(
      (a, b) =>
        Number(placed(b)) - Number(placed(a)) ||
        b.average - a.average ||
        ratio(b) - ratio(a) ||
        b.kills - a.kills ||
        a.deaths - b.deaths ||
        a.id.localeCompare(b.id),
    );
    const level = (a: BoardRow, b: BoardRow) =>
      a.average === b.average && a.kills === b.kills && a.deaths === b.deaths;
    const best = rows[0] && placed(rows[0]) ? rows[0].average : 0;
    rows.forEach((row, index) => {
      if (!placed(row)) return;
      const above = rows[index - 1];
      row.place = above && level(row, above) ? above.place : index + 1;
      row.rating = best > 0 ? (row.average / best) * 100 : 0;
    });
    return { mode, kind, rounds: played.length, rows };
  });
}

/** The rows in first place on a board; none until somebody has played MIN_ROUNDS rounds of it. */
export function champions(board: Board): BoardRow[] {
  return board.rows.filter((row) => row.place === 1);
}

/** Rounds each side of a group won, and the rounds that were nobody's. */
export function sideWins(
  rounds: readonly RoundRecord[],
  sides: number,
): { wins: number[]; draws: number } {
  const wins = Array<number>(sides).fill(0);
  let draws = 0;
  for (const round of rounds) {
    if (round.survivor === null) draws++;
    else if (round.survivor < sides) wins[round.survivor]++;
  }
  return { wins, draws };
}
