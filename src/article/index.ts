import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Article, ArticleOptions } from '../types.js';
import { readDraft } from './draft.js';
import { parseHTML } from './html.js';
import { readMarkdown } from './markdown.js';
import { readText } from './shared.js';

export { renderMarkdown } from './markdown.js';
export { writeDir } from './export.js';

const htmlFiles = ['article_wechat.html', 'article-wechat.html', 'article.html'];
const coverFiles = ['cover.png', 'cover_900x383.png', 'cover.jpg', 'cover.jpeg'];

function firstFile(dir: string, names: string[]): string | undefined {
  return names
    .map((name) => join(dir, name))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

function optionalText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function readDir(dir: string, options: ArticleOptions): Article {
  let root: string;
  try {
    root = realpathSync(dir);
  } catch (error) {
    throw new Error(`文章目录不存在：${dir}`, { cause: error });
  }
  const path = firstFile(root, htmlFiles);
  const manifest = join(root, 'draft.json');
  if (lstatSync(manifest, { throwIfNoEntry: false })) {
    if (path) throw new Error('目录同时包含 draft.json 和文章 HTML，请只保留一种来源');
    return readDraft(manifest, options);
  }
  if (!path) throw new Error(`没有找到文章 HTML：${root}（${htmlFiles.join('、')}）`);
  return parseHTML(readText(path, '文章 HTML '), path, options, {
    enforceRoot: true,
    markdown: optionalText(join(root, 'article.md')),
    summary: optionalText(join(root, 'summary.txt')),
    autoCover: firstFile(root, coverFiles) ?? '',
  });
}

export function loadArticle(options: ArticleOptions): Article {
  if (options.dir) return readDir(options.dir, options);
  if (options.md) return readMarkdown(options.md, options);
  if (options.html) {
    const path = resolve(options.html);
    return parseHTML(readText(path, '文章 HTML '), path, options);
  }
  throw new Error('需要 --dir、--md 或 --html');
}

export function preview(options: ArticleOptions) {
  const { assetsRoot: _, pictures, ...article } = loadArticle(options);
  if (pictures) {
    const images = pictures.map((p) => ('data' in p ? p.name : p));
    return { ...article, images, cover: images[0] };
  }
  return article;
}
