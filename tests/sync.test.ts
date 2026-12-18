import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { articleVersion, pull, push } from '../src/sync.js';
import { APIError, type Article, type DraftRef } from '../src/types.js';

let dir: string;
const article: Article = { title: '原稿', html: '<p>你好</p>', thumbMediaId: 'cover' };
const ref = { id: 'media1', index: 0 };
const manifest = (title = '原稿') =>
  writeFileSync(
    join(dir, 'draft.json'),
    JSON.stringify({ title, content: article.html, thumb_media_id: article.thumbMediaId }),
  );
const binding = () => JSON.parse(readFileSync(join(dir, '.wechat-draft.json'), 'utf8'));
function mockStore() {
  let remote = { ...article };
  return {
    get: vi.fn(async () => remote),
    create: vi.fn(async (input: Article) => {
      remote = input;
      return ref;
    }),
    update: vi.fn(async (target: DraftRef, expected: Article | undefined, input: Article) => {
      expect(target).toEqual(ref);
      expect(expected).toEqual(remote);
      remote = input;
      return ref;
    }),
  };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gzh-sync-'));
  manifest();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('create once, skip unchanged, update only the bound article', async () => {
  const store = mockStore();
  const state = await push(store, 'wx', { dir });
  expect(binding()).toEqual(state);
  expect(await push(store, 'wx', { dir })).toEqual(state);
  expect(store.create).toHaveBeenCalledTimes(1);
  expect(store.update).not.toHaveBeenCalled();
  manifest('第二版');
  await push(store, 'wx', { dir });
  expect(store.update).toHaveBeenCalledOnce();
  expect(binding()).toMatchObject({ ...ref, status: 'synced' });
  expect(binding().version).not.toEqual(state.version);
});

test('remote change, wrong account, explicit target or corrupt state abort before writes', async () => {
  const store = mockStore();
  await push(store, 'wx', { dir });
  await expect(push(store, 'other', { dir })).rejects.toThrow(/其他公众号/);
  await expect(push(store, 'wx', { dir, id: 'other' })).rejects.toThrow(/目录模式/);
  store.get.mockResolvedValue({ ...article, author: 'edited' });
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/微信端/);
  writeFileSync(join(dir, '.wechat-draft.json'), JSON.stringify({ ...binding(), id: '' }));
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/损坏/);
  expect(store.create).toHaveBeenCalledOnce();
  expect(store.update).not.toHaveBeenCalled();
});

test('uncertain outcome persists pending and blocks a retry; known refusal restores state', async () => {
  const store = mockStore();
  store.create.mockRejectedValueOnce(new APIError('40007', 'rejected', true));
  await expect(push(store, 'wx', { dir })).rejects.toThrow('rejected');
  expect(existsSync(join(dir, '.wechat-draft.json'))).toBe(false);
  const prior = await push(store, 'wx', { dir });
  manifest('改动');
  store.update.mockRejectedValueOnce(new APIError('40007', 'rejected', true));
  await expect(push(store, 'wx', { dir })).rejects.toThrow('rejected');
  expect(binding()).toEqual(prior);
  store.update.mockRejectedValueOnce(new Error('timeout'));
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/待核实/);
  expect(binding()).toMatchObject({ ...ref, status: 'pending' });
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/待核实/);
  expect(store.update).toHaveBeenCalledTimes(2);
});

test('lock excludes simultaneous creates, including while awaiting remote I/O', async () => {
  const store = mockStore();
  const first = push(store, 'wx', { dir });
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/同步锁/);
  await first;
  expect(store.create).toHaveBeenCalledOnce();
  expect(existsSync(join(dir, '.wechat-draft.lock'))).toBe(false);
});

test.each([
  { title: '错稿' },
  { html: '<p>错误</p>' },
  { html: '你好<img>' },
  { html: '<a href="https://example.com">你好</a>' },
])('unexpected readback %o leaves recoverable id', async (patch) => {
  const store = mockStore();
  store.get.mockResolvedValue({ ...article, ...patch });
  await expect(push(store, 'wx', { dir })).rejects.toThrow(/回读/);
  expect(binding()).toMatchObject({ ...ref, status: 'pending' });
});

test('pull stages complete files into a new directory, rejects overwrites', async () => {
  const store = mockStore();
  const target = join(dir, 'pulled');
  const state = await pull(store, 'wx', ref, target);
  expect(state.version).toBe(articleVersion(article));
  expect(JSON.parse(readFileSync(join(target, '.wechat-draft.json'), 'utf8'))).toEqual(state);
  await expect(pull(store, 'wx', ref, target)).rejects.toThrow(/已存在/);
  expect(store.get).toHaveBeenCalledOnce();
});
