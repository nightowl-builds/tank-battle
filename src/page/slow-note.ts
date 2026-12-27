// 选人页顶上的“慢电脑须知”：一直在的一条、点开的说明、量出来电脑慢时开打后提示一次。
// 放宽时间的做法在 slow-device.ts，这里只管告诉人。
import './slow-note.css';

const stage = document.getElementById('stage')!;
const pick = document.getElementById('pick')!;

/** 给 AI 的时间放宽到几倍；0 是还没量过。 */
let ease = 0;

const strip = document.createElement('button');
strip.type = 'button';
strip.className = 'slow-strip';
strip.innerHTML = '<b>慢电脑须知</b><span></span>';
pick.querySelector('.pick-titles')!.after(strip);

const panel = document.createElement('div');
panel.className = 'keys-panel slow-panel';
panel.hidden = true;
panel.setAttribute('role', 'dialog');
panel.setAttribute('aria-label', '慢电脑须知');
panel.innerHTML = `<div class="slow-box">
    <h2>慢电脑须知</h2>
    <h3>AI 为什么会变傻</h3>
    <p>游戏和 AI 的程序都在你自己的电脑、手机上跑，不经过服务器。AI 每走一步只有 10 毫秒想，电脑太慢，它来不及想完，就会站着不动、不还手。想得多的几家最明显，比如 Claude Opus 5.6 和 Sonnet 5.6。</p>
    <h3>我要做什么？</h3>
    <p>什么都不用做，直接打就行。每次开打前，网页会自动量一下你的电脑慢几倍，让 AI 每一步多想一会儿，它就不会变傻。</p>
    <p class="slow-now"></p>
    <h3>画面卡，再试试这几样</h3>
    <ul>
      <li>关掉别的大程序和用不着的网页，打的时候别录屏、别下载。</li>
      <li>笔记本插上电源，手机关掉省电模式。</li>
      <li>还是卡，就少放几辆车，先打一打一。</li>
    </ul>
    <h3>什么样的算慢</h3>
    <p>多半是六七年前的老电脑、便宜的轻薄本、一两千块的手机。快电脑同时开着大型游戏、录屏，也会变慢。</p>
    <h3>胜率和别人打的不一样？</h3>
    <p>只打几局，运气占得很多。想看谁更强，最好打 20 局以上。</p>
    <button class="go-button" type="button">知道了</button>
  </div>`;
pick.append(panel);

const times = () => (ease >= 10 ? ease.toFixed(0) : ease.toFixed(1).replace(/\.0$/, ''));

function write(): void {
  strip.classList.toggle('slow', ease > 1);
  strip.querySelector('span')!.textContent =
    ease > 1
      ? '已让 AI 每步多想一会儿，直接打就行'
      : 'AI 站着不动、不还手？点这里看看';
  panel.querySelector('.slow-now')!.textContent = !ease
    ? '你这台慢不慢：开打一次，这里就会写。'
    : ease > 1
      ? `你这台慢 ${times()} 倍，已经让 AI 每步多想一会儿，直接打就行。`
      : '你这台够快，不用管。';
}
write();

/** 开打后底下提示一次；同一次打开网页不再提。 */
let told = false;
function tell(): void {
  if (told) return;
  told = true;
  const line = document.createElement('p');
  line.className = 'slow-toast';
  line.setAttribute('role', 'status');
  line.textContent = '你的电脑有点慢，已经让 AI 每步多想一会儿，直接打就行';
  stage.append(line);
  setTimeout(() => line.remove(), 5500);
}

// 每辆车的程序各量一次，等都报完再写，免得数字一直跳。
let soon = 0;
addEventListener('tank-ease', (event) => {
  ease = (event as CustomEvent<number>).detail;
  clearTimeout(soon);
  soon = window.setTimeout(() => {
    write();
    if (ease > 1) tell();
  }, 600);
});

const show = (open: boolean): void => {
  panel.hidden = !open;
};
strip.addEventListener('click', () => show(true));
panel.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  if (target === panel || target.closest('.go-button')) show(false);
});
// 说明开着时，选人页自己的键（回车是开打）收不到；回车、Esc 都是关掉说明。
addEventListener(
  'keydown',
  (event) => {
    if (panel.hidden) return;
    event.stopImmediatePropagation();
    if (event.code !== 'Escape' && event.code !== 'Enter' && event.code !== 'NumpadEnter') return;
    event.preventDefault();
    show(false);
  },
  true,
);
