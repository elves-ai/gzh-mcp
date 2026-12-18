import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { text } from 'node:stream/consumers';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { APIError, type Credentials } from './types.js';

const tokenPath = '/cgi-bin/stable_token';
const tokenErrors = new Set(['40001', '40014', '42001']);
const ambiguousWrites = new Set([
  '/cgi-bin/draft/add',
  '/cgi-bin/draft/update',
  '/cgi-bin/draft/delete',
  '/cgi-bin/material/del_material',
  '/cgi-bin/freepublish/delete',
]);
const hints: Record<string, string> = {
  '40007': '确认草稿或封面素材属于当前公众号。',
  '40125': '检查公众号 AppSecret。',
  '40164':
    '将调用机器的公网出口 IP 加入公众号 API 白名单，或配置 WECHAT_TOKEN_URL / WECHAT_HTTP_PROXY 走固定出口。',
  '48001': '当前公众号未获此接口授权，请核对公众号接口权限。',
};

type Result = Record<string, any>;
type Payload = { data: Buffer; contentType: string };

// URL normalizes IPv4 and compresses IPv6, including IPv4-mapped addresses.
function loopback(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '[::1]' ||
    (isIPv4(host) && host.startsWith('127.')) ||
    /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host)
  );
}

function endpoint(raw: string, key: string): URL {
  const url = URL.parse(raw);
  if (url && /^https?:\/\/[^/\\\s]/i.test(raw) && (url.protocol === 'https:' || loopback(url.hostname)))
    return url;
  throw new APIError('INVALID_CONFIG', `${key} 需要 HTTPS 地址或本机回环 HTTP 地址。`, true);
}

function parseProxy(raw: string): URL {
  const url = URL.parse(raw);
  if (url?.hostname && /^(https?|socks|socks4a?|socks5h?):$/.test(url.protocol)) return url;
  throw new APIError('INVALID_CONFIG', 'WECHAT_HTTP_PROXY 不是有效的代理地址。', true);
}

function proxyAgent(url: URL, explicit?: URL) {
  // An explicit forward proxy takes precedence, even for NO_PROXY hosts. Like Go,
  // never send loopback traffic to a proxy inherited from the environment.
  const inherited = !explicit && !loopback(url.hostname) && getProxyForUrl(url.origin);
  const proxy = explicit ?? (inherited ? parseProxy(inherited) : undefined);
  if (!proxy) return false;
  if (proxy.protocol.startsWith('socks')) return new SocksProxyAgent(proxy);
  return url.protocol === 'https:' ? new HttpsProxyAgent(proxy) : new HttpProxyAgent(proxy);
}

function responseJSON(raw: string, path: string, unchanged?: boolean): Result {
  // JSON.parse rounds 1e-9999 to zero. Check the original numeric lexeme on
  // the root object only; a nested errcode must not validate a delete receipt.
  const sources = new WeakMap<object, string>();
  let result: Result;
  try {
    result = JSON.parse(
      raw,
      function (this: object, key: string, value: unknown, context?: { source?: string }) {
        if (typeof value === 'number') {
          if (!Number.isFinite(value)) throw new Error();
          if (key === 'errcode' && context?.source) sources.set(this, context.source);
        }
        return value;
      },
    );
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
  } catch {
    throw new APIError('WECHAT_RESPONSE', `微信接口 ${path} 未返回有效 JSON。`, unchanged);
  }
  if (!Object.hasOwn(result, 'errcode')) return result;
  const value = typeof result.errcode === 'string' ? result.errcode : sources.get(result);
  const code = value && /^-?(0|[1-9]\d{0,18})$/.test(value) ? BigInt(value) : undefined;
  if (code === undefined || BigInt.asIntN(64, code) !== code) {
    throw new APIError('WECHAT_RESPONSE', `微信接口 ${path} 返回无效的 errcode。`, unchanged);
  }
  if (code !== 0n) {
    const id = String(code);
    // Provider errmsg, network errors and URLs may contain arbitrary secrets.
    throw new APIError(id, `微信接口 ${path} 返回错误码 ${id}。${hints[id] ?? ''}`, true);
  }
  return result;
}

export class Transport {
  readonly appId: string;
  readonly apiBase: string; // origin only, safe for doctor reports
  readonly tokenRelay: boolean;
  readonly #appSecret: string;
  readonly #base: URL;
  readonly #tokenUrl: URL;
  readonly #proxyToken: string;
  readonly #proxy: URL | undefined;
  #accessToken = '';
  #expiresAt = 0;
  #pending: Promise<string> | undefined;

  constructor(cfg: Credentials) {
    this.appId = cfg.appId.trim();
    this.#appSecret = cfg.appSecret.trim();
    this.#base = endpoint(cfg.apiBase?.trim() || 'https://api.weixin.qq.com', 'WECHAT_API_BASE');
    this.apiBase = this.#base.origin;
    const relay = cfg.tokenUrl?.trim();
    this.tokenRelay = Boolean(relay);
    this.#tokenUrl = relay ? endpoint(relay, 'WECHAT_TOKEN_URL') : this.#apiUrl(tokenPath);
    this.#proxyToken = cfg.proxyToken?.trim() ?? '';
    const proxy = cfg.httpProxy?.trim();
    this.#proxy = proxy ? parseProxy(proxy) : undefined;
  }

