// 盯著畫面用哪一種排法（form.ts 的規則）；外殼的頂端一行與電腦版的版面共用一份（App.svelte 建）。
import { formFor } from './form.ts';
import type { Form } from './form.ts';

export interface FormWatch {
  current(): Form;
  onChange(listener: (form: Form) => void): () => void;
  /** 現在就再看一次（版面自己先發現大小變了）。 */
  check(): void;
  dispose(): void;
}

/** 盯著視窗大小與主要的指標；變了才叫。 */
export function watchForm(): FormWatch {
  const coarse = window.matchMedia('(pointer: coarse)');
  const size = () => ({ width: window.innerWidth, height: window.innerHeight });
  let width = size().width;
  let form = formFor(coarse.matches, size());
  const listeners = new Set<(form: Form) => void>();
  const check = () => {
    const next = formFor(coarse.matches, size(), { form, width });
    width = size().width;
    if (next === form) return;
    form = next;
    for (const fn of [...listeners]) fn(form);
  };
  window.addEventListener('resize', check);
  coarse.addEventListener('change', check);
  return {
    current: () => form,
    check,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    dispose: () => { listeners.clear(); window.removeEventListener('resize', check); coarse.removeEventListener('change', check); },
  };
}
