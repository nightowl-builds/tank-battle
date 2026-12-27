// 怎么写？: the guide to 自己的程序, over the
// picking screen, with the example program to download and the whole guide to copy for an AI to write from.
//
// The guide is custom-guide/guide.md and the example custom-guide/example.js: one copy of each, read here
// (through custom-guide/texts.ts, which the page fetches when the guide is first opened), downloaded and
// copied from here. The guide is drawn from its Markdown by the few rules below, which are all it uses:
// headings, paragraphs, lists, tables, code, bold.
const EXAMPLE_FILE = '示例坦克.js';

/** What 复制给 AI puts on the clipboard: a request, the guide, and the example to go by. */
const forAi = (
  guide: string,
  example: string,
) => `我想在网页游戏《坦克大战》里，用自己的坦克程序和各家 AI 的坦克对打。请按下面的说明帮我写一个坦克程序。

我想要的打法：（写在这里，比如“稳一点，多躲子弹”“见到人就冲”；不写就请你自己发挥）

要求：
- 只交一份完整的 JavaScript 代码，放在一个代码块里，我会整段复制、存成文件上传；
- 按说明里的格式写：export default 导出一个 class，里面有 decide 方法；不要 import 任何东西；
- 每次 decide 要在 10 毫秒内返回，不要抛出错误；
- 用 export const name 给坦克起个名字（最多 12 个字）。

下面是游戏的完整说明，最后附一份能跑的示例程序，可以参考它的写法。

======== 说明 ========

${guide.trim()}

======== 示例程序 ========

${example.trim()}
`;

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );

/** `code` and **bold** inside a line. */
const inline = (text: string) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());

/** The guide's Markdown as HTML. Headings come out a level down: the panel has its own title. */
export function renderGuide(markdown: string): string {
  const lines = markdown.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
    } else if (line.startsWith('```')) {
      const code: string[] = [];
      for (index++; index < lines.length && !lines[index].startsWith('```'); index++)
        code.push(lines[index]);
      index++;
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
    } else if (/^#{1,3} /.test(line)) {
      const level = line.indexOf(' ') + 1;
      out.push(`<h${level}>${inline(line.slice(level))}</h${level}>`);
      index++;
    } else if (line.startsWith('|')) {
      const rows: string[][] = [];
      for (; index < lines.length && lines[index].startsWith('|'); index++)
        if (!/^\|[\s:|-]+\|$/.test(lines[index].trim())) rows.push(cellsOf(lines[index]));
      const [head, ...body] = rows;
      out.push(
        `<table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead><tbody>${body
          .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`,
      );
    } else if (/^(- |\d+\. )/.test(line)) {
      const ordered = /^\d/.test(line);
      const items: string[] = [];
      for (; index < lines.length; index++) {
        const each = lines[index];
        if (/^(- |\d+\. )/.test(each)) items.push(each.replace(/^(- |\d+\. )/, ''));
        // A wrapped item goes on, indented, on the next line.
        else if (/^ {2,}\S/.test(each)) items[items.length - 1] += each.trim();
        else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`);
    } else {
      const text: string[] = [];
      for (
        ;
        index < lines.length && lines[index].trim() && !/^(```|#|\||- |\d+\. )/.test(lines[index]);
        index++
      )
        text.push(lines[index].trim());
      out.push(`<p>${inline(text.join(''))}</p>`);
    }
  }
  return out.join('\n');
}

/** The clipboard, or for a browser that will not give it, the old way: a selected box and a copy command. */
async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.append(box);
    box.select();
    const done = document.execCommand('copy');
    box.remove();
    return done;
  }
}

function download(example: string) {
  const url = URL.createObjectURL(new Blob([example], { type: 'text/javascript' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = EXAMPLE_FILE;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

let panel: HTMLElement | null = null;
/** The guide and the example, once read. */
let texts: { guide: string; example: string } | null = null;

export const guideOpen = () => Boolean(panel && !panel.hidden);

export function closeGuide() {
  if (panel) panel.hidden = true;
}

/** Opens the guide over `parent` (the picking screen), made the first time it is asked for. */
export function openGuide(parent: HTMLElement) {
  if (!panel) {
    panel = document.createElement('div');
    panel.className = 'keys-panel guide-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '怎么写自己的坦克程序');
    panel.innerHTML = `<div class="guide-box">
        <header class="guide-head">
          <h2>自己的坦克程序，怎么写</h2>
          <p class="guide-note" role="status"></p>
          <button class="ghost-button" type="button" data-guide-download>下载示例程序</button>
          <button class="ghost-button" type="button" data-guide-copy>复制给 AI</button>
          <button class="go-button" type="button" data-guide-close>好了</button>
        </header>
        <article class="guide-text"><p>正在读说明…</p></article>
      </div>`;
    const note = panel.querySelector<HTMLElement>('.guide-note')!;
    const article = panel.querySelector<HTMLElement>('.guide-text')!;
    import('./custom-guide/texts.ts').then(
      (loaded) => {
        texts = loaded;
        article.innerHTML = renderGuide(loaded.guide);
      },
      () => {
        article.innerHTML = '<p>说明没读出来，刷新页面再试一次。</p>';
      },
    );
    panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      if (target === panel || target.closest('[data-guide-close]')) closeGuide();
      else if (target.closest('[data-guide-download], [data-guide-copy]') && !texts)
        note.textContent = '说明还在读，等一下再点';
      else if (texts && target.closest('[data-guide-download]')) {
        download(texts.example);
        note.textContent = `下载好了，点“上传”选 ${EXAMPLE_FILE} 就能打`;
      } else if (texts && target.closest('[data-guide-copy]')) {
        void copy(forAi(texts.guide, texts.example)).then((done) => {
          note.textContent = done
            ? '复制好了，发给 AI 前先写上想要的打法'
            : '这个浏览器不让复制，换一个浏览器试试';
        });
      }
    });
    parent.append(panel);
  }
  panel.querySelector<HTMLElement>('.guide-note')!.textContent = '';
  panel.querySelector<HTMLElement>('.guide-text')!.scrollTop = 0;
  panel.hidden = false;
}

// While the guide is up, the page's own keys (Enter starts a group) do not see the keyboard; Esc closes it.
// The browser's own still work, so the guide scrolls and its text can be copied.
addEventListener(
  'keydown',
  (event) => {
    if (!guideOpen()) return;
    event.stopImmediatePropagation();
    if (event.code === 'Escape') closeGuide();
  },
  true,
);
