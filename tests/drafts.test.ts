import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { bodyImageLimit, coverLimit, Drafts, isWeixinImage, readImageFile } from '../src/drafts.js';
import { Transport } from '../src/transport.js';
import { APIError } from '../src/types.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC',
  'base64',
);
const gif = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z',
  'base64',
);
const inline = `data:image/png;base64,${png.toString('base64')}`;
const article = { title: '新文', html: '<p>正文</p>', thumbMediaId: 'old' };
const ref = { id: 'draft', index: 0 };
const remote = {
  update_time: 123,
  news_item: [
    {
      title: '头条',
      content: '<p>原文</p>',
      author: '作者',
      digest: '摘要',
      thumb_media_id: 'thumb',
      thumb_url: 'https://mmbiz.qpic.cn/cover',
      content_source_url: 'https://example.test/',
      need_open_comment: 1,
      only_fans_can_comment: 0,
      cover_info: { crop: 3 },
      product_info: { nested: [1, 2] },
      image_info: { version: 'v1' },
    },
  ],
};

function fixture() {
  const api = new Transport({ appId: '', appSecret: '' });
  const json = vi.spyOn(api, 'json').mockResolvedValue({});
  const upload = vi.spyOn(api, 'upload').mockResolvedValue({});
  const remove = vi.spyOn(api, 'deleteWithReceipt').mockResolvedValue(undefined);
  return { drafts: new Drafts(api), json, upload, remove };
}

function assets() {
  const dir = mkdtempSync(join(tmpdir(), 'gzh-drafts-'));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const write = (name: string, data: Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, data);
    return path;
  };
  return { dir, write };
}

