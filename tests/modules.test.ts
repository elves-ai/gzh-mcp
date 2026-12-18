import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runModule } from '../src/modules.js';
import type { Transport } from '../src/transport.js';
import { APIError } from '../src/types.js';

function fixture() {
  const api = {
    appId: 'wx-test',
    apiBase: 'https://user:pass@relay.invalid:8443/secret?access_token=sensitive',
    tokenRelay: true,
    token: vi.fn<Transport['token']>().mockResolvedValue('private-token'),
    json: vi.fn<Transport['json']>().mockResolvedValue({}),
    upload: vi.fn<Transport['upload']>().mockResolvedValue({}),
    deleteWithReceipt: vi.fn<Transport['deleteWithReceipt']>(),
  };
  const run = (name: string, args: Record<string, unknown> = {}) =>
    runModule(api as unknown as Transport, name, args);
  return { ...api, run };
}

describe('account diagnostics', () => {
  afterEach(() => vi.useRealTimers());

  it('returns a sanitized report without probing when token acquisition fails', async () => {
    const { run, token, json } = fixture();
    token.mockRejectedValueOnce(new APIError('40125', 'invalid credentials'));
    expect(await run('account_doctor')).toStrictEqual({
      appId: 'wx-test',
      apiBase: 'https://relay.invalid:8443',
      tokenRelay: true,
      tokenOk: false,
      tokenError: 'invalid credentials',
      capabilities: null,
    });
    expect(json).not.toHaveBeenCalled();
  });

  it('runs five read-only probes, distinguishes permission errors and keeps going', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2024, 2, 1, 0, 15));
    const { run, json, upload, deleteWithReceipt } = fixture();
    json
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new APIError('40007', 'wrong target'))
      .mockRejectedValueOnce(new APIError('48001', 'unauthorized'));
    expect(await run('account_doctor')).toStrictEqual({
      appId: 'wx-test',
      apiBase: 'https://relay.invalid:8443',
      tokenRelay: true,
      tokenOk: true,
      capabilities: [
        { name: 'draft', api: '/cgi-bin/draft/batchget', status: 'ok' },
        { name: 'material', api: '/cgi-bin/material/get_materialcount', status: 'error', detail: 'timeout' },
        {
          name: 'publish',
          api: '/cgi-bin/freepublish/batchget',
          status: 'error',
          code: '40007',
          detail: 'wrong target',
        },
        {
          name: 'stats',
          api: '/datacube/getusersummary',
          status: 'unauthorized',
          code: '48001',
          detail: 'unauthorized',
        },
        { name: 'quota', api: '/cgi-bin/openapi/quota/get', status: 'ok' },
      ],
    });
    expect(json.mock.calls).toEqual([
      ['/cgi-bin/draft/batchget', { offset: 0, count: 1, no_content: 0 }],
      ['/cgi-bin/material/get_materialcount', null],
      ['/cgi-bin/freepublish/batchget', { offset: 0, count: 1, no_content: 1 }],
      ['/datacube/getusersummary', { begin_date: '2024-02-29', end_date: '2024-02-29' }],
      ['/cgi-bin/openapi/quota/get', { cgi_path: '/cgi-bin/draft/add' }],
    ]);
    expect(upload).not.toHaveBeenCalled();
    expect(deleteWithReceipt).not.toHaveBeenCalled();
  });

  it('queries quota for the supplied path without using it as a request URL', async () => {
    const { run, json } = fixture();
    const quota = { quota: { remain: 3 } };
    json.mockResolvedValueOnce(quota);
    expect(await run('account_quota', { path: '/cgi-bin/draft/get' })).toEqual(quota);
    expect(json).toHaveBeenCalledWith('/cgi-bin/openapi/quota/get', { cgi_path: '/cgi-bin/draft/get' });
  });
});

