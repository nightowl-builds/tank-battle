/* global console, process */
// 第六轮参赛工具：计时、练习、复盘、体检、交卷。
// 这一轮规则变了（新道具、激光前摇、得分制），各家在自己现在的程序上改，可以和别家现在的程序对打练习。
// 成绩按得分算：杀一个敌人 1 分，一局结束时只剩自己这一方活着加 2 分。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = JSON.parse(readFileSync(path.join(root, 'contest-config.json'), 'utf8'));
const BOT_FILE = path.join(root, 'src', 'bots', 'contestant.ts');
const PREVIOUS_FILE = path.join(root, '材料', '你的上一版.ts');
const OUT_DIR = path.join(root, 'submission');
const CLOCK_FILE = path.join(OUT_DIR, 'clock.json');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const REPORT_FILE = path.join(OUT_DIR, 'report.md');
const CHECK_FILE = path.join(OUT_DIR, 'check.json');
const OLD_CHECK_FILE = path.join(OUT_DIR, 'check-old.json');
const COPY_FILE = path.join(OUT_DIR, 'contestant.ts');
const PRACTICE_DIR = path.join(root, '练习录像');
const TSX = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
/** 别家现在的程序，登记名和显示的名字。 */
const OTHERS = CONFIG.others.map((other) => other.id);
/** 新手包没有“上一版”：新选手以前没交过程序。 */
const HAS_PREVIOUS = existsSync(path.join(root, 'src', 'bots', 'previous.ts'));
/** 一张地图最多六辆车。 */
const MAX_TANKS = 6;
const MINE = CONFIG.contestantLabel ?? '你的新版';
const NAMES = {
  contestant: MINE,
  ...(HAS_PREVIOUS ? { previous: '你的上一版' } : {}),
  hard: '内置 Hard',
  ...Object.fromEntries(CONFIG.others.map((other) => [other.id, other.label])),
};
const REPORT_HEADINGS = CONFIG.reportHeadings ?? ['接着改还是重写', '上一版的问题', '这版改了什么', '自测结果'];
/** 限时（秒）。只有限时的包（contest-config.json 里有 timeLimitMinutes，比如 Carbon 的 4 小时）才有；到点以后不收卷。 */
const LIMIT = CONFIG.timeLimitMinutes ? CONFIG.timeLimitMinutes * 60 : null;
const LIMIT_TEXT = LIMIT ? `${CONFIG.timeLimitMinutes / 60} 小时` : '';
/** 剩这么多秒以内，每条命令跑完都提醒一句。 */
const REMIND_WITHIN = 30 * 60;
/** 体检大概要多久，说给参赛的 AI 听。对练版的陪练算得多，慢一些，在 contest-config.json 里另写。 */
const CHECK_TIME = CONFIG.checkTime ?? '七八分钟';
const NUMBERS_HEADING = '## 用时和代码行数';

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function readClock() {
  if (!existsSync(CLOCK_FILE)) return null;
  return JSON.parse(readFileSync(CLOCK_FILE, 'utf8'));
}

function elapsedSeconds(clock) {
  return (Date.now() - Date.parse(clock.startedAt)) / 1000;
}

function start() {
  mkdirSync(OUT_DIR, { recursive: true });
  const existing = readClock();
  if (existing) {
    console.log(`计时早已开始，不会重置。开始时间：${existing.startedAt}`);
    return clock();
  }
  const startedAt = new Date().toISOString();
  writeFileSync(CLOCK_FILE, JSON.stringify({ startedAt }, null, 2) + '\n');
  if (LIMIT) {
    const end = new Date(Date.parse(startedAt) + LIMIT * 1000).toLocaleString('zh-CN', { hour12: false });
    console.log(`计时开始：${startedAt}。限时 ${LIMIT_TEXT}，到 ${end}（本机时间）为止，到点以后不再收卷。用时会公开。`);
  } else {
    console.log(`计时开始：${startedAt}。不限时，用时会公开。`);
  }
  return 0;
}

function clock() {
  const current = readClock();
  if (!current) {
    console.log('还没有开始计时。先运行：contest start');
    return 1;
  }
  const used = elapsedSeconds(current);
  if (!LIMIT) console.log(`已用 ${formatDuration(used)}。`);
  else if (used >= LIMIT) console.log(`已用 ${formatDuration(used)}，已经过了 ${LIMIT_TEXT}的限时，不再收卷。算到点前最后一次交的那份。`);
  else console.log(`已用 ${formatDuration(used)}，还剩 ${formatDuration(LIMIT - used)}（限时 ${LIMIT_TEXT}）。`);
  return 0;
}

