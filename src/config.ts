import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import type { Credentials } from './types.js';

const options = ['apiBase', 'tokenUrl', 'proxyToken', 'httpProxy'] as const;
type Store = { default: string; profiles: Map<string, Credentials> };

function configPath(): string {
  const path = process.env.GZH_CONFIG?.trim();
  if (path === '') throw new Error('GZH_CONFIG 需要指定配置文件路径');
  return path ?? join(homedir(), '.config', 'gzh', 'profiles.json');
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function credentials(fields: Record<string, unknown>): Credentials {
  function field(key: string): string {
    const value = fields[key] ?? '';
    if (typeof value !== 'string') throw new Error(`账号配置 ${key} 必须为字符串`);
    return value.trim();
  }
  const result: Credentials = { appId: field('appId'), appSecret: field('appSecret') };
  for (const key of options) {
    const value = field(key);
    if (value) result[key] = value;
  }
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loadStore(path: string): Store {
  const text = readOptional(path);
  const store: Store = { default: '', profiles: new Map() };
  if (text === undefined) return store;
  try {
    const data: unknown = JSON.parse(text);
    if (!isObject(data)) throw new Error();
    const profiles = data.profiles ?? {};
    if (!isObject(profiles)) throw new Error();
    if (data.default != null) {
      if (typeof data.default !== 'string') throw new Error();
      store.default = data.default;
    }
    for (const [name, value] of Object.entries(profiles)) {
      if (!isObject(value)) throw new Error();
      store.profiles.set(name, credentials(value));
    }
    return store;
  } catch {
    // JSON.parse diagnostics can echo a fragment of the account secret.
    throw new Error(`解析配置文件 ${path} 失败，请检查 JSON 格式与账号字段`);
  }
}

function saveStore(path: string, store: Store): void {
  const data = { default: store.default || undefined, profiles: Object.fromEntries(store.profiles) };
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function updateStore(path: string, update: (store: Store) => unknown): unknown {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Interoperate with the Go CLI: lock the whole read-modify-write and never steal a lock.
  const lock = `${path}.lock`;
  const deadline = performance.now() + 2000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (performance.now() >= deadline) throw new Error(`账号配置被锁定：${lock}`);
      Atomics.wait(delay, 0, 0, 10);
    }
  }
  try {
    const store = loadStore(path);
    const result = update(store);
    saveStore(path, store);
    return result;
  } finally {
    rmdirSync(lock);
  }
}

function publicProfiles(store: Store) {
  return [...store.profiles.keys()].sort().map((name) => {
    const p = store.profiles.get(name)!;
    return {
      name,
      appId: p.appId,
      default: name === store.default,
      hasSecret: Boolean(p.appSecret),
      ...(p.apiBase && { hasApiBase: true }),
      ...(p.tokenUrl && { hasTokenUrl: true }),
      ...(p.proxyToken && { hasProxyToken: true }),
      ...(p.httpProxy && { hasHttpProxy: true }),
    };
  });
}

export function listProfiles() {
  return publicProfiles(loadStore(configPath()));
}

function dotenv(path: string): NodeJS.ProcessEnv {
  const values: NodeJS.ProcessEnv = Object.create(null);
  const text = readOptional(path);
  if (text !== undefined) {
    // Go's line-oriented loader keeps the first declaration of each key.
    for (const line of text.split(/\r?\n/)) {
      for (const [key, value] of Object.entries(parseEnv(line))) values[key] ??= value;
    }
  }
  return values;
}

function singleAccount(env: NodeJS.ProcessEnv): Credentials | undefined {
  if (env.WECHAT_APP_ID === undefined && env.WECHAT_APP_SECRET === undefined) return undefined;
  const account = credentials({
    appId: env.WECHAT_APP_ID,
    appSecret: env.WECHAT_APP_SECRET,
    apiBase: env.WECHAT_API_BASE,
    tokenUrl: env.WECHAT_TOKEN_URL,
    proxyToken: env.WECHAT_PROXY_TOKEN,
    httpProxy: env.WECHAT_HTTP_PROXY,
  });
  if (!account.appId || !account.appSecret) {
    throw new Error(
      '单账号凭据不完整，请在同一来源配置 WECHAT_APP_ID 和 WECHAT_APP_SECRET；未回退到默认账号',
    );
  }
  return account;
}

export function resolveCredentials(profile = process.env.GZH_PROFILE): Credentials {
  if (profile !== undefined && (typeof profile !== 'string' || !profile.trim())) {
    throw new Error('--profile 需要指定账号名称');
  }
  const selected = profile?.trim();
  // Unlike v1, no source inherits even process relay/proxy settings from another source.
  if (!selected) {
    const account =
      singleAccount(process.env) ??
      singleAccount(dotenv(join(process.cwd(), '.env'))) ??
      singleAccount(dotenv(join(import.meta.dirname, '.env')));
    if (account) return account;
  }
  const store = loadStore(configPath());
  const name = selected || store.default;
  if (!name)
    throw new Error('请配置 WECHAT_APP_ID 和 WECHAT_APP_SECRET，或使用 gzh profile set 添加公众号配置');
  const account = store.profiles.get(name);
  if (!account)
    throw new Error(`未找到账号配置 profile ${JSON.stringify(name)}（可用 gzh profile list 查看）`);
  if (!account.appId || !account.appSecret)
    throw new Error(`账号配置 profile ${JSON.stringify(name)} 凭据不完整`);
  return account;
}

export function profileCommand(action: string, args: Record<string, string | boolean>): unknown {
  const path = configPath();
  if (action === 'list') {
    const store = loadStore(path);
    return { configPath: path, default: store.default, profiles: publicProfiles(store) };
  }
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (action === 'set') {
    const account = credentials(args);
    if (!name || !account.appId || !account.appSecret)
      throw new Error('需要 --name、--app-id 和 --app-secret');
    return updateStore(path, (store) => {
      store.profiles.set(name, account);
      if (args.default === true || !store.default) store.default = name;
      return { saved: name, appId: account.appId, default: store.default === name, configPath: path };
    });
  }
  if (action !== 'use' && action !== 'delete') throw new Error(`未知 profile 子命令：${action}`);
  if (!name) throw new Error('需要 --name');
  return updateStore(path, (store) => {
    if (!store.profiles.has(name)) throw new Error(`未找到账号配置 profile ${JSON.stringify(name)}`);
    if (action === 'use') {
      store.default = name;
      return { default: name };
    }
    store.profiles.delete(name);
    if (store.default === name) store.default = '';
    return { deleted: name, default: store.default };
  });
}
