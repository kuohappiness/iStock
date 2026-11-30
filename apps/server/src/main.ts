// 核心服務的進入點：Node 26 直接執行這個 .ts，不另外編譯（docs/tasks/skeleton.md〈共同規則〉）。
// 伺服器本身在第 3 段做；這一段只有 --self-check（Windows 的 CI 在乾淨的部署上跑）。
import { selfCheck } from './self-check.ts';

const args = process.argv.slice(2);
if (args.includes('--self-check')) {
  const results = await selfCheck();
  for (const r of results) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}｜${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `自我檢查沒通過：${failed} 項` : `自我檢查通過：${results.length} 項`);
  process.exitCode = failed ? 1 : 0;
} else {
  console.error('用法：node apps/server/src/main.ts --self-check（伺服器在骨架的第 3 段做）');
  process.exitCode = 2;
}
