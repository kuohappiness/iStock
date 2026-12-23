// 觸控裝置按住圖示看說明（docs/tasks/desktop-layout.md 第 7 段第 5 點）：手指沒有「停在上面」，title 看不到；
// 按住約半秒，下面跳出和 title 一樣的字，放開就收、而且那一下不算點。滑鼠照樣看 title，不做事。用法：<button use:pressHint title="…">
const HOLD_MS = 500;
const MOVE_PX = 10;

export function pressHint(button: HTMLElement): { destroy(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tip: HTMLElement | undefined;
  let from = { x: 0, y: 0 };
  let swallow = false;
  const hide = () => { clearTimeout(timer); timer = undefined; tip?.remove(); tip = undefined; };
  const show = () => {
    timer = undefined;
    swallow = true;
    tip = document.createElement('div');
    tip.className = 'press-hint';
    tip.setAttribute('role', 'tooltip');
    tip.textContent = button.title;
    const r = button.getBoundingClientRect();
    tip.style.top = `${r.bottom + 6}px`;
    // 靠右對齊按鈕、不超出畫面（鎖頭在右上角）
    tip.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    document.body.append(tip);
  };
  const down = (e: PointerEvent) => {
    swallow = false;
    hide();
    if (e.pointerType === 'mouse') return;
    from = { x: e.clientX, y: e.clientY };
    timer = setTimeout(show, HOLD_MS);
  };
  const move = (e: PointerEvent) => { if (timer !== undefined && Math.hypot(e.clientX - from.x, e.clientY - from.y) > MOVE_PX) hide(); };
  const click = (e: MouseEvent) => {
    if (!swallow) return;
    swallow = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const menu = (e: Event) => { if (timer !== undefined || tip) e.preventDefault(); };
  button.addEventListener('pointerdown', down);
  button.addEventListener('pointermove', move);
  button.addEventListener('pointerup', hide);
  button.addEventListener('pointercancel', hide);
  button.addEventListener('click', click, true);
  button.addEventListener('contextmenu', menu);
  return {
    destroy: () => {
      hide();
      button.removeEventListener('pointerdown', down);
      button.removeEventListener('pointermove', move);
      button.removeEventListener('pointerup', hide);
      button.removeEventListener('pointercancel', hide);
      button.removeEventListener('click', click, true);
      button.removeEventListener('contextmenu', menu);
    },
  };
}
