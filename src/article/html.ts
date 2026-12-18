import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, type CheerioAPI } from 'cheerio';
import juice from 'juice';
import type { Article, ArticleOptions } from '../types.js';
import { compact, escapeHTML, first, httpURL, rasterURL, sanitize } from './shared.js';

const bodyCandidates = ['[data-wechat-draft-body]', '#wechat-content', '#article-content', 'article', 'main'];
const previewElements =
  '.cover-svg, .cover-img, .summary-card, .tip-bar, #copy-btn, #copyBtn, [data-preview-only]';
const inheritedCSS =
  /^(?:font(?:-[a-z]+)?|color|line-height|letter-spacing|text-align|text-indent|white-space|word-break|overflow-wrap|direction)\s*:/i;

function findArticleRoot($: CheerioAPI) {
  for (const selector of bodyCandidates) {
    const matched = $(selector);
    if (matched.length > 1) throw new Error(`正文选择器 ${selector} 匹配多处，请明确正文容器`);
    if (matched.length) return matched;
  }
  const parent = $('body h1').first().parent();
  return parent.children('p, h2, section, blockquote').length ? parent : $('body');
}

function summaryText(raw: string): string {
  const summary = raw
    .trim()
    .replaceAll('\r\n', '\n')
    .replace(/^摘要\s*[:：]\s*/, '');
  return compact(summary.split(/\n\s*\n|\n备选标题[:：]/, 1)[0] ?? '');
}

function localImage(dir: string, ref: string, enforceRoot: boolean): string {
  let path = ref;
  if (/^file:/i.test(ref)) {
    try {
      path = fileURLToPath(ref);
    } catch {
      throw new Error(`无效的图片路径：${ref}`);
    }
  } else if (!isAbsolute(ref)) {
    let name = ref.split(/[?#]/, 1)[0] ?? '';
    try {
      name = decodeURIComponent(name);
    } catch {
      // A literal '%' is legal in an ordinary filename.
    }
    path = resolve(dir, name);
  }
  let actual: string;
  try {
    actual = realpathSync(path);
  } catch (error) {
    throw new Error(`正文或封面图片不存在：${path}`, { cause: error });
  }
  if (enforceRoot) {
    const rel = relative(dir, actual);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`图片必须位于文章目录内：${path}`);
    }
  }
  if (!statSync(actual).isFile()) throw new Error(`图片不是普通文件：${path}`);
  return actual;
}

function imageSource(dir: string, src: string, enforceRoot: boolean): string {
  if (!src) throw new Error('正文图片缺少可用的 src');
  if (src.startsWith('//')) return `https:${src}`;
  if (httpURL.test(src) || rasterURL.test(src)) return src;
  if (!isAbsolute(src) && /^[a-z][a-z0-9+.-]*:/i.test(src) && !/^file:/i.test(src)) {
    throw new Error('正文图片需要来自本地文件、HTTP(S) 或受支持的内嵌栅格格式');
  }
  return localImage(dir, src, enforceRoot);
}

interface Template {
  enforceRoot?: boolean;
  markdown?: string;
  summary?: string;
  autoCover?: string;
  css?: string;
}

export function parseHTML(
  raw: string,
  path: string,
  options: ArticleOptions,
  template: Template = {},
): Article {
  const { markdown = '', summary = '', enforceRoot = false, autoCover = '', css = '' } = template;
  const dir = dirname(path);
  const $ = load(raw);
  const root = findArticleRoot($);
  const mdTitle = /^#\s+(.+)$/m.exec(markdown)?.[1]?.replace(/\\([\\`*_\[\]<>#])/g, '$1');
  const headTitle = compact($('head title').first().text());
  const title = compact(first(options.title, mdTitle, headTitle, root.find('h1').first().text()));
  if (!title) throw new Error(`文章缺少标题：${path}（可通过 --title 指定）`);
  const digest = compact(
    first(
      options.digest,
      summaryText(summary),
      $('meta[name="description"]').attr('content'),
      $('.summary-card').first().text(),
      /^# .+\r?\n\s*>[ \t]*(.+)$/m.exec(markdown)?.[1],
    ),
  );
  const author = compact(first(options.author, $('meta[name="author"]').attr('content')));

  // Apply only local CSS. Do not resolve <link>, @import or network resources.
  const styles = [
    css,
    ...$('head style')
      .map((_, node) => $(node).text())
      .get(),
  ].join('\n');
  if (styles.trim()) {
    juice.inlineDocument($, styles, {
      applyWidthAttributes: false,
      applyHeightAttributes: false,
      applyAttributesTableElements: false,
      preserveMediaQueries: false,
      preserveFontFaces: false,
      preserveKeyFrames: false,
    });
  }
  root.find(previewElements).remove();
  if (!root.is('[data-wechat-draft-body]')) {
    const h1 = root.children('h1').first();
    const text = compact(h1.text());
    if (text === title || (headTitle && text === headTitle)) h1.remove();
  }
  const cover = options.cover || autoCover;
  const firstChild = root.children().first();
  if (
    cover &&
    firstChild.is('img') &&
    /^\.?\/?cover(?:_900x383)?\.(?:png|jpe?g)$/i.test(firstChild.attr('src') ?? '')
  ) {
    firstChild.remove();
  }
  sanitize($, root);
  const images = root.find('img');
  images.each((_, node) => {
    const img = $(node);
    const src = first(img.attr('data-src'), img.attr('src')).trim();
    img.attr('src', imageSource(dir, src, enforceRoot)).removeAttr('data-src srcset');
  });
  if (!compact(root.text()) && !images.length) throw new Error(`文章正文为空：${path}`);

  let html = root.html()?.trim() ?? '';
  if (root.is('#wechat-content')) {
    html = $.html(root);
  } else {
    const inherited = (root.attr('style') ?? '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => inheritedCSS.test(s));
    if (inherited.length) html = `<section style="${escapeHTML(inherited.join(';'))}">${html}</section>`;
  }
  // An explicit template cover can be outside the directory; body paths were
  // still checked against its canonical root above. Manifests never opt out.
  const restricted = enforceRoot && !options.cover;
  const article: Article = { title, html };
  if (author) article.author = author;
  if (digest) article.digest = digest;
  if (cover) article.coverPath = localImage(dir, cover, restricted);
  if (restricted) article.assetsRoot = dir;
  return article;
}
