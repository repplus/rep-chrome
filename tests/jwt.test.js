import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildToken, decodeToken, describeTimes, findTokens, secretBytes, secretMatches, setAlg } from '../js/features/jwt/token.js';
import { formatJson, minifyJson } from '../js/core/utils/json-text.js';

const b64 = (text) => Buffer.from(text).toString('base64url');
const make = (header, payload, secret = 'secret', hash = 'sha256') => {
    const input = `${b64(header)}.${b64(payload)}`;
    return `${input}.${createHmac(hash, secret).update(input).digest('base64url')}`;
};
// Spaces and a big id on purpose: both are lost when JSON is parsed and rebuilt
const TOKEN = make('{"alg":"HS256", "typ":"JWT"}', '{"id":12345678901234567890,"name":"გოჩა","role":"user"}');
const edit = (token, changes) => {
    const original = decodeToken(token);
    return buildToken(original, { header: original.header, payload: original.payload, mode: 'keep', secret: secretBytes('secret'), ...changes });
};

describe('finding tokens', () => {
    it('names the place of each different token once', () => {
        const other = make('{"alg":"HS256"}', '{"a":1}');
        const third = make('{"alg":"HS256"}', '{"a":2}');
        const raw = `GET /x?t=${third} HTTP/1.1\nHost: a\nAuthorization: Bearer ${TOKEN}\nCookie: a=1; sid=s%3A${other}; b=2\n\n{"t":"${TOKEN}"}`;
        expect(findTokens(raw)).toEqual([
            { token: third, place: 'URL' }, { token: TOKEN, place: 'Authorization' }, { token: other, place: 'Cookie sid' }
        ]);
        expect(findTokens(`GET / HTTP/1.1\nHost: a\n\n{"t":"${TOKEN}"}`)[0].place).toBe('Body');
    });

    it('finds unsigned tokens and skips encrypted ones', () => {
        const unsigned = `${b64('{"alg":"none"}')}.${b64('{"a":1}')}.`;
        expect(findTokens(`X: ${unsigned}`)[0].token).toBe(unsigned);
        expect(findTokens(`X: ${b64('{"alg":"dir"}')}.aaaa.bbbb.cccc.dddd`)).toEqual([]);
        expect(() => decodeToken('eyJh.a.b.c.d')).toThrow('encrypted');
    });
});

describe('editing tokens', () => {
    it('decodes without changing numbers or text', () => {
        const { header, payload, alg } = decodeToken(TOKEN);
        expect(alg).toBe('HS256');
        expect(header).toBe('{\n  "alg": "HS256",\n  "typ": "JWT"\n}');
        expect(payload).toContain('"id": 12345678901234567890');
        expect(payload).toContain('გოჩა');
    });

    it('returns the same token when nothing changed', async () => {
        expect(await edit(TOKEN, {})).toBe(TOKEN);
        expect(await edit(TOKEN, { mode: 'HS256' })).toBe(TOKEN);
    });

    it.each([['HS256', 'sha256'], ['HS384', 'sha384'], ['HS512', 'sha512']])('signs with %s', async (mode, hash) => {
        const { header, payload } = decodeToken(TOKEN);
        const token = await edit(TOKEN, { mode, header: setAlg(header, mode), payload: payload.replace('"user"', '"admin"') });
        const [h, p, s] = token.split('.');
        expect(Buffer.from(p, 'base64url').toString()).toBe('{"id":12345678901234567890,"name":"გოჩა","role":"admin"}');
        expect(JSON.parse(Buffer.from(h, 'base64url')).alg).toBe(mode);
        expect(s).toBe(createHmac(hash, 'secret').update(`${h}.${p}`).digest('base64url'));
    });

    it('supports an empty secret, a Base64 secret and a public key', async () => {
        const pem = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n';
        for (const [secret, real] of [[secretBytes(''), ''], [secretBytes('/-8=', true), Buffer.from([255, 239])], [secretBytes(pem), pem]]) {
            const [h, p, s] = (await edit(TOKEN, { mode: 'HS256', secret })).split('.');
            expect(s).toBe(createHmac('sha256', real).update(`${h}.${p}`).digest('base64url'));
        }
        expect(() => secretBytes('%%', true)).toThrow('Base64');
    });

    it('removes or keeps the signature', async () => {
        expect(await edit(TOKEN, { mode: 'none' })).toBe(TOKEN.replace(/[^.]+$/, ''));
        expect((await edit(TOKEN, { payload: '{"a":1}' })).split('.')[2]).toBe(TOKEN.split('.')[2]);
    });

    it('tells whether a secret is right', async () => {
        const original = decodeToken(TOKEN);
        expect(await secretMatches(original, secretBytes('secret'))).toBe(true);
        expect(await secretMatches(original, secretBytes('wrong'))).toBe(false);
        expect(await secretMatches(decodeToken(make('{"alg":"RS256"}', '{}')), secretBytes('x'))).toBe(null);
    });

    it('sends invalid JSON as typed', async () => {
        const [, payload] = (await edit(TOKEN, { payload: '{"a": 1' })).split('.');
        expect(Buffer.from(payload, 'base64url').toString()).toBe('{"a": 1');
    });
});

describe('helpers', () => {
    it('formats JSON both ways', () => {
        const json = '{"a":[],"b":{},"c":[1,{"d":"x, {y}: \\"z\\""}],"a":-1.50e3,"e":null}';
        expect(minifyJson(formatJson(json))).toBe(json);
        expect(formatJson(json)).toContain('"a": [],\n  "b": {},\n  "c": [\n    1,');
    });

    it('describes time claims', () => {
        expect(describeTimes('{"iat":0,"exp":60}', 61000)).toBe('iat 1970-01-01 00:00:00 UTC · exp 1970-01-01 00:01:00 UTC (expired)');
        expect(describeTimes('{"exp":1e99}')).toBe('');
        expect(describeTimes('null')).toBe('');
    });
});
