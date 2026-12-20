import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { load } from 'cheerio';
import { z } from 'zod';
import { assertImageSignature } from '../drafts.js';
import type { Article, ArticleOptions } from '../types.js';
import { dangerousCSS, first, httpURL, sanitize, unsafeElements } from './shared.js';

const draftID = /^[\w-]+$/;
const flag = z.union([z.literal(0), z.literal(1)]);
const newspic = z.strictObject({
  article_type: z.literal('newspic'),
  title: z.string(),
  content: z.string(),
  images: z
    .array(z.union([z.string(), z.strictObject({ image_media_id: z.string().regex(draftID) })]))
    .min(1)
    .max(20),
  need_open_comment: flag.default(0),
  only_fans_can_comment: flag.default(0),
});
const manifest = z.strictObject({
  title: z.string().optional(),
  author: z.string().optional(),
  digest: z.string().optional(),
  content: z.string().default(''),
  cover: z.string().default(''),
  thumb_media_id: z.string().default(''),
  // Keep every own key for the unused-attachment check (z.record omits __proto__).
  images: z
    .custom<Record<string, string>>(
      (value) =>
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.entries(value).every(([id, path]) => draftID.test(id) && typeof path === 'string'),
    )
    .default({}),
});

// Validate and read the same file. A replaced symlink or FIFO must never turn
// an offline package check into a read outside the package or a blocking open.
function packageFile(path: string, maxBytes: number, message: string): Buffer {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before?.isFile() || before.size > maxBytes) throw new Error(message);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maxBytes) {
      throw new Error(message);
    }
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error(message);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function readPackageImage(dir: string, name: string, limit: number) {
  if (!name || name === '.' || name === '..' || /[\\/:\x00]/.test(name)) {
    throw new Error(`草稿图片只允许同目录文件名：${JSON.stringify(name)}`);
  }
  const path = join(dir, name);
  const ext = extname(name).toLowerCase();
  const invalid = `图片 ${JSON.stringify(name)} 需为扩展名匹配的 PNG/JPEG`;
  if (!['.png', '.jpg', '.jpeg'].includes(ext)) throw new Error(invalid);
  const bytes = packageFile(
    path,
    limit - 1,
    `图片 ${JSON.stringify(name)} 必须是小于 ${limit} 字节的普通文件`,
  );
  const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';
  try {
    assertImageSignature(bytes, mimeType);
  } catch (error) {
    throw new Error(invalid, { cause: error });
  }
  return { name, mimeType, data: bytes };
}

function draftImage(dir: string, name: string, limit: number): string {
  readPackageImage(dir, name, limit);
  return join(dir, name);
}

function draftHTML(dir: string, content: string, images: Record<string, string>): string {
  if ([...content].length >= 20_000 || content.includes('〔插图')) {
    throw new Error('草稿正文超限或包含未替换的插图占位');
  }
  // The DOM alone cannot tell which src was intended: parse5 drops duplicates.
  const $ = load(`<body>${content}</body>`, {
    onParseError(error) {
      if (error.code === 'duplicate-attribute')
        throw new Error('草稿正文属性重复，正文图片须有且仅有一个 src');
    },
  });
  const body = $('body');
  if ($(`${unsafeElements}, [data-src], [srcset], [src]:not(img), [background], [poster]`).length) {
    throw new Error('草稿正文包含不支持的标签或图片属性');
  }
  $('*').each((_, node) => {
    for (const [key, value] of Object.entries($(node).attr() ?? {})) {
      if (
        key.startsWith('on') ||
        (key === 'style' && dangerousCSS.test(value)) ||
        (key === 'href' && !httpURL.test(value))
      ) {
        throw new Error(`草稿正文包含不安全的属性：${key}`);
      }
    }
  });
  const resolved = new Map<string, string>();
  body.find('img').each((_, node) => {
    const img = $(node);
    const src = img.attr('src');
    if (src === undefined) throw new Error('正文图片须有且仅有一个 src');
    const id = src.startsWith('asset:') ? src.slice(6) : '';
    if (!draftID.test(id) || !Object.hasOwn(images, id) || !images[id]) {
      throw new Error(`草稿正文图片缺少合法的 images 映射：${JSON.stringify(id)}`);
    }
    const path = resolved.get(id) ?? draftImage(dir, images[id], 1_000_000);
    resolved.set(id, path);
    img.attr('src', path);
  });
  if (resolved.size !== Object.keys(images).length || (!resolved.size && !body.text().trim())) {
    throw new Error('草稿正文为空或 images 含未引用的附件');
  }
  sanitize($, body);
  return body.html() ?? '';
}

export function readDraft(path: string, options: ArticleOptions): Article {
  const dir = dirname(path);
  const raw = packageFile(path, 1_000_000, 'draft.json 必须是 1 MB 以内的普通文件');
  let data: z.infer<typeof manifest> | z.infer<typeof newspic>;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const value = JSON.parse(text);
    data = value?.article_type === 'newspic' ? newspic.parse(value) : manifest.parse(value);
  } catch (error) {
    throw new Error('解析 draft.json：格式错误', { cause: error });
  }
  const title = first(options.title, data.title);
  if ('article_type' in data) {
    const hasTheme = options.theme !== undefined && options.theme !== 'none';
    if (options.cover || options.author || options.digest || hasTheme || options.css)
      throw Error('贴图使用首图作封面，不接受封面、作者、摘要或排版选项');
    if (
      !title ||
      [...title].length > 32 ||
      !data.content.trim() ||
      [...data.content].length >= 20_000 ||
      /<\/?[a-z][^>]*>/i.test(data.content)
    )
      throw Error('贴图需 1–32 字标题和少于 20000 字的非空纯文本正文');
    return {
      articleType: 'newspic',
      title,
      html: data.content,
      needOpenComment: data.need_open_comment,
      onlyFansCanComment: data.only_fans_can_comment,
      pictures: data.images.map((item) =>
        typeof item === 'string' ? readPackageImage(dir, item, 10_000_000) : item,
      ),
    };
  }
  const author = first(options.author, data.author);
  const digest = first(options.digest, data.digest);
  if (!title || [...title].length > 32 || [...author].length > 16 || [...digest].length > 120) {
    throw new Error('draft.json 需标题，标题/作者/摘要上限为 32/16/120 字');
  }
  if (!!data.cover === !!data.thumb_media_id || (data.thumb_media_id && !draftID.test(data.thumb_media_id))) {
    throw new Error('draft.json 需提供 cover 或 thumb_media_id，二者只能选一');
  }
  const article: Article = { title, html: '', assetsRoot: dir };
  if (author) article.author = author;
  if (digest) article.digest = digest;
  const cover = first(options.cover, data.cover);
  if (cover) article.coverPath = draftImage(dir, cover, 10_000_000);
  else if (data.thumb_media_id) article.thumbMediaId = data.thumb_media_id;
  else throw new Error('draft.json 封面不能为空');
  article.html = draftHTML(dir, data.content, data.images);
  return article;
}
