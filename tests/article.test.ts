import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadArticle, preview, renderMarkdown, writeDir } from '../src/article/index.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gzh-article-'));
  dir = join(root, 'post');
  mkdirSync(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function file(name: string, data: string | Buffer) {
  const path = join(dir, name);
  writeFileSync(path, data);
  return path;
}

describe('HTML templates', () => {
  it('prefers the WeChat template, extracts metadata and strips preview-only markup', () => {
    const coverPath = file('cover_900x383.png', png);
    const pic = file('a b.png', png);
    file('summary.txt', '摘要：这是一句摘要\r\n备选标题：A');
    file('article.html', '<article><h1>旧版</h1><p>old</p></article>');
    file(
      'article_wechat.html',
      `<head><title>新版标题</title><style>article {font-size:15px;padding:4px} p {color:#333}</style>
      <meta name="author" content="作者"></head><body><article><h1>新版标题</h1>
      <div class="cover-svg"><svg></svg></div><img src="cover_900x383.png">
      <p>正文内容</p><p><img data-src="a%20b.png?v=2#x" src="placeholder" srcset="foo"></p>
      <span data-preview-only>删除</span></article></body>`,
    );
    const a = loadArticle({ dir });
    expect(a).toMatchObject({
      title: '新版标题',
      digest: '这是一句摘要',
      author: '作者',
      coverPath,
      assetsRoot: dir,
    });
    expect(a.html).not.toMatch(/cover|<svg|<h1|padding|删除|data-src|srcset/);
    expect(a.html).toContain(pic);
    expect(a.html).toContain('color: #333');
    expect(a.html).toContain('font-size: 15px');
    expect(preview({ dir })).not.toHaveProperty('assetsRoot');
  });

  it('accepts a standalone file and explicit external cover, cleaning unsafe HTML first', () => {
    const cover = file('../cover.png', png);
    const html = file(
      'post.html',
      `<p onclick="x()" style="background:url(file:///bad)">正文</p><script>bad</script>
      <a href="java&#x09;script:alert(1)">a</a><img src="//mmbiz.qpic.cn/a.png">`,
    );
    const a = loadArticle({ html, cover, title: '独立文章', author: '作者', digest: '摘要' });
    expect(a).toMatchObject({ title: '独立文章', author: '作者', digest: '摘要', coverPath: cover });
    expect(a.html).not.toMatch(/onclick|style|bad|href|script/);
    expect(a.html).toContain('https://mmbiz.qpic.cn/a.png');
  });

  it('enforces canonical directory containment even with an explicit cover', () => {
    const outside = file('../outside.png', png);
    symlinkSync(outside, join(dir, 'link.png'));
    for (const src of ['../outside.png', '%2e%2e%2foutside.png', pathToFileURL(outside).href, 'link.png']) {
      file('article.html', `<h1>标题</h1><img src="${src}">`);
      expect(() => loadArticle({ dir, cover: outside })).toThrow('文章目录内');
    }
    file('article.html', '<h1>标题</h1><p>正文</p>');
    symlinkSync(outside, join(dir, 'cover.png'));
    expect(() => loadArticle({ dir })).toThrow('文章目录内');
    expect(loadArticle({ dir, cover: outside }).coverPath).toBe(outside);
  });

  it('fails on absent, ambiguous or empty input and unsupported image schemes', () => {
    expect(() => loadArticle({})).toThrow(/--dir/);
    expect(() => loadArticle({ dir })).toThrow('没有找到文章 HTML');
    for (const html of [
      '<article>1</article><article>2</article>',
      '<p>正文</p>',
      '<h1>标题</h1>',
      '<h1>标题</h1><img src="ftp://bad">',
    ]) {
      expect(() => loadArticle({ html: file('test.html', html) })).toThrow();
    }
  });
});

describe('Markdown', () => {
  it('renders frontmatter, GFM, themes and custom CSS with local images', () => {
    const coverPath = file('cover.png', png);
    const pic = file('fig.png', png);
    const css = file('extra.css', 'h2 { letter-spacing: 2px; }');
    const md = file(
      'post.md',
      `---
title: 标题
author: 幺幺
description: 摘要
image: cover.png
theme: geek
---
# 标题

## 亮点

| 模块 | 状态 |
|---|---|
| draft | **可用** |

![配图](fig.png)

<script>alert(1)</script>`,
    );
    const a = loadArticle({ md, css });
    expect(a).toMatchObject({ title: '标题', author: '幺幺', digest: '摘要', coverPath });
    expect(a.html).toContain('border-left: 4px solid #2563eb');
    expect(a.html).toContain('letter-spacing: 2px');
    expect(a.html).toContain('<table');
    expect(a.html).toContain(pic);
    expect(a.html).not.toMatch(/<h1|script/);
    for (const theme of ['clean', 'geek', 'warm'])
      expect(loadArticle({ md, theme }).html).toContain('font-family');
    expect(loadArticle({ md, theme: 'none', css }).html).not.toContain('font-family');
    expect(() => loadArticle({ md, theme: '../geek' })).toThrow('未知主题');
    expect(renderMarkdown({ md, title: '标题 <&>' })).toContain('<title>标题 &lt;&amp;&gt;</title>');
  });
  it('falls back to a Markdown title and leading quote', () => {
    const md = file('post.md', '# 标题\r\n\r\n> 摘要\r\n\r\n正文');
    expect(loadArticle({ md })).toMatchObject({ title: '标题', digest: '摘要' });
  });
});

describe('draft.json packages', () => {
  const base = { title: '标题', content: '<img src="asset:a">', images: { a: 'pic.png' }, cover: 'pic.png' };
  function draft(changes: Record<string, unknown> = {}) {
    return file('draft.json', JSON.stringify({ ...base, ...changes }));
  }
  beforeEach(() => {
    file('pic.png', png);
  });

  it('retains the complete outer style and repeated asset references', () => {
    draft({
      author: '幺幺',
      digest: '摘要',
      content:
        '<article style="padding:4px"><h1>标题</h1><img src="asset:a" style="width:100%"><img src="asset:a"></article>',
    });
    const a = loadArticle({ dir });
    const path = join(dir, 'pic.png');
    expect(a).toEqual({
      title: '标题',
      author: '幺幺',
      digest: '摘要',
      assetsRoot: dir,
      coverPath: path,
      html: `<article style="padding:4px"><h1>标题</h1><img src="${path}" style="width:100%"><img src="${path}"></article>`,
    });
    file('article.html', '<p>正文</p>');
    expect(() => loadArticle({ dir })).toThrow('同时包含');
  });

  it('counts code points and allows a material ID instead of a local cover', () => {
    const title = '🙂'.repeat(32);
    file('draft.json', JSON.stringify({ title, content: '正文', thumb_media_id: 'perm_1-a' }));
    expect(preview({ dir, author: '作者' })).toEqual({
      title,
      html: '正文',
      thumbMediaId: 'perm_1-a',
      author: '作者',
    });
    expect(() => loadArticle({ dir, cover: '../pic.png' })).toThrow('同目录');
  });

  it.each([
    { cover: '' },
    { thumb_media_id: 'id' },
    { cover: '', thumb_media_id: 'a/b' },
    { unknown: true },
    { title: '🙂'.repeat(33) },
    { author: '文'.repeat(17) },
    { digest: '文'.repeat(121) },
    { images: {} },
    { images: null },
    { content: '正文' },
    { cover: '../pic.png' },
    { cover: '/pic.png' },
    { images: { a: 'pic.png', ['__proto__']: 'unused.png' } },
    { images: { a: '..\\pic.png' } },
    { content: '<img src="asset:a" SRC="asset:a">' },
    { content: '<img src="asset:a" data-src="x">' },
    { content: '<img src="https://example.org/x.png">' },
    { content: '<img src="asset:a" onload="x">' },
    { content: '<img src="asset:a"><script>x</script>' },
    { content: '<img src="asset:a" style="background: url(x)">' },
    { content: '〔插图1〕', images: {} },
    { content: '文'.repeat(20_000), images: {} },
    { content: '', images: {} },
  ])('rejects invalid package %#', (changes) => {
    draft(changes);
    expect(() => loadArticle({ dir })).toThrow();
  });

  it('rejects symlinks, extension mismatch, fake PNG and size boundaries', () => {
    symlinkSync(join(dir, 'pic.png'), join(dir, 'link.png'));
    file('wrong.jpeg', png);
    file('fake.png', 'not an image');
    for (const cover of ['link.png', 'wrong.jpeg', 'fake.png']) {
      draft({ cover });
      expect(() => loadArticle({ dir })).toThrow();
    }
    const manifest = draft();
    for (const size of [1_000_000, 10_000_000]) {
      truncateSync(join(dir, 'pic.png'), size);
      expect(() => loadArticle({ dir })).toThrow(`小于 ${size}`);
    }
    truncateSync(manifest, 1_000_001);
    expect(() => loadArticle({ dir })).toThrow('1 MB');
  });

  it('rejects invalid UTF-8, trailing JSON and manifest symlinks', () => {
    file('draft.json', Buffer.from([0xff]));
    expect(() => loadArticle({ dir })).toThrow('格式错误');
    file('draft.json', JSON.stringify(base) + '{}');
    expect(() => loadArticle({ dir })).toThrow('格式错误');
    symlinkSync(draft(), join(root, 'draft.json'));
    expect(() => loadArticle({ dir: root })).toThrow('普通文件');
  });
});

it('exports to a fresh directory only, sanitizes and reimports metadata and images', () => {
  const target = join(root, 'pulled');
  const article = {
    title: '拉回 [测试] & #1',
    author: '作者',
    digest: '摘要',
    html: '<h1>原文标题</h1><p><b>段落一</b></p><img data-src="//mmbiz.qpic.cn/a.png" alt="图"><pre>```</pre><script>x</script>',
  };
  writeDir(target, article);
  expect(() => writeDir(target, article)).toThrow(/EEXIST/);
  const loaded = loadArticle({ dir: target });
  expect(loaded).toMatchObject({ title: article.title, author: article.author, digest: article.digest });
  expect(loaded.html).toContain('<h1>原文标题</h1>');
  expect(loaded.html).toContain('https://mmbiz.qpic.cn/a.png');
  expect(loaded.html).not.toMatch(/script|data-src/);
  const md = readFileSync(join(target, 'article.md'), 'utf8');
  expect(md).toContain('**段落一**');
  expect(md).toContain('![图](<https://mmbiz.qpic.cn/a.png>)');
  expect(md).toContain('````\n```\n````');
});
