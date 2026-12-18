// MCP Tool: brain_save
import { z } from 'zod';
import { getBrainClient } from '../brain/client.js';
import type { MCPToolResult, MemoryType } from '../types/index.js';
import { MEMORY_TYPES } from '../types/index.js';
import { toStructuredError } from '../lib/errors.js';

export const saveSchema = z.object({
  content: z.string().min(1).max(10_000).describe('Der zu speichernde Inhalt'),
  type: z.enum(MEMORY_TYPES).describe('Art des Eintrags'),
  tags: z.array(z.string().trim().min(1)).min(1).max(10).describe('Tags für die Suche (1-10 non-blank)'),
  summary: z.string().max(200).optional().describe('Kurze Zusammenfassung'),
  project: z.string().optional().describe('Projekt-Name'),
  operationId: z.string().min(1).max(255).regex(/^[\x20-\x7E]+$/).refine((value) => value.trim().length > 0, 'operationId cannot be blank').optional().describe('Stable caller-generated ID reused for retries of the same logical save'),
});

export type SaveInput = z.infer<typeof saveSchema>;

export async function brainSave(input: SaveInput): Promise<MCPToolResult> {
  try {
    const brain = getBrainClient();

    const entry = await brain.save({
      type: input.type as MemoryType,
      content: input.content,
      summary: input.summary,
      tags: input.tags.map((t) => t.toLowerCase().trim()),
      source: {
        tool: 'claude-code',
        project: input.project,
      },
    }, input.operationId);

    return {
      success: true,
      data: {
        id: entry.id,
        type: entry.type,
        tags: entry.tags,
        message: `Erfolgreich gespeichert: ${input.type}`,
      },
    };
  } catch (error) {
    return { success: false, error: toStructuredError(error) };
  }
}

export const saveToolDefinition = {
  name: 'brain_save',
  description:
    'Speichert Wissen im Master Brain (Entscheidungen, Fixes, Learnings, Patterns, Prefs, Configs).',
  inputSchema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        minLength: 1,
        maxLength: 10_000,
        description: 'Der zu speichernde Inhalt (1-10000 Zeichen)',
      },
      type: {
        type: 'string',
        enum: [...MEMORY_TYPES],
        description: 'Art des Eintrags',
      },
      tags: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: { type: 'string', minLength: 1, pattern: '\\S' },
        description: 'Tags für spätere Suche (1-10 non-blank tags)',
      },
      summary: {
        type: 'string',
        maxLength: 200,
        description: 'Optionale Kurzzusammenfassung (max 200 Zeichen)',
      },
      project: {
        type: 'string',
        description: 'Optionaler Projekt-Name',
      },
      operationId: {
        type: 'string',
        minLength: 1,
        maxLength: 255,
        pattern: '^(?=.*\\S)[\\x20-\\x7E]{1,255}
        description: 'Stable caller-generated ID reused for retries of the same logical save',
      },
    },
    required: ['content', 'type', 'tags'],
  },
};
,
        description: 'Stable caller-generated ID reused for retries of the same logical save',
      },
    },
    required: ['content', 'type', 'tags'],
  },
};
