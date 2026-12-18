import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { buffer } from 'node:stream/consumers';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { afterEach, expect, test, vi } from 'vitest';
import { Transport } from '../src/transport.js';
import { APIError } from '../src/types.js';

const credentials = { appId: 'wx-test', appSecret: 'fake-secret' };
const tokenPath = '/cgi-bin/stable_token';
const add = '/cgi-bin/draft/add';
const del = '/cgi-bin/material/del_material';
const tokenBody = '{"access_token":"fake-token"}';
const servers: http.Server[] = [];

interface Call {
  method?: string;
  url: URL;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function mock(reply: (call: Call, res: http.ServerResponse) => void) {
  const calls: Call[] = [];
  const server = http.createServer(async (req, res) => {
    const call = {
      url: new URL(req.url!, base),
      method: req.method,
      headers: req.headers,
      body: await buffer(req),
    };
    calls.push(call);
    reply(call, res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected loopback listener');
  const base = `http://127.0.0.1:${addr.port}`;
  return { base, calls, api: new Transport({ ...credentials, apiBase: base }) };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

test('only HTTPS or loopback HTTP can receive credentials; errors never contain the endpoint', () => {
  for (const url of [
    'http://relay.invalid/fake-path',
    'http://localhost@fake-host',
    '/fake-path',
    'ftp://localhost',
    'http://127.fake-site',
    'http://[::ffff:192.168.1.1]',
  ]) {
    for (const key of ['apiBase', 'tokenUrl']) {
      const create = () => new Transport({ ...credentials, [key]: url });
      expect(create).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', draftUnchanged: true }));
      expect(create).not.toThrow(/fake-/);
    }
  }
  for (const url of ['https://relay.invalid', 'http://localhost:8080', 'http://127.0.0.2', 'http://[::1]']) {
    expect(new Transport({ ...credentials, apiBase: url, tokenUrl: url }).apiBase).toBe(url);
  }
  expect(() => new Transport({ ...credentials, httpProxy: 'ftp://fake-proxy' })).toThrow(/WECHAT_HTTP_PROXY/);
});

test('preflight failures stop before token exchange', async () => {
  const { base, calls, api } = await mock((_, res) => res.end());
  const missing = new Transport({ ...credentials, apiBase: base, appSecret: ' ' });
  await expect(missing.token()).rejects.toMatchObject({ code: 'WECHAT_CREDENTIALS', draftUnchanged: true });
  await expect(api.json(add, 1n)).rejects.toMatchObject({ code: 'INVALID_PARAMS', draftUnchanged: true });
  await expect(api.json('//fake-host/', {})).rejects.toMatchObject({ code: 'INVALID_URL' });
  expect(calls).toHaveLength(0);
});

test('relay gets stable-token payload, query is merged, and concurrent callers share the cache', async () => {
  const relay = await mock((_, res) => res.end(tokenBody));
  const target = await mock((_, res) => res.end('{"ok":true}'));
  const api = new Transport({
    ...credentials,
    tokenUrl: `${relay.base}/fake-relay?key=fake-key`,
    apiBase: `${target.base}/v1///`,
    proxyToken: ' fake-proxy ',
  });
  await Promise.all([
    api.token(),
    api.token(),
    api.json('/list', { offset: 0 }, { type: 'a+b', access_token: 'wrong' }),
  ]);
  await api.json('/count', null);
  expect(relay.calls).toHaveLength(1);
  const token = relay.calls[0];
  expect(token.url.href).toBe(`${relay.base}/fake-relay?key=fake-key`);
  expect(token.headers['x-proxy-token']).toBe('fake-proxy');
  expect(JSON.parse(token.body.toString())).toEqual({
    grant_type: 'client_credential',
    appid: 'wx-test',
    secret: 'fake-secret',
    force_refresh: false,
  });
  const [list, count] = target.calls;
  expect(list.url.pathname).toBe('/v1/list');
  expect(Object.fromEntries(list.url.searchParams)).toEqual({ type: 'a+b', access_token: 'fake-token' });
  expect(list.headers['x-proxy-token']).toBe('fake-proxy');
  expect(list.headers['content-type']).toBe('application/json');
  expect(list.body.toString()).toBe('{"offset":0}');
  expect(count.method).toBe('POST');
  expect(count.headers['content-type']).toBeUndefined();
  expect(count.body.length).toBe(0);
  expect(JSON.stringify(api)).not.toContain('fake-');
});

test('X-Proxy-Token is absent on the official host, including case/port variants', async () => {
  const local = await mock(({ url }, res) => res.end(url.pathname === tokenPath ? tokenBody : '{}'));
  vi.stubEnv('npm_config_no_proxy', '*');
  // Intercept before DNS/TLS and forward only the request headers to loopback.
  vi.spyOn(https, 'request').mockImplementation((...args: unknown[]) => {
    const [url, options, cb] = args as [URL, http.RequestOptions, (res: http.IncomingMessage) => void];
    return http.request(local.base + url.pathname, { ...options, agent: false }, cb);
  });
  const api = new Transport({
    ...credentials,
    apiBase: 'https://API.WeiXin.qq.com:8443',
    proxyToken: 'fake-proxy',
  });
  await api.json('/list', {});
  expect(local.calls).toHaveLength(2);
  for (const call of local.calls) expect(call.headers['x-proxy-token']).toBeUndefined();
});

test('HTTPS honors environment proxy, NO_PROXY, then explicit SOCKS override without connecting externally', async () => {
  const local = await mock((_, res) => res.end(tokenBody));
  const agents: unknown[] = [];
  vi.spyOn(https, 'request').mockImplementation((...args: unknown[]) => {
    const [, options, cb] = args as [URL, http.RequestOptions, (res: http.IncomingMessage) => void];
    agents.push(options.agent);
    return http.request(local.base, { ...options, agent: false }, cb);
  });
  vi.stubEnv('npm_config_https_proxy', '');
  vi.stubEnv('NPM_CONFIG_HTTPS_PROXY', '');
  vi.stubEnv('https_proxy', local.base);
  vi.stubEnv('npm_config_no_proxy', 'other.invalid');
  await new Transport(credentials).token();
  vi.stubEnv('npm_config_no_proxy', 'api.weixin.qq.com');
  await new Transport(credentials).token();
  await new Transport({ ...credentials, httpProxy: 'socks5h://127.0.0.1:1080' }).token();
  expect(agents[0]).toBeInstanceOf(HttpsProxyAgent);
  expect(agents[1]).toBe(false);
  expect(agents[2]).toBeInstanceOf(SocksProxyAgent);
});

test('forward proxy is opt-in on loopback, and explicit settings override env/NO_PROXY', async () => {
  const proxy = await mock((_, res) => res.end(tokenBody));
  const direct = await mock((_, res) => res.end(tokenBody));
  vi.stubEnv('http_proxy', proxy.base);
  vi.stubEnv('no_proxy', '');
  await direct.api.token();
  expect(proxy.calls).toHaveLength(0);
  vi.stubEnv('no_proxy', '*');
  const api = new Transport({ ...credentials, apiBase: direct.base, httpProxy: proxy.base });
  await api.token();
  expect(direct.calls).toHaveLength(1);
  expect(proxy.calls[0].url.href).toBe(direct.base + tokenPath);
});

test.each([tokenPath, add])(
  'redirect on %s is not followed and does not expose credentials',
  async (path) => {
    const sink = await mock((_, res) => res.end());
    const { api } = await mock(({ url }, res) => {
      if (url.pathname !== path) return res.end(tokenBody);
      res.writeHead(307, { location: `${sink.base}/?access_token=fake-token` }).end('fake-body');
    });
    const error = await api.json(add, {}).catch((e) => e);
    expect(error).toMatchObject({ code: 'WECHAT_HTTP', message: expect.stringContaining('307') });
    expect(error.draftUnchanged).toBe(path === tokenPath ? undefined : false);
    expect(String(error)).not.toContain('fake-');
    expect(sink.calls).toHaveLength(0);
  },
);

test('failed refresh clears pending state; cached token expires a minute early', async () => {
  const replies = ['{}', '{"access_token":"one","expires_in":61}', '{"access_token":"two"}'];
  const { api, calls } = await mock((_, res) => res.end(replies.shift()));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  await expect(api.token()).rejects.toMatchObject({ code: 'WECHAT_RESPONSE', draftUnchanged: true });
  expect(await api.token()).toBe('one');
  clock.mockReturnValue(1999);
  expect(await api.token()).toBe('one');
  clock.mockReturnValue(2000);
  expect(await api.token()).toBe('two');
  expect(calls).toHaveLength(3);
});

test.each([40001, '40014', 42001])('refreshes and replays JSON just once for %s', async (errcode) => {
  let count = 0;
  const { api, calls } = await mock(({ url }, res) =>
    res.end(JSON.stringify(url.pathname === tokenPath ? { access_token: `t${++count}` } : { errcode })),
  );
  await expect(api.json(add, { text: '正文' })).rejects.toMatchObject({
    code: String(errcode),
    draftUnchanged: true,
  });
  expect(calls.map((c) => c.url.searchParams.get('access_token'))).toEqual([null, 't1', null, 't2']);
  expect(calls[1].body).toEqual(calls[3].body);
});

test('multipart upload retries with original bytes, safe filename and query', async () => {
  const replies = [tokenBody, '{"errcode":42001}', '{"access_token":"new"}', '{"media_id":"image"}'];
  const { api, calls } = await mock((_, res) => res.end(replies.shift()));
  const bytes = Buffer.from([0, 10, 255, 13, 20]);
  const result = await api.upload('/upload', 'co"v\r\ner.png', 'image/png', bytes, { type: 'image' });
  expect(result.media_id).toBe('image');
  expect(calls[3].url.searchParams.get('access_token')).toBe('new');
  for (const call of [calls[1], calls[3]]) {
    expect(call.url.searchParams.get('type')).toBe('image');
    const boundary = call.headers['content-type']!.split('boundary=')[1];
    expect(call.body).toEqual(
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    );
  }
});

test('provider refusal gets only local hints; transport failure is ambiguous and not retried', async () => {
  const { base, calls } = await mock(({ url }, res) => {
    if (url.pathname === tokenPath) return res.end(tokenBody);
    if (url.pathname === add) return res.socket!.destroy();
    res.end('{"errcode":"48001","errmsg":"fake-proxy-credential"}');
  });
  const api = new Transport({ ...credentials, apiBase: base.replace('://', '://fake-user:fake-pass@') });
  const provider = await api.json('/list', {}).catch((e) => e);
  expect(provider).toMatchObject({
    code: '48001',
    draftUnchanged: true,
    message: expect.stringContaining('未获此接口授权'),
  });
  const network = await api.json(add, {}).catch((e) => e);
  expect(network).toMatchObject({
    code: 'WECHAT_NETWORK',
    draftUnchanged: false,
    message: expect.stringContaining(add),
  });
  expect(`${provider} ${network} ${JSON.stringify(api)}`).not.toContain('fake-');
  expect(calls).toHaveLength(3);
});

test('truncated update response is ambiguous even when the received prefix is valid JSON', async () => {
  const { api, calls } = await mock(({ url }, res) => {
    if (url.pathname === tokenPath) return res.end(tokenBody);
    res.writeHead(200, { 'Content-Length': 100, Connection: 'close' }).end('{"errcode":0}');
  });
  await expect(api.json('/cgi-bin/draft/update', {})).rejects.toMatchObject({
    code: 'WECHAT_NETWORK',
    draftUnchanged: false,
  });
  expect(calls).toHaveLength(2);
});

test.each(['{"errcode":0}', '{"errcode":"0"}', '{"errcode":0,"nested":{"errcode":0.5}}'])(
  'delete accepts only explicit zero receipts: %s',
  async (receipt) => {
    const { api } = await mock(({ url }, res) => res.end(url.pathname === tokenPath ? tokenBody : receipt));
    await expect(api.deleteWithReceipt(del, 'target', {})).resolves.toBeUndefined();
  },
);

test.each([
  '{}',
  '[]',
  'null',
  'fake-malformed',
  '{"errcode":null}',
  '{"errcode":false}',
  '{"errcode":0.0}',
  '{"errcode":1e-9999,"nested":{"errcode":0}}',
  '{"errcode":"00"}',
  '{"errcode":9223372036854775808}',
  '{"errcode":"fake-credential"}',
])('ambiguous delete keeps target, not raw response: %s', async (receipt) => {
  const { api, calls } = await mock(({ url }, res) =>
    res.end(url.pathname === tokenPath ? tokenBody : receipt),
  );
  const error = await api.deleteWithReceipt(del, 'target', {}).catch((e) => e);
  expect(error).toBeInstanceOf(APIError);
  expect(error).toMatchObject({
    code: 'DELETE_OUTCOME_UNKNOWN',
    draftUnchanged: false,
    message: expect.stringContaining('target'),
  });
  expect(String(error)).not.toContain('fake-');
  expect(calls).toHaveLength(2);
});

test('explicit refusal is not an uncertain delete; an HTTP failure is', async () => {
  const { api } = await mock(({ url }, res) => {
    if (url.pathname === tokenPath) return res.end(tokenBody);
    if (url.pathname === del) return res.end('{"errcode":40007}');
    res.writeHead(502).end('fake-credential');
  });
  await expect(api.deleteWithReceipt(del, 'target', {})).rejects.toMatchObject({
    code: '40007',
    draftUnchanged: true,
  });
  for (const path of ['/cgi-bin/draft/delete', '/cgi-bin/freepublish/delete']) {
    await expect(api.deleteWithReceipt(path, 'target', {})).rejects.toMatchObject({
      code: 'DELETE_OUTCOME_UNKNOWN',
      draftUnchanged: false,
    });
  }
});