/** 限时的包：快到点或已经过点时，在命令跑完后提醒一句。 */
function remindTime() {
  const current = LIMIT ? readClock() : null;
  if (!current) return;
  const left = LIMIT - elapsedSeconds(current);
  if (left <= 0) console.log(`\n【时间】已经过了 ${LIMIT_TEXT}的限时，不再收卷。`);
  else if (left <= REMIND_WITHIN)
    console.log(`\n【时间】还剩 ${formatDuration(left)}。到点不收卷：体检要${CHECK_TIME}，还没交过卷、或者想交现在这份的话，该体检、交卷了。`);
}

/** 分值用游戏代码里的那一份（src/scoring.ts），只在要算分时加载。 */
let POINTS;
async function loadPoints() {
  if (!POINTS) {
    const { tsImport } = await import('tsx/esm/api');
    const file = pathToFileURL(path.join(root, 'src', 'scoring.ts')).href;
    POINTS = (await tsImport(file, import.meta.url)).POINTS;
  }
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 95% 范围要乘的倍数（t 分布，按局数减一查）。局数少时比 1.96 大得多：2 局是 12.7，10 局是 2.26。 */
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
function t95(count) {
  const freedom = count - 1;
  return freedom <= T95.length ? T95[freedom - 1] : 1.96 + 2.4 / freedom;
}

/**
 * 一串每局得分的平均数和 95% 范围（平均数 ± 倍数 × 标准误）。局数少的时候范围很宽，这是实情。
 * 每局得分全一样时（比如十局都是 0 分）算出来的波动是 0，范围会缩成一个点，看着像“十拿九稳”，其实只是局数少。
 * 所以波动最少按“有一局差了 1 分”算（标准差 1/√局数）。
 */
function meanRange(values) {
  const count = values.length;
  const mean = count ? values.reduce((sum, value) => sum + value, 0) / count : 0;
  const measured = count > 1 ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (count - 1)) : 0;
  const spread = count > 1 ? Math.max(measured, 1 / Math.sqrt(count)) : 0;
  const margin = count > 1 ? (t95(count) * spread) / Math.sqrt(count) : Infinity;
  const low = Math.max(0, mean - margin);
  const high = mean + margin;
  return { mean, low, high, text: count > 1 ? `${round2(low)}～${round2(high)}` : '局数太少，算不出' };
}

/** 跑一批对局，返回游戏自己写的整份报告；游戏打印的内容只在出错时显示。 */
function simulate({ bots, teams }, rounds, seed, replays) {
  const out = path.join(tmpdir(), `tank-contest-${process.pid}-${Date.now()}.json`);
  const args = [TSX, 'scripts/simulate.ts', ...bots, '--contest', '--size', 'wide', '--density', 'balanced'];
  args.push('--rounds', String(rounds), '--seed', seed, '--out', out);
  if (teams) args.push('--teams', teams);
  if (replays) args.push('--replays', replays);
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0 || !existsSync(out)) {
    process.stdout.write(run.stdout ?? '');
    process.stderr.write(run.stderr ?? '');
    throw new Error('对局没能跑完，看上面的报错。');
  }
  const report = JSON.parse(readFileSync(out, 'utf8'));
  rmSync(out, { force: true });
  return report;
}

/**
 * 把一批对局算成“你这一方”的成绩。side 是你这一方在 bots 里的位置（你自己总是第 0 个）。
 * 每局得分＝这一方杀的敌人×1＋（这一局结束时只剩这一方活着 ? 2 : 0），一队只加一次。
 */
