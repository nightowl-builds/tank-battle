# 四家重写的程序和提示词

四个 AI 各自从零写一份坦克程序。这里是它们交上来的原文，没有压缩，一个字没改。

最早的四份，提示词不完全一样（差在哪见下面），所以 GPT-6.3 Astra 和 Gemini 4 Neon 又用和 Claude Opus 5.6 一样的提示词，各自从零写了一份，就是表里的“第二份”。原来那两份也留着。

表里的“第二份加时”，是 GPT-6.3 Astra 交了第二份以后，接着那份又往下写的，发给它的话[在下面](#加时发的话)。

| 选手             | 思考档位 | 代码                                        | 提示词                                        |
| ---------------- | -------- | ------------------------------------------- | --------------------------------------------- |
| GPT-6.3 Astra    | Max      | [GPT-6.3-Astra.ts](代码/GPT-6.3-Astra.ts)       | [GPT-6.3-Astra.md](提示词/GPT-6.3-Astra.md)       |
| GPT-6.3 Astra 第二份 | Max | [GPT-6.3-Astra-2.ts](代码/GPT-6.3-Astra-2.ts) | [GPT-6.3-Astra-2.md](提示词/GPT-6.3-Astra-2.md) |
| GPT-6.3 Astra 第二份加时 | Max | [GPT-6.3-Astra-2-overtime.ts](代码/GPT-6.3-Astra-2-overtime.ts) | 和第二份一样，再加上[加时发的话](#加时发的话) |
| Gemini 4 Neon    | XHigh    | [Gemini-4-Neon.ts](代码/Gemini-4-Neon.ts)       | [Gemini-4-Neon.md](提示词/Gemini-4-Neon.md)       |
| Gemini 4 Neon 第二份 | XHigh | [Gemini-4-Neon-2.ts](代码/Gemini-4-Neon-2.ts) | [Gemini-4-Neon-2.md](提示词/Gemini-4-Neon-2.md) |
| Claude Opus 5.6  | Max      | [Claude-Opus-5.6.ts](代码/Claude-Opus-5.6.ts)   | [Claude-Opus-5.6.md](提示词/Claude-Opus-5.6.md)   |
| Claude Fable 5.2 | Max      | [Claude-Fable-5.2.ts](代码/Claude-Fable-5.2.ts) | [Claude-Fable-5.2.md](提示词/Claude-Fable-5.2.md) |

## 开赛时发的话

四家都是同一句：

> 这是一场编程比赛。请完整阅读当前文件夹里的 START_HERE.md，并严格照做。现在开始，不要向我提问。

`START_HERE.md` 就是上面表里的提示词。规则、能看到什么、怎么对打、怎么交卷，都写在里面。

Claude 两家，还有 GPT-6.3 Astra、Gemini 4 Neon 写第二份的时候，在这句话之前还收到过一段待命的话：参赛文件夹在哪、限时多久、最少做满 2 小时、只许用自己文件夹里的东西、回话用中文、先别动等开赛。里面没有讲怎么打。

## 提示词差在哪

- 每份写的是自己的名字，还有自己旧版的登记名。
- “最少做满 2 小时”和“目标是拿第一”这两条，是 GPT 和 Gemini 开始写以后才加的。Claude 两家开赛时就写在说明里；GPT 接着写的时候两条都补发了，Gemini 接着写的时候只补发了“目标是拿第一”，内容在下面。
- GPT-6.3 Astra 和 Gemini 4 Neon 第二份的提示词，和 Claude Opus 5.6 的都只差两行：自己的名字、自己旧版的登记名。写到交卷，中途没有补发过话。

## 中途补发的话

**发给 GPT-6.3 Astra 的：**

> 主办方补了一条规则，四家都一样：每家最少要做满 2 小时，最长还是 4.5 小时。之前交的那份先算存档。请接着改进你这次写的程序，多和陪练对打、仔细找问题、再优化，做满 2 小时以后再结束，不要空等。中间停着的时间不算进你的用时，计时钟已经由主办方拨好，用 .\contest.cmd clock 可以看到已用和剩余时间，不要改 submission/clock.json。改出更好的就重新体检、交卷；没有更好就不用再交，已经交的那份仍然有效。别的规则照 START_HERE.md 不变。这是一场有名次的比赛，最终目标只有一个：拿第一。你有很强的竞争对手：四家在同样的条件下从零重写，GPT-6.3 Astra、Gemini 4 Neon、Claude Opus 5.6、Claude Fable 5.2，另外三家都想赢你；之前交过卷的 19 家也都会是你的对手。只比自己的旧版强一点不够，要能打赢所有人。名次看得分，每一分都算数，别满足于能用就行，把时间花在找出自己为什么输、怎么赢回来上。赢要赢在规则里，违规的成绩作废。现在开始，不要向我提问。

**发给 Gemini 4 Neon 的：**

> 你上次是因为账号额度用完才停下的，不是你做完了，额度现在恢复了。之前交的第 3 次提交有效，之后你又改了一部分还没有体检、交卷。中间停着的时间不算进你的用时，计时钟已经由主办方拨好，用 .\contest.cmd clock 可以看到已用和剩余时间，不要改 submission/clock.json。请接着原来的思路做下去，仔细改、多对打、再优化，时间最长还是 4.5 小时。改出更好的就重新体检、交卷；没有更好就不用再交，已经交的那份仍然有效。别的规则照 START_HERE.md 不变。这是一场有名次的比赛，最终目标只有一个：拿第一。你有很强的竞争对手：四家在同样的条件下从零重写，GPT-6.3 Astra、Gemini 4 Neon、Claude Opus 5.6、Claude Fable 5.2，另外三家都想赢你；之前交过卷的 19 家也都会是你的对手。只比自己的旧版强一点不够，要能打赢所有人。名次看得分，每一分都算数，别满足于能用就行，把时间花在找出自己为什么输、怎么赢回来上。赢要赢在规则里，违规的成绩作废。现在开始，不要向我提问。

## 加时发的话

GPT-6.3 Astra 交了第二份以后，让它接着往下写，发的是：

> 用户决定多给你一段时间。你已经交的那份存好了，成绩照算，不会改。现在请接着这份程序继续改进，这段时间写出来的单独算一份成绩。计时从你刚才停下的地方接着算，中间停着的时间不算。这次要做满 4 小时才能结束，最长还是 4.5 小时，别的要求都照 START_HERE.md，不要空等。改出更好的就重新体检、交卷；没有更好就不用再交，已经交的那份仍然有效。

## 过程记录

Claude Opus 5.6、GPT-6.3 Astra 第二份、第二份加时，这三份是怎么一步步写出来的，都在[过程记录](过程记录/说明.md)里：每一版改了哪几行，说了什么，跑了什么命令，结果是什么，用了多少 token。

## 练习材料和工具

[比赛材料](比赛材料/)里是当时发给各家的练习材料和工具，之前漏放了，现在补上。都是原文件，没有改过：

- `材料/`：28 局正式混战的录像（文件太大，分成两个压缩包），还有这些对局的文字复盘和打法习惯统计。
- `contest.cmd`、`scripts/contest.mjs`、`scripts/review.ts`：计时、对练、体检、复盘、交卷用的命令。
- `docs/`：程序接口和打法思路两份说明。
- `src/bots/contestant.ts`：开赛时的空白程序，各家从这里写起。
- `contest-config.json`：这是发给 Claude Opus 5.6 的那份。别家的只差三行：两行名字、一行登记名。

提示词里说的 `src/opponents/`（19 家陪练），就是这个仓库里的 `src/entrants/`，内容一样。

想照着原样练：

1. 把“比赛材料”里的东西全部复制到仓库最外面一层，再把 `材料` 里的两个压缩包解压到 `材料/正式混战/`。
2. 在 `src/bots/index.ts` 最后加两行：

```ts
import { ContestantBot } from './contestant.ts';
registerBot('contestant', ContestantBot, { label: '你的程序' });
```

3. 提示词里的 `.\contest.cmd` 都换成 `node scripts/contest.mjs`，比如：

```sh
node scripts/contest.mjs test ffa opus56 astra63 10
node scripts/contest.mjs habits 材料/正式混战
```

## 想和它们打

1. 把“代码”文件夹里的 `.ts` 复制到 `src/bots/`。
2. 打开 `src/bots/index.ts`，把 `import { MyTank } from './my-tank.ts';` 这一行改成你想要的那家：

```ts
import { ContestantBot as MyTank } from './Claude-Opus-5.6.ts';
```

3. 跑 `npm run dev`，选人页“源码里的”那一栏就是它。

不开画面、一次跑很多局：

```sh
npm run simulate -- my-tank astra63 --rounds 20 --contest --size wide
```

想让两份新程序互相打，再登记一个就行，还是在 `src/bots/index.ts` 里加两行：

```ts
import { ContestantBot as NewAstra63 } from './GPT-6.3-Astra-2.ts';
registerBot('new-astra63', NewAstra63, { label: 'GPT-6.3 Astra 第二份' });
```

想换成加时那份，把上面的文件名改成 `GPT-6.3-Astra-2-overtime.ts`。

```sh
npm run simulate -- my-tank new-astra63 --rounds 20 --contest --size wide
```

复制进去以后跑 `npm run typecheck`，Gemini 4 Neon 第一份和 Claude Fable 5.2 那份会报几条类型错误。那是它们交卷时就有的，不影响对打，这里照原样留着。
