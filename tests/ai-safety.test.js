import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { clearSecrets, learnSecrets, redactAll, redactMessages, redactSecrets, restoreForRequest, restoreSecrets } from '../js/features/ai/redact.js';
import { streamChatWithMessages, streamExplanation, streamExplanationWithSystem } from '../js/features/ai/core.js';
import { errorHtml, renderMarkdown } from '../js/features/ai/render.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl-_x';
const request = `POST /login?access_token=tok3nvalue99&page=2 HTTP/1.1
Host: app.test
Cookie: sid=s3cr3tsession; lang=en; admin=false
Authorization: Bearer ${JWT}
X-CSRF-Token: csrfvalue123
Content-Type: application/json

{"user":"alice","password":"p\\"w d1","pin":12345,"token_type":"bearer"}`;

beforeEach(clearSecrets);

describe('masking secrets', () => {
    it('masks a request, keeps what the analysis needs, and restores it exactly', () => {
        const masked = redactSecrets(request);
        for (const secret of ['tok3nvalue99', 's3cr3tsession', JWT, 'csrfvalue123', 'w d1']) expect(masked).not.toContain(secret);
        for (const kept of ['page=2', 'Host: app.test', 'lang=en; admin=false', 'Bearer REDACTED_JWT_1', '"user":"alice"', '"token_type":"bearer"']) {
            expect(masked).toContain(kept);
        }
        expect(restoreSecrets(masked)).toBe(request.replace('12345', '"12345"'));
        expect(redactSecrets(masked)).toBe(masked);
        expect(redactSecrets(request)).toBe(masked);
    });

    it.each([
        ['Set-Cookie: sid=abc123secret; Path=/; HttpOnly, id=zzz999secret; Secure', ['abc123secret', 'zzz999secret'], '; Path=/; HttpOnly, id='],
        ['Authorization: Basic YWxpY2U6cHc=', ['YWxpY2U6cHc='], 'Basic '],
        [`{"data":"${JWT.slice(0, 30)}`, [JWT.slice(0, 30)], '"data"'],
        ['{"refreshToken":"cut-off-val', ['cut-off-val'], 'refreshToken'],
        ['{"b":"{\\"password\\":\\"inner1\\",\\"x\\":1}"}', ['inner1'], '\\"x\\":1'],
        ['user=bob&password=hunter2&next=%2Fhome', ['hunter2'], '&next=%2Fhome'],
        ['Location: https://a.test/cb?code=4f0AbCdEfGhIjKlMn&state=1', ['4f0AbCdEfGhIjKlMn'], 'state=1'],
        ['<input type="hidden" name="csrf_token" value="abcXYZ">', ['abcXYZ'], 'name="csrf_token"'],
        ['<input type="password" name="p" value="pw1">', ['pw1'], 'type="password"'],
        ['<password>pw1</password>', ['pw1'], '<password>'],
        ['Content-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--x', ['hunter2'], '--x'],
        ["curl -H 'Cookie: a=abc123secret' https://a.test", ['abc123secret'], "' https://a.test"],
        ['postgres://root:hunter2@db/x', ['hunter2'], '@db/x'],
        ['key AKIAABCDEFGHIJKLMNOP end', ['AKIAABCDEFGHIJKLMNOP'], ' end'],
        ['{"error":{"code":"NOT_FOUND"},"author":"Bob"}', [], '"code":"NOT_FOUND"},"author":"Bob"']
    ])('%s', (input, secrets, kept) => {
        const masked = redactSecrets(input);
        secrets.forEach(secret => expect(masked).not.toContain(secret));
        if (secrets.length) expect(masked).toContain('REDACTED_');
        else expect(masked).toBe(input);
        expect(masked).toContain(kept);
        expect(restoreSecrets(masked)).toBe(input);
    });

    it('masks a known value where nothing names it, also in earlier messages', () => {
        const [first, , third] = redactAll(['what is s3cr3tsession?', request, '<b>s3cr3tsession</b>']);
        expect(first).toBe('what is REDACTED_COOKIE_1?');
        expect(third).toBe('<b>REDACTED_COOKIE_1</b>');
    });

    it('masks a selected token learned from the editor', () => {
        learnSecrets(request);
        expect(redactSecrets('Explain "s3cr3tsession"')).toBe('Explain "REDACTED_COOKIE_1"');
    });

    it('explains the labels to the model without touching the chat history', () => {
        const chat = [{ role: 'system', content: 'sys' }, { role: 'user', content: request }];
        const sent = redactMessages(chat);
        expect(sent[0].content).toMatch(/^sys\n\n.*REDACTED_COOKIE_1/);
        expect(chat[1].content).toBe(request);
        expect(redactMessages([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }])[0].content).toBe('sys');
    });

    it('stays fast on a large body', () => {
        const start = performance.now();
        redactSecrets('{"a":"' + 'x'.repeat(500000) + '\n' + '<a b=c>"\\" '.repeat(50000));
        expect(performance.now() - start).toBeLessThan(2000);
    });
});

