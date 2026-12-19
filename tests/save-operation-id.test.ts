import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/brain/client.js', () => ({
  getBrainClient: vi.fn(),
}));

import { getBrainClient } from '../src/brain/client.js';
import { brainSave, saveSchema, saveToolDefinition } from '../src/tools/save.js';

describe('brain_save operation-scoped idempotency', () => {
  it('publishes an optional operationId and forwards it unchanged to BrainClient.save', async () => {
    const operationId = 'logical-operation-123';
    const entry = {
      id: 'entry-123',
      type: 'decision' as const,
      content: 'A durable decision',
      tags: ['decision'],
      source: { tool: 'claude-code' as const },
      timestamp: '2026-12-19T00:00:00.000Z',
    };
    const save = vi.fn().mockResolvedValue(entry);
    vi.mocked(getBrainClient).mockReturnValue({
      save,
    } as unknown as ReturnType<typeof getBrainClient>);

    const parsed = saveSchema.parse({
      content: 'A durable decision',
      type: 'decision',
      tags: [' Decision '],
      operationId,
    });

    expect(saveToolDefinition.inputSchema.properties.operationId).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 128,
    });
    expect(saveToolDefinition.inputSchema.required).not.toContain('operationId');

    const result = await brainSave(parsed);

    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      {
        type: 'decision',
        content: 'A durable decision',
        summary: undefined,
        tags: ['decision'],
        source: {
          tool: 'claude-code',
          project: undefined,
        },
      },
      operationId,
    );
    expect(result).toMatchObject({
      success: true,
      data: { id: 'entry-123', type: 'decision' },
    });
  });

  it('rejects invalid operation IDs at the MCP tool boundary', () => {
    expect(saveSchema.safeParse({
      content: 'A durable decision',
      type: 'decision',
      tags: ['decision'],
      operationId: 'contains spaces',
    }).success).toBe(false);
  });
});