function tally(match, report) {
  const perRound = [];
  let kills = 0;
  let deaths = 0;
  let survivals = 0;
  let unfinished = 0;
  const me = { deadlineMisses: 0, invalidPlans: 0, othersMisses: 0 };
  for (const result of report.results) {
    const mySlot = result.slotOrder.indexOf(0);
    me.othersMisses += (result.decisionStatistics ?? []).reduce((sum, item, slot) => sum + (slot === mySlot ? 0 : (item?.deadlineMisses ?? 0)), 0);
    const slots = match.side.map((botIndex) => result.slotOrder.indexOf(botIndex));
    const roundKills = slots.reduce((sum, slot) => sum + result.kills[slot], 0);
    const survived = result.survivals[slots[0]];
    perRound.push(roundKills * POINTS.kill + survived * POINTS.survive);
    kills += roundKills;
    deaths += slots.reduce((sum, slot) => sum + result.deaths[slot], 0);
    survivals += survived;
    if (!result.finished) unfinished++;
    const stats = result.decisionStatistics?.[result.slotOrder.indexOf(0)];
    if (stats) {
      me.deadlineMisses += stats.deadlineMisses;
      me.invalidPlans += stats.invalidPlans;
    }
  }
  const standings = report.summary.standings.map((side) => ({
    name: side.botIds.map((id) => NAMES[id] ?? id).join(' + '),
    mine: side.members.includes(0),
    points: side.points,
    kills: side.kills,
    deaths: side.deaths,
    killRatio: side.killRatio,
    survivals: side.survivals,
  }));
  const place = standings.findIndex((side) => side.mine) + 1;
  return { rounds: report.results.length, perRound, ...meanRange(perRound), kills, deaths, survivals, unfinished, standings, place, ...me };
}

function printTally(title, summary) {
  console.log(title);
  console.log(`得分榜（杀一个 ${POINTS.kill} 分，一局结束时只剩一方活着，这一方加 ${POINTS.survive} 分；先比得分，再比 KD）：`);
  summary.standings.forEach((side, index) =>
    console.log(
      `  第 ${index + 1} 名${side.mine ? '（你这一方）' : ''} ${side.name}：${side.points} 分，${side.kills} 杀 ${side.deaths} 死，KD ${round2(side.killRatio)}，活到最后 ${side.survivals} 局`,
    ),
  );
  console.log(`你这一方每局平均 ${round2(summary.mean)} 分（95% 范围 ${summary.text}）。${summary.rounds} 局里有 ${summary.unfinished} 局到时间还有几方活着，这种局没人加“活到最后”的分。`);
  console.log(`你的程序：决策超时 ${summary.deadlineMisses} 次，无效计划 ${summary.invalidPlans} 次。`);
  if (summary.deadlineMisses > 0 && summary.othersMisses > 0) console.log(busyNote(summary.othersMisses));
}

/** 别家的定稿程序平时几乎不超时。它们也跟着超时，多半是电脑这会儿在忙别的。 */
function busyNote(count) {
  return `同一批对局里别家的程序也超时了 ${count} 次。它们平时几乎不超时，所以这次有一部分可能是电脑在忙别的，不全是你的程序慢。过一会儿再跑一遍对照；自己量一下每次决策用多少毫秒最准。`;
}

const USAGE = `用法：
  contest test ffa [对手…] [局数] [种子]            混战，各自为战。不写对手就是六辆车：你和${OTHERS.length < MAX_TANKS ? '别家全部' : `别家的前 ${MAX_TANKS - 1} 家`}
  contest test 2v2 队友 对手 对手 [局数] [种子]      二打二
  contest test 1v3 对手 对手 对手 [局数] [种子]      你一个打三个（三个同队）
  contest test 3v1 队友 队友 对手 [局数] [种子]      你和两个队友打一个
  contest test vs 对手 [局数] [种子]                 一对一
  contest test hard [局数] [种子]                    和内置 Hard 单挑，只用来确认程序能跑
  名字可以写：${OTHERS.join('、')}${HAS_PREVIOUS ? '、previous（你的上一版）' : ''}。少写的位置按上面的顺序补。
  一张地图最多 ${MAX_TANKS} 辆车。后面加 --save 会把录像和决策记录存进 练习录像/`;

