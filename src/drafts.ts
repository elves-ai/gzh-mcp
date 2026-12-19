import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';
import { load } from 'cheerio';
import { imageSize } from 'image-size';
import type { Transport } from './transport.js';
import { APIError, type Article, type CreatedDraft, type DraftRef, type Picture } from './types.js';

export const bodyImageLimit = 1024 * 1024;
export const coverLimit = 10 * bodyImageLimit;
const imageTypes = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);
const weixinHosts = new Set(['mmbiz.qpic.cn', 'mmbiz.qlogo.cn', 'mmbiz.qcloudimg.com']);

type Image = { name: string; mimeType: string; data: Buffer };
type Fields = Record<string, unknown>;
type DraftSummary = DraftRef & Pick<Article, 'title' | 'author' | 'digest' | 'updatedAt' | 'articleType'>;

export function pictureKey(picture: Picture): string {
  return 'data' in picture
    ? createHash('sha256').update(picture.data).digest('hex')
    : `id:${picture.image_media_id}`;
}

export function isWeixinImage(source: string): boolean {
  const url = source.trim();
  // Check the original authority too: URL() normalizes empty credentials and backslashes.
  const host = /^(?:https?:)?\/\/([a-z0-9.-]+)(?::\d+)?(?:[/?#]|$)/i.exec(url)?.[1];
  return !!host && weixinHosts.has(host.toLowerCase()) && URL.canParse(url, 'https://localhost');
}

export function assertImageSignature(data: Buffer, mimeType: string): void {
  // image-size reads dimensions, not the full image. Also check the PNG header's
  // first byte, IHDR length and CRC, and reject truncated JPEG frames.
  try {
    const { type, width, height } = imageSize(data);
    const mime = type === 'jpg' ? 'image/jpeg' : `image/${type}`;
    if (mimeType === mime && width > 0 && height > 0) {
      if (type === 'png') {
        if (
          data[0] === 0x89 &&
          data.readUInt32BE(8) === 13 &&
          data.readUInt32BE(29) === crc32(data.subarray(12, 29))
        )
          return;
      } else if (type === 'jpg') {
        if (data.length >= 24 && data[2] === 0xff && data.includes(Buffer.from([0xff, 0xd9]))) return;
      } else if (type === 'gif' || type === 'bmp') return;
    }
  } catch {
    /* malformed or truncated header */
  }
  throw new APIError('IMAGE_FILE', '图片格式无效或与扩展名不符。', true);
}

export async function readImageFile(
  path: string,
  root: string | undefined,
  maxBytes: number,
  bodyOnly: boolean,
): Promise<Image> {
  const actual = await realpath(path).catch(() => {
    throw new APIError('IMAGE_FILE', `图片文件不存在：${path}`, true);
  });
  if (root) {
    const dir = await realpath(root).catch(() => {
      throw new APIError('IMAGE_SOURCE', '文章素材目录无效。', true);
    });
    const rel = relative(dir, actual);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new APIError('IMAGE_SOURCE', '图片文件须位于文章目录中。', true);
    }
  }
  const mimeType = imageTypes.get(extname(actual).toLowerCase());
  if (bodyOnly && mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
    throw new APIError('IMAGE_FILE', '微信 API 的正文图片只接受 JPG 或 PNG，请先转换图片格式。', true);
  }
  if (!mimeType) throw new APIError('IMAGE_FILE', '图片格式不支持上传。', true);

  try {
    // Stat and read the same file; never block opening a FIFO masquerading as an image.
    const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
        throw new APIError('IMAGE_FILE', '图片格式或大小不符合上传要求。', true);
      }
      const data = await file.readFile();
      if (data.length !== info.size) throw new APIError('IMAGE_FILE', '读取期间图片文件已变化。', true);
      assertImageSignature(data, mimeType);
      return { name: basename(actual), mimeType, data };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof APIError) throw error;
    throw new APIError('IMAGE_FILE', '读取图片文件失败。', true);
  }
}

