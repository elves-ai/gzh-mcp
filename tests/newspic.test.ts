import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Drafts } from '../src/drafts.js';
import { mcpInput } from '../src/server.js';
import { pull, push } from '../src/sync.js';
import { callTool, validate } from '../src/tools.js';
import { Transport } from '../src/transport.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC',
  'base64',
);
const post = {
  article_type: 'newspic',
  title: '摸鱼',
  content: '第一行\n第二行 & 1 < 2',
  need_open_comment: 1,
  only_fans_can_comment: 0,
};
const images = ['a.png', { image_media_id: 'existing' }, 'b.png'];
const expected = {
  ...post,
  image_info: { image_list: ['new', 'existing', 'new'].map((image_media_id) => ({ image_media_id })) },
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gzh-pic-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['a.png', 'b.png']) writeFileSync(join(dir, file), png);
  const save = (overrides: object) =>
    writeFileSync(join(dir, 'draft.json'), JSON.stringify({ ...post, images, ...overrides }));
  save({});
  const api = new Transport({ appId: '', appSecret: '' });
  const upload = vi.spyOn(api, 'upload').mockResolvedValue({ media_id: 'new' });
  const json = vi
    .spyOn(api, 'json')
    .mockResolvedValueOnce({ media_id: 'draft' })
    .mockResolvedValue({ news_item: [expected] });
  const store = new Drafts(api);
  const send = () => push(store, 'wx', { dir });
  return { dir, save, upload, json, send, store };
}

it('previews without credentials or bytes; preserves plain text, comment flags, order and duplicate slots', async () => {
  const { dir, save, send, upload, json, store } = fixture();
  expect(await callTool('draft_preview', { dir })).toStrictEqual({
    articleType: 'newspic',
    title: post.title,
    html: post.content,
    images,
    cover: 'a.png',
    needOpenComment: 1,
    onlyFansCanComment: 0,
  });
  const state = await send();
  expect(state).toMatchObject({ id: 'draft', status: 'synced' });
  expect(upload.mock.calls).toStrictEqual([
    ['/cgi-bin/material/add_material', 'a.png', 'image/png', png, { type: 'image' }],
  ]);
  expect(json.mock.calls).toStrictEqual([
    ['/cgi-bin/draft/add', { articles: [expected] }],
    ['/cgi-bin/draft/get', { media_id: 'draft' }],
  ]);
  expect(await send()).toEqual(state);
  save({ images: [images[1], images[0], images[2]] });
  await expect(send()).rejects.toThrow('原位更新');
  await expect(pull(store, 'wx', state, join(dir, 'export'))).rejects.toThrow('贴图');
  expect(upload).toHaveBeenCalledTimes(1);
  expect(json.mock.calls.slice(2).every(([path]) => path === '/cgi-bin/draft/get')).toBe(true);
});

it('treats none as no theme in both preview and push, without allowing other layout options', async () => {
  const { dir, store, upload, json } = fixture();
  const preview = await callTool('draft_preview', { dir });
  for (const options of [
    { theme: 'clean' },
    { theme: 'warm' },
    { theme: 'geek' },
    { css: 'custom.css' },
    { cover: 'a.png' },
    { author: '作者' },
    { digest: '摘要' },
  ]) {
    const input = { dir, theme: 'none', ...options };
    await expect(callTool('draft_preview', input)).rejects.toThrow('贴图使用首图');
    await expect(push(store, 'wx', input)).rejects.toThrow('贴图使用首图');
  }
  expect(upload).not.toHaveBeenCalled();
  expect(json).not.toHaveBeenCalled();
  expect(await callTool('draft_preview', { dir, theme: 'none' })).toStrictEqual(preview);
  await expect(push(store, 'wx', { dir, theme: 'none' })).resolves.toMatchObject({ status: 'synced' });
  expect(json).toHaveBeenCalledWith('/cgi-bin/draft/add', { articles: [expected] });
});

it('accepts MCP picture placeholders without mutating input or changing strict CLI validation', async () => {
  const { dir, store, json } = fixture();
  const input = Object.freeze({ dir, cover: '', html: '', md: '', id: '', index: 0, theme: 'none' });
  const { args, requiredType } = mcpInput('draft_push', input);
  expect(args).toStrictEqual({ dir, theme: 'none' });
  expect(requiredType).toBe('newspic');
  expect(() => validate('draft_push', input)).toThrow('cover 不能为空');
  validate('draft_push', args);
  await expect(push(store, 'wx', args, requiredType)).resolves.toMatchObject({ status: 'synced' });
  expect(json).toHaveBeenCalledWith('/cgi-bin/draft/add', { articles: [expected] });
});

it('checks the actual directory type before any write or binding change', async () => {
  const { dir, store, upload, json } = fixture();
  const { args, requiredType } = mcpInput('draft_push', { dir, cover: '' });
  validate('draft_push', args);
  writeFileSync(join(dir, 'draft.json'), JSON.stringify({ title: '图文', content: '正文', cover: 'a.png' }));
  await expect(push(store, 'wx', args, requiredType)).rejects.toThrow('仅适用于贴图目录');
  expect(existsSync(join(dir, '.wechat-draft.json'))).toBe(false);
  expect(existsSync(join(dir, '.wechat-draft.lock'))).toBe(false);
  expect(upload).not.toHaveBeenCalled();
  expect(json).not.toHaveBeenCalled();
});

it('validates the entire package before the first upload', async () => {
  const { dir, save, send, upload, json } = fixture();
  symlinkSync(join(dir, 'a.png'), join(dir, 'link.png'));
  for (const invalid of [
    { images: [] },
    { images: Array(21).fill('a.png') },
    { images: ['a.png', 'link.png'] },
    { images: ['a.png', '../other.png'] },
    { images: [{ image_media_id: ' ' }] },
    { cover: 'a.png' },
    { title: '字'.repeat(33) },
    { content: ' ' },
    { content: '<b>abc</b>' },
    { need_open_comment: 2 },
  ]) {
    save(invalid);
    await expect(send()).rejects.toThrow();
  }
  expect(upload).not.toHaveBeenCalled();
  expect(json).not.toHaveBeenCalled();
});

it.each([
  { article_type: 'news' },
  { content: post.content.replace('\n', ' ') },
  { only_fans_can_comment: 1 },
  { image_info: { image_list: [{ image_media_id: 'wrong' }, ...expected.image_info.image_list.slice(1)] } },
])('blocks retries after mismatched read-back %j', async (change) => {
  const { dir, json, send, upload } = fixture();
  json.mockResolvedValue({ news_item: [{ ...expected, ...change }] });
  await expect(send()).rejects.toThrow('尚未核实');
  expect(JSON.parse(readFileSync(join(dir, '.wechat-draft.json'), 'utf8'))).toMatchObject({
    status: 'pending',
    id: 'draft',
  });
  await expect(send()).rejects.toThrow('待核实');
  expect(upload).toHaveBeenCalledTimes(1);
  expect(json).toHaveBeenCalledTimes(2);
});

it('stops on an ambiguous permanent upload without submitting or uploading it twice', async () => {
  const { upload, send, json } = fixture();
  upload.mockResolvedValue({});
  await expect(send()).rejects.toThrow('素材库');
  await expect(send()).rejects.toThrow('待核实');
  expect(upload).toHaveBeenCalledTimes(1);
  expect(json).not.toHaveBeenCalled();
});
