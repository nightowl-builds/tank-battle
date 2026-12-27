// 战场右边原来有一栏“接下来”（写下一场谁打谁），page.css 把它藏起来了。按 W 还是会打开它的输入框，
// 而输入框开着时别的键都不管用，所以它一打开，这里马上把它关掉。想要这一栏：删掉这个文件和 page.css 里对应的几条。
const box = document.getElementById('next-edit');
if (box) {
  new MutationObserver(() => {
    if (!box.hidden) box.dispatchEvent(new FocusEvent('blur'));
  }).observe(box, { attributes: true, attributeFilter: ['hidden'] });
}
