import { bodyImageLimit, coverLimit, isWeixinImage, readImageFile } from './drafts.js';
import type { Transport } from './transport.js';
import { APIError } from './types.js';

const quotaPath = '/cgi-bin/openapi/quota/get';
const countPath = '/cgi-bin/material/get_materialcount';
const publishedPath = '/cgi-bin/freepublish/batchget';
const metrics = new Map([
  ['user-summary', '/datacube/getusersummary'],
  ['user-cumulate', '/datacube/getusercumulate'],
  ['article-summary', '/datacube/getarticlesummary'],
  ['article-total', '/datacube/getarticletotal'],
  ['user-read', '/datacube/getuserread'],
  ['user-share', '/datacube/getusershare'],
]);
const actions = new Map([
  ['reply', '/cgi-bin/comment/reply/add'],
  ['markelect', '/cgi-bin/comment/markelect'],
  ['unmarkelect', '/cgi-bin/comment/unmarkelect'],
  ['delete', '/cgi-bin/comment/delete'],
  ['delete-reply', '/cgi-bin/comment/reply/delete'],
]);

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function doctor(api: Transport) {
  const account = { appId: api.appId, apiBase: new URL(api.apiBase).origin, tokenRelay: api.tokenRelay };
  try {
    await api.token();
  } catch (error) {
    return { ...account, tokenOk: false, tokenError: message(error), capabilities: null };
  }

  // Use the previous local calendar day, including across daylight-saving changes.
  const date = new Date();
  date.setDate(date.getDate() - 1);
  const yesterday = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-');
  const probes = [
    ['draft', '/cgi-bin/draft/batchget', { offset: 0, count: 1, no_content: 0 }],
    ['material', countPath, null],
    ['publish', publishedPath, { offset: 0, count: 1, no_content: 1 }],
    ['stats', metrics.get('user-summary')!, { begin_date: yesterday, end_date: yesterday }],
    ['quota', quotaPath, { cgi_path: '/cgi-bin/draft/add' }],
  ] as const;
  const capabilities = [];
  for (const [name, path, body] of probes) {
    try {
      await api.json(path, body);
      capabilities.push({ name, api: path, status: 'ok' });
    } catch (error) {
      const code = error instanceof APIError ? error.code : undefined;
      capabilities.push({
        name,
        api: path,
        status: code === '48001' ? 'unauthorized' : 'error',
        ...(code && { code }),
        detail: message(error),
      });
    }
  }
  return { ...account, tokenOk: true, capabilities };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function integer(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function nonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validatePage(offset: number, count: number) {
  if (!nonnegative(offset) || !Number.isInteger(count) || count < 1 || count > 20) {
    throw new APIError('INVALID_PAGINATION', 'offset 须为非负整数，count 须为 1 到 20 的整数。', true);
  }
}

// Pagination counts upstream records, not the number of articles after flattening.
function page(res: Record<string, unknown>, offset: number, count: number) {
  const records = Array.isArray(res.item) ? res.item : [];
  const consumed = integer(res.item_count, records.length);
  const total = integer(res.total_count, offset + consumed);
  const nextOffset = consumed > 0 && offset + consumed < total ? offset + consumed : null;
  return { records, offset, count, total, nextOffset };
}

async function materialList(api: Transport, type = 'image', offset = 0, count = 20) {
  if (!['image', 'voice', 'video', 'news'].includes(type)) {
    throw new APIError('INVALID_TYPE', '素材类型必须为 image、voice、video 或 news。', true);
  }
  validatePage(offset, count);
  const res = await api.json('/cgi-bin/material/batchget_material', { type, offset, count });
  const { records, ...pagination } = page(res, offset, count);
  const items = records.map((record) => {
    const name = text(record?.name);
    const url = text(record?.url);
    const updatedAt = integer(record?.update_time);
    return {
      mediaId: text(record?.media_id),
      ...(name && { name }),
      ...(url && { url }),
      ...(updatedAt && { updatedAt }),
    };
  });
  return { type, items, ...pagination };
}

async function upload(api: Transport, file: string, bodyImage = false, type = 'image') {
  if (bodyImage) {
    const img = await readImageFile(file, '', bodyImageLimit, true);
    const res = await api.upload('/cgi-bin/media/uploadimg', img.name, img.mimeType, img.data);
    const url = text(res.url);
    if (!isWeixinImage(url)) throw new APIError('WECHAT_RESPONSE', '微信未返回有效的正文图片地址。', true);
    return { url: url.replace(/^http:\/\//i, 'https://') };
  }
  if (type !== 'image' && type !== 'thumb') {
    throw new APIError('INVALID_TYPE', '目前素材上传支持 image 或 thumb 类型。', true);
  }
  const img = await readImageFile(file, '', coverLimit, false);
  const res = await api.upload('/cgi-bin/material/add_material', img.name, img.mimeType, img.data, { type });
  const mediaId = text(res.media_id);
  if (!mediaId) throw new APIError('WECHAT_RESPONSE', '微信未返回素材 media_id。', true);
  const url = text(res.url);
  return { type, mediaId, ...(url && { url }) };
}

async function publishList(api: Transport, offset = 0, count = 20, noContent = true) {
  validatePage(offset, count);
  const res = await api.json(publishedPath, { offset, count, no_content: noContent ? 1 : 0 });
  const { records, ...pagination } = page(res, offset, count);
  const items = records.flatMap((record) => {
    const articles = record?.content?.news_item;
    if (!Array.isArray(articles)) return [];
    const articleId = text(record.article_id);
    const updatedAt = integer(record.update_time);
    return articles.map((article, index) => {
      const author = text(article?.author);
      const digest = text(article?.digest);
      const url = text(article?.url);
      return {
        articleId,
        index,
        title: text(article?.title),
        ...(author && { author }),
        ...(digest && { digest }),
        ...(url && { url }),
        ...(article?.is_deleted === true && { isDeleted: true }),
        ...(updatedAt && { updatedAt }),
      };
    });
  });
  return { items, ...pagination };
}

function target(id: unknown, detail: string): string {
  if (typeof id !== 'string' || !id.trim()) throw new APIError('INVALID_TARGET', detail, true);
  return id;
}

async function publishDelete(api: Transport, args: Record<string, any>) {
  const articleId = target(args.id, '需要 id');
  const hasIndex = Object.hasOwn(args, 'index');
  const hasAll = Object.hasOwn(args, 'all');
  if (hasIndex && hasAll) throw new APIError('INVALID_TARGET', 'index 和 all 不能同时使用', true);
  if (!hasIndex && !(hasAll && args.all === true)) {
    throw new APIError('INVALID_TARGET', '需要 index（从 0 开始的列表序号）或 all=true', true);
  }
  if (hasIndex && (!nonnegative(args.index) || args.index === Number.MAX_SAFE_INTEGER)) {
    throw new APIError('INVALID_TARGET', '已发布文章的 index 超出有效范围。', true);
  }
  // WeChat reserves zero for deleting the entire group. List indexes are zero-based.
  await api.deleteWithReceipt('/cgi-bin/freepublish/delete', articleId, {
    article_id: articleId,
    index: hasIndex ? args.index + 1 : 0,
  });
  return { articleId, ...(hasIndex ? { index: args.index } : { all: true }), deleted: true };
}

function checkDate(field: string, value: string) {
  const date = new Date(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new APIError('INVALID_DATE', `${field} 日期格式须为 YYYY-MM-DD：${value}`, true);
  }
}

export async function runModule(api: Transport, name: string, args: Record<string, any>): Promise<unknown> {
  switch (name) {
    case 'account_doctor':
      return doctor(api);
    case 'account_quota':
      if (!args.path)
        throw new APIError('INVALID_PARAMS', '需要指定 cgi_path，例如 /cgi-bin/draft/add。', true);
      return api.json(quotaPath, { cgi_path: args.path });
    case 'material_count': {
      const res = await api.json(countPath, null);
      return {
        voiceCount: integer(res.voice_count),
        videoCount: integer(res.video_count),
        imageCount: integer(res.image_count),
        newsCount: integer(res.news_count),
      };
    }
    case 'material_list':
      return materialList(api, args.type, args.offset, args.count);
    case 'material_upload':
      return upload(api, args.file, args.bodyImage, args.type || 'image');
    case 'material_delete': {
      const mediaId = target(args.id, '删除素材需要提供 media_id。');
      await api.deleteWithReceipt('/cgi-bin/material/del_material', mediaId, { media_id: mediaId });
      return { mediaId, deleted: true };
    }
    case 'publish_list':
      return publishList(api, args.offset, args.count, args.noContent);
    case 'publish_get':
      return api.json('/cgi-bin/freepublish/getarticle', {
        article_id: target(args.id, '需要提供已发布文章的 article_id。'),
      });
    case 'publish_submit': {
      const mediaId = target(args.id, '提交发布需要提供草稿 media_id。');
      const res = await api.json('/cgi-bin/freepublish/submit', { media_id: mediaId });
      const publishId = text(res.publish_id);
      if (!publishId.trim())
        throw new APIError('PUBLISH_OUTCOME_UNKNOWN', '微信未返回发布任务 ID，请先核实结果，不要重复提交。');
      const msgDataId = text(res.msg_data_id);
      return { publishId, ...(msgDataId && { msgDataId }) };
    }
    case 'publish_status':
      return api.json('/cgi-bin/freepublish/get', {
        publish_id: target(args.id, '查询发布状态需要提供 publish_id。'),
      });
    case 'publish_delete':
      return publishDelete(api, args);
    case 'stats_query': {
      const path = metrics.get(args.metric);
      if (!path)
        throw new APIError(
          'INVALID_METRIC',
          '支持的统计指标：user-summary, user-cumulate, article-summary, article-total, user-read, user-share。',
          true,
        );
      checkDate('begin', args.begin);
      checkDate('end', args.end);
      return api.json(path, { begin_date: args.begin, end_date: args.end });
    }
    case 'comment_list': {
      const { msgId, index = 0, begin = 0, count = 20, type = 0 } = args;
      if (!Number.isSafeInteger(msgId) || msgId <= 0)
        throw new APIError('INVALID_TARGET', '需要提供有效的 msg_data_id。', true);
      if (!nonnegative(index) || !nonnegative(begin) || !Number.isInteger(count) || count < 1 || count > 50) {
        throw new APIError('INVALID_PAGINATION', 'index/begin 须为非负整数，count 范围为 1–50。', true);
      }
      return api.json('/cgi-bin/comment/list', { msg_data_id: msgId, index, begin, count, type });
    }
    case 'comment_manage': {
      const { action, msgId, index = 0, commentId, content } = args;
      const path = actions.get(action);
      if (!path)
        throw new APIError(
          'INVALID_ACTION',
          '支持的留言操作：markelect, unmarkelect, delete, delete-reply。',
          true,
        );
      const validIds =
        Number.isSafeInteger(msgId) && msgId > 0 && Number.isSafeInteger(commentId) && commentId > 0;
      const reply = action === 'reply';
      if (!validIds || !nonnegative(index) || (reply && !text(content).trim())) {
        throw new APIError(
          'INVALID_PARAMS',
          reply
            ? '回复留言需要有效的 msg_data_id、user_comment_id 和回复内容。'
            : '需要有效的 msg_data_id 和 user_comment_id。',
          true,
        );
      }
      const receipt = await api.json(path, {
        msg_data_id: msgId,
        index,
        user_comment_id: commentId,
        ...(reply && { content }),
      });
      if (receipt.errcode !== 0 && receipt.errcode !== '0')
        throw new APIError('COMMENT_OUTCOME_UNKNOWN', '留言操作缺少明确回执，请先核实结果。');
      return receipt;
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}
