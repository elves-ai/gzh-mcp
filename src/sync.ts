import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { load } from 'cheerio';
import { z } from 'zod';
import { loadArticle, writeDir } from './article/index.js';
import { APIError, type Article, type ArticleOptions, type CreatedDraft, type DraftRef } from './types.js';
import { pictureKey, type Drafts } from './drafts.js';

const stateFile = '.wechat-draft.json';
const lockFile = '.wechat-draft.lock';
type Store = Pick<Drafts, 'get' | 'create' | 'update'>;
const synced = z.object({
  transport: z.literal('api'),
  account: z.string().min(1),
  status: z.literal('synced'),
  id: z.string().trim().min(1),
  index: z.int().nonnegative(),
  version: z.hash('sha256'),
  local: z.hash('sha256').optional(),
  coverHash: z.hash('sha256').or(z.literal('')).optional(),
  title: z.string().optional(),
});
type State = z.infer<typeof synced>;

// A v1 binding is a concurrency guard, not a cache we can invalidate on upgrade.
// Match encoding/json's byte-sorted keys, HTML escaping and nil slices exactly.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const fields = value as Record<string, unknown>;
    const keys = Object.keys(fields).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return '{' + keys.map((k) => canonical(k) + ':' + canonical(fields[k])).join(',') + '}';
  }
  return JSON.stringify(value ?? null).replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const fileHash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
export function articleVersion(a: Article): string {
  return hash([
    a.title,
    a.html,
    a.author ?? '',
    a.digest ?? '',
    a.thumbMediaId ?? '',
    a.coverUrl ?? '',
    a.contentSourceUrl ?? '',
    a.needOpenComment,
    a.onlyFansCanComment,
    a.articleType || 'news',
    a.coverInfo,
    a.productInfo,
    a.imageInfo,
  ]);
}
function localVersion(a: Article, coverHash: string) {
  if (a.articleType === 'newspic') return hash([articleVersion(a), a.pictures?.map(pictureKey)]);
  const $ = load(a.html);
  const images = new Set(
    $('img')
      .toArray()
      .map((img) => $(img).attr('src') ?? '')
      .filter(isAbsolute),
  );
  return hash([articleVersion(a), coverHash, images.size ? Array.from(images, fileHash) : null]);
}
function signature(html: string) {
  const $ = load('<body>' + html + '</body>');
  $('img.ProseMirror-separator, br.ProseMirror-trailingBreak').remove();
  return hash([
    $('body')
      .text()
      .replace(/[\s\u200b]+/g, ''),
    $('body img').length,
    $('body a[href]')
      .toArray()
      .map((link) => $(link).attr('href')),
  ]);
}

function readBinding(dir: string, account: string): State | undefined {
  const file = join(dir, stateFile);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw Error('同步状态必须是普通文件');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('无法读取同步状态，已停止写入');
  }
  if (data?.transport !== 'api' || data.account !== account)
    throw Error('此目录已绑定其他公众号账号，请 pull 到新目录。');
  if (data.status !== 'synced')
    throw Error('先前的写入结果待核实，请 list/get 核对目标，再 pull 到新目录继续。');
  const result = synced.safeParse(data);
  if (!result.success) throw Error('同步状态损坏，无法确定草稿目标，请 pull 到新目录。');
  return result.data;
}

