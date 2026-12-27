// 选人页把每局成绩发给 /api/stream。这里接住这些请求，存在玩家自己的浏览器里（localStorage），所以不用服务器：
//   GET  /api/stream/sessions?base=日期   这一天有哪几场（“清零，新开一场”会开 日期-2、日期-3……）
//   GET  /api/stream?session=名字          这一场打过的局
//   POST /api/stream/round                 存一局（只存成绩，不存录像）
//   POST /api/stream/table                 存战绩表（这里只记下“有这一场”）
// 想把成绩存到自己的服务器上，换掉这个文件就行。
const API = '/api/stream';
const KEY = 'tank-site-records';
const SESSION_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
const MODE_KEY = /^[\w-]{1,12}$/;
/** 浏览器给一个网站的空间大约 5 MB；一局的成绩一两 KB，超过这么多局就把最早的几场删掉。 */
const MAX_ROUNDS = 1500;

type Round = { id: number } & Record<string, unknown>;
interface Store {
  sessions: Record<string, Round[]>;
}

function read(): Store {
  try {
    const store = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Store>;
    if (store.sessions && typeof store.sessions === 'object') return { sessions: store.sessions };
  } catch {
    /* 坏了就当没有 */
  }
  return { sessions: {} };
}

/** 存不下就从最早的一场删起（场名是日期开头，按字母排就是按时间排）。 */
function write(store: Store) {
  const names = Object.keys(store.sessions).sort();
  let total = names.reduce((sum, name) => sum + store.sessions[name].length, 0);
  while (total > MAX_ROUNDS && names.length > 1) {
    total -= store.sessions[names[0]].length;
    delete store.sessions[names.shift()!];
  }
  for (;;) {
    try {
      localStorage.setItem(KEY, JSON.stringify(store));
      return;
    } catch (error) {
      const oldest = Object.keys(store.sessions).sort()[0];
      if (!oldest || Object.keys(store.sessions).length <= 1) throw new Error('浏览器存不下了', { cause: error });
      delete store.sessions[oldest];
    }
  }
}

function session(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_NAME.test(value)) throw new Error('Unknown session.');
  return value;
}

/** 和页面服务一样：名字本身算第 1 场，名字-2、名字-3 …… 依次往后。 */
function sessionsOf(base: string): string[] {
  const number = (name: string) =>
    name === base ? 1 : Number(/^-([1-9]\d*)$/.exec(name.slice(base.length))?.[1] ?? NaN);
  return Object.keys(read().sessions)
    .filter((name) => name.startsWith(base) && !Number.isNaN(number(name)))
    .sort((a, b) => number(a) - number(b));
}

function handle(url: URL, method: string, body: string): unknown {
  const path = url.pathname.slice(API.length);
  if (method === 'GET') {
    if (path === '/sessions') return { sessions: sessionsOf(session(url.searchParams.get('base'))) };
    if (path === '' || path === '/')
      return { rounds: read().sessions[session(url.searchParams.get('session'))] ?? [] };
    throw new Error('Unknown request.');
  }
  const sent = JSON.parse(body || '{}') as { session?: unknown; record?: unknown };
  const name = session(sent.session);
  const store = read();
  const rounds = (store.sessions[name] ??= []);
  if (path === '/table') {
    write(store);
    return {};
  }
  if (path === '/round') {
    const record = sent.record as Record<string, unknown> | null;
    if (typeof record !== 'object' || record === null || !MODE_KEY.test(String(record.mode)))
      throw new Error('This is not a round.');
    const id = Math.max(0, ...rounds.map((round) => round.id)) + 1;
    const round: Round = { ...record, id, file: `${String(id).padStart(4, '0')}-${String(record.mode)}` };
    rounds.push(round);
    write(store);
    return round;
  }
  throw new Error('Unknown request.');
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith(API)) return realFetch(input, init);
  const reply = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  try {
    const method = (init?.method ?? 'GET').toUpperCase();
    return reply(200, handle(url, method, typeof init?.body === 'string' ? init.body : ''));
  } catch (error) {
    return reply(400, { error: error instanceof Error ? error.message : 'Failed.' });
  }
};
