// 5-17 推播的加密：對 RFC 8291 第 5 節公開的測試向量逐位元組比對（伺服器這一份，從第 2 段的探針搬過來的）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptPayload, MAX_PLAINTEXT, newVapidPrivate, vapidKeysFromPrivate } from '../src/net/webpush.ts';

// RFC 8291 第 5 節公開的測試向量（不是任何人的金鑰）。
const RFC = {
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', // leak-ok: RFC 8291 公開的測試向量
  uaAuth: 'BTBZMqHH6r4Tts7J_aSIgg', // leak-ok: RFC 8291 公開的測試向量
  salt: 'DGv6ra1nlYgDCS1FRnbzlw', // leak-ok: RFC 8291 公開的測試向量
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', // leak-ok: RFC 8291 公開的測試向量
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN', // leak-ok: RFC 8291 公開的測試向量
};
const b = (text: string) => Buffer.from(text, 'base64url');

test('5-17 加密的結果和 RFC 8291 第 5 節的例子逐位元組相同', () => {
  const body = encryptPayload({
    plaintext: Buffer.from('When I grow up, I want to be a watermelon'),
    uaPublic: b(RFC.uaPublic), uaAuth: b(RFC.uaAuth), salt: b(RFC.salt), asPrivate: b(RFC.asPrivate),
  });
  assert.equal(body.toString('base64url'), RFC.body);
});

test('5-17 金鑰長度不對、內容太長時丟錯誤；新的 VAPID 私鑰是 32 個位元組、還原得回公鑰', () => {
  const base = { uaPublic: b(RFC.uaPublic), uaAuth: b(RFC.uaAuth) };
  assert.throws(() => encryptPayload({ ...base, plaintext: new Uint8Array(MAX_PLAINTEXT + 1) }));
  assert.throws(() => encryptPayload({ ...base, plaintext: new Uint8Array(1), uaAuth: new Uint8Array(15) }));
  assert.throws(() => encryptPayload({ ...base, plaintext: new Uint8Array(1), uaPublic: new Uint8Array(64) }));
  assert.equal(encryptPayload({ ...base, plaintext: new Uint8Array(MAX_PLAINTEXT) }).length, 4096);
  for (let i = 0; i < 20; i++) {
    const raw = b(newVapidPrivate());
    assert.equal(raw.length, 32);
    const keys = vapidKeysFromPrivate(raw);
    assert.equal(keys.publicKey.length, 65);
    assert.equal(keys.publicKey[0], 4);
  }
  assert.throws(() => vapidKeysFromPrivate(new Uint8Array(31)));
});
