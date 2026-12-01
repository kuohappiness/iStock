// 鎖定的 `shioaji` 程式版本（docs/tasks/skeleton.md 6a 第 1 點）：PyPI 的 `shioaji-cli`，每個平台寫死 wheel 與裡面那支程式的 SHA-256。
// 數字來源：PyPI 的 JSON（https://pypi.org/pypi/shioaji-cli/1.8.0/json）給的 wheel 雜湊；程式的雜湊是把 wheel 解開後自己算的
// （2026-12-02，雲端，只解開、沒有執行）。換版本時兩個都要重新算，假的 `shioaji` 也要照新版本的 /openapi.json 重新核對。

export const SHIOAJI_VERSION = '1.8.0';

export interface ShioajiPin {
  /** wheel 的下載網址（PyPI 的檔案主機）。 */
  url: string;
  wheelSha256: string;
  /** wheel 裡那支程式的路徑。 */
  member: string;
  /** 程式本身的 SHA-256：每次啟動前都核對。 */
  binarySha256: string;
  /** 解開後的檔名。 */
  fileName: string;
}

export type ShioajiTarget = 'win32-x64' | 'linux-x64';

export const SHIOAJI_PINS: Readonly<Record<ShioajiTarget, ShioajiPin>> = {
  'win32-x64': {
    url: 'https://files.pythonhosted.org/packages/3e/23/56ec2fda31f250311962bb123813089800c6d91e983148a6f4ca853a12a6/shioaji_cli-1.8.0-py3-none-win_amd64.whl',
    wheelSha256: '7743a94e41b7dd4066c15dc6d2e76e52a53b8674ed1c92fddb11234fb4fe5efa',
    member: 'shioaji_cli-1.8.0.data/scripts/shioaji.exe',
    binarySha256: '0f1663f01ddcba0df22164ff0b906b181ad7f936b5b282e81791416a9d1691e2',
    fileName: 'shioaji.exe',
  },
  'linux-x64': {
    url: 'https://files.pythonhosted.org/packages/a1/c3/2121618e3e7149873d7c13ea43d3344448fc52e8d093a00a6ff26b8df88d/shioaji_cli-1.8.0-py3-none-manylinux_2_28_x86_64.whl',
    wheelSha256: 'b15e929868cc88673bb1f803b22ab831e4882667b132d77aaf12016b50e37cc2',
    member: 'shioaji_cli-1.8.0.data/scripts/shioaji',
    binarySha256: '2f35c773d0bf95d8eb67a052626e588d389e8843fd8ba48fb23a4ae28c9d4d15',
    fileName: 'shioaji',
  },
};