describe('reading drafts', () => {
  it('flattens article groups but advances by draft count and stops on empty pages', async () => {
    const { drafts, json } = fixture();
    json
      .mockResolvedValueOnce({
        item_count: 1,
        total_count: 3,
        item: [
          {
            media_id: 'a',
            update_time: 123,
            content: {
              news_item: [
                { title: 'A', author: '作者' },
                { title: 'B', digest: '摘要' },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({ item_count: 0, total_count: 3 })
      .mockResolvedValueOnce({ item: [{ media_id: 'b' }] });
    expect(await drafts.list(1, 10)).toStrictEqual({
      items: [
        { id: 'a', index: 0, title: 'A', author: '作者', updatedAt: 123 },
        { id: 'a', index: 1, title: 'B', digest: '摘要', updatedAt: 123 },
      ],
      offset: 1,
      count: 10,
      total: 3,
      nextOffset: 2,
    });
    expect(json).toHaveBeenCalledWith('/cgi-bin/draft/batchget', { offset: 1, count: 10, no_content: 0 });
    expect(await drafts.list(2, 20)).toMatchObject({ items: [], nextOffset: null });
    expect(await drafts.list(2, 1)).toMatchObject({ total: 3, nextOffset: null });
  });

  it('rejects invalid targets and pagination before contacting WeChat', async () => {
    const { drafts, json } = fixture();
    for (const [offset, count] of [
      [-1, 1],
      [0, 0],
      [0, 21],
      [0, 1.5],
      [NaN, 1],
    ]) {
      await expect(drafts.list(offset, count)).rejects.toMatchObject({
        code: 'INVALID_PAGINATION',
        draftUnchanged: true,
      });
    }
    for (const call of [
      () => drafts.get(' ', 1),
      () => drafts.get('x', -1),
      () => drafts.get('x', 0.5),
      () => drafts.delete('', 'a', true),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    }
    expect(json).not.toHaveBeenCalled();
  });

  it('normalizes fields, retains zero flags and handles either news_item envelope', async () => {
    const { drafts, json } = fixture();
    json
      .mockResolvedValueOnce(remote)
      .mockResolvedValue({ content: { news_item: [{}, { title: '二', content: '文章' }] } });
    expect(await drafts.get('draft', 0)).toStrictEqual({
      ...ref,
      updatedAt: 123,
      articleType: 'news',
      title: '头条',
      html: '<p>原文</p>',
      author: '作者',
      digest: '摘要',
      thumbMediaId: 'thumb',
      coverUrl: 'https://mmbiz.qpic.cn/cover',
      contentSourceUrl: 'https://example.test/',
      needOpenComment: 1,
      onlyFansCanComment: 0,
      coverInfo: { crop: 3 },
      productInfo: { nested: [1, 2] },
      imageInfo: { version: 'v1' },
    });
    expect(await drafts.get('draft', 1)).toStrictEqual({
      id: 'draft',
      index: 1,
      articleType: 'news',
      title: '二',
      html: '文章',
    });
    await expect(drafts.get('draft', 2)).rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' });
    expect(json).toHaveBeenCalledWith('/cgi-bin/draft/get', { media_id: 'draft' });
  });
});

describe('draft image preflight and upload', () => {
  it('requires exact HTTP(S) WeChat CDN hosts and rejects URL credentials', () => {
    for (const src of ['//mmbiz.qpic.cn/p', ' HTTP://MMBIZ.QLOGO.CN/p ', 'https://mmbiz.qcloudimg.com/']) {
      expect(isWeixinImage(src)).toBe(true);
    }
    for (const src of [
      'ftp://mmbiz.qpic.cn',
      'https://mmbiz.qpic.cn.evil.test',
      '//mmbiz.qpic.cn@evil.test',
      'https://evil.test@mmbiz.qpic.cn',
      'https://@mmbiz.qpic.cn',
      'https:///mmbiz.qpic.cn',
      'mmbiz.qpic.cn',
    ]) {
      expect(isWeixinImage(src)).toBe(false);
    }
  });

  it('checks bytes, extension, size, file type and resolved directory boundaries', async () => {
    const { dir, write } = assets();
    const root = join(dir, 'root');
    mkdirSync(root);
    const path = write('pic.PNG', png);
    const link = join(root, 'inside.png');
    symlinkSync(path, link);
    await expect(readImageFile(link, root, bodyImageLimit, true)).rejects.toMatchObject({
      code: 'IMAGE_SOURCE',
    });
    await expect(readImageFile(path, dir, png.length - 1, true)).rejects.toMatchObject({
      code: 'IMAGE_FILE',
    });
    const badCrc = Buffer.from(png);
    badCrc[29] ^= 1;
    const subdir = join(root, 'sub.png');
    mkdirSync(subdir);
    for (const bad of [
      subdir,
      write('a.png', badCrc),
      write('b.png', jpeg),
      write('c.gif', gif),
      write('d.jpg', Buffer.alloc(0)),
      write('e.png', png.subarray(0, 24)),
      write('f.png', Buffer.from('fake')),
      write('g.bmp', png),
      write('h.webp', png),
    ]) {
      await expect(readImageFile(bad, dir, bodyImageLimit, true)).rejects.toMatchObject({
        code: 'IMAGE_FILE',
        draftUnchanged: true,
      });
    }
    expect(await readImageFile(path, dir, png.length, true)).toStrictEqual({
      name: 'pic.PNG',
      mimeType: 'image/png',
      data: png,
    });
    expect(await readImageFile(join(dir, 'c.gif'), dir, coverLimit, false)).toMatchObject({
      mimeType: 'image/gif',
    });
  });

  it('validates every image before even uploading the cover', async () => {
    const { drafts, json, upload } = fixture();
    const { dir, write } = assets();
    const coverPath = write('cover.png', png);
    for (const bad of [
      '//evil.test/1.png',
      'https://example.test/1.png',
      'relative.png',
      'file://host/a.png',
      'file:///a%2Fb',
      'data:image/png;base64,A',
      'data:image/jpeg;base64,YQ==',
      `data:image/png;base64,${'A'.repeat(1_398_108)}`,
    ]) {
      const html = `<img src="${inline}"><img data-src="${bad}">`;
      await expect(drafts.create({ ...article, assetsRoot: dir, coverPath, html })).rejects.toMatchObject({
        code: 'IMAGE_SOURCE',
        draftUnchanged: true,
      });
    }
    expect(upload).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('uploads cover before unique file/inline images, rewrites both attributes, and sends no local fields', async () => {
    const { drafts, json, upload } = fixture();
    const { dir, write } = assets();
    const coverPath = write('cover.png', png);
    const src = pathToFileURL(write('a b.JPG', jpeg)).href;
    const html = `<p><img src="${src}" data-src="${src}"><img src="${inline}"><img src="//mmbiz.qlogo.cn/old"></p>`;
    upload
      .mockResolvedValueOnce({ media_id: 'cover' })
      .mockResolvedValueOnce({ url: 'http://mmbiz.qpic.cn/1' })
      .mockResolvedValueOnce({ url: 'https://mmbiz.qpic.cn/2' });
    json.mockResolvedValue({ media_id: 'draft' });
    expect(await drafts.create({ ...article, html, coverPath, assetsRoot: dir })).toEqual(ref);
    expect(upload.mock.calls).toStrictEqual([
      ['/cgi-bin/material/add_material', 'cover.png', 'image/png', png, { type: 'image' }],
      ['/cgi-bin/media/uploadimg', 'a b.JPG', 'image/jpeg', jpeg],
      ['/cgi-bin/media/uploadimg', 'inline.png', 'image/png', png],
    ]);
    expect(json).toHaveBeenCalledWith('/cgi-bin/draft/add', {
      articles: [
        {
          article_type: 'news',
          title: '新文',
          thumb_media_id: 'cover',
          content:
            '<p><img src="https://mmbiz.qpic.cn/1" data-src="https://mmbiz.qpic.cn/1"><img src="https://mmbiz.qpic.cn/2"><img src="//mmbiz.qlogo.cn/old"></p>',
        },
      ],
    });
  });

  it('requires valid upload receipts but marks an absent draft receipt as ambiguous', async () => {
    const { drafts, json, upload } = fixture();
    const { write } = assets();
    const coverPath = write('cover.png', png);
    upload.mockResolvedValue({ url: 'https://mmbiz.qpic.cn.evil.test/1' });
    for (const input of [
      { ...article, coverPath },
      { ...article, html: `<img src="${coverPath}">` },
    ]) {
      await expect(drafts.create(input)).rejects.toMatchObject({
        code: 'WECHAT_RESPONSE',
        draftUnchanged: true,
      });
    }
    expect(json).not.toHaveBeenCalled();
    await expect(drafts.create(article)).rejects.toMatchObject({
      code: 'WECHAT_RESPONSE',
      draftUnchanged: false,
    });
    expect(json).toHaveBeenCalledTimes(1);
  });

  it('enforces final code-point and byte limits, including expansion after upload', async () => {
    const { drafts, json, upload } = fixture();
    json.mockResolvedValue({ media_id: 'draft' });
    upload.mockResolvedValue({ url: 'https://mmbiz.qpic.cn/' + 'a'.repeat(200) });
    expect(await drafts.create({ ...article, html: '🎈'.repeat(19_999) })).toEqual(ref);
    for (const html of [
      '文'.repeat(20_000),
      'x'.repeat(1_000_000),
      'a'.repeat(19_850) + `<img src="${inline}">`,
    ]) {
      await expect(drafts.create({ ...article, html })).rejects.toMatchObject({
        code: 'INVALID_ARTICLE',
        draftUnchanged: true,
      });
    }
    expect(upload).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledTimes(1);
  });
});

describe('draft write safeguards', () => {
  it('validates article type, required content and create-only cover requirement', async () => {
    const { drafts, json, upload } = fixture();
    await expect(drafts.create({ ...article, title: ' ' })).rejects.toMatchObject({
      code: 'INVALID_ARTICLE',
    });
    await expect(drafts.create({ ...article, thumbMediaId: '' })).rejects.toMatchObject({
      code: 'COVER_REQUIRED',
    });
    await expect(drafts.create({ ...article, articleType: 'newspic' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_ARTICLE',
    });
    expect(json).not.toHaveBeenCalled();
    json.mockResolvedValue({ news_item: [{ article_type: 'newspic' }] });
    await expect(drafts.update(ref, undefined, article)).rejects.toMatchObject({
      code: 'UNSUPPORTED_ARTICLE',
    });
    expect(upload).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
  });

  it('retains untouched metadata, allows explicit zero and sends one article to the target index', async () => {
    const { drafts, json } = fixture();
    const group = { ...remote, news_item: [{ title: '其他文章' }, ...remote.news_item] };
    const target = { ...ref, index: 1 };
    json.mockResolvedValueOnce(group).mockResolvedValueOnce(group).mockResolvedValueOnce({ errcode: 0 });
    expect(await drafts.update(target, undefined, { title: '', html: '新文', needOpenComment: 0 })).toEqual(
      target,
    );
    const { thumb_url, ...fields } = remote.news_item[0];
    expect(json.mock.calls).toStrictEqual([
      ['/cgi-bin/draft/get', { media_id: 'draft' }],
      ['/cgi-bin/draft/get', { media_id: 'draft' }],
      [
        '/cgi-bin/draft/update',
        {
          media_id: 'draft',
          index: 1,
          articles: { ...fields, article_type: 'news', content: '新文', need_open_comment: 0 },
        },
      ],
    ]);
  });

  it('drops stale crop data after replacing the cover unless supplied explicitly', async () => {
    const { drafts, upload, json } = fixture();
    const coverPath = assets().write('new.png', png);
    upload.mockResolvedValue({ media_id: 'new' });
    json.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote).mockResolvedValueOnce({ errcode: 0 });
    await drafts.update(ref, undefined, { ...article, coverPath });
    const body = json.mock.calls[2][1] as { articles: Record<string, unknown> };
    expect(body.articles).toMatchObject({ thumb_media_id: 'new' });
    expect(body.articles).not.toHaveProperty('cover_info');
    json.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote).mockResolvedValueOnce({ errcode: 0 });
    const html = "<IMG src='https://mmbiz.qpic.cn/existing' />";
    await drafts.update(ref, undefined, { ...article, html, coverPath, coverInfo: { crop: 4 } });
    expect(json.mock.calls[5][1]).toMatchObject({ articles: { content: html, cover_info: { crop: 4 } } });
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('does not reinterpret a malformed remote article or upload files named in remote HTML', async () => {
    const { drafts, upload, json } = fixture();
    const path = assets().write('private.png', png);
    json
      .mockResolvedValueOnce({ news_item: [null, ...remote.news_item] })
      .mockResolvedValueOnce({ news_item: [{ title: '头条', content: `<img src="${path}">` }] });
    await expect(drafts.update(ref, undefined, article)).rejects.toMatchObject({ code: 'WECHAT_RESPONSE' });
    await expect(drafts.update(ref, undefined, { title: '更名', html: '' })).rejects.toMatchObject({
      code: 'IMAGE_SOURCE',
    });
    expect(upload).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(2);
  });

  it('stops on conflict both before and after uploading assets', async () => {
    const { drafts, upload, json } = fixture();
    const input = { ...article, html: `<img src="${inline}">` };
    json
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce({
        ...remote,
        news_item: [{ ...remote.news_item[0], product_info: { nested: [1, 3] } }],
      });
    const expected = await drafts.get(ref.id, ref.index);
    await expect(drafts.update(ref, { ...expected, updatedAt: 122 }, input)).rejects.toMatchObject({
      code: 'DRAFT_CONFLICT',
      draftUnchanged: true,
    });
    expect(upload).not.toHaveBeenCalled();
    upload.mockResolvedValue({ url: 'https://mmbiz.qpic.cn/1' });
    await expect(drafts.update(ref, expected, input)).rejects.toMatchObject({
      code: 'DRAFT_CONFLICT',
      draftUnchanged: true,
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(json.mock.calls.every(([path]) => path === '/cgi-bin/draft/get')).toBe(true);
  });

  it('does not retry an update without an explicit numeric success receipt', async () => {
    const { drafts, json } = fixture();
    json.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote).mockResolvedValueOnce({});
    await expect(drafts.update(ref, undefined, article)).rejects.toMatchObject({
      code: 'WECHAT_RESPONSE',
      draftUnchanged: false,
    });
    expect(json).toHaveBeenCalledTimes(3);
  });

  it('requires exact first title, explicit whole-group consent and confirmed deletion', async () => {
    const { drafts, json, remove } = fixture();
    await expect(drafts.delete('draft', ' ', true)).rejects.toMatchObject({ code: 'DELETE_TITLE_REQUIRED' });
    expect(json).not.toHaveBeenCalled();
    await expect(drafts.delete('draft', '头条', true)).rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' });
    json.mockResolvedValue({ content: { news_item: [{ title: '头条' }, { title: '次条' }] } });
    await expect(drafts.delete('draft', '头条 ', true)).rejects.toMatchObject({
      code: 'DELETE_TITLE_MISMATCH',
    });
    await expect(drafts.delete('draft', '头条', false)).rejects.toMatchObject({
      code: 'MULTI_ARTICLE_DRAFT',
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await drafts.delete('draft', '头条', true)).toStrictEqual({
      id: 'draft',
      deleted: true,
      title: '头条',
      articleCount: 2,
    });
    expect(remove).toHaveBeenCalledWith('/cgi-bin/draft/delete', 'draft', { media_id: 'draft' });
    remove.mockRejectedValueOnce(new APIError('DELETE_OUTCOME_UNKNOWN', 'unknown', false));
    await expect(drafts.delete('draft', '头条', true)).rejects.toMatchObject({
      code: 'DELETE_OUTCOME_UNKNOWN',
      draftUnchanged: false,
    });
  });
});
