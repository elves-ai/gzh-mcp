import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listProfiles, profileCommand, resolveCredentials } from '../src/config.js';

let root: string;
let path: string;
const main = { appId: 'wx-main', appSecret: 'fake-secret' };
const local = 'WECHAT_APP_ID=wx-local\nWECHAT_APP_SECRET=local-secret\n';

// Never consult the developer's project or installation for credentials.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync(file: string, encoding: 'utf8') {
      if (file === join(process.cwd(), '.env')) file = join(root, 'project.env');
      if (file === join(import.meta.dirname, '../src/.env')) file = join(root, 'program.env');
      return fs.readFileSync(file, encoding);
    },
  };
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gzh-config-'));
  path = join(root, 'private', 'profiles.json');
  vi.stubEnv('GZH_CONFIG', path);
  for (const key of [
    'GZH_PROFILE',
    'WECHAT_APP_ID',
    'WECHAT_APP_SECRET',
    'WECHAT_API_BASE',
    'WECHAT_TOKEN_URL',
    'WECHAT_PROXY_TOKEN',
    'WECHAT_HTTP_PROXY',
  ])
    vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('keeps profiles atomic, private and sorted; redacts all secrets and endpoints', () => {
  expect(profileCommand('list', {})).toEqual({ default: '', configPath: path, profiles: [] });
  expect(existsSync(path)).toBe(false);
  expect(profileCommand('set', { name: ' main ', ...main })).toEqual({
    saved: 'main',
    default: true,
    configPath: path,
    appId: main.appId,
  });
  const old = statSync(path);
  const account = {
    appId: 'wx-alt',
    appSecret: 'alt-secret',
    apiBase: 'https://login:password@proxy.invalid',
    proxyToken: 'fake-token',
    tokenUrl: 'https://relay.invalid?k=secret',
    httpProxy: 'http://user:pass@proxy.invalid',
  };
  profileCommand('set', { name: 'alt', ...account });
  if (process.platform !== 'win32') {
    expect(old.ino).not.toBe(statSync(path).ino);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  }
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    default: 'main',
    profiles: { main, alt: account },
  });
  const profiles = [
    {
      name: 'alt',
      appId: 'wx-alt',
      default: false,
      hasSecret: true,
      hasApiBase: true,
      hasTokenUrl: true,
      hasHttpProxy: true,
      hasProxyToken: true,
    },
    { name: 'main', appId: 'wx-main', default: true, hasSecret: true },
  ];
  expect(listProfiles()).toEqual(profiles);
  expect(profileCommand('list', {})).toEqual({ configPath: path, default: 'main', profiles });
  expect(profileCommand('use', { name: 'alt' })).toEqual({ default: 'alt' });
  expect(resolveCredentials()).toEqual(account);
  expect(profileCommand('delete', { name: 'alt' })).toEqual({ deleted: 'alt', default: '' });
  expect(() => resolveCredentials()).toThrow('请配置');
  expect(resolveCredentials('main')).toEqual(main);
});

it('selects explicit > process profile > process pair > project > program > default with no merged relays', () => {
  profileCommand('set', { name: 'other', appId: 'wx-other', appSecret: 'other' });
  profileCommand('set', { name: 'main', ...main, default: true });
  vi.stubEnv('WECHAT_API_BASE', 'https://process.invalid');
  vi.stubEnv('WECHAT_PROXY_TOKEN', 'process-key');
  writeFileSync(
    join(root, 'project.env'),
    'GZH_PROFILE=other\nGZH_CONFIG=untrusted\nWECHAT_TOKEN_URL=https://bad.invalid',
  );
  expect(resolveCredentials()).toEqual(main);
  writeFileSync(join(root, 'program.env'), 'WECHAT_APP_ID=wx-bin\nWECHAT_APP_SECRET=bin-secret');
  expect(resolveCredentials()).toEqual({ appId: 'wx-bin', appSecret: 'bin-secret' });
  writeFileSync(
    join(root, 'project.env'),
    '# test\nexport WECHAT_APP_ID = "wx-first"\n' + local + "WECHAT_HTTP_PROXY='http://localhost:1234'",
  );
  expect(resolveCredentials()).toEqual({
    appId: 'wx-first',
    appSecret: 'local-secret',
    httpProxy: 'http://localhost:1234',
  });
  expect(process.env.WECHAT_APP_ID).toBeUndefined();
  vi.stubEnv('WECHAT_APP_ID', ' wx-process ');
  vi.stubEnv('WECHAT_APP_SECRET', 'process');
  expect(resolveCredentials()).toEqual({
    appId: 'wx-process',
    appSecret: 'process',
    apiBase: 'https://process.invalid',
    proxyToken: 'process-key',
  });
  vi.stubEnv('GZH_PROFILE', 'other');
  expect(resolveCredentials().appId).toBe('wx-other');
  expect(resolveCredentials(' main ')).toEqual(main);
  expect(() => resolveCredentials('missing')).toThrow('未找到账号配置');
  expect(() => resolveCredentials(' ')).toThrow('--profile');
  vi.stubEnv('GZH_PROFILE', '');
  expect(() => resolveCredentials()).toThrow('--profile');
});

