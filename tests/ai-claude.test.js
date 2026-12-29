import { describe, it, expect, vi, afterEach } from 'vitest';
import { streamChatFromClaudeWithMessages } from '../js/features/ai/core.js';

const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const text = (t) => event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } });
const stop = (reason) => event({ type: 'message_delta', delta: { stop_reason: reason } });

// Serve the payload in small byte chunks so lines and UTF-8 characters are split
function mockStream(payload, size = 7) {
    const bytes = new TextEncoder().encode(payload);
    const stream = new ReadableStream({
        start(controller) {
            for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
            controller.close();
        }
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

const ask = (model = 'claude-opus-5-6') => streamChatFromClaudeWithMessages(
    'test-key', model,
    [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    () => {}
);

describe('Claude streaming', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('keeps text when events are split across chunks', async () => {
        mockStream(text('გამარ') + text('ჯობა') + stop('end_turn'));
        expect(await ask()).toBe('გამარჯობა');
    });

    it('sends system separately and enables fallbacks only where supported', async () => {
        let fetchMock = mockStream(stop('end_turn'));
        await ask();
        let options = fetchMock.mock.calls[0][1];
        let body = JSON.parse(options.body);
        expect(body.system).toBe('sys');
        expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
        expect(body.fallbacks).toBe('default');
        expect(options.headers['anthropic-beta']).toBeTruthy();

        fetchMock = mockStream(stop('end_turn'));
        await ask('claude-haiku-5-5');
        options = fetchMock.mock.calls[0][1];
        expect(JSON.parse(options.body).fallbacks).toBeUndefined();
        expect(options.headers['anthropic-beta']).toBeUndefined();
    });

    it('reports refusals, truncation and stream errors', async () => {
        mockStream(stop('refusal'));
        expect(await ask()).toContain('declined');
        mockStream(text('partial') + stop('max_tokens'));
        expect(await ask()).toContain('cut off');
        mockStream(event({ type: 'error', error: { message: 'Overloaded' } }));
        await expect(ask()).rejects.toThrow('Overloaded');
    });
});
