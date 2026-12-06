// K 棒資料模組放上私人 GitHub repo（docs/tasks/twse-tpex-adapter.md 3.10，使用者 2026-12-07 選私人 repo）。
// - 每個檔一個 release（tag 是檔名去掉 .sqlite），檔是它的附件；tag `manifest` 那個 release 只放最新的 manifest.json（每次換掉）。
// - repo 是空的（沒有任何 commit）時先放一個 README，不然開不了 release。
// - 金鑰從保管處的 github.kbars-token 讀（fine-grained，只給這個 repo 的 Contents 讀寫）；不印、不寫 log。
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';

export type PublishFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: unknown; duplex?: 'half' }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
export const MANIFEST_TAG = 'manifest';

export class PublishError extends Error {}

export function isRepoName(repo: unknown): repo is string {
  return typeof repo === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo);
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

  /** 空的 repo 先放一個 README（release 要有 commit 才能打 tag）。 */
  const ensureCommit = async () => {
    const r = await fetch(`${repoUrl}/commits?per_page=1`, { method: 'GET', headers: headers() });
    if (r.status === 200) return;
    if (r.status !== 409) throw new PublishError(`GitHub 回 ${r.status}`);
    const text = '# K 棒資料模組\n\n格式見 iStock 的 docs/tasks/twse-tpex-adapter.md 3.10。每個檔一個 release；最新的清單在 tag `manifest` 的 manifest.json。\n';
    await call('PUT', `${repoUrl}/contents/README.md`, { message: 'Add README', content: Buffer.from(text).toString('base64') });
  };

  const releaseByTag = async (tag: string): Promise<{ id: number; assets: { id: number; name: string }[] } | undefined> => {
    const r = await fetch(`${repoUrl}/releases/tags/${encodeURIComponent(tag)}`, { method: 'GET', headers: headers() });
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new PublishError(`GitHub 回 ${r.status}`);
    return r.json() as Promise<{ id: number; assets: { id: number; name: string }[] }>;
  };
  const release = async (tag: string, body: string) => (await releaseByTag(tag))
    ?? (await call('POST', `${repoUrl}/releases`, { tag_name: tag, name: tag, body, make_latest: 'false' }) as { id: number; assets: { id: number; name: string }[] });

  const upload = async (releaseId: number, name: string, body: unknown, bytes: number, type: string) => {
    const r = await fetch(`${UPLOADS}/repos/${input.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: headers({ 'Content-Type': type, 'Content-Length': String(bytes) }), body, duplex: 'half',
    });
    if (r.status !== 201) throw new PublishError(`上傳失敗：GitHub 回 ${r.status}`);
  };

  return {
    /** 放一個資料檔（已經有同名的附件就跳過）。 */
    async publishFile(path: string, name: string, note: string): Promise<'uploaded' | 'exists'> {
      await ensureCommit();
      const rel = await release(name.replace(/\.sqlite$/, ''), note);
      if (rel.assets.some((a) => a.name === name)) return 'exists';
      await upload(rel.id, name, Readable.toWeb(createReadStream(path)), statSync(path).size, 'application/vnd.sqlite3');
      return 'uploaded';
    },
    /** 換掉 manifest.json。 */
    async publishManifest(json: string): Promise<void> {
      await ensureCommit();
      const rel = await release(MANIFEST_TAG, '最新的清單：照順序套完整檔與它之後的更新檔。');
      for (const a of rel.assets.filter((x) => x.name === 'manifest.json')) await call('DELETE', `${repoUrl}/releases/assets/${a.id}`, undefined, [204]);
      const bytes = Buffer.from(json);
      await upload(rel.id, 'manifest.json', bytes, bytes.length, 'application/json');
    },
  };
}