describe('materials', () => {
  const file = fileURLToPath(new URL('../assets/icon.png', import.meta.url));

  it('maps counts, omits empty details, and advances by item_count rather than the number of summaries', async () => {
    const { run, json } = fixture();
    json
      .mockResolvedValueOnce({ image_count: 12, voice_count: 1, video_count: '3' })
      .mockResolvedValueOnce({
        item_count: 2,
        total_count: 5,
        item: [{ media_id: 'm1', name: 'a.png', update_time: 5 }],
      })
      .mockResolvedValueOnce({ item_count: 0, total_count: 5 });
    expect(await run('material_count')).toEqual({
      imageCount: 12,
      voiceCount: 1,
      videoCount: 0,
      newsCount: 0,
    });
    expect(await run('material_list')).toStrictEqual({
      type: 'image',
      offset: 0,
      count: 20,
      total: 5,
      nextOffset: 2,
      items: [{ mediaId: 'm1', name: 'a.png', updatedAt: 5 }],
    });
    expect(await run('material_list', { type: 'voice', offset: 2, count: 1 })).toEqual({
      type: 'voice',
      offset: 2,
      count: 1,
      total: 5,
      nextOffset: null,
      items: [],
    });
    expect(json.mock.calls).toEqual([
      ['/cgi-bin/material/get_materialcount', null],
      ['/cgi-bin/material/batchget_material', { type: 'image', offset: 0, count: 20 }],
      ['/cgi-bin/material/batchget_material', { type: 'voice', offset: 2, count: 1 }],
    ]);
  });

  it('uses different upload endpoints and receipts for permanent media and article images', async () => {
    const { run, upload } = fixture();
    const url = 'http://mmbiz.qpic.cn/image';
    upload
      .mockResolvedValueOnce({ media_id: 'm' })
      .mockResolvedValueOnce({ media_id: 't', url })
      .mockResolvedValueOnce({ url });
    expect(await run('material_upload', { file })).toStrictEqual({ type: 'image', mediaId: 'm' });
    expect(await run('material_upload', { file, type: 'thumb' })).toEqual({
      type: 'thumb',
      mediaId: 't',
      url,
    });
    expect(await run('material_upload', { file, type: 'thumb', bodyImage: true })).toEqual({
      url: 'https://mmbiz.qpic.cn/image',
    });
    expect(upload.mock.calls).toEqual([
      ['/cgi-bin/material/add_material', 'icon.png', 'image/png', expect.any(Buffer), { type: 'image' }],
      ['/cgi-bin/material/add_material', 'icon.png', 'image/png', expect.any(Buffer), { type: 'thumb' }],
      ['/cgi-bin/media/uploadimg', 'icon.png', 'image/png', expect.any(Buffer)],
    ]);
  });

  it('rejects missing media IDs, impostor hosts and non-image files', async () => {
    const { run, upload } = fixture();
    upload.mockResolvedValueOnce({}).mockResolvedValueOnce({ url: 'https://mmbiz.qpic.cn.evil.invalid/a' });
    await expect(run('material_upload', { file })).rejects.toMatchObject({ code: 'WECHAT_RESPONSE' });
    await expect(run('material_upload', { file, bodyImage: true })).rejects.toMatchObject({
      code: 'WECHAT_RESPONSE',
    });
    await expect(run('material_upload', { file: fileURLToPath(import.meta.url) })).rejects.toMatchObject({
      code: 'IMAGE_FILE',
    });
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('deletes permanent media only through the receipt-checking transport', async () => {
    const { run, deleteWithReceipt } = fixture();
    expect(await run('material_delete', { id: 'm1' })).toEqual({ mediaId: 'm1', deleted: true });
    expect(deleteWithReceipt).toHaveBeenCalledWith('/cgi-bin/material/del_material', 'm1', {
      media_id: 'm1',
    });
  });
});

describe('published articles', () => {
  it('keeps list indexes zero-based and reserves API index zero for explicit whole-group deletion', async () => {
    const { run, json, deleteWithReceipt } = fixture();
    json.mockResolvedValueOnce({
      total_count: 2,
      item: [
        {
          article_id: 'a',
          update_time: 123,
          content: {
            news_item: [
              { title: 'first', author: 'Alice', url: 'https://example.invalid', digest: 'summary' },
              { title: 'second', is_deleted: true },
            ],
          },
        },
      ],
    });
    expect(await run('publish_list')).toStrictEqual({
      items: [
        {
          articleId: 'a',
          index: 0,
          title: 'first',
          author: 'Alice',
          url: 'https://example.invalid',
          digest: 'summary',
          updatedAt: 123,
        },
        { articleId: 'a', index: 1, title: 'second', isDeleted: true, updatedAt: 123 },
      ],
      offset: 0,
      count: 20,
      total: 2,
      nextOffset: 1,
    });
    expect(json).toHaveBeenCalledWith('/cgi-bin/freepublish/batchget', {
      offset: 0,
      count: 20,
      no_content: 1,
    });
    for (const scope of [{ index: 0 }, { index: 1 }, { all: true }]) {
      expect(await run('publish_delete', { id: 'a', ...scope })).toStrictEqual({
        articleId: 'a',
        ...scope,
        deleted: true,
      });
    }
    expect(deleteWithReceipt.mock.calls).toEqual(
      [1, 2, 0].map((index) => ['/cgi-bin/freepublish/delete', 'a', { article_id: 'a', index }]),
    );
  });

  it('honors explicit false and falls back to upstream record count for empty articles', async () => {
    const { run, json } = fixture();
    json.mockResolvedValueOnce({ item: [{ article_id: 'a' }] });
    expect(await run('publish_list', { noContent: false, count: 1, offset: 2 })).toEqual({
      offset: 2,
      count: 1,
      total: 3,
      items: [],
      nextOffset: null,
    });
    expect(json).toHaveBeenCalledWith('/cgi-bin/freepublish/batchget', {
      offset: 2,
      count: 1,
      no_content: 0,
    });
  });

  it('uses the correct identifier for each stage of publication', async () => {
    const { run, json } = fixture();
    json
      .mockResolvedValueOnce({ publish_id: 'task', msg_data_id: 'msg' })
      .mockResolvedValueOnce({ publish_status: 0 })
      .mockResolvedValueOnce({ news_item: [] });
    expect(await run('publish_submit', { id: 'draft' })).toEqual({ publishId: 'task', msgDataId: 'msg' });
    expect(await run('publish_status', { id: 'task' })).toEqual({ publish_status: 0 });
    expect(await run('publish_get', { id: 'post' })).toEqual({ news_item: [] });
    expect(json.mock.calls).toEqual([
      ['/cgi-bin/freepublish/submit', { media_id: 'draft' }],
      ['/cgi-bin/freepublish/get', { publish_id: 'task' }],
      ['/cgi-bin/freepublish/getarticle', { article_id: 'post' }],
    ]);
  });

  it('never reports a successful submission or comment action without a receipt', async () => {
    const { run, json } = fixture();
    json.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await expect(run('publish_submit', { id: 'draft' })).rejects.toMatchObject({
      code: 'PUBLISH_OUTCOME_UNKNOWN',
    });
    await expect(run('comment_manage', { msgId: 1, commentId: 2, action: 'delete' })).rejects.toMatchObject({
      code: 'COMMENT_OUTCOME_UNKNOWN',
    });
    expect(json).toHaveBeenCalledTimes(2);
  });

  it.each([
    {},
    { all: false },
    { all: null },
    { all: 'true' },
    { index: null },
    { index: -1 },
    { index: 1.5 },
    { index: Number.MAX_SAFE_INTEGER },
    { index: 0, all: false },
    { index: 0, all: true },
    { index: null, all: true },
  ])('rejects unsafe deletion scope %j before making requests', async (scope) => {
    const { run, deleteWithReceipt } = fixture();
    await expect(run('publish_delete', { id: 'post', ...scope })).rejects.toMatchObject({
      code: 'INVALID_TARGET',
    });
    expect(deleteWithReceipt).not.toHaveBeenCalled();
  });
});

it.each(['material_delete', 'publish_delete'])('propagates unknown deletion outcome: %s', async (name) => {
  const { run, deleteWithReceipt } = fixture();
  const err = new APIError('DELETE_OUTCOME_UNKNOWN', 'target');
  deleteWithReceipt.mockRejectedValueOnce(err);
  await expect(run(name, { id: 'target', index: 1 })).rejects.toBe(err);
  expect(deleteWithReceipt).toHaveBeenCalledTimes(1);
});

it.each(['user-summary', 'user-cumulate', 'article-summary', 'article-total', 'user-read', 'user-share'])(
  'queries %s with a real leap day and returns the raw result',
  async (metric) => {
    const { run, json } = fixture();
    json.mockResolvedValueOnce({ list: [] });
    expect(await run('stats_query', { metric, begin: '2024-02-29', end: '2024-03-01' })).toEqual({
      list: [],
    });
    expect(json).toHaveBeenCalledWith(`/datacube/get${metric.replace('-', '')}`, {
      begin_date: '2024-02-29',
      end_date: '2024-03-01',
    });
  },
);

it('defaults comment pagination and forwards explicit filters', async () => {
  const { run, json } = fixture();
  await run('comment_list', { msgId: 7 });
  await run('comment_list', { msgId: 7, index: 1, begin: 3, count: 50, type: 2 });
  expect(json.mock.calls).toEqual([
    ['/cgi-bin/comment/list', { msg_data_id: 7, index: 0, begin: 0, count: 20, type: 0 }],
    ['/cgi-bin/comment/list', { msg_data_id: 7, index: 1, begin: 3, count: 50, type: 2 }],
  ]);
});

it.each([
  ['reply', 'reply/add'],
  ['markelect', 'markelect'],
  ['unmarkelect', 'unmarkelect'],
  ['delete', 'delete'],
  ['delete-reply', 'reply/delete'],
])('dispatches comment action %s and only includes content for replies', async (action, endpoint) => {
  const { run, json } = fixture();
  json.mockResolvedValueOnce({ errcode: 0 });
  const content = ' 谢谢支持 ';
  await run('comment_manage', { action, msgId: 7, commentId: 8, content });
  expect(json).toHaveBeenCalledWith(`/cgi-bin/comment/${endpoint}`, {
    msg_data_id: 7,
    index: 0,
    user_comment_id: 8,
    ...(action === 'reply' && { content }),
  });
});

it.each<[string, Record<string, unknown>, string]>([
  ['account_quota', { path: '' }, 'INVALID_PARAMS'],
  ['material_list', { type: 'thumb' }, 'INVALID_TYPE'],
  ['material_list', { count: 0 }, 'INVALID_PAGINATION'],
  ['material_upload', { type: 'news' }, 'INVALID_TYPE'],
  ['material_delete', { id: ' ' }, 'INVALID_TARGET'],
  ['publish_list', { count: 21 }, 'INVALID_PAGINATION'],
  ['publish_get', { id: '' }, 'INVALID_TARGET'],
  ['publish_status', { id: ' ' }, 'INVALID_TARGET'],
  ['publish_submit', { id: ' ' }, 'INVALID_TARGET'],
  ['publish_delete', { id: ' ', all: true }, 'INVALID_TARGET'],
  ['stats_query', { metric: 'constructor' }, 'INVALID_METRIC'],
  ['stats_query', { metric: 'user-read', begin: '2025-02-29', end: '2025-03-01' }, 'INVALID_DATE'],
  ['stats_query', { metric: 'user-read', begin: '2024-02-29', end: '2024-2-29' }, 'INVALID_DATE'],
  ['comment_list', { msgId: 0 }, 'INVALID_TARGET'],
  ['comment_list', { msgId: 7, count: 51 }, 'INVALID_PAGINATION'],
  ['comment_manage', { msgId: 7, commentId: 8, action: 'reply', content: ' ' }, 'INVALID_PARAMS'],
  ['comment_manage', { msgId: 7, commentId: 0, action: 'delete' }, 'INVALID_PARAMS'],
  ['comment_manage', { msgId: 7, commentId: 8, action: '__proto__' }, 'INVALID_ACTION'],
])('validates %s %j before transport', async (name, args, code) => {
  const { run, json, upload, deleteWithReceipt } = fixture();
  await expect(run(name, args)).rejects.toMatchObject({ code, draftUnchanged: true });
  expect(json).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(deleteWithReceipt).not.toHaveBeenCalled();
});
