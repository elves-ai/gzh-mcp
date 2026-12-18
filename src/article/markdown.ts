import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import MarkdownIt from 'markdown-it';
import { parse } from 'yaml';
import type { Article, ArticleOptions } from '../types.js';
import { parseHTML } from './html.js';
import { escapeHTML, first, readText } from './shared.js';

const themes = ['clean', 'geek', 'warm'];
const renderer = new MarkdownIt({ html: true, linkify: true });

function frontmatter(text: string) {
  const normalized = text.replaceAll('\r\n', '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  const meta: ArticleOptions = {};
  if (!match) return { meta, body: normalized };
  // Treat dates, numbers and boolean-looking titles as ordinary strings.
  const header: unknown = parse(match[1], { schema: 'failsafe', maxAliasCount: 0 });
  if (header && typeof header === 'object') {
    for (const [key, value] of Object.entries(header)) {
      if (typeof value !== 'string') continue;
      switch (key.toLowerCase()) {
        case 'title':
          meta.title = value;
          break;
        case 'author':
          meta.author = value;
          break;
        case 'digest':
        case 'description':
        case 'summary':
          meta.digest = value;
          break;
        case 'cover':
        case 'image':
          meta.cover = value;
          break;
        case 'theme':
          meta.theme = value;
          break;
      }
    }
  }
  return { meta, body: normalized.slice(match[0].length) };
}

function themeCSS(name: string, custom?: string): string {
  if (name !== 'none' && !themes.includes(name)) {
    throw new Error(
      `未知主题 ${JSON.stringify(name)}（可选：${themes.join(' / ')}，或传 none 仅使用 --css）`,
    );
  }
  const base = name === 'none' ? '' : readFileSync(new URL(`./themes/${name}.css`, import.meta.url), 'utf8');
  return custom ? base + '\n' + readText(custom, '自定义 CSS ') : base;
}

export function readMarkdown(md: string, options: ArticleOptions): Article {
  const path = resolve(md);
  const { meta, body } = frontmatter(readText(path, ' Markdown 文件'));
  const css = themeCSS(first(options.theme, meta.theme, 'clean'), options.css);
  const html = `<body><section id="wechat-content">\n${renderer.render(body)}\n</section></body>`;
  return parseHTML(
    html,
    path,
    {
      title: first(options.title, meta.title),
      author: first(options.author, meta.author),
      digest: first(options.digest, meta.digest),
      cover: first(options.cover, meta.cover),
    },
    { markdown: body, css },
  );
}

export function renderMarkdown(options: ArticleOptions): string {
  if (!options.md) throw new Error('需要 --md');
  const article = readMarkdown(options.md, options);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(article.title)}</title>
<style>body{max-width:680px;margin:32px auto;padding:0 16px;background:#fff;}</style>
</head>
<body>
${article.html}
</body>
</html>
`;
}