it('stops on partial or blank credentials instead of trying another source', () => {
  profileCommand('set', { name: 'main', ...main });
  writeFileSync(join(root, 'program.env'), local);
  writeFileSync(join(root, 'project.env'), 'WECHAT_APP_SECRET=partial');
  expect(() => resolveCredentials()).toThrow('未回退');
  writeFileSync(join(root, 'project.env'), 'WECHAT_APP_ID=\nWECHAT_APP_SECRET=');
  expect(() => resolveCredentials()).toThrow('未回退');
  writeFileSync(join(root, 'project.env'), local);
  for (const value of ['wx-process', '', '  ']) {
    vi.stubEnv('WECHAT_APP_ID', value);
    expect(() => resolveCredentials()).toThrow('未回退');
  }
  expect(resolveCredentials('main')).toEqual(main);
  writeFileSync(path, JSON.stringify({ profiles: { broken: { appId: 'wx' } } }));
  expect(() => resolveCredentials('broken')).toThrow('凭据不完整');
  vi.stubEnv('GZH_CONFIG', '  ');
  expect(() => resolveCredentials('main')).toThrow('GZH_CONFIG');
});

it('rejects invalid updates, inherited names and malformed stores without rewriting or leaking data', () => {
  expect(() => profileCommand('set', { name: 'x', appId: 'wx' })).toThrow('--app-secret');
  expect(() => profileCommand('use', {})).toThrow('--name');
  expect(() => profileCommand('delete', { name: 'constructor' })).toThrow('未找到');
  profileCommand('set', { name: '__proto__', ...main });
  expect(resolveCredentials('__proto__')).toEqual(main);
  const original = statSync(path);
  expect(() => profileCommand('use', { name: 'missing' })).toThrow('未找到');
  expect(statSync(path).ino).toBe(original.ino);
  const invalid = '{"profiles":{ "bad": fake-secret } }';
  writeFileSync(path, invalid);
  expect(() => profileCommand('set', { name: 'main', ...main })).toThrow('解析配置文件');
  expect(() => listProfiles()).not.toThrow('fake-secret');
  expect(readFileSync(path, 'utf8')).toBe(invalid);
  expect(readdirSync(dirname(path))).toEqual(['profiles.json']);
});

it('does not steal an existing lock', () => {
  mkdirSync(`${path}.lock`, { recursive: true });
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(2100);
  try {
    expect(() => profileCommand('set', { name: 'main', ...main })).toThrow('被锁定');
  } finally {
    clock.mockRestore();
  }
  expect(readdirSync(dirname(path))).toEqual(['profiles.json.lock']);
});

it('serializes independent CLI processes without losing updates', async () => {
  const source = new URL('../src/config.ts', import.meta.url).href;
  const run = promisify(execFile);
  const names = Array.from({ length: 6 }, (_, i) => `account-${i}`);
  await Promise.all(
    names.map((name) =>
      run(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { profileCommand } from '${source}';
    profileCommand('set', { name: '${name}', appId: 'wx', appSecret: 'fake' });
  `,
        ],
        { cwd: root, env: { GZH_CONFIG: path } },
      ),
    ),
  );
  expect(listProfiles().map((p) => p.name)).toEqual(names);
  expect(readdirSync(dirname(path))).toEqual(['profiles.json']);
});
