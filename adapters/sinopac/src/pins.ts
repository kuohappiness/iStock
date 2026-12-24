// 鎖定的 `shioaji` 程式版本（docs/tasks/skeleton.md 6a 第 1 點）：PyPI 的 `shioaji-cli`，每個平台寫死 wheel 與裡面那支程式的 SHA-256。
// 數字來源：PyPI 的 JSON（https://pypi.org/pypi/shioaji-cli/1.8.1/json）給的 wheel 雜湊；程式的雜湊是把 wheel 解開後自己算的
// （2026-12-24，雲端）。換版本時兩個都要重新算，假的 `shioaji` 也要照新版本的 /openapi.json 重新核對。

export const SHIOAJI_VERSION = '1.8.1';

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
    url: 'https://files.pythonhosted.org/packages/d2/d5/85e11ea826bfb4f6a7af06dcff971ab2a008df7433b75faf02e56a83f314/shioaji_cli-1.8.1-py3-none-win_amd64.whl',
    wheelSha256: 'd06cd5c718ff3744aae0811618e69c3442733c1555b976461e4db23b32b78443',
    member: 'shioaji_cli-1.8.1.data/scripts/shioaji.exe',
    binarySha256: '18265fc8b7f8082ef50af55678b0a4768e71521e3f492ca26a33d98e0ef05f5a',
    fileName: 'shioaji.exe',
  },
  'linux-x64': {
    url: 'https://files.pythonhosted.org/packages/0f/3a/b5b68aac829446d99ade2986a100b5168873cb07730539e1973a861088b3/shioaji_cli-1.8.1-py3-none-manylinux_2_28_x86_64.whl',
    wheelSha256: '8c5dbae5c54548f3b66ef59b23aecac5fb2e80d62a8f6d90b4f480197b283108',
    member: 'shioaji_cli-1.8.1.data/scripts/shioaji',
    binarySha256: '3ad7f5d9b49f091a020c0353c0ca9e7e3f06ef60c51937419f73fde82d06d855',
    fileName: 'shioaji',
  },
};
