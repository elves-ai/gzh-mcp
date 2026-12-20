import { Ajv } from 'ajv';
import definitions from './tools.json' with { type: 'json' };
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { listProfiles, resolveCredentials } from './config.js';
import { Transport } from './transport.js';
import { Drafts } from './drafts.js';
import { runModule } from './modules.js';
import { preview } from './article/index.js';
import { pull, push } from './sync.js';
import type { ArticleOptions } from './types.js';

// The v1 tools/list result is also the source of CLI option types. Never inject
// schema defaults: index: 0 and a missing index have different deletion scopes.
export const tools: Tool[] = definitions as Tool[];
const ajv = new Ajv({ ownProperties: true });
const validators = new Map(
  tools.map((t) => [t.name, ajv.compile({ ...t.inputSchema, additionalProperties: false })]),
);
interface Args extends ArticleOptions {
  profile?: string;
  count?: number;
  offset?: number;
  query?: string;
  all?: boolean;
}

export function validate(name: string, input: unknown): asserts input is Args {
  const validator = validators.get(name);
  if (!validator) throw Error('未知工具');
  if (!validator(input)) throw Error(`参数错误：${ajv.errorsText(validator.errors)}`);
  for (const [field, value] of Object.entries(input as Args)) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Error(`${field} 超出安全整数范围`);
    if (typeof value === 'string' && !value.trim() && !['author', 'digest', 'query'].includes(field))
      throw Error(`${field} 不能为空`);
  }
  const a = input as Args;
  if (name === 'draft_preview' || name === 'draft_push') {
    if ([a.dir, a.md, a.html].filter(Boolean).length !== 1) throw Error('dir、md、html 必须且只能提供一个');
    if (a.index !== undefined && !a.id) throw Error('单文件更新须同时指定 id');
    if (a.dir && a.id) throw Error('目录模式只使用同步绑定，不接受 id');
  }
  if (name === 'publish_delete' && (a.index === undefined ? a.all !== true : a.all !== undefined)) {
    throw Error('必须指定 index 或 all=true，且不能同时使用');
  }
}

export async function callTool(
  name: string,
  args: unknown,
  defaultProfile?: string,
  requiredType?: 'newspic',
): Promise<unknown> {
  validate(name, args);
  if (name === 'profile_list') return listProfiles();
  if (name === 'draft_preview') return preview(args);
  const credentials = resolveCredentials(args.profile ?? defaultProfile);
  const api = new Transport(credentials);
  if (!name.startsWith('draft_')) return runModule(api, name, args);
  const drafts = new Drafts(api);
  const index = args.index ?? 0;
  switch (name) {
    case 'draft_list': {
      const page = await drafts.list(args.offset ?? 0, args.count ?? 20);
      const query = args.query;
      return query ? { ...page, items: page.items.filter((item) => item.title.includes(query)) } : page;
    }
    case 'draft_get':
      return drafts.get(args.id!, index);
    case 'draft_delete':
      return drafts.delete(args.id!, args.title!, args.all ?? false);
    case 'draft_pull':
      return pull(drafts, credentials.appId, { id: args.id!, index }, args.dir!);
    case 'draft_push':
      return push(drafts, credentials.appId, args, requiredType);
    default:
      throw Error('未知草稿操作');
  }
}
