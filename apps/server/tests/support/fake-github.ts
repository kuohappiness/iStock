// 假的 GitHub releases，附件的內容真的存著：K 棒的檔傳得上去、也拿得回來（sources/kbars-publish.ts、kbars-restore.ts）。
import assert from 'node:assert/strict';
import type { PublishFetch } from '../../src/sources/kbars-publish.ts';

interface Asset { id: number; name: string; state: string; size: number; data: Buffer }
interface Release { id: number; tag: string; body: string; assets: Asset[] }

export function fakeGitHub(token: string) {
  const releases: Release[] = [];
  /** 每個要求一行：方法與網址後半段。 */
  const calls: string[] = [];
  let next = 1;
  /** 下載某個檔時換成別的內容：斷線、壞掉。 */
  const hooks: { /** 這個要求斷線。 */ cut?: (method: string, url: string) => boolean; download?: (name: string, data: Buffer, signal?: AbortSignal) => AsyncIterable<Uint8Array> | undefined } = {};
  const asset = (id: number) => releases.flatMap((r) => r.assets).find((a) => a.id === id);
  const fetch: PublishFetch = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    calls.push(`${init.method} ${path}${u.search}`);
    if (hooks.cut?.(init.method, url)) throw new TypeError('fetch failed');
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
    const id = Number(path.split('/').at(-1));
    if (path === '/commits') return reply(200, []);
    if (path.startsWith('/releases/tags/')) { const found = releases.find((r) => r.tag === path.slice('/releases/tags/'.length)); return found ? reply(200, { ...found, assets: found.assets.map((a) => ({ ...a })) }) : reply(404); }
    if (init.method === 'POST' && path === '/releases') {
      const { tag_name, body } = JSON.parse(String(init.body)) as { tag_name: string; body: string };
      const made: Release = { id: next++, tag: tag_name, body, assets: [] };
      releases.push(made);
      return reply(201, made);
    }
    if (u.hostname === 'uploads.github.com') {
      const data = Buffer.isBuffer(init.body) ? init.body : Buffer.concat(await Array.fromAsync(init.body as AsyncIterable<Uint8Array>));
      const release = releases.find((r) => r.id === Number(/releases\/(\d+)\/assets/.exec(path)![1]))!;
      release.assets = [...release.assets, { id: next++, name: u.searchParams.get('name')!, state: 'uploaded', size: data.length, data }];
      return reply(201);
    }
    if (path.startsWith('/releases/assets/')) {
      const one = asset(id);
      if (!one) return reply(404);
      if (init.method === 'DELETE') { for (const r of releases) r.assets = r.assets.filter((a) => a.id !== id); return reply(204); }
      if (init.method === 'PATCH') { one.name = (JSON.parse(String(init.body)) as { name: string }).name; return reply(200); }
      assert.equal(init.headers.Accept, 'application/octet-stream');
      const body = hooks.download?.(one.name, one.data, init.signal) ?? (async function* whole() { yield one.data; })();
      return { status: 200, json: async () => JSON.parse(one.data.toString()) as unknown, text: async () => one.data.toString(), body };
    }
    if (init.method === 'PATCH') { releases.find((r) => r.id === id)!.body = (JSON.parse(String(init.body)) as { body: string }).body; return reply(200); }
    return reply(500);
  };
  /** repo 上每個檔的內容。 */
  const files = () => Object.fromEntries(releases.flatMap((r) => r.assets).map((a) => [a.name, a.data.toString('base64')]));
  return { fetch, calls, hooks, releases, files, manifest: () => files()['manifest.json'] };
}
