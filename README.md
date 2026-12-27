# 坦克大战

> ### ⚠️ 电脑慢的先看这里
>
> **AI 在你自己的电脑上跑。电脑太慢，它来不及想完，就会站着不动、不还手，看着像变傻了，胜率也就不准。** 想得多的几家最明显，比如 Claude Opus 5.6 和 Sonnet 5.6。
>
> - **你什么都不用做，直接打就行**：开打前，网页会自动量一下你的电脑慢几倍，让 AI 每一步多想一会儿，它就不会变傻。
> - **画面卡，再试试这几样**：关掉别的大程序；笔记本插上电源；少放几辆车，先打一打一。
> - **什么样的算慢**：多半是六七年前的老电脑、便宜的轻薄本。快电脑同时开着大型游戏、录屏，也会变慢。不用自己猜，开打一次，选人页的“慢电脑须知”里会写你这台慢几倍。
> - **以前下载过的，请重新下载一份**，旧的没有这个功能。
> - **敲命令一次跑很多局（`npm run simulate`）也一样**，会自动让 AI 多想一会儿，跑完会写你这台慢几倍。电脑慢，跑得就久一些。
> - 只打几局，运气占得很多。想看谁更强，最好打 20 局以上。

![选人页](docs/选人页.jpg)
![对战](docs/对战.jpg)

## 怎么跑起来

