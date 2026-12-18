#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const version: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const usage = `gzh ${version} — 微信公众号 MCP 与 CLI
用法: gzh [--profile NAME] [命令] [选项]
  无命令或 mcp          启动 MCP stdio 服务
  version | doctor | quota [--path /cgi-bin/draft/add]
  profile list|set|use|delete
  draft preview|render|list|get|pull|push|delete
  material count|list|upload|upload-img|delete
  publish list|get|submit|status|delete
  stats user-summary|user-cumulate|article-summary|article-total|user-read|user-share
  comment list|reply|markelect|unmarkelect|delete|delete-reply
示例: gzh draft preview --dir ./post
      gzh draft render --md post.md --theme clean --out preview.html
      gzh --profile main draft list --count 5`;

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const flagName = (key: string) => key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const camel = (key: string) => key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const booleanFlags = new Set(['all', 'default', 'no-content', 'body-image']);

async function main(raw: string[]) {
  if (raw.includes('--help') || raw.includes('-h') || raw[0] === 'help') return console.log(usage);
  if (raw.length === 1 && ['version', '-v', '--version'].includes(raw[0]))
    return console.log(`gzh ${version}`);
  if (!raw.length || (raw.length === 1 && raw[0] === 'mcp'))
    return (await import('./server.js')).serve(version);
  const { tools, callTool } = await import('./tools.js');
  const profileFields = [
    'name',
    'appId',
    'appSecret',
    'apiBase',
    'tokenUrl',
    'httpProxy',
    'proxyToken',
    'default',
  ];
  const keys = new Set([
    ...tools.flatMap((t) => Object.keys(t.inputSchema.properties ?? {})),
    ...profileFields,
    'out',
  ]);
  // Parse booleans as explicit strings internally to retain --no-content=false
  // and distinguish absent flags from false in destructive operations.
  const args = raw.map((token) =>
    booleanFlags.has(token.slice(2)) && token.startsWith('--') ? token + '=true' : token,
  );
  const { positionals, values, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: Object.fromEntries([...keys].map((key) => [flagName(key), { type: 'string' as const }])),
  });
  const opts: Record<string, string | boolean> = Object.create(null);
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const key = camel(token.name);
    if (Object.hasOwn(opts, key)) throw Error(`不能重复指定 --${token.name}`);
    const value = values[token.name] as string;
    if (booleanFlags.has(token.name)) {
      if (!['true', 'false'].includes(value)) throw Error(`--${token.name} 必须为 true 或 false`);
      opts[key] = value === 'true';
    } else opts[key] = value;
  }
  const profile = (opts.profile as string | undefined)?.trim();
  if (profile === '') throw Error('--profile 需要指定账号名称');
  delete opts.profile;
  const [group, sub] = positionals;
  const allow = (fields: string[]) => {
    if (Object.keys(opts).some((k) => !fields.includes(k))) throw Error('该命令不支持所给参数');
  };
  if (positionals.length > 2) throw Error('命令参数过多');
  if (!group || group === 'mcp') {
    allow([]);
    if (sub !== undefined) throw Error('mcp 不接受子命令');
    return (await import('./server.js')).serve(version, profile);
  }
  if (group === 'profile') {
    allow(sub === 'set' ? profileFields : sub === 'list' ? [] : ['name']);
    return print((await import('./config.js')).profileCommand(sub, opts));
  }
  if (group === 'draft' && sub === 'render') {
    allow(['md', 'css', 'theme', 'title', 'out']);
    if (!opts.md) throw Error('需要 --md');
    const { renderMarkdown } = await import('./article/index.js');
    const html = renderMarkdown(opts);
    if (!opts.out) return process.stdout.write(html);
    const { load } = await import('cheerio');
    writeFileSync(String(opts.out), html);
    return print({ out: opts.out, title: load(html)('title').text(), theme: opts.theme ?? 'clean' });
  }
  let name = `${group}_${sub}`;
  if (group === 'doctor' || group === 'quota') {
    if (sub !== undefined) throw Error('不接受子命令');
    name = `account_${group}`;
    if (group === 'quota') opts.path ??= '/cgi-bin/draft/add';
  } else if (group === 'stats' || (group === 'comment' && sub !== 'list')) {
    const key = group === 'stats' ? 'metric' : 'action';
    if (!sub || key in opts) throw Error('请用子命令指定操作');
    opts[key] = sub;
    name = group === 'stats' ? 'stats_query' : 'comment_manage';
  } else if (group === 'material' && sub === 'upload-img') {
    allow(['file']);
    name = 'material_upload';
    opts.bodyImage = true;
  }
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw Error('未知命令，请使用 gzh --help');
  const fields = tool.inputSchema.properties as Record<string, { type: string }>;
  const input: Record<string, unknown> = { ...opts };
  for (const [key, value] of Object.entries(opts)) {
    if (fields[key]?.type !== 'integer') continue;
    if (!/^-?\d+$/.test(String(value))) throw Error(`--${flagName(key)} 须为整数`);
    input[key] = Number(value);
  }
  print(await callTool(name, input, profile));
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : '执行失败');
  process.exitCode = 1;
});
