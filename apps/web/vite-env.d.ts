// .svelte 元件的型別（TypeScript 7 沒有 svelte-check：元件只放外框，props 在呼叫的地方寫清楚）。
declare module '*.svelte' {
  import type { Component } from 'svelte';
  const component: Component<Record<string, unknown>>;
  export default component;
}

/** 這一版的代號（vite.config.ts 的 buildId，打包時填進來）。 */
declare const __ISTOCK_BUILD__: string;