async function loadBodyImage(source: string, root?: string): Promise<Image> {
  if (/^data:/i.test(source)) {
    const match = /^data:(image\/(?:png|jpeg));base64,([a-z0-9+/]+={0,2})$/i.exec(source);
    const invalid = new APIError('IMAGE_SOURCE', '微信 API 的内嵌正文图片须为 1 MiB 内的 JPG 或 PNG。', true);
    if (!match || match[2].length % 4 || match[2].length > Math.ceil(bodyImageLimit / 3) * 4) throw invalid;
    const mimeType = match[1].toLowerCase();
    const data = Buffer.from(match[2], 'base64');
    if (!data.length || data.length > bodyImageLimit) throw invalid;
    try {
      assertImageSignature(data, mimeType);
    } catch {
      throw invalid;
    }
    return { name: `inline.${mimeType.slice(6)}`, mimeType, data };
  }
  let path = source;
  if (/^file:/i.test(source)) {
    try {
      const url = new URL(source);
      if (url.host || !/^file:\//i.test(source)) throw new Error();
      path = fileURLToPath(url);
    } catch {
      throw new APIError('IMAGE_SOURCE', '正文图片的 file URL 无效。', true);
    }
  }
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) {
    throw new APIError('IMAGE_SOURCE', '正文图片须使用本地文件或已有的微信 CDN 地址。', true);
  }
  return readImageFile(path, root, bodyImageLimit, true);
}

