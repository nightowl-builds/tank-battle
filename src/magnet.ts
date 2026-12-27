// How a magnetic field turns a shell it holds. The simulation uses exactly these two functions, so a
// program that wants to know where a held shell goes next can call them too.
import { angleDiff, clamp } from './math.ts';
import { DEFENCES } from './rules.ts';
import type { Point } from './types.ts';

interface Moving extends Point {
  vx: number;
  vy: number;
}

/**
 * Which way round a tank a shell is going: 1 with the angle from the tank growing (clockwise on
 * screen, where y points down), -1 against. A field fixes this when it takes hold of a shell, and
 * keeps turning the shell that way round however walls knock it about.
 */
export function spinOf(shell: Readonly<Moving>, tank: Readonly<Point>): 1 | -1 {
  return (shell.x - tank.x) * shell.vy - (shell.y - tank.y) * shell.vx >= 0 ? 1 : -1;
}

/**
 * The velocity a held shell has after one step of `dt` seconds. Its speed stays the same; its
 * heading turns, by no more than the field's turn rate, toward circling the tank in the shell's
 * spin, leaning outward when the shell is nearer than the orbit distance and inward when farther.
 * Moving the shell, and bouncing it off walls, is then done as for any other shell.
 */
export function magnetSteer(
  shell: Readonly<Moving>,
  tank: Readonly<Point>,
  spin: 1 | -1,
  dt: number,
): { vx: number; vy: number } {
  const { orbit, pull, turn } = DEFENCES.magnet;
  const rx = shell.x - tank.x,
    ry = shell.y - tank.y;
  const away = Math.hypot(rx, ry) || 1e-6;
  const ux = rx / away,
    uy = ry / away;
  const lean = ((orbit - away) / orbit) * pull;
  const wanted = Math.atan2(ux * spin + uy * lean, -uy * spin + ux * lean);
  const heading = Math.atan2(shell.vy, shell.vx);
  const next = heading + clamp(angleDiff(wanted, heading), -turn * dt, turn * dt);
  const speed = Math.hypot(shell.vx, shell.vy);
  return { vx: Math.cos(next) * speed, vy: Math.sin(next) * speed };
}
