// 鎖定的版本（docs/tasks/finlab-adapter.md 3.2）：
// - uv：PyPI 的 `uv` 套件的 wheel，每個平台寫死 wheel 與裡面那支程式的 SHA-256。數字來源：PyPI 的 JSON
//   （https://pypi.org/pypi/uv/0.13.9/json）給的 wheel 雜湊；程式的雜湊是把 wheel 解開後自己算的（2026-12-03，雲端，只解開、沒有執行）。
// - Python：uv 自己帶著每個版本的下載網址與雜湊，鎖定 uv 的版本就鎖定了 Python 的那一份。
// - 套件：python/requirements.lock（uv pip compile --universal --generate-hashes，只收 2026-11-25 以前發佈的版本），
//   每個檔都帶雜湊，裝的時候 --require-hashes。換版本時改鎖檔，伺服器看到鎖檔的雜湊變了就重裝。
// 發佈未滿 7 天的版本不用（和 pnpm-workspace.yaml 的規則一樣）。

export const UV_VERSION = '0.13.9';
export const PYTHON_VERSION = '3.12';
export const FINLAB_VERSION = '2.3.12';

export interface UvPin {
  url: string;
  wheelSha256: string;
  member: string;
  binarySha256: string;
  fileName: string;
}

export type UvTarget = 'win32-x64' | 'linux-x64';

export const UV_PINS: Readonly<Record<UvTarget, UvPin>> = {
  'win32-x64': {
    url: 'https://files.pythonhosted.org/packages/dd/ef/ceeabf3631117f7354787d9fb1ffe943899e59ed4b887a696ed547e47e76/uv-0.13.9-py3-none-win_amd64.whl',
    wheelSha256: '6a44b2ed8111d2f60d2b92627c5dccda3f7ed7570b18ce115e569cd68c28246b',
    member: 'uv-0.13.9.data/scripts/uv.exe',
    binarySha256: '7e6349bc24cfc7249f892c41298e4371826a19008c3cbcfe13eacd08ac398470',
    fileName: 'uv.exe',
  },
  'linux-x64': {
    url: 'https://files.pythonhosted.org/packages/3d/aa/26d64642d808de4a652579ef950d7cd2d37f080a8babf9c67c6b75fc4c3f/uv-0.13.9-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    wheelSha256: 'd7f459fe4fd247d830351c75686d3996ace3c6f3f728eb0e85a30b7ada0cef19',
    member: 'uv-0.13.9.data/scripts/uv',
    binarySha256: 'b73acdf73b96c3ac9e56d2fa933427b3ee6a901e3cce6ba1e3ecb3f91ca0d86a',
    fileName: 'uv',
  },
};
