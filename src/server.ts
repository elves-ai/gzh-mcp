import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callTool, tools } from './tools.js';

// DSH fills unused MCP fields. Never drop a selector on a single-file write:
// losing an update target there would silently turn the operation into a create.
export function mcpInput(name: string, input: Record<string, unknown> = {}) {
  const args = { ...input };
  const preview = name === 'draft_preview';
  const directory = name === 'draft_push' && typeof args.dir === 'string' && args.dir.trim() !== '';
  let requiredType: 'newspic' | undefined;
  if (preview || directory) {
    for (const key of ['dir', 'md', 'html', 'cover', 'css', 'title', 'theme']) {
      if (args[key] !== '') continue;
      delete args[key];
      if (directory) requiredType = 'newspic';
    }
    // Empty author and digest are already valid on ordinary writes.
    if (preview) {
      if (args.author === '') delete args.author;
      if (args.digest === '') delete args.digest;
    }
    if (directory && args.id === '' && args.index === 0) {
      delete args.id;
      delete args.index;
      requiredType = 'newspic';
    }
  }
  return { args, requiredType };
}

export async function serve(version: string, profile?: string) {
  const server = new Server({ name: 'gzh', version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const { args, requiredType } = mcpInput(params.name, params.arguments);
      const result = await callTool(params.name, args, profile, requiredType);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : '工具执行失败' }],
      };
    }
  });
  await server.connect(new StdioServerTransport());
}