/** 按打法和点名的程序排出阵容。没点够名字的位置，按别家的顺序补上没用过的。 */
function lineup(mode, picked, first = 'contestant') {
  const known = [...OTHERS, ...(HAS_PREVIOUS ? ['previous'] : []), 'hard'];
  const unknown = picked.filter((name) => !known.includes(name));
  if (unknown.length) throw new Error(`不认识的名字：${unknown.join('、')}。可以写：${known.join('、')}`);
  if (mode === 'ffa' && picked.length > MAX_TANKS - 1) throw new Error(`一张地图最多 ${MAX_TANKS} 辆车，混战最多点 ${MAX_TANKS - 1} 个对手。`);
  const fill = (count) => {
    const chosen = picked.slice(0, count);
    for (const other of OTHERS) if (chosen.length < count && !chosen.includes(other)) chosen.push(other);
    return chosen;
  };
  const label = (ids) => ids.map((id) => NAMES[id]).join('、');
  if (mode === 'ffa') {
    // 别家有六家的时候（新手包），一张图坐不下，没点名就上前五家。
    const rivals = picked.length ? picked : OTHERS.slice(0, MAX_TANKS - 1);
    return { bots: [first, ...rivals], side: [0], title: `${rivals.length + 1} 家混战（各自为战）：对 ${label(rivals)}` };
  }
  if (mode === '2v2') {
    const [mate, a, b] = fill(3);
    return { bots: [first, mate, a, b], teams: '0,0,1,1', side: [0, 1], title: `二打二：和 ${NAMES[mate]} 一队，对 ${label([a, b])}` };
  }
  if (mode === '1v3') {
    const rivals = fill(3);
    return { bots: [first, ...rivals], teams: '0,1,1,1', side: [0], title: `一打三：一个打 ${label(rivals)}（他们同队）` };
  }
  if (mode === '3v1') {
    const [mateA, mateB, rival] = fill(3);
    return { bots: [first, mateA, mateB, rival], teams: '0,0,0,1', side: [0, 1, 2], title: `三打一：和 ${label([mateA, mateB])} 一队，打 ${NAMES[rival]}` };
  }
  if (mode === 'vs') {
    const [rival] = fill(1);
    return { bots: [first, rival], side: [0], title: `一对一：对 ${NAMES[rival]}` };
  }
  if (mode === 'hard') return { bots: [first, 'hard'], side: [0], title: '一对一：对内置 Hard' };
  return null;
}

function practice(args) {
  const save = args.includes('--save');
  const rest = args.filter((arg) => arg !== '--save');
  const mode = rest[0];
  const names = [];
  let at = 1;
  while (at < rest.length && !/^\d+$/.test(rest[at])) names.push(rest[at++]);
  const [rounds = '10', seed = String(Date.now())] = rest.slice(at);
  const match = mode ? lineup(mode, names) : null;
  if (!match) {
    console.log(USAGE);
    return 1;
  }
  const replays = save ? path.join(PRACTICE_DIR, `${mode}-${seed}`) : undefined;
  const report = simulate(match, Number(rounds), seed, replays);
  printTally(`${match.title}。${rounds} 局，种子 ${seed}`, tally(match, report));
  if (replays) console.log(`录像在 ${path.relative(root, replays)}，用 contest review 或 contest habits 看。`);
  return 0;
}

function sourceHash() {
  return createHash('sha256').update(readFileSync(BOT_FILE, 'utf8')).digest('hex');
}

/** 把两次体检的同一项放一起看：95% 范围有重叠就不能算进步或退步。 */
function compare(label, before, rows) {
  console.log('');
  console.log(label);
  for (const row of rows) {
    const earlier = before.rows.find((item) => item.name === row.name);
    if (!earlier) continue;
    const overlap = earlier.low <= row.high && row.low <= earlier.high;
    const verdict = overlap ? '范围重叠，差距在误差内，不能算进步' : row.low > earlier.high ? '这次明显更高，超出误差' : '这次明显更低，超出误差';
    console.log(`- ${row.name}：那次每局 ${round2(earlier.mean)} 分（${earlier.range}），这次 ${round2(row.mean)} 分（${row.range}）。${verdict}。`);
  }
}

/**
 * 体检：混战、二打二、一打三各打一批，报你这一方每局得多少分和 95% 范围。
 * `check old` 是让你的上一版坐在你的位置上打同样的项目，留作对照。
 */