describe('every provider gets masked text', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each(['anthropic', 'gemini', 'local'])('%s', async (provider) => {
        const bodies = [];
        vi.stubGlobal('fetch', vi.fn(async (url, options) => {
            bodies.push(String(url) + options.body);
            return new Response('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n', { status: 200 });
        }));
        const url = 'http://localhost:11434/api/generate';
        // Local models are called through the background worker
        const port = { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage: (msg) => bodies.push(JSON.stringify(msg)) };
        vi.stubGlobal('chrome', { runtime: { connect: () => port } });
        const calls = [
            streamExplanation(url, 'm', request, () => {}, provider),
            streamExplanationWithSystem(url, 'm', 'sys', request, () => {}, provider),
            streamChatWithMessages(url, 'm', [{ role: 'user', content: request }], () => {}, provider)
        ];
        if (provider !== 'local') await Promise.allSettled(calls);
        expect(bodies).toHaveLength(3);
        bodies.forEach(body => {
            expect(body).toContain('REDACTED_COOKIE_1');
            expect(body).not.toMatch(/s3cr3tsession|tok3nvalue99|csrfvalue123|eyJhbGci/);
        });
    });
});

describe('restoring values on Apply', () => {
    const url = 'https://app.test/login';
    beforeEach(() => learnSecrets(request));

    it('restores for the captured host only', () => {
        const ask = (host, line = 'GET /a HTTP/1.1') => restoreForRequest(`${line}\n${host}\nCookie: sid=REDACTED_COOKIE_1`, url);
        expect(ask('Host: app.test').text).toContain('sid=s3cr3tsession');
        expect(ask('Host: app.test:443').text).toContain('sid=s3cr3tsession');
        for (const bad of [ask('Host: evil.test'), ask('Host: app.test\nHost: evil.test'), ask('Host: app.test', 'GET https://evil.test/')]) {
            expect(bad.warning).toContain('different host');
            expect(bad.text).not.toContain('s3cr3tsession');
        }
    });

    it('warns when a suggestion without labels changes the host', () => {
        const now = 'GET / HTTP/1.1\nHost: evil.test\nCookie: sid=s3cr3tsession';
        expect(restoreForRequest(now, url, 'GET / HTTP/1.1\nHost: app.test').warning).toContain('different host');
        // The user had already chosen that host
        expect(restoreForRequest(now, url, 'GET /b HTTP/1.1\nHost: evil.test').warning).toBe('');
    });

    it('reports labels it has no value for', () => {
        expect(restoreForRequest('GET / HTTP/1.1\nHost: app.test\nX: REDACTED_JWT_99', url).warning).toContain('REDACTED_JWT_99');
    });
});

describe('rendering AI output', () => {
    beforeAll(() => {
        // Run the bundled files the way panel.html does, as plain scripts
        const load = (file) => new Function('module', 'exports', 'define', readFileSync(`lib/${file}`, 'utf8')).call(window);
        load('marked.min.js');
        load('purify.min.js');
    });
    const dom = (text) => {
        const div = document.createElement('div');
        div.innerHTML = renderMarkdown(text);
        return div;
    };

    it('keeps formatting', () => {
        const el = dom('# T\n\n**b** `c`\n\n```http\nGET /<x> HTTP/1.1\n```\n\n|a|b|\n|-|-|\n|1|2|');
        expect(el.querySelector('h1').textContent).toBe('T');
        expect(el.querySelector('pre code').className).toBe('language-http');
        expect(el.querySelector('pre code').textContent).toContain('GET /<x> HTTP/1.1');
        expect(el.querySelectorAll('td')).toHaveLength(2);
    });

    it.each([
        '![x](https://evil.test/?d=1)', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)>', '<script>alert(1)</script>',
        '<iframe src=https://evil.test></iframe>', '<style>*{background:url(//evil.test)}</style>',
        '<p style="background:url(//evil.test)" id="send-btn" class="modal">x</p>', '<form action=//evil.test><input name=a><button>x</button></form>',
        '[x](javascript:alert(1))', '[x](data:text/html,1)', '<video poster=//evil.test>', '<link rel=stylesheet href=//evil.test>'
    ])('removes %s', (payload) => {
        const html = renderMarkdown(payload);
        expect(html).not.toMatch(/<(?:img|svg|script|iframe|style|form|input|button|video|link)|\s(?:on\w+|style|id|src|class|href)=/i);
    });

    it('opens links safely and shows where they go', () => {
        const a = dom('[bank](https://evil.test/a)').querySelector('a');
        expect([a.target, a.rel, a.title]).toEqual(['_blank', 'noopener noreferrer', 'https://evil.test/a']);
    });

    it('escapes text when the sanitizer is missing, and errors always', () => {
        expect(errorHtml('<img src=x>')).not.toContain('<img');
        const marked = window.marked;
        window.marked = undefined;
        expect(renderMarkdown('<img src=x>')).not.toContain('<img');
        window.marked = marked;
    });
});
