import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callTool, tools } from './tools.js';

export async function serve(version: string, profile?: string) {
  const server = new Server({ name: 'gzh', version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const args = { ...params.arguments };
      // DSH can fill unused preview fields with "". Only omit known placeholders:
      // never discard unknown keys, account selectors or arguments to write tools.
      if (params.name === 'draft_preview') {
        for (const key of ['dir', 'md', 'html', 'cover', 'css', 'title', 'author', 'digest', 'theme']) {
          if (args[key] === '') delete args[key];
        }
      }
      const result = await callTool(params.name, args, profile);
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