  #apiUrl(path: string): URL {
    if (!/^\/[\w-]+(?:\/[\w-]+)*$/.test(path)) throw new APIError('INVALID_URL', '无效接口地址。', true);
    const url = new URL(this.#base);
    url.pathname = url.pathname.replace(/\/+$/, '') + path;
    return url;
  }

  async #request(url: URL, path: string, payload?: Payload): Promise<Result> {
    const unchanged = ambiguousWrites.has(path) ? false : undefined;
    const headers: http.OutgoingHttpHeaders = {};
    if (payload) {
      headers['Content-Type'] = payload.contentType;
      headers['Content-Length'] = payload.data.length;
    }
    if (this.#proxyToken && url.hostname.replace(/\.$/, '') !== 'api.weixin.qq.com') {
      headers['X-Proxy-Token'] = this.#proxyToken;
    }
    let response: http.IncomingMessage;
    try {
      // Core http(s) never follows redirects or replays a secret-bearing POST.
      const client = url.protocol === 'https:' ? https : http;
      response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = client.request(
          url,
          {
            method: 'POST',
            headers,
            agent: proxyAgent(url, this.#proxy),
            signal: AbortSignal.timeout(30_000),
          },
          resolve,
        );
        req.on('error', reject);
        req.end(payload?.data);
      });
    } catch (e) {
      if (e instanceof APIError) throw e;
      throw new APIError('WECHAT_NETWORK', `微信接口 ${path} 网络请求失败。`, unchanged);
    }
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new APIError('WECHAT_HTTP', `微信接口 ${path} 返回 HTTP ${status}。`, unchanged);
    }
    let raw: string;
    try {
      raw = await text(response);
    } catch {
      throw new APIError('WECHAT_NETWORK', `读取微信接口 ${path} 响应失败。`, unchanged);
    }
    return responseJSON(raw, path, unchanged);
  }

  async token(): Promise<string> {
    if (!this.appId || !this.#appSecret) {
      throw new APIError('WECHAT_CREDENTIALS', '请配置 WECHAT_APP_ID 和 WECHAT_APP_SECRET。', true);
    }
    if (this.#accessToken && Date.now() < this.#expiresAt) return this.#accessToken;
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  async #refresh(): Promise<string> {
    const data = Buffer.from(
      JSON.stringify({
        grant_type: 'client_credential',
        appid: this.appId,
        secret: this.#appSecret,
        force_refresh: false,
      }),
    );
    const res = await this.#request(this.#tokenUrl, tokenPath, { data, contentType: 'application/json' });
    if (typeof res.access_token !== 'string' || !res.access_token) {
      throw new APIError('WECHAT_RESPONSE', '微信未返回 access_token。', true);
    }
    const lifetime = typeof res.expires_in === 'number' && res.expires_in > 0 ? res.expires_in : 7200;
    this.#expiresAt = Date.now() + Math.max(0, Math.floor(lifetime) - 60) * 1000;
    this.#accessToken = res.access_token;
    return this.#accessToken;
  }

  async #send(path: string, payload?: Payload, query?: Record<string, string>): Promise<Result> {
    const url = this.#apiUrl(path);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const send = (token: string) => {
      url.searchParams.set('access_token', token);
      return this.#request(url, path, payload);
    };
    const token = await this.token();
    try {
      return await send(token);
    } catch (e) {
      if (!(e instanceof APIError) || !tokenErrors.has(e.code)) throw e;
      // A late failure must not invalidate another call's newly refreshed token.
      if (this.#accessToken === token) this.#expiresAt = 0;
      return send(await this.token());
    }
  }

  async json(path: string, body: unknown, query?: Record<string, string>): Promise<Result> {
    if (body == null) return this.#send(path, undefined, query);
    let data: Buffer;
    try {
      data = Buffer.from(JSON.stringify(body));
    } catch {
      throw new APIError('INVALID_PARAMS', '请求内容无法编码为 JSON。', true);
    }
    return this.#send(path, { data, contentType: 'application/json' }, query);
  }

  async upload(
    path: string,
    name: string,
    mime: string,
    data: Buffer,
    query?: Record<string, string>,
  ): Promise<Result> {
    if (/[\r\n]/.test(mime)) throw new APIError('INVALID_PARAMS', '无效的上传内容类型。', true);
    const boundary = randomBytes(24).toString('hex');
    const filename = name.replace(/["\\\r\n]/g, '');
    const start = `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`;
    return this.#send(
      path,
      {
        data: Buffer.concat([Buffer.from(start), data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
        contentType: `multipart/form-data; boundary=${boundary}`,
      },
      query,
    );
  }

  async deleteWithReceipt(path: string, target: string, body: unknown): Promise<void> {
    try {
      const res = await this.json(path, body);
      if (!Object.hasOwn(res, 'errcode'))
        throw new APIError('WECHAT_RESPONSE', '微信未返回删除回执。', false);
    } catch (e) {
      if (!(e instanceof APIError) || e.draftUnchanged !== false) throw e;
      throw new APIError(
        'DELETE_OUTCOME_UNKNOWN',
        `删除目标 ${JSON.stringify(target)} 的结果未知。${e.message} 请核实后再试。`,
        false,
      );
    }
  }
}
