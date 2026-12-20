// Exercise the public tarball from a fresh consumer project. No live account,
// global install, network registry, or parent workspace module resolution.
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import tools from '../src/tools.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

const run = promisify(execFile);
const npm = process.env.npm_execpath;
assert(npm, 'Use npm run smoke');
const cwd = mkdtempSync(join(tmpdir(), 'gzh-install-'));
const env = {
  PATH: process.env.PATH,
  HOME: cwd,
  GZH_CONFIG: join(cwd, 'profiles.json'),
  npm_config_cache: join(cwd, 'cache'),
  npm_config_offline: 'true',
};
const paths = [];
let article;
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  paths.push(path);
  const raw = await text(req);
  const body = raw && req.headers['content-type'] === 'application/json' ? JSON.parse(raw) : {};
  const reply = (data) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  };
  if (path === '/cgi-bin/stable_token') {
    assert.equal(body.appid, 'wx-test');
    assert.equal(body.secret, 'test-secret');
    return reply({ access_token: 'loopback-token', expires_in: 7200 });
  }
  assert.equal(url.searchParams.get('access_token'), 'loopback-token');
  switch (path) {
    case '/cgi-bin/draft/add':
      article = body.articles[0];
      return reply({ media_id: 'draft1' });
    case '/cgi-bin/draft/update':
      assert.equal(body.media_id, 'draft1');
      article = body.articles;
      return reply({ errcode: 0 });
    case '/cgi-bin/draft/get':
      return reply({ news_item: [article] });
    case '/cgi-bin/draft/batchget':
      return reply({
        item: [{ media_id: 'draft1', content: { news_item: [article] } }],
        item_count: 1,
        total_count: 1,
      });
    case '/cgi-bin/material/get_materialcount':
      return reply({ image_count: 7 });
    case '/cgi-bin/material/add_material':
      return reply({ media_id: 'image1' });
    case '/cgi-bin/freepublish/submit':
      return reply({ publish_id: 'publish1' });
    default:
      return reply({ errcode: 0, errmsg: 'ok' });
  }
});
const client = new Client({ name: 'offline-tarball-test', version: '1' });
try {
  const tar = process.argv[2]
    ? resolve(process.argv[2])
    : join(
        cwd,
        (await run(process.execPath, [npm, 'pack', '--silent', '--pack-destination', cwd])).stdout.trim(),
      );
  writeFileSync(join(cwd, 'package.json'), '{}');
  await run(
    process.execPath,
    [npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tar],
    { cwd, env },
  );
  const bin = join(cwd, 'node_modules/.bin/gzh');
  const cli = async (...args) => (await run(bin, args, { cwd, env })).stdout;
  assert.equal((await cli('version')).trim(), `gzh ${pkg.version}`);
  const npx = (await run(process.execPath, [npm, 'exec', '--offline', '--', 'gzh', 'version'], { cwd, env }))
    .stdout;
  assert.equal(npx.trim(), `gzh ${pkg.version}`);
  const md = join(cwd, 'post.md');
  writeFileSync(md, '---\ntitle: Test\n---\n\n**Nice**');
  for (const theme of ['clean', 'warm', 'geek'])
    assert.match(await cli('draft', 'render', '--md', md, '--theme', theme), /style="/);
  const dir = join(cwd, '稿件');
  mkdirSync(dir);
  const writePost = (title) =>
    writeFileSync(
      join(dir, 'draft.json'),
      JSON.stringify({ title, content: '<p>测试 &amp; 回读</p>', thumb_media_id: 'cover' }),
    );
  writePost('原稿');
  const image = join(cwd, 'pic.png');
  copyFileSync('assets/icon.png', image);
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const apiBase = `http://127.0.0.1:${mock.address().port}`;
  await cli(
    'profile',
    'set',
    '--name',
    'fixture',
    '--app-id',
    'wx-test',
    '--app-secret',
    'test-secret',
    '--api-base',
    apiBase,
    '--default',
  );
  assert(!(await cli('profile', 'list')).includes('test-secret'));
  await client.connect(new StdioClientTransport({ command: bin, args: [], env, cwd }));
  assert.deepEqual(client.getServerVersion(), { name: 'gzh', version: pkg.version });
  await client.ping();
  const actual = (await client.listTools()).tools;
  assert.deepEqual(actual, tools);
  const called = new Set();
  async function invoke(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const output = result.content[0].text;
    assert(!result.isError, `${name}: ${output}`);
    assert(!output.includes('test-secret') && !output.includes('loopback-token'));
    called.add(name);
    return JSON.parse(output);
  }
  assert.equal((await invoke('profile_list'))[0].name, 'fixture');
  assert.equal((await invoke('draft_preview', { dir })).title, '原稿');
  // Some MCP clients fill every unused string parameter with an empty string.
  const html = join(cwd, 'post.html');
  writeFileSync(html, '<title>示例</title><p>正文</p>');
  const blanks = { author: '', cover: '', css: '', digest: '', dir: '', html: '', md: '', title: '' };
  for (const source of [{ dir }, { md, theme: 'warm', cover: image }, { html, title: 'HTML' }]) {
    assert.deepEqual(
      await invoke('draft_preview', { ...blanks, ...source }),
      await invoke('draft_preview', source),
    );
  }
  assert.deepEqual(await invoke('draft_preview', { md, theme: '' }), await invoke('draft_preview', { md }));
  // DSH supplies the enum placeholder 'none' alongside unused string fields.
  const picDir = join(cwd, '贴图');
  mkdirSync(picDir);
  copyFileSync(image, join(picDir, 'pic.png'));
  writeFileSync(
    join(picDir, 'draft.json'),
    JSON.stringify({
      article_type: 'newspic',
      title: '小憩',
      content: '五分钟。',
      images: ['pic.png', { image_media_id: 'existing' }],
    }),
  );
  const picture = await invoke('draft_preview', { dir: picDir });
  assert.equal(picture.articleType, 'newspic');
  assert.deepEqual(await invoke('draft_preview', { ...blanks, dir: picDir, theme: 'none' }), picture);
  assert.deepEqual(JSON.parse(await cli('draft', 'preview', '--dir', picDir, '--theme', 'none')), picture);
  for (const args of [
    blanks,
    { ...blanks, dir, md },
    { dir, css: ' ' },
    { dir, profile: '' },
    { dir, cover: null },
    { dir, theme: 'invalid' },
  ]) {
    assert((await client.callTool({ name: 'draft_preview', arguments: args })).isError);
  }
  const picPush = { ...blanks, dir: picDir, theme: 'none', id: '', index: 0, profile: 'fixture' };
  for (const args of [
    { ...blanks, dir },
    { ...picPush, dir },
    { ...picPush, dir: '', md },
    { ...picPush, dir: '', html },
    { ...picPush, md },
    { ...picPush, profile: '' },
    { ...picPush, typo: '' },
    { ...picPush, id: 'draft1' },
    { ...picPush, id: ' ' },
    { ...picPush, index: 1 },
    { ...picPush, index: '0' },
    { dir: picDir, index: 0 },
    { dir: picDir, id: '' },
    { ...picPush, cover: ' ' },
    { ...picPush, cover: image },
    { ...picPush, theme: 'warm' },
  ]) {
    assert((await client.callTool({ name: 'draft_push', arguments: args })).isError, JSON.stringify(args));
  }
  for (const args of [
    { profile: '' },
    { profile: null },
    { profile: 'missing' },
    { count: 0 },
    { offset: -1 },
  ]) {
    assert((await client.callTool({ name: 'draft_list', arguments: args })).isError);
  }
  assert.equal(paths.length, 0);
  if (process.env.GZH_COMPARE_GO) {
    const go = join(cwd, 'v1');
    await run('go', ['build', '-o', go, './cmd/gzh']);
    const legacy = new Client({ name: 'compat', version: '1' });
    try {
      await legacy.connect(new StdioClientTransport({ command: go, args: ['mcp'], env, cwd }));
      assert.deepEqual((await legacy.listTools()).tools, actual);
    } finally {
      await legacy.close();
    }
    await run(go, ['--profile', 'fixture', 'draft', 'push', '--dir', dir], { env, cwd });
    console.log('Compared live v1 & v2 tool definitions; created v1 mock draft binding');
  }
  const created = await invoke('draft_push', { dir });
  assert.equal(created.id, 'draft1');
  await invoke('draft_push', { dir });
  assert.equal(paths.filter((p) => p.endsWith('/draft/add')).length, 1);
  assert(!paths.includes('/cgi-bin/draft/update'));
  writePost('改版');
  assert.equal((await invoke('draft_push', { dir })).id, 'draft1');
  assert.equal(paths.filter((p) => p.endsWith('/draft/update')).length, 1);
  assert.equal((await invoke('draft_get', { id: 'draft1' })).title, '改版');
  assert.equal((await invoke('draft_list', { query: '改' })).items.length, 1);
  await invoke('draft_pull', { dir: join(cwd, 'export'), id: 'draft1' });
  assert.equal((await invoke('account_doctor')).tokenOk, true);
  await invoke('account_quota', { path: '/cgi-bin/draft/add' });
  assert.equal((await invoke('material_count')).imageCount, 7);
  await invoke('material_list');
  await invoke('material_upload', { file: image });
  await invoke('material_delete', { id: 'image1' });
  await invoke('stats_query', { metric: 'user-summary', begin: '2026-01-01', end: '2026-01-01' });
  await invoke('comment_list', { msgId: 1 });
  await invoke('comment_manage', { action: 'reply', msgId: 1, commentId: 1, content: 'hello' });
  await invoke('publish_list');
  await invoke('publish_get', { id: 'article1' });
  await invoke('publish_submit', { id: 'draft1' });
  await invoke('publish_status', { id: 'publish1' });
  await invoke('publish_delete', { id: 'article1', index: 0 });
  await invoke('draft_delete', { id: 'draft1', title: '改版' });
  const beforePictures = paths.length;
  const saved = await invoke('draft_push', picPush);
  assert.equal(saved.status, 'synced');
  assert.equal(article.article_type, 'newspic');
  assert.deepEqual(article.image_info.image_list, [
    { image_media_id: 'image1' },
    { image_media_id: 'existing' },
  ]);
  assert.deepEqual(await invoke('draft_push', picPush), saved);
  assert.deepEqual(
    paths.slice(beforePictures).filter((path) => path !== '/cgi-bin/stable_token'),
    ['/cgi-bin/material/add_material', '/cgi-bin/draft/add', '/cgi-bin/draft/get', '/cgi-bin/draft/get'],
  );
  assert.deepEqual(called, new Set(tools.map((t) => t.name)));
  const explicit = new Client({ name: 'explicit', version: '1' });
  try {
    await explicit.connect(
      new StdioClientTransport({ command: bin, args: ['mcp', '--profile', 'fixture'], cwd, env }),
    );
    assert.equal((await explicit.listTools()).tools.length, 21);
  } finally {
    await explicit.close();
  }
  console.log(
    `PASS ${process.version}: offline install, npm exec, CLI themes, default & explicit stdio, ${called.size} tools against local fixtures`,
  );
} finally {
  await client.close();
  mock.close();
  if (cwd.startsWith(join(tmpdir(), 'gzh-install-'))) rmSync(cwd, { recursive: true, force: true });
}