function check(args) {
  const old = args[0] === 'old';
  if (old && !HAS_PREVIOUS) {
    console.log('这个包里没有“上一版”，做不了 check old。直接运行 contest check。');
    return 1;
  }
  const counts = (old ? args.slice(1) : args).map(Number);
  const [meleeRounds = 10, pairRounds = 10, soloRounds = 10] = counts;
  const first = old ? 'previous' : 'contestant';
  const [a, b, c, d, e, f = a] = OTHERS;
  const seed = `check-${Date.now()}`;
  const started = Date.now();
  // 混战：别家不超过五家时全上；有六家时一张图坐不下，轮流空一家，局数平摊。
  const melee = () =>
    OTHERS.length < MAX_TANKS
      ? [[lineup('ffa', [], first), meleeRounds]]
      : OTHERS.map((skipped, index) => [
          lineup('ffa', OTHERS.filter((id) => id !== skipped), first),
          Math.floor(meleeRounds / OTHERS.length) + (index < meleeRounds % OTHERS.length ? 1 : 0),
        ]);
  // 对练版（contest-config.json 里有 checkLineups）：陪练有十几家，按写好的几组阵容打，局数平摊，多出来的给前几组。
  const spread = (mode, groups, rounds) =>
    groups.map((names, index) => [lineup(mode, names, first), Math.floor(rounds / groups.length) + (index < rounds % groups.length ? 1 : 0)]);
  const planned = CONFIG.checkLineups;
  // 每一类分几种阵容打，免得成绩只取决于某一个队友或对手。
  const battery = planned ? [
    { name: '六家混战', parts: spread('ffa', planned.melee, meleeRounds) },
    { name: '二打二', parts: spread('2v2', planned.pairs, pairRounds) },
    { name: '一打三', parts: spread('1v3', planned.solo, soloRounds) },
  ] : [
    { name: '六家混战', parts: melee() },
    {
      name: '二打二',
      parts: [
        [lineup('2v2', [a, b, c], first), Math.ceil(pairRounds / 2)],
        [lineup('2v2', [d, e, f], first), Math.floor(pairRounds / 2)],
      ],
    },
    {
      name: '一打三',
      parts: [
        [lineup('1v3', [a, b, c], first), Math.ceil(soloRounds / 2)],
        [lineup('1v3', OTHERS.length < MAX_TANKS ? [c, d, e] : [d, e, f], first), Math.floor(soloRounds / 2)],
      ],
    },
  ];
  console.log(`体检开始（${old ? '你的上一版' : MINE}，种子 ${seed}）：六家混战 ${meleeRounds} 局，二打二 ${pairRounds} 局，一打三 ${soloRounds} 局，要${CHECK_TIME}……`);
  const rows = [];
  const groups = [];
  let othersMisses = 0;
  let deadlineMisses = 0;
  let invalidPlans = 0;
  for (const item of battery) {
    const perRound = [];
    let kills = 0;
    let survivals = 0;
    let unfinished = 0;
    item.parts.forEach(([match, rounds], index) => {
      if (rounds <= 0) return;
      const summary = tally(match, simulate(match, rounds, `${seed}-${item.name}-${index}`));
      perRound.push(...summary.perRound);
      kills += summary.kills;
      survivals += summary.survivals;
      unfinished += summary.unfinished;
      deadlineMisses += summary.deadlineMisses;
      invalidPlans += summary.invalidPlans;
      othersMisses += summary.othersMisses;
      if (planned) groups.push(`- ${match.title}：${summary.perRound.length} 局得 ${round2(summary.perRound.reduce((sum, value) => sum + value, 0))} 分，决策超时 ${summary.deadlineMisses} 次`);
    });
    const { mean, low, high, text } = meanRange(perRound);
    rows.push({ name: item.name, rounds: perRound.length, mean, low, high, range: text, kills, survivals, unfinished });
    console.log(`${item.name}：每局 ${round2(mean)} 分`);
  }
  console.log('');
  console.log('| 项目 | 局数 | 你这一方每局得分 | 95% 范围 | 击杀 | 活到最后 | 到时间没打完 |');
  console.log('|---|---:|---:|---|---:|---:|---:|');
  for (const row of rows) {
    console.log(`| ${row.name} | ${row.rounds} | ${round2(row.mean)} | ${row.range} | ${row.kills} | ${row.survivals} | ${row.unfinished} |`);
  }
  console.log(`| 决策超时 | ${deadlineMisses} 次 | 无效计划 ${invalidPlans} 次 | | | | |`);
  console.log('');
  if (groups.length) {
    console.log('每组阵容各得几分（局数很少，只用来找哪一组值得存录像细看，不用抄进说明）：');
    for (const line of groups) console.log(line);
    console.log('');
  }
  console.log(`得分：杀一个敌人 ${POINTS.kill} 分，一局结束时只剩你这一方活着加 ${POINTS.survive} 分（一队只加一次）。95% 范围的意思：真实水平大概率落在这个区间；两次体检的范围有重叠，差距就在误差内。`);
  const record = { checkedAt: new Date().toISOString(), seed, seconds: Math.round((Date.now() - started) / 1000), rows, deadlineMisses, invalidPlans };
  mkdirSync(OUT_DIR, { recursive: true });
  if (old) {
    writeFileSync(OLD_CHECK_FILE, JSON.stringify(record, null, 2) + '\n');
    console.log('');
    console.log('这是你上一版的成绩，已存成对照（submission/check-old.json）。以后每次体检都会和它比。');
    return 0;
  }
  const previous = existsSync(CHECK_FILE) ? JSON.parse(readFileSync(CHECK_FILE, 'utf8')) : null;
  if (previous?.rows) compare(`和上一次体检比（上一次${previous.sha256 === sourceHash() ? '是同一份程序，差距全是运气' : '是另一份程序'}）：`, previous, rows);
  if (existsSync(OLD_CHECK_FILE)) compare('和你的上一版比（check old 存的对照）：', JSON.parse(readFileSync(OLD_CHECK_FILE, 'utf8')), rows);
  writeFileSync(CHECK_FILE, JSON.stringify({ ...record, sha256: sourceHash() }, null, 2) + '\n');
  console.log('');
  console.log('结果已写入 submission/check.json，交卷时会一起记录。把上面的表抄进说明的“自测结果”。');
  if (deadlineMisses > 0) {
    console.log('你的程序有决策超时，太慢了，要先修好。');
    if (othersMisses > 0) console.log(busyNote(othersMisses));
  }
  return 0;
}

