// 比赛提交文件：只改这一个文件。规则见 START_HERE.md。
// 这是一个空程序：什么也不做，站着挨打。请从零写你自己的程序。
import { AbstractPlayer } from '../players/abstract-player.ts';
import { CONTEST_PROFILE } from '../rules.ts';
import type { Decision, PlayerContext } from '../players/types.ts';

export class ContestantBot extends AbstractPlayer {
  constructor() {
    // 比赛中所有坦克的速度、转向和开火间隔都固定，这里写别的数字也不会生效。
    super(CONTEST_PROFILE);
  }

  override decide(_context: PlayerContext): Decision {
    return { segments: [{ ticks: 12 }] };
  }
}