function validateTarget(id: string, index: number): void {
  if (!id.trim() || !Number.isSafeInteger(index) || index < 0) {
    throw new APIError('INVALID_TARGET', '草稿需要有效 ID 和从 0 开始的篇内序号。', true);
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' ? Math.trunc(value) : fallback;
}
function isObject(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function newsItems(draft: Fields): Fields[] {
  const nested = isObject(draft.content) ? draft.content.news_item : undefined;
  const items = Array.isArray(draft.news_item) ? draft.news_item : nested;
  if (!Array.isArray(items)) return [];
  // Filtering malformed elements would silently shift the selected article index.
  if (!items.every(isObject)) throw new APIError('WECHAT_RESPONSE', '微信返回的草稿文章格式无效。', true);
  return items;
}

function summarize(raw: Fields, id: string, index: number, updatedAt: number): DraftSummary {
  const summary: DraftSummary = { id, index, title: text(raw.title) };
  if (raw.article_type === 'newspic') summary.articleType = 'newspic';
  if (typeof raw.author === 'string' && raw.author) summary.author = raw.author;
  if (typeof raw.digest === 'string' && raw.digest) summary.digest = raw.digest;
  if (updatedAt) summary.updatedAt = updatedAt;
  return summary;
}

function normalizeArticle(raw: Fields, id: string, index: number, updatedAt: number): Article {
  const article: Article = {
    ...summarize(raw, id, index, updatedAt),
    articleType: text(raw.article_type) || 'news',
    html: text(raw.content),
  };
  if (typeof raw.content_source_url === 'string' && raw.content_source_url)
    article.contentSourceUrl = raw.content_source_url;
  if (typeof raw.thumb_media_id === 'string' && raw.thumb_media_id) article.thumbMediaId = raw.thumb_media_id;
  if (typeof raw.thumb_url === 'string' && raw.thumb_url) article.coverUrl = raw.thumb_url;
  if (typeof raw.need_open_comment === 'number') article.needOpenComment = Math.trunc(raw.need_open_comment);
  if (typeof raw.only_fans_can_comment === 'number')
    article.onlyFansCanComment = Math.trunc(raw.only_fans_can_comment);
  if (isObject(raw.cover_info)) article.coverInfo = raw.cover_info;
  if (isObject(raw.product_info)) article.productInfo = raw.product_info;
  if (isObject(raw.image_info)) article.imageInfo = raw.image_info;
  return article;
}

export class Drafts {
  constructor(private api: Transport) {}

  async list(offset: number, count: number) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 20
    ) {
      throw new APIError('INVALID_PAGINATION', 'offset 须为非负整数，count 须为 1 到 20 的整数。', true);
    }
    const res = await this.api.json('/cgi-bin/draft/batchget', { offset, count, no_content: 0 });
    const drafts: unknown[] = Array.isArray(res.item) ? res.item : [];
    const consumed = numberOr(res.item_count, drafts.length);
    const total = numberOr(res.total_count, offset + consumed);
    const items: DraftSummary[] = [];
    for (const draft of drafts) {
      if (!isObject(draft)) continue;
      const updatedAt = numberOr(draft.update_time, 0);
      for (const [index, raw] of newsItems(draft).entries()) {
        items.push(summarize(raw, text(draft.media_id), index, updatedAt));
      }
    }
    // WeChat paginates groups, not the flattened articles above.
    const nextOffset = consumed > 0 && offset + consumed < total ? offset + consumed : null;
    return { items, offset, count, total, nextOffset };
  }

  async get(id: string, index: number): Promise<Article> {
    validateTarget(id, index);
    const res = await this.api.json('/cgi-bin/draft/get', { media_id: id });
    const raw = newsItems(res)[index];
    if (!raw) throw new APIError('DRAFT_NOT_FOUND', '未找到指定篇内序号的草稿。', true);
    return normalizeArticle(raw, id, index, numberOr(res.update_time, 0));
  }

  private async preparePayload(input: Article, current?: Article): Promise<Fields> {
    if ([input.articleType, current?.articleType].some((type) => type && type !== 'news')) {
      throw new APIError('UNSUPPORTED_ARTICLE', '贴图只支持通过专用草稿包新建，不能覆盖或转换类型。', true);
    }
    const title = input.title || current?.title;
    let html = input.html || current?.html;
    let thumb = input.thumbMediaId || current?.thumbMediaId;
    if (!title?.trim() || !html?.trim())
      throw new APIError('INVALID_ARTICLE', '图文草稿需要标题和 HTML 正文。', true);
    if (!current && !input.coverPath && !thumb?.trim()) {
      throw new APIError('COVER_REQUIRED', '新建图文草稿需要封面图或永久素材 ID。', true);
    }

    // Resolve every source before the first upload. Retain the checked bytes so a
    // later filesystem change cannot replace the image during the upload phase.
    const $ = load(`<body>${html}</body>`);
    const nodes = $('img').toArray();
    type Ref = { node: (typeof nodes)[number]; attr: string };
    const pending = new Map<string, { image: Image; refs: Ref[] }>();
    for (const node of nodes) {
      for (const attr of ['src', 'data-src']) {
        const source = $(node).attr(attr)?.trim();
        if (!source || isWeixinImage(source)) continue;
        if (!input.html) throw new APIError('IMAGE_SOURCE', '不能从远端正文读取本地图片。', true);
        let entry = pending.get(source);
        if (!entry) {
          entry = { image: await loadBodyImage(source, input.assetsRoot), refs: [] };
          pending.set(source, entry);
        }
        entry.refs.push({ node, attr });
      }
    }
    if (input.coverPath) {
      const cover = await readImageFile(input.coverPath, input.assetsRoot, coverLimit, false);
      const res = await this.api.upload(
        '/cgi-bin/material/add_material',
        cover.name,
        cover.mimeType,
        cover.data,
        { type: 'image' },
      );
      thumb = text(res.media_id);
      if (!thumb.trim()) throw new APIError('WECHAT_RESPONSE', '微信未返回封面素材 ID。', true);
    }
    for (const { image, refs } of pending.values()) {
      const res = await this.api.upload('/cgi-bin/media/uploadimg', image.name, image.mimeType, image.data);
      const url = text(res.url)
        .trim()
        .replace(/^http:\/\//i, 'https://');
      if (!isWeixinImage(url)) throw new APIError('WECHAT_RESPONSE', '微信未返回有效的正文图片地址。', true);
      for (const { node, attr } of refs) $(node).attr(attr, url);
    }
    if (pending.size) html = $('body').html() ?? '';
    if (Buffer.byteLength(html) >= 1_000_000 || [...html].length >= 20_000) {
      throw new APIError(
        'INVALID_ARTICLE',
        '最终 HTML 正文必须少于 20000 个字符且小于 1000000 字节。草稿未提交，已上传的素材可能保留。',
        true,
      );
    }

    // Only writable WeChat fields belong in the payload. Empty strings mean
    // preserve the existing value, while zero is an explicit comment setting.
    const payload: Fields = { article_type: 'news', title, content: html };
    const optional = {
      author: input.author || current?.author,
      digest: input.digest || current?.digest,
      content_source_url: input.contentSourceUrl || current?.contentSourceUrl,
      thumb_media_id: thumb,
      need_open_comment: input.needOpenComment ?? current?.needOpenComment,
      only_fans_can_comment: input.onlyFansCanComment ?? current?.onlyFansCanComment,
      cover_info: input.coverInfo ?? (input.coverPath ? undefined : current?.coverInfo),
      product_info: input.productInfo ?? current?.productInfo,
      image_info: input.imageInfo ?? current?.imageInfo,
    };
    for (const [key, value] of Object.entries(optional)) {
      if (value != null && value !== '') payload[key] = value;
    }
    return payload;
  }

  private async uploadPictures(pictures: Picture[]): Promise<string[]> {
    const uploaded = new Map<string, string>();
    const ids: string[] = [];
    for (const picture of pictures) {
      if ('image_media_id' in picture) {
        ids.push(picture.image_media_id);
        continue;
      }
      const key = pictureKey(picture);
      let id = uploaded.get(key);
      if (!id) {
        const result = await this.api.upload(
          '/cgi-bin/material/add_material',
          picture.name,
          picture.mimeType,
          picture.data,
          { type: 'image' },
        );
        id = text(result.media_id).trim();
        if (!id) throw Error('微信未返回贴图永久素材 ID，请核对素材库。');
        uploaded.set(key, id);
      }
      ids.push(id);
    }
    return ids;
  }

  async create(article: Article): Promise<CreatedDraft> {
    let payload: Fields;
    let imageMediaIds: string[] | undefined;
    if (article.articleType === 'newspic' && article.pictures?.length) {
      imageMediaIds = await this.uploadPictures(article.pictures);
      payload = {
        article_type: 'newspic',
        title: article.title,
        content: article.html,
        need_open_comment: article.needOpenComment,
        only_fans_can_comment: article.onlyFansCanComment,
        image_info: { image_list: imageMediaIds.map((image_media_id) => ({ image_media_id })) },
      };
    } else {
      payload = await this.preparePayload(article);
    }
    const res = await this.api.json('/cgi-bin/draft/add', { articles: [payload] });
    const id = text(res.media_id);
    if (!id.trim()) throw new APIError('WECHAT_RESPONSE', '微信未返回新草稿 ID。请查看草稿箱再重试。', false);
    return { id, index: 0, ...(imageMediaIds && { imageMediaIds }) };
  }

  async update({ id, index }: DraftRef, expected: Article | undefined, article: Article): Promise<DraftRef> {
    const current = await this.get(id, index);
    const conflict = new APIError('DRAFT_CONFLICT', '微信草稿已变化，请重新读取后再更新。', true);
    if (expected && !isDeepStrictEqual(expected, current)) throw conflict;
    const payload = await this.preparePayload(article, current);
    if (!isDeepStrictEqual(current, await this.get(id, index))) throw conflict;
    const res = await this.api.json('/cgi-bin/draft/update', { media_id: id, index, articles: payload });
    if (res.errcode !== 0)
      throw new APIError('WECHAT_RESPONSE', '微信未明确确认草稿更新。请查看草稿箱再重试。', false);
    return { id, index };
  }

  async delete(id: string, title: string, all: boolean) {
    validateTarget(id, 0);
    if (!title.trim())
      throw new APIError('DELETE_TITLE_REQUIRED', '删除草稿需要提供首篇标题用于防误删核对。', true);
    const items = newsItems(await this.api.json('/cgi-bin/draft/get', { media_id: id }));
    if (!items.length) throw new APIError('DRAFT_NOT_FOUND', '未找到指定草稿。', true);
    const actual = text(items[0].title);
    if (actual !== title)
      throw new APIError(
        'DELETE_TITLE_MISMATCH',
        `标题核对不一致，取消删除。远端标题为「${actual}」。`,
        true,
      );
    if (items.length > 1 && all !== true) {
      throw new APIError(
        'MULTI_ARTICLE_DRAFT',
        `该草稿包含 ${items.length} 篇文章，微信 API 删除会移除整组草稿。确认删除整组请传 --all / all: true。`,
        true,
      );
    }
    await this.api.deleteWithReceipt('/cgi-bin/draft/delete', id, { media_id: id });
    return { id, deleted: true, title: actual, articleCount: items.length };
  }
}
