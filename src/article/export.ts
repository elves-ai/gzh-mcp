import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load, type CheerioAPI } from 'cheerio';
import type { Article } from '../types.js';
import { compact, escapeHTML, httpURL, rasterURL, sanitize } from './shared.js';

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\[\]<>#]/g, '\\$&');
}

function asMarkdown($: CheerioAPI, node: ReturnType<CheerioAPI>[number], depth = 0): string {
  if (node.type === 'text') return escapeMarkdown(node.data.replace(/\s+/g, ' '));
  if (node.type !== 'tag') return '';
  const el = $(node);
  const children = () => node.children.map((child) => asMarkdown($, child, depth)).join('');
  const tag = node.name;
  if (/^h[1-6]$/.test(tag)) return `\n\n${'#'.repeat(Number(tag[1]))} ${children().trim()}\n\n`;
  switch (tag) {
    case 'pre':
    case 'code': {
      const code = el.text();
      const length = (code.match(/`+/g) ?? []).reduce(
        (n, run) => Math.max(n, run.length + 1),
        tag === 'pre' ? 3 : 1,
      );
      const fence = '`'.repeat(length);
      return tag === 'pre' ? `\n\n${fence}\n${code}\n${fence}\n\n` : `${fence} ${code} ${fence}`;
    }
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'img':
    case 'a': {
      const image = tag === 'img';
      const label = image ? escapeMarkdown(el.attr('alt') ?? '图片') : children();
      const dest = el.attr(image ? 'src' : 'href');
      if (!dest || /^(data|javascript):/i.test(dest)) return label;
      const clean = dest.replace(/[<>\r\n]/g, encodeURIComponent);
      return `${image ? '!' : ''}[${label}](<${clean}>)`;
    }
    case 'strong':
    case 'b':
      return `**${children()}**`;
    case 'em':
    case 'i':
      return `*${children()}*`;
    case 'blockquote':
      return `\n\n> ${children().trim().replaceAll('\n', '\n> ')}\n\n`;
    case 'ul':
    case 'ol': {
      const rows = el
        .children('li')
        .toArray()
        .map((item, i) => {
          const marker = tag === 'ol' ? `${i + 1}.` : '-';
          return '  '.repeat(depth) + marker + ' ' + asMarkdown($, item, depth + 1).trim();
        });
      const padding = depth ? '\n' : '\n\n';
      return padding + rows.join('\n') + padding;
    }
    case 'p':
    case 'div':
    case 'section':
    case 'figcaption':
    case 'figure':
      return `\n\n${children().trim()}\n\n`;
    default:
      return children();
  }
}

export function writeDir(dir: string, article: Article): void {
  const target = resolve(dir);
  const title = compact(article.title);
  if (!title) throw new Error('导出草稿需要标题和 HTML 正文');
  const $ = load(`<body>${article.html}</body>`);
  const body = $('body');
  sanitize($, body);
  body.find('img').each((_, node) => {
    const img = $(node);
    const src = img.attr('data-src') || img.attr('src') || '';
    if (src.startsWith('//')) img.attr('src', `https:${src}`);
    else if (rasterURL.test(src) || httpURL.test(src)) img.attr('src', src);
    else img.removeAttr('src');
    img.removeAttr('data-src');
  });
  const md = body
    .contents()
    .toArray()
    .map((node) => asMarkdown($, node))
    .join('')
    .trim();
  const meta = [];
  if (article.author) meta.push(`<meta name="author" content="${escapeHTML(article.author)}">`);
  if (article.digest) meta.push(`<meta name="description" content="${escapeHTML(article.digest)}">`);
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHTML(title)}</title>
${meta.join('\n')}
</head><body>
<section data-wechat-draft-body>
${body.html()?.trim() ?? ''}
</section>
</body></html>
`;
  const digest = article.digest ? `\n\n> ${escapeMarkdown(compact(article.digest))}` : '';
  const markdown = `# ${escapeMarkdown(title)}${digest}\n\n${md}\n`;

  // Both the directory and its files must be new. Never clean up another
  // process's files on a concurrent export to the same location.
  mkdirSync(target, { mode: 0o755 });
  const created: string[] = [];
  try {
    for (const [name, text] of [
      ['article.html', html],
      ['article.md', markdown],
    ]) {
      const path = join(target, name);
      writeFileSync(path, text, { flag: 'wx', mode: 0o644 });
      created.push(path);
    }
  } catch (error) {
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch {
        /* keep the original error */
      }
    }
    try {
      rmdirSync(target);
    } catch {
      /* not empty */
    }
    throw error;
  }
}
