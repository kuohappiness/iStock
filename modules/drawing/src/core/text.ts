// 文字註記的打字框（畫線第 5 段）：點一下放下位置後，在那裡開一個多行的框；Enter 完成、Shift＋Enter 換行、Esc 取消、點別的地方也算完成。
// 存之前整理（backlog 畫線第 1 段 S7）：Windows 貼上的 \r\n、\r 換成 \n，Tab 換成空白，其他控制字元拿掉，頭尾空白去掉，最多 200 字。
// 打的字不寫 console；框裡的按鍵不給圖表（Delete、方向鍵不會動到線或圖）。
import { DRAWING_LIMITS } from '@istock/sdk';

/** 整理成格式收的文字（空的回 ''）。 */
export function cleanText(raw: string): string {
  const text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .trim();
  const chars = [...text];
  return chars.length > DRAWING_LIMITS.textLength ? chars.slice(0, DRAWING_LIMITS.textLength).join('').trimEnd() : text;
}

export interface TextEditor {
  /** 取消（換股、關掉圖）。 */
  close(): void;
  /** 照打的存（點了圖的別處）。 */
  commit(): void;
}

/** 在 (x, y)（CSS 像素，K 線那一格的左上角是 0）開打字框；done 收到整理過的字（取消是 undefined）。 */
export function openTextEditor(host: Element, x: number, y: number, initial: string, done: (text: string | undefined) => void): TextEditor {
  const box = document.createElement('textarea');
  box.className = 'dr-text-edit';
  box.value = initial;
  box.rows = Math.min(6, Math.max(1, initial.split('\n').length));
  box.setAttribute('aria-label', '線上的文字（Enter 完成、Shift＋Enter 換行、Esc 取消）');
  box.placeholder = '打字，Enter 完成';
  box.maxLength = DRAWING_LIMITS.textLength * 2;
  box.style.transform = `translate(${Math.round(x)}px, ${Math.round(y - 12)}px)`;
  let finished = false;
  const finish = (text: string | undefined) => {
    if (finished) return;
    finished = true;
    box.remove();
    done(text);
  };
  for (const type of ['pointerdown', 'mousedown', 'touchstart', 'dblclick', 'wheel', 'keyup'] as const) box.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  box.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(undefined); }
    else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); finish(cleanText(box.value)); }
  });
  box.addEventListener('input', () => { box.rows = Math.min(6, Math.max(1, box.value.split('\n').length)); });
  box.addEventListener('blur', () => finish(cleanText(box.value)));
  host.append(box);
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  return { close: () => finish(undefined), commit: () => finish(cleanText(box.value)) };
}
