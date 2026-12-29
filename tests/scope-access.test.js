import { describe, it, expect } from 'vitest';
import { isInScope, parseRules } from '../js/core/utils/scope.js';
import { parseHeaderLines, authHeaderNames, applyRole, similarity, judge } from '../js/features/access-control/compare.js';
import { parseRequest } from '../js/network/capture.js';
import { buildRedirectRequest, toRawRequest } from '../js/network/request-sender.js';

const scope = (include, exclude = []) => ({ enabled: true, include, exclude });

describe('scope', () => {
    it('allows everything while off', () => {
        expect(isInScope('https://a.test/', { enabled: false, include: [], exclude: [] })).toBe(true);
        expect(isInScope('https://a.test/', undefined)).toBe(true);
    });

    it('matches hosts exactly unless a wildcard is used', () => {
        expect(isInScope('https://a.test/x', scope(['a.test']))).toBe(true);
        expect(isInScope('https://b.a.test/', scope(['a.test']))).toBe(false);
        expect(isInScope('https://b.a.test/', scope(['*.a.test']))).toBe(true);
        expect(isInScope('https://a.test/', scope(['*.a.test']))).toBe(false);
    });

    it('is not fooled by lookalike URLs', () => {
        for (const url of ['https://a.test.evil.test/', 'https://evil.test/a.test', 'https://a.test@evil.test/', 'https://axtest/', 'nonsense']) {
            expect(isInScope(url, scope(['a.test', '*.a.test']))).toBe(false);
        }
    });

    it('checks scheme, port and path', () => {
        expect(isInScope('http://a.test/', scope(['https://a.test']))).toBe(false);
        expect(isInScope('https://a.test/', scope(['a.test:443']))).toBe(true);
        expect(isInScope('https://a.test:8443/', scope(['a.test:443']))).toBe(false);
        expect(isInScope('https://a.test/api?x=1', scope(['a.test/api']))).toBe(true);
        expect(isInScope('https://a.test/api/1', scope(['a.test/api']))).toBe(true);
        expect(isInScope('https://a.test/apix', scope(['a.test/api']))).toBe(false);
    });

    it('lets exclude win, and reports invalid rules', () => {
        expect(isInScope('https://a.test/logout', scope(['a.test'], ['a.test/logout']))).toBe(false);
        expect(parseRules('a.test\n\n a.test \nbad rule\nftp://x')).toEqual({ rules: ['a.test', 'bad rule', 'ftp://x'], invalid: ['bad rule', 'ftp://x'] });
    });
});

describe('access control', () => {
    it('replaces every identity header, without leaking the original ones', () => {
        const { headers } = parseHeaderLines('Cookie: s=B\nX-Token: b');
        const names = authHeaderNames([{ headers }]);
        const request = { headers: [{ name: 'cookie', value: 's=A' }, { name: 'x-token', value: 'a' }, { name: 'Accept', value: '*/*' }] };
        expect(applyRole(request, { headers }, names).headers.map(h => h.value)).toEqual(['*/*', 's=B', 'b']);
        expect(applyRole(request, { headers: [] }, names).headers.map(h => h.value)).toEqual(['*/*']);
        expect(parseHeaderLines('no colon').invalid).toEqual(['no colon']);
    });

    it('judges responses', () => {
        const ok = { status: 200, body: '{"id":1,"name":"alice","email":"a@a.test"}' };
        expect(judge(ok, ok)).toBe('same');
        expect(judge(ok, { status: 403, body: '' })).toBe('blocked');
        expect(judge(ok, { status: 302, body: '' })).toBe('blocked');
        expect(judge(ok, { status: 200, body: '{"error":"forbidden"}' })).toBe('review');
        expect(judge(ok, { status: 500, body: '' })).toBe('review');
        expect(judge({ status: 401, body: '' }, ok)).toBe('baseline');
        expect(similarity('', 'a')).toBe(0);
    });
});

describe('request text and redirects', () => {
    const post = parseRequest('POST /login?x=1 HTTP/1.1\nHost: a.test\nCookie: s=1\nContent-Type: text/plain\nX-Empty:\n\nu=1', true);

    it('keeps an absolute target with a different Host, and round-trips', () => {
        const request = parseRequest('GET https://a.test/x HTTP/1.1\nHost: evil.test', false);
        expect(request.url).toBe('https://a.test/x');
        expect(request.headers).toEqual([{ name: 'Host', value: 'evil.test' }]);
        expect(parseRequest(toRawRequest(post), true)).toEqual(post);
    });

    it('turns a 302 after POST into GET, and keeps 307 as is', () => {
        const get = buildRedirectRequest(post, 302, '/home');
        expect([get.url, get.method, get.body]).toEqual(['https://a.test/home', 'GET', null]);
        expect(get.headers.map(h => h.name)).toEqual(['Host', 'Cookie', 'X-Empty']);
        const same = buildRedirectRequest(post, 307, '/home');
        expect([same.method, same.body]).toEqual(['POST', 'u=1']);
    });

    it('drops credentials on another origin and refuses other schemes', () => {
        const other = buildRedirectRequest(post, 302, 'https://b.test/');
        expect(other.headers.map(h => h.value)).toEqual(['b.test', '']);
        expect(() => buildRedirectRequest(post, 302, 'javascript:alert(1)')).toThrow();
    });
});
