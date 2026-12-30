// K 棒資料模組放上私人 GitHub repo（docs/tasks/twse-tpex-adapter.md 3.10，使用者 2026-12-07 選私人 repo）。
// - 每個檔一個 release（tag 是檔名去掉 .sqlite），檔是它的附件；tag `manifest` 那個 release 只放最新的 manifest.json（每次換掉）。
// - repo 是空的（沒有任何 commit）時先放一個 README，不然開不了 release。
// - 金鑰從保管處的 github.kbars-token 讀（fine-grained，只給這個 repo 的 Contents 讀寫）；不印、不寫 log。
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';

export type PublishFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: unknown; duplex?: 'half'; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string>; body?: AsyncIterable<Uint8Array> | null }>;

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
export const MANIFEST_TAG = 'manifest';

export class PublishError extends Error {}
/** repo 上沒有這個檔。 */
export class MissingFileError extends PublishError {}

interface Asset { id: number; name: string; state?: string; size?: number }
interface Release { id: number; body?: string | null; assets: Asset[] }

export function isRepoName(repo: unknown): repo is string {
  return typeof repo === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo) && !/\/\.{1,2}$/.test(repo);
}

export function createPublisher(input: { fetch?: PublishFetch; token: string; repo: string }) {
  const fetch = input.fetch ?? (globalThis.fetch as unknown as PublishFetch);
  const headers = (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${input.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'istock-kbars', ...extra,
  });
  const call = async (method: string, url: string, body?: unknown, ok: number[] = [200, 201]) => {
    const r = await fetch(url, { method, headers: headers(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!ok.includes(r.status)) throw new PublishError(`GitHub 回 ${r.status}`);
    return r.status === 204 ? undefined : r.json();
  };
  const repoUrl = `${API}/repos/${input.repo}`;

  /** 空的 repo 先放一個 README（release 要有 commit 才能打 tag）。一個 publisher 只看一次。 */
  let committed = false;
  const ensureCommit = async () => {
    if (committed) return;
    committed = true;
    const r = await fetch(`${repoUrl}/commits?per_page=1`, { method: 'GET', headers: headers() });
    if (r.status === 200) return;
    if (r.status !== 409) throw new PublishError(`GitHub 回 ${r.status}`);
    const text = '# K 棒資料模組\n\n格式見 iStock 的 docs/tasks/twse-tpex-adapter.md 3.10。每個檔一個 release；最新的清單在 tag `manifest` 的 manifest.json。\n';
    await call('PUT', `${repoUrl}/contents/README.md`, { message: 'Add README', content: Buffer.from(text).toString('base64') });
  };

  const releaseByTag = async (tag: string): Promise<Release | undefined> => {
    const r = await fetch(`${repoUrl}/releases/tags/${encodeURIComponent(tag)}`, { method: 'GET', headers: headers() });
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new PublishError(`GitHub 回 ${r.status}`);
    return r.json() as Promise<Release>;
  };
  const release = async (tag: string, body: string) => (await releaseByTag(tag))
    ?? (await call('POST', `${repoUrl}/releases`, { tag_name: tag, name: tag, body, make_latest: 'false' }) as Release);

  const upload = async (releaseId: number, name: string, body: unknown, bytes: number, type: string) => {
    const r = await fetch(`${UPLOADS}/repos/${input.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: headers({ 'Content-Type': type, 'Content-Length': String(bytes) }), body, duplex: 'half',
    });
    if (r.status !== 201) throw new PublishError(`上傳失敗：GitHub 回 ${r.status}`);
  };

  /** 附件的內容。GitHub 會轉到放檔的主機，fetch 換主機時不帶 Authorization。 */
  const download = async (asset: Asset, signal?: AbortSignal) => {
    const r = await fetch(`${repoUrl}/releases/assets/${asset.id}`, { method: 'GET', headers: headers({ Accept: 'application/octet-stream' }), ...(signal ? { signal } : {}) });
    if (r.status !== 200) throw new PublishError(`下載失敗：GitHub 回 ${r.status}`);
    return r;
  };

  const find = async (name: string) => {
    const assets = (await releaseByTag(name.replace(/\.sqlite$/, '')))?.assets.filter((a) => a.state === undefined || a.state === 'uploaded') ?? [];
    // 換到一半停掉時只剩還沒改名的新的那一份。
    return assets.find((a) => a.name === name) ?? assets.find((a) => a.name === `${name}.new`);
  };

  return {
    /** repo 上現在的 manifest.json；還沒有是 undefined。 */
    async manifest(): Promise<string | undefined> {
      const assets = (await releaseByTag(MANIFEST_TAG))?.assets.filter((a) => a.state === undefined || a.state === 'uploaded') ?? [];
      // 換到一半停掉時只剩還沒改名的新的那一份。
      const asset = assets.find((a) => a.name === 'manifest.json') ?? assets.find((a) => a.name === 'manifest.json.new');
      return asset && (await download(asset)).text();
    },
    /** repo 上有沒有這個資料檔。 */
    async has(name: string): Promise<boolean> { return (await find(name)) !== undefined; },
    /** 一個資料檔的內容；repo 上沒有就丟錯誤。 */
    async open(name: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
      const asset = await find(name);
      const body = asset && (await download(asset, signal)).body;
      if (!body) throw new MissingFileError(`repo 上找不到 ${name}`);
      return body;
    },
    /**
     * 放一個資料檔。同名的附件傳完了、大小一樣、release 的說明有同一個 sha256 才跳過。
     * 同名但內容不一樣的（1 分 K 當月每天重出、同一天重出完整檔）：先用另一個名字傳新的，傳好了才刪舊的、改名，
     * 傳到一半斷掉時 repo 上的 manifest 指的檔還在。說明最後才換成新的 sha256（中途停掉，下一次會重傳）。
     * again：看起來一樣也重傳（repo 上那一份可能壞了，大小看不出來）。
     */
    async publishFile(path: string, name: string, note: string, sha256: string, again = false): Promise<'uploaded' | 'exists'> {
      await ensureCommit();
      const tag = name.replace(/\.sqlite$/, '');
      const rel = await release(tag, note);
      const bytes = statSync(path).size;
      const staging = `${name}.new`;
      let old = rel.assets.find((a) => a.name === name);
      // 上一次停在刪了舊的、還沒改名：先改回來，不能連這一份也刪掉。
      const only = old ? undefined : rel.assets.find((a) => a.name === staging && a.state === 'uploaded');
      if (only) {
        await call('PATCH', `${repoUrl}/releases/assets/${only.id}`, { name });
        old = { ...only, name };
      }
      if (!again && old && old.state === 'uploaded' && old.size === bytes && (rel.body ?? '').includes(sha256)) return 'exists';
      for (const a of rel.assets.filter((x) => x.name === staging && x !== only)) await call('DELETE', `${repoUrl}/releases/assets/${a.id}`, undefined, [204]);
      if (!old || old.state !== 'uploaded') {
        if (old) await call('DELETE', `${repoUrl}/releases/assets/${old.id}`, undefined, [204]);
        await upload(rel.id, name, Readable.toWeb(createReadStream(path)), bytes, 'application/vnd.sqlite3');
      } else {
        await upload(rel.id, staging, Readable.toWeb(createReadStream(path)), bytes, 'application/vnd.sqlite3');
        const fresh = (await releaseByTag(tag))?.assets ?? [];
        const added = fresh.find((x) => x.name === staging);
        if (!added) throw new PublishError('上傳的檔不見了');
        for (const a of fresh.filter((x) => x.name === name)) await call('DELETE', `${repoUrl}/releases/assets/${a.id}`, undefined, [204]);
        await call('PATCH', `${repoUrl}/releases/assets/${added.id}`, { name });
      }
      if (!(rel.body ?? '').includes(sha256)) await call('PATCH', `${repoUrl}/releases/${rel.id}`, { body: note });
      return 'uploaded';
    },
    /** 換掉 manifest.json。 */
    async publishManifest(json: string): Promise<void> {
      await ensureCommit();
      const rel = await release(MANIFEST_TAG, '最新的清單：照順序套完整檔與它之後的更新檔。');
      // 先傳新的（另一個名字），傳好了才刪舊的、改名：傳失敗時舊的 manifest 還在。
      for (const a of rel.assets.filter((x) => x.name === 'manifest.json.new')) await call('DELETE', `${repoUrl}/releases/assets/${a.id}`, undefined, [204]);
      const bytes = Buffer.from(json);
      await upload(rel.id, 'manifest.json.new', bytes, bytes.length, 'application/json');
      const fresh = (await releaseByTag(MANIFEST_TAG))?.assets ?? [];
      for (const a of fresh.filter((x) => x.name === 'manifest.json')) await call('DELETE', `${repoUrl}/releases/assets/${a.id}`, undefined, [204]);
      const added = fresh.find((x) => x.name === 'manifest.json.new');
      if (!added) throw new PublishError('上傳的 manifest 不見了');
      await call('PATCH', `${repoUrl}/releases/assets/${added.id}`, { name: 'manifest.json' });
    },
  };
}
