// MCP Tool: brain_search
import { z } from 'zod';
import { getBrainClient } from '../brain/client.js';
import type { MCPToolResult } from '../types/index.js';
import { MEMORY_TYPES } from '../types/index.js';
import { toStructuredError } from '../lib/errors.js';

export const searchSchema = z.object({
  query: z.string().min(1).describe('Suchbegriff oder Frage'),
  mode: z
    .enum(['semantic', 'keyword', 'hybrid'])
    .optional()
    .default('hybrid')
    .describe(
      'Backend-enforced search mode; semantic may return an explicit unavailable error and never silently falls back'
    ),
  type: z.enum(MEMORY_TYPES).optional().describe('Filtern nach Typ'),
  tags: z.array(z.string()).optional().describe('Filtern nach Tags'),
  limit: z.number().min(1).max(50).optional().default(10).describe('Max. Ergebnisse'),
});

export type SearchInput = z.infer<typeof searchSchema>;

export async function brainSearch(input: SearchInput): Promise<MCPToolResult> {
  try {
    const brain = getBrainClient();
    const result = await brain.search(input.query, {
      mode: input.mode,
      type: input.type,
      tags: input.tags,
      limit: input.limit,
    });

    return {
      success: true,
      data: {
        query: result.query,
        mode: result.mode,
        total: result.total,
        entries: result.entries.map((e) => ({
          id: e.id,
          type: e.type,
          content: e.content,
          tags: e.tags,
          timestamp: e.timestamp,
          source: e.source,
        })),
      },
    };
  } catch (error) {
    return { success: false, error: toStructuredError(error) };
  }
}

export const searchToolDefinition = {
  name: 'brain_search',
  description:
    'Searches saved Brain knowledge using keyword, semantic, or hybrid mode. Semantic availability is enforced by the Backend; unavailable semantic search returns a structured error without fallback.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Suchbegriff oder Frage' },
      mode: {
        type: 'string',
        enum: ['semantic', 'keyword', 'hybrid'],
        default: 'hybrid',
        description:
          'Backend-enforced mode; semantic may be unavailable and never silently falls back',
      },
      type: {
        type: 'string',
        enum: [...MEMORY_TYPES],
        description: 'Filtern nach Typ (optional)',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Filtern nach Tags (optional)',
      },
      limit: {
        type: 'number',
        default: 10,
        description: 'Max. Ergebnisse (1-50)',
      },
    },
    required: ['query'],
  },
};
