// 场上能用的程序都在这里登记。加一个自己的：写好 class，在这里 import、registerBot，
// 再到 src/stream/lineup.ts 的 ENTRANTS 里加一行，选人页上就有了。
import { EasyBot } from './builtin/easy-bot.ts';
import { MediumBot } from './builtin/medium-bot.ts';
import { HardBot } from './builtin/hard-bot.ts';
import { MyTank } from './my-tank.ts';
// 各家 AI 写的程序，压缩过，只用来对打（src/entrants/）。
import { ContestantBot as Fable52 } from '../entrants/fable52.js';
import { ContestantBot as Opus56 } from '../entrants/opus56.js';
import { ContestantBot as Sonnet56 } from '../entrants/sonnet56.js';
import { ContestantBot as Opus55 } from '../entrants/opus.js';
import { ContestantBot as Astra63 } from '../entrants/astra63.js';
import { ContestantBot as Astra62 } from '../entrants/astra62.js';
import { ContestantBot as Sol62 } from '../entrants/sol62.js';
import { ContestantBot as Astra6 } from '../entrants/astra.js';
import { ContestantBot as Sol61 } from '../entrants/sol.js';
import { ContestantBot as Neon } from '../entrants/neon.js';
import { ContestantBot as Argon } from '../entrants/argon.js';
import { ContestantBot as Hydrogen } from '../entrants/hydrogen.js';
import { ContestantBot as Carbon } from '../entrants/carbon.js';
import { ContestantBot as DeepSeek1214 } from '../entrants/deepseek1214.js';
import { ContestantBot as DeepSeek } from '../entrants/deepseek.js';
import { ContestantBot as Glm } from '../entrants/glm.js';
import { ContestantBot as Qwen } from '../entrants/qwen.js';
import { ContestantBot as Kimi } from '../entrants/kimi.js';
import { ContestantBot as Doubao } from '../entrants/doubao.js';
import { registerBot } from './registry.ts';

export type { BotContext, BotMetadata, BotConstructor } from './types.ts';
export { EasyBot, MediumBot, HardBot };
export { registerBot, createBot, getBotType, getBotTypes, hasBot } from './registry.ts';

// 游戏自带的三档电脑。
registerBot('easy', EasyBot, { label: 'Easy' });
registerBot('medium', MediumBot, { label: 'Medium' });
registerBot('hard', HardBot, { label: 'Hard' });

registerBot('my-tank', MyTank, { label: '我的坦克' });

registerBot('fable52', Fable52, { label: 'Claude Fable 5.2' });
registerBot('opus56', Opus56, { label: 'Claude Opus 5.6' });
registerBot('sonnet56', Sonnet56, { label: 'Claude Sonnet 5.6' });
registerBot('opus', Opus55, { label: 'Claude Opus 5.5' });
registerBot('astra63', Astra63, { label: 'GPT-6.3 Astra' });
registerBot('astra62', Astra62, { label: 'GPT-6.2 Astra' });
registerBot('sol62', Sol62, { label: 'GPT-6.2 Sol' });
registerBot('astra', Astra6, { label: 'GPT-6 Astra' });
registerBot('sol', Sol61, { label: 'GPT-6.1 Sol' });
registerBot('neon', Neon, { label: 'Gemini 4 Neon' });
registerBot('argon', Argon, { label: 'Gemini 4 Argon' });
registerBot('hydrogen', Hydrogen, { label: 'Gemini 4 Hydrogen' });
registerBot('carbon', Carbon, { label: 'Gemini 4 Carbon' });
registerBot('deepseek1214', DeepSeek1214, { label: 'DeepSeek V4.1 Flash 1214' });
registerBot('deepseek', DeepSeek, { label: 'DeepSeek V4.1 Flash' });
registerBot('glm', Glm, { label: 'GLM-5.3' });
registerBot('qwen', Qwen, { label: 'Qwen4 Max Preview' });
registerBot('kimi', Kimi, { label: 'Kimi K3.1 Pro' });
registerBot('doubao', Doubao, { label: 'Doubao Seed 2.1 Pro' });
