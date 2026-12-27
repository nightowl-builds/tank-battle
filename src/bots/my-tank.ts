// 你自己的坦克程序，从这里改起。存盘以后网页会自己刷新，选人页“源码里的”那一栏就是它。
// 现在这份能跑、但很弱：朝最近的敌人转过去，一边开车一边开火。
// 能看到什么、规则是什么：src/stream/custom-guide/guide.md。
import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { Decision, PlayerContext } from '../players/types.ts';

export class MyTank extends AbstractPlayer {
  constructor() {
    // 选人页上所有坦克的速度、转向和开火间隔都一样，这里写别的数字也不会生效。
    super(CONTEST_PROFILE);
  }

  override decide({ observe }: PlayerContext): Decision {
    const world = observe();
    const target = world.enemies[0];
    if (!target) return { segments: [{ ticks: 12 }] };
    const wanted = Math.atan2(target.y - world.self.y, target.x - world.self.x);
    const turn = Math.atan2(
      Math.sin(wanted - world.self.angle),
      Math.cos(wanted - world.self.angle),
    );
    return {
      segments: [
        {
          ticks: 12,
          steer: Math.max(-1, Math.min(1, turn * 3)),
          throttle: 0.6,
          fire: Math.abs(turn) < 0.1 ? 'once' : undefined,
        },
      ],
    };
  }
}
