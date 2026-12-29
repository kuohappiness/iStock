// 遮住金額的眼睛圖示（docs/tasks/accounting.md 第 3 段 3b 第 4 點）：手機在庫存面板右上角（layout/host.ts 放進群組列讓出來的那一格），
// 電腦、iPad 在頂端一行齒輪左邊（ui/App.svelte）。開著的眼睛是看得到，閉著、重點色的是遮住了。
import type { Privacy } from './privacy.ts';

const OPEN = '<path d="M2.8 12C5 8 8.2 6 12 6s7 2 9.2 6c-2.2 4-5.4 6-9.2 6s-7-2-9.2-6z"/><circle cx="12" cy="12" r="2.8"/>';
const SHUT = '<path d="M3.5 9.5c2 3.2 5 5 8.5 5s6.5-1.8 8.5-5M5.7 12.4L3.8 15M10 14.3L9.3 17.5M14 14.3l.7 3.2M18.3 12.4l1.9 2.6"/>';

export function createEye(privacy: Privacy, className: string): { element: HTMLButtonElement; dispose(): void } {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `privacy-eye ${className}`;
  const render = () => {
    const masked = privacy.masked();
    element.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${masked ? SHUT : OPEN}</svg>`;
    element.setAttribute('aria-pressed', String(masked));
    element.setAttribute('aria-label', '遮住金額');
    element.title = masked ? '顯示金額' : '遮住金額';
  };
  render();
  element.addEventListener('click', () => privacy.toggle());
  const off = privacy.onChange(render);
  return { element, dispose() { off(); element.remove(); } };
}