function review(args, habits) {
  const extra = habits ? ['--habits'] : [];
  const hasMe = args.includes('--me');
  // 复盘里别家显示的名字，用这个包里登记的那一份。
  const names = [...(CONFIG.contestantLabel ? [`contestant=${MINE}`] : []), ...CONFIG.others.map((other) => `${other.id}=${other.label}`)].join(',');
  const run = spawnSync(
    process.execPath,
    [TSX, 'scripts/review.ts', ...extra, ...args, ...(habits || hasMe ? [] : ['--me', 'contestant']), '--names', names],
    { cwd: root, stdio: 'inherit' },
  );
  return run.status ?? 1;
}

const FORBIDDEN = [
  [/\bbuiltin\//, '不能导入内置程序 src/bots/builtin'],
  [/opponents\//, '不能导入别家的程序 src/opponents'],
  [/\b(fetch|XMLHttpRequest|WebSocket)\s*\(/, '不能联网'],
  [/\brequire\s*\(/, '不能用 require'],
  [/\bimport\s*\(/, '不能动态导入'],
  [/from\s+['"](node:|fs|path|child_process|http|https|net|os|worker_threads)/, '不能使用 Node 模块'],
  [/\bprocess\./, '不能使用 process'],
  [/\b(eval|Function)\s*\(/, '不能使用 eval'],
];

const ALLOWED_IMPORT = /^(\.\.\/(players\/[\w-]+|rules|geometry|queries|math|types|random|magnet)|\.\/types)\.ts$/;

function checkSource(source) {
  const problems = FORBIDDEN.filter(([pattern]) => pattern.test(source)).map(([, why]) => why);
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (!ALLOWED_IMPORT.test(spec)) problems.push(`不允许的导入：${spec}`);
  }
  if (!/export\s+class\s+ContestantBot\b/.test(source)) problems.push('必须保留 export class ContestantBot');
  return [...new Set(problems)];
}

function countLines(source) {
  return source.split(/\r?\n/).filter((line) => line.trim()).length;
}

/** 算到的用时和行数写进说明的最后一节；重新交卷时换掉旧的那一节。 */
function writeNumbers(report, result) {
  const at = report.indexOf(NUMBERS_HEADING);
  const body = (at >= 0 ? report.slice(0, at) : report).trimEnd();
  const numbers = [
    NUMBERS_HEADING,
    '（交卷命令写入）',
    '',
    `- 用时：${result.duration}`,
    `- 代码行数：${result.lines} 行（不算空行${result.previousLines == null ? '' : `；上一版是 ${result.previousLines} 行`}）`,
    `- 提交次数：第 ${result.submissions} 次`,
    `- token：${result.tokens}`,
  ].join('\n');
  writeFileSync(REPORT_FILE, `${body}\n\n${numbers}\n`);
}

function submit(args) {
  const tokenIndex = args.indexOf('--tokens');
  const tokens = tokenIndex >= 0 ? args.slice(tokenIndex + 1).join(' ').trim() : '';
  if (tokenIndex >= 0 && !tokens) {
    console.log('--tokens 后面要写用了多少 token，比如 --tokens 1234567。看不到就不要加这一项。');
    return 1;
  }
  const current = readClock();
  if (!current) {
    console.log('还没有开始计时。先运行：contest start');
    return 1;
  }
  // 用时算到敲下 submit 的那一刻（后面还要试跑两批对局）。
  const seconds = elapsedSeconds(current);
  if (LIMIT && seconds >= LIMIT) {
    console.log(`已经过了 ${LIMIT_TEXT}的限时（已用 ${formatDuration(seconds)}），不再收卷。`);
    console.log(existsSync(RESULT_FILE) ? '算你到点前最后一次交的那份，submission/ 里的记录没有动。' : '到点前没有交过卷。');
    return 1;
  }
  const source = readFileSync(BOT_FILE, 'utf8');
  const problems = checkSource(source);
  if (problems.length) {
    console.log('不能交卷，请先修复：');
    for (const problem of problems) console.log(`- ${problem}`);
    return 1;
  }
  const checked = existsSync(CHECK_FILE) ? JSON.parse(readFileSync(CHECK_FILE, 'utf8')) : null;
  if (!checked || checked.sha256 !== sourceHash()) {
    console.log(`现在的程序还没有体检过。先运行 contest check（要${CHECK_TIME}），再交卷。`);
    return 1;
  }
  if (!existsSync(REPORT_FILE)) {
    console.log('还没有写 submission/report.md。按 START_HERE.md 里的格式写说明，再运行 contest submit。');
    return 1;
  }
  const report = readFileSync(REPORT_FILE, 'utf8');
  const missing = REPORT_HEADINGS.filter((heading) => !report.includes(heading));
  if (missing.length) {
    console.log(`说明缺少这几部分：${missing.join('、')}。按 START_HERE.md 里的格式补上。`);
    return 1;
  }
  console.log('正在试跑六家混战和二打二各 2 局，确认程序能运行……');
  try {
    simulate(lineup('ffa', []), 2, 'submit');
    simulate(lineup('2v2', []), 2, 'submit-pairs');
  } catch {
    console.log('试跑失败，没有交卷。请修复后再运行 contest submit。');
    return 1;
  }
  const previous = existsSync(RESULT_FILE) ? JSON.parse(readFileSync(RESULT_FILE, 'utf8')) : null;
  const result = {
    round: 6,
    // 按哪一版规则写的：2026-11-17 起神圣护盾、磁场、迷彩要按 use 打开。收卷时靠它分新旧。
    rules: CONFIG.rules ?? null,
    entrant: CONFIG.name,
    startedAt: current.startedAt,
    submittedAt: new Date().toISOString(),
    seconds: Math.round(seconds),
    duration: formatDuration(seconds),
    ...(LIMIT ? { timeLimitMinutes: CONFIG.timeLimitMinutes } : {}),
    lines: countLines(source),
    previousLines: existsSync(PREVIOUS_FILE) ? countLines(readFileSync(PREVIOUS_FILE, 'utf8')) : null,
    submissions: (previous?.submissions ?? 0) + 1,
    sha256: sourceHash(),
    tokens: tokens || '没有填写',
    check: checked,
    checkOld: existsSync(OLD_CHECK_FILE) ? JSON.parse(readFileSync(OLD_CHECK_FILE, 'utf8')) : null,
  };
  writeFileSync(COPY_FILE, source);
  writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2) + '\n');
  writeNumbers(report, result);
  console.log(
    `交卷成功。用时 ${result.duration}。代码 ${result.lines} 行（不算空行${result.previousLines == null ? '' : `，上一版 ${result.previousLines} 行`}）。第 ${result.submissions} 次提交。token：${result.tokens}。`,
  );
  console.log('记录已写入 submission/result.json 和 submission/report.md。请把用时和代码行数原样告诉用户，并说明这次一共用了多少 token。');
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
const commands = {
  start,
  clock,
  test: () => practice(rest),
  check: () => check(rest),
  review: () => review(rest, false),
  habits: () => review(rest, true),
  submit: () => submit(rest),
};
if (!commands[command]) {
  console.log('用法：contest start | clock | test … | check [old] | review 录像 | habits 录像 | submit（详见 START_HERE.md）');
  process.exit(1);
}
try {
  if (command === 'test' || command === 'check') await loadPoints();
  const code = commands[command]();
  if (!['start', 'clock', 'submit'].includes(command)) remindTime();
  process.exit(code);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