function save(
  dir: string,
  state:
    State | (Partial<DraftRef> & { status: 'pending'; account: string; transport: 'api'; title: string }),
) {
  const target = join(dir, stateFile);
  const temp = target + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function pull(store: Store, account: string, ref: DraftRef, dir: string): Promise<State> {
  const target = resolve(dir);
  const check = () => {
    if (lstatSync(target, { throwIfNoEntry: false })) throw Error('pull 目标已存在，请指定新目录');
  };
  check();
  const article = await store.get(ref.id, ref.index);
  if (article.articleType === 'newspic') throw Error('贴图不支持导出为 HTML，请使用 draft get 查看。');
  const state: State = {
    transport: 'api',
    account,
    id: ref.id,
    index: ref.index,
    status: 'synced',
    version: articleVersion(article),
  };
  const stage = mkdtempSync(join(dirname(target), '.gzh-pull-'));
  try {
    const staged = join(stage, 'draft');
    writeDir(staged, article);
    save(staged, state);
    check();
    renameSync(staged, target);
    return state;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function verify(store: Store, ref: CreatedDraft, article: Article) {
  let actual: Article;
  try {
    actual = await store.get(ref.id, ref.index);
  } catch (error) {
    throw Error('写入尚未核实，请检查草稿箱后再继续。' + message(error));
  }
  if (article.articleType === 'newspic') {
    const list = actual.imageInfo?.image_list;
    const ids = ref.imageMediaIds;
    if (
      actual.articleType !== 'newspic' ||
      actual.title !== article.title ||
      actual.html !== article.html ||
      actual.needOpenComment !== article.needOpenComment ||
      actual.onlyFansCanComment !== article.onlyFansCanComment ||
      !ids?.length ||
      ids.length !== article.pictures?.length ||
      !Array.isArray(list) ||
      list.length !== ids.length ||
      ids.some((id, i) => list[i]?.image_media_id !== id)
    ) {
      throw Error('写入尚未核实，贴图类型、标题、纯文本、图片顺序或留言设置不一致，请检查草稿箱。');
    }
  } else if (actual.title !== article.title || signature(actual.html) !== signature(article.html)) {
    throw Error('写入尚未核实，回读标题、正文、图片数量或链接不一致，请检查草稿箱。');
  }
  return articleVersion(actual);
}
function message(error: unknown) {
  return error instanceof Error ? error.message : '写入失败';
}
function checkTarget(ref: DraftRef, expected?: DraftRef) {
  if (
    !ref?.id?.trim() ||
    !Number.isSafeInteger(ref.index) ||
    ref.index < 0 ||
    (expected && (ref.id !== expected.id || ref.index !== expected.index))
  ) {
    throw Error('写入尚未核实，请检查草稿箱。未取得正确的草稿标识');
  }
}

export async function push(
  store: Store,
  account: string,
  opts: ArticleOptions,
  requiredType?: 'newspic',
): Promise<State> {
  if (!opts.dir) {
    if (requiredType) throw Error('贴图占位参数仅适用于贴图目录');
    const article = loadArticle(opts);
    const ref = opts.id ? { id: opts.id, index: opts.index ?? 0 } : undefined;
    const target = ref ? await store.update(ref, undefined, article) : await store.create(article);
    checkTarget(target, ref);
    return {
      transport: 'api',
      account,
      ...target,
      status: 'synced',
      title: article.title,
      version: await verify(store, target, article),
    };
  }
  if (opts.id !== undefined || opts.index !== undefined)
    throw Error('目录模式只使用同步绑定，不接受 id 或 index');
  const dir = resolve(opts.dir);
  const lock = join(dir, lockFile);
  try {
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST')
      throw Error('此文章已有同步锁，请确认同步进程结束后再清理。');
    throw err;
  }
  try {
    const prior = readBinding(dir, account);
    const article = loadArticle({ ...opts, dir });
    // Check the actual article under the lock, not a separate preflight read.
    if (requiredType && article.articleType !== requiredType) throw Error('贴图占位参数仅适用于贴图目录');
    const coverHash = article.coverPath ? fileHash(article.coverPath) : '';
    const local = localVersion(article, coverHash);
    let remote: Article | undefined;
    if (prior) {
      remote = await store.get(prior.id, prior.index);
      if (articleVersion(remote) !== prior.version)
        throw Error('微信端草稿已变化，请 pull 到新目录并合并修改。');
      if (prior.local === local) return prior;
      if (article.articleType === 'newspic' || remote.articleType === 'newspic')
        throw Error('贴图暂不支持原位更新或类型转换，请在微信后台编辑。');
      if (coverHash && coverHash === prior.coverHash) delete article.coverPath;
    }
    // Once the write may have reached WeChat, never blindly retry a create.
    const pending = {
      ...prior,
      transport: 'api',
      account,
      index: prior?.index ?? 0,
      status: 'pending',
      title: article.title,
    } as const;
    save(dir, pending);
    let target: CreatedDraft;
    try {
      target = prior
        ? await store.update({ id: prior.id, index: prior.index }, remote, article)
        : await store.create(article);
    } catch (error) {
      // A rejected draft can still leave permanent picture uploads behind.
      if (article.articleType === 'newspic')
        throw Error('贴图写入中断，请先核对素材库和草稿箱，不要重复上传。' + message(error));
      if (error instanceof APIError && error.draftUnchanged === true) {
        if (prior) save(dir, prior);
        else unlinkSync(join(dir, stateFile));
        throw error;
      }
      throw Error('草稿写入结果待核实，请检查草稿箱。' + message(error));
    }
    checkTarget(target, prior);
    save(dir, { ...pending, ...target });
    const version = await verify(store, target, article);
    const state: State = {
      transport: 'api',
      account,
      id: target.id,
      index: target.index,
      status: 'synced',
      version,
      local,
      ...(coverHash && { coverHash }),
    };
    save(dir, state);
    return state;
  } finally {
    unlinkSync(lock);
  }
}
