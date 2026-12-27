import { freezeTree } from '../bots/context.ts';
import type { WorldFrame } from './connection.ts';

type SeenTank = WorldFrame['tanks'][number];

/**
 * A frame as one player may see it. A living tank of another team that is under camouflage is
 * replaced by the picture taken when its camouflage began, carrying only the time the camouflage
 * has left; the tank itself and its own team see it as it is. Nothing else in a frame is hidden.
 * The frame itself is returned, untouched, when it holds nothing this player may not see.
 */
export function frameFor(frame: WorldFrame, viewerId: number): WorldFrame {
  const viewer = frame.tanks[viewerId];
  if (!viewer) return frame;
  const picture = (tank: SeenTank): SeenTank | null =>
    tank.alive && tank.team !== viewer.team && tank.camo?.seen
      ? { ...tank.camo.seen, camo: { left: tank.camo.left } }
      : null;
  if (!frame.tanks.some(picture)) return frame;
  return freezeTree({
    ...frame,
    tanks: frame.tanks.map((tank) => picture(tank) ?? tank),
  }) as WorldFrame;
}