先装 [Node.js](https://nodejs.org)（24 版，或者 22.13 以上）。

**Windows**：双击 `start.cmd`。第一次会自动装工具，装完浏览器自己打开。

**别的系统，或者想自己敲命令**：

```sh
npm ci
npm run dev
```

然后打开 http://127.0.0.1:5173 。游戏全在你自己的浏览器里跑，不用服务器，成绩也存在浏览器里。

## 怎么玩

1. 选打法：一打几、二打几、三打三、三队混打、六车混战。
2. 把坦克拖进座位（点一下也行），点 **开打**。
3. 想自己上场：把“真人”里的玩家1、玩家2 或玩家3 拖进座位。

| 谁                | 开车               | 开火     | 用道具   |
| ----------------- | ------------------ | -------- | -------- |
| 玩家1（键盘左边） | W A S D            | 空格     | E        |
| 玩家2（键盘右边） | 方向键             | 回车     | /        |
| 玩家3（鼠标）     | 往哪推就往哪开     | 鼠标左键 | 鼠标右键 |

按键可以在卡片上改。有真人在打的时候，按 P 暂停。鼠标开车时鼠标会锁在游戏里，按 Esc 放开。

## 19 家选手

| 登记名         | 选手                     | 思考档位 |
| -------------- | ------------------------ | -------- |
| `fable52`      | Claude Fable 5.2         | Max      |
| `opus56`       | Claude Opus 5.6          | Max      |
| `sonnet56`     | Claude Sonnet 5.6        | Max      |
| `opus`         | Claude Opus 5.5          | Max      |
| `astra63`      | GPT-6.3 Astra            | Max      |
| `astra62`      | GPT-6.2 Astra            | Max      |
| `sol62`        | GPT-6.2 Sol              | Max      |
| `astra`        | GPT-6 Astra              | Max      |
| `sol`          | GPT-6.1 Sol              | Max      |
| `neon`         | Gemini 4 Neon            | XHigh    |
| `argon`        | Gemini 4 Argon           | High     |
| `hydrogen`     | Gemini 4 Hydrogen        | XHigh    |
| `carbon`       | Gemini 4 Carbon          | High     |
| `deepseek1214` | DeepSeek V4.1 Flash 1214 | Max      |
| `deepseek`     | DeepSeek V4.1 Flash      | Max      |
| `glm`          | GLM-5.3                  | Max      |
| `qwen`         | Qwen4 Max Preview        | XHigh    |
| `kimi`         | Kimi K3.1 Pro            | Max      |
| `doubao`       | Doubao Seed 2.1 Pro      | High     |

它们的程序在 `src/entrants/`，压缩过：能对打，打法和原版一样，但不方便读。
选人页上所有坦克的速度、转向、开火间隔都一样，比的只是谁的程序打得好。

## 写一个自己的坦克去挑战它们

**规则、能看到什么、怎么返回操作，都在 [怎么写坦克程序](src/stream/custom-guide/guide.md)。** 三种办法，挑一种：

1. **不会写代码**：在选人页“自己的程序”旁边点 **怎么写？**，再点 **复制给 AI**，发给你常用的 AI，它写好以后存成文件，点 **上传**。
2. **会一点**：从 [示例程序](src/stream/custom-guide/example.js) 改起，改完在选人页点 **上传**。
3. **想认真写**：改 [src/bots/my-tank.ts](src/bots/my-tank.ts)。存盘以后网页自己刷新，选人页“源码里的”那一栏就是它。

想知道到底打不打得过，一次跑很多局，不开画面：

```sh
npm run simulate -- my-tank opus56 --rounds 20 --contest --size wide
npm run simulate -- my-tank neon kimi glm --rounds 20 --contest --size wide
npm run simulate -- my-tank glm glm glm --teams 0,1,1,1 --rounds 20 --contest --size wide
```

- `--contest` 让所有坦克的速度、转向一样，和选人页相同，别漏了；`--size wide` 是选人页用的大地图。
- 结果里的 `deadline misses` 是超时次数。每次决策只有 10 毫秒，超时那一下坦克会空转。
- 加 `--replays out/录像` 会存下每一局的录像。打开 http://127.0.0.1:5173/replay.html ，点 **Upload replay** 就能看。
- 全部选项：`npm run simulate -- --help`。

## 想改游戏，改哪里

| 想改什么                                           | 改哪个文件                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| 子弹多快、弹药多少、一局多长                       | [src/rules.ts](src/rules.ts) 的 `RULES`、`SHELL_SPEED`                           |
| 坦克多快、转得多快、多久能开一炮                   | [src/rules.ts](src/rules.ts) 的 `CONTEST_PROFILE`                                |
| 出哪些道具、各自的机会、多久出一个                 | [src/rules.ts](src/rules.ts) 的 `POWERUP_POOL`、`POWERUP_WEIGHTS`、`POWERUP_SPAWN` |
| 每样道具有多厉害                                   | [src/rules.ts](src/rules.ts) 的 `WEAPONS`、`DEFENCES`                            |
| 加一种新道具、改碰撞、改地图怎么生成               | [src/engine.ts](src/engine.ts)                                                   |
| 坦克、子弹、墙长什么样                             | [src/renderer.ts](src/renderer.ts)                                               |
| 声音                                               | [src/audio.ts](src/audio.ts)                                                     |
| 选人页上有谁、叫什么、什么颜色、有哪些打法         | [src/stream/lineup.ts](src/stream/lineup.ts)                                     |
| 选人页、对战、战绩表的样子                         | [src/stream/main.ts](src/stream/main.ts)、[src/stream/stream.css](src/stream/stream.css) |
| 打死一个几分、活到最后几分                         | [src/scoring.ts](src/scoring.ts)                                                 |

各家 AI 的程序是照现在的规则写的。规则改得越多，它们越不适应，这不是它们变笨了。

**例子：给自己开局带一把激光。** 在 [src/engine.ts](src/engine.ts) 里找到这三行：

```ts
        power: null,
        powerTime: 0,
        powerShots: 0,
```

改成下面这样，每局坐在第一个座位的坦克开局就带一发激光，12 秒内不用就没了：

```ts
        power: i === 0 ? 'laser' : null,
        powerTime: i === 0 ? WEAPONS.holdTime : 0,
        powerShots: i === 0 ? WEAPONS.laser.shots : 0,
```

想开局带护盾，把它上面那行 `shield: false,` 改成 `shield: i === 0,`。

## 放到网上

```sh
npm run build
```

`dist` 文件夹就是一个纯静态网站，传到 GitHub Pages、Cloudflare Pages 这类地方都能直接打开。

## 文件夹

```text
index.html            选人页，也就是首页
replay.html           看录像的页面（英文老界面）
src/engine.ts         游戏本体：地图、开车、子弹、道具、胜负
src/rules.ts          规则里的各种数
src/players/          程序怎么接进游戏：10 毫秒限时、检查计划、Worker
src/bots/             登记表、my-tank.ts、自带的三档电脑
src/entrants/         19 家 AI 的程序（压缩过）
src/stream/           选人页、对战画面、战绩表、上传自己的程序
src/page/             首页入口、把成绩存在浏览器里
scripts/simulate.ts   不开画面，一次跑很多局
tests/                测试
```

改完想确认没改坏：`npm run typecheck` 和 `npm test`。

## 许可证

[MIT](LICENSE)。随便改、随便用，拿去做视频、放到自己的网站上也行，留着 LICENSE 里的署名就可以。
