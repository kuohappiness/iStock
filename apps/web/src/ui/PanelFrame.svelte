<!-- 一個面板的外框：主程式用 Svelte 的 mount() 掛上、unmount() 拿掉（docs/tasks/skeleton.md 5a 第 1 點）。
     裡面的畫面由模組自己畫（start 拿到這塊 div，回傳收拾的函式）；高頻的資料不經過 Svelte 的狀態。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  let { start }: { start: (element: HTMLDivElement) => () => void } = $props();
  let element: HTMLDivElement;
  onMount(() => start(element));
</script>

<div class="panel-body" bind:this={element}></div>
