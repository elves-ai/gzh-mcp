import { expect, test } from 'vitest';
import { tools, validate } from '../src/tools.js';

test('the discovery contract includes exactly 21 tools, with profile only on account-bound operations', () => {
  expect(new Set(tools.map((t) => t.name)).size).toBe(21);
  for (const t of tools) {
    expect(Object.hasOwn(t.inputSchema.properties!, 'profile')).toBe(
      !['profile_list', 'draft_preview'].includes(t.name),
    );
    expect(typeof t.annotations?.readOnlyHint).toBe('boolean');
  }
});

test.each<[string, unknown]>([
  ['not_a_tool', {}],
  ['draft_list', null],
  ['draft_list', { profile: ' ' }],
  ['draft_list', { profile: null }],
  ['draft_list', { count: 21 }],
  ['draft_list', { count: '5' }],
  ['draft_list', { profiel: 'test' }],
  ['draft_preview', { dir: 'a', html: 'a.html' }],
  ['draft_push', { dir: 'a', id: 'd' }],
  ['draft_push', { md: 'x', index: 0 }],
  ['draft_push', { md: 'x', id: '' }],
  ['draft_delete', { id: 'd', title: ' ' }],
  ['draft_delete', { id: 'd', title: 't', all: 'false' }],
  ['publish_delete', { id: 'a' }],
  ['publish_delete', { id: 'a', index: null }],
  ['publish_delete', { id: 'a', index: 0, all: false }],
  ['publish_delete', { id: 'a', all: false }],
  ['comment_manage', { action: 'reply', msgId: Number.MAX_SAFE_INTEGER + 1, commentId: 1 }],
])('rejects unsafe parameters before resolving any account: %s %j', (name, args) => {
  expect(() => validate(name, args)).toThrow();
});

test('MCP defaults never mutate incoming arguments or widen the scope of deletion', () => {
  validate('publish_delete', Object.freeze({ id: 'a', index: 0 }));
  validate('publish_delete', Object.freeze({ id: 'a', all: true }));
  const args = Object.freeze({ dir: 'fixture' });
  validate('draft_push', args);
  expect(args).not.toHaveProperty('index');
});
