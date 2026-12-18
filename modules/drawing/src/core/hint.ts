// 資訊列右側的畫線提示（P11-O 亮點 5）：選了工具時寫「量尺｜點一下放下終點｜Esc 取消｜Alt 暫停吸附」，不蓋圖；
// 還原圖等除權息清單時寫要等；伺服器沒收一條線時寫原因（幾秒後收掉）。只寫工具與原因，不寫線的文字、不寫代號。
const SVG = 'http://www.w3.org/2000/svg';

export interface HintTool { title: string; icon: string; step: string }

export interface Hint {
  /** 畫線中（工具、第幾下）；undefined 是沒在畫。blocked：還原圖等除權息清單。 */
  set(tool: HintTool | undefined, blocked: boolean): void;
  /** 一則提示（幾秒後收掉）。 */
  notice(text: string): void;
  /** 現在寫的（給測試看）。 */
  text(): string;
  dispose(): void;
}

export function createHint(host: Element, noticeMs = 5000): Hint {
  const el = document.createElement('div');
  el.className = 'dr-hint';
  el.hidden = true;
  el.setAttribute('role', 'status');
  host.append(el);
  let tool: HintTool | undefined;
  let blocked = false;
  let note = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let key = '';

  const kbd = (k: string, what: string) => {
    const b = document.createElement('kbd');
    b.textContent = k;
    const s = document.createElement('span');
    s.textContent = what;
    return [b, s];
  };
  const render = () => {
    const next = `${tool?.title}|${tool?.step}|${blocked}|${note}`;
    if (next === key) return;
    key = next;
    el.replaceChildren();
    el.classList.toggle('dr-hint-warn', note !== '' || (blocked && !!tool));
    if (note) { el.hidden = false; el.textContent = note; return; }
    if (!tool) { el.hidden = true; return; }
    el.hidden = false;
    const name = document.createElement('span');
    name.className = 'dr-hint-tool';
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', tool.icon);
    svg.append(path);
    name.append(svg, document.createTextNode(tool.title));
    const step = document.createElement('span');
    step.textContent = blocked ? '等除權息資料到了才能在還原圖上畫' : tool.step;
    el.append(name, step, ...kbd('Esc', '取消'), ...kbd('Alt', '暫停吸附'));
  };

  return {
    set(t, b) { tool = t; blocked = b; render(); },
    notice(text) {
      note = text;
      clearTimeout(timer);
      timer = setTimeout(() => { note = ''; render(); }, noticeMs);
      render();
    },
    text: () => (el.hidden ? '' : el.textContent ?? ''),
    dispose() { clearTimeout(timer); el.remove(); },
  };
}
