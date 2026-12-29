import { describe, it, expect } from 'vitest';
import { runChecks, mergeFindings } from '../js/features/passive/checks.js';
import { findLinks } from '../js/features/passive/links.js';
import { buildSiteMap, findNode, collectLinks, toLinkRequest } from '../js/features/site-map/model.js';

const h = (object) => Object.entries(object).map(([name, value]) => ({ name, value }));
const check = ({ url = 'https://a.test/x', status = 200, req = {}, res = {}, requestBody = '', mime = 'application/json', body = '' }) =>
    runChecks({ url: new URL(url), status, requestHeaders: h(req), responseHeaders: h(res), requestBody, mime, body }).map(f => f.id);
const b64 = (object) => btoa(JSON.stringify(object)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (head, payload) => `${b64(head)}.${b64(payload)}.sig`;

describe('passive checks', () => {
    it('stays quiet on a clean response', () => {
        expect(check({ body: '{"ok":true}' })).toEqual([]);
    });

    it('flags credentialed CORS only', () => {
        const cors = (origin, credentials = 'true') => ({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': credentials });
        expect(check({ res: cors('null') })).toEqual(['cors-null']);
        expect(check({ req: { Origin: 'https://b.test' }, res: cors('https://b.test') })).toEqual(['cors-origin']);
        expect(check({ req: { Origin: 'https://a.test' }, res: cors('https://a.test') })).toEqual([]);
        expect(check({ res: { 'Access-Control-Allow-Origin': '*' } })).toEqual([]);
    });

    it('flags session cookies, also when headers are joined by a newline', () => {
        expect(check({ res: { 'Set-Cookie': 'theme=1\nsessionid=x; Path=/' } })).toEqual(['cookie-flags']);
        expect(check({ res: { 'Set-Cookie': 'sessionid=x; Secure; HttpOnly; SameSite=Lax' } })).toEqual([]);
    });

    it('tells raw reflection from harmless reflection', () => {
        const page = { mime: 'text/html', res: { 'Content-Security-Policy': "frame-ancestors 'none'" } };
        expect(check({ ...page, url: 'https://a.test/?q=%3Cb%3Ezzz', body: 'x <b>zzz' })).toEqual(['reflected-raw']);
        expect(check({ ...page, url: 'https://a.test/?q=%3Cb%3Ezzz', body: 'x &lt;b&gt;zzz' })).toEqual([]);
        expect(check({ ...page, url: 'https://a.test/?q=findme', body: 'findme' })).toEqual(['reflected']);
        expect(check({ ...page, body: 'findme', requestBody: 'q=findme', req: { 'Content-Type': 'application/x-www-form-urlencoded' } })).toEqual(['reflected']);
    });

    it('flags redirect targets taken from a parameter', () => {
        expect(check({ url: 'https://a.test/?next=https://b.test/', status: 302, res: { Location: 'https://b.test/' } })).toEqual(['redirect-param']);
        expect(check({ url: 'https://a.test/?next=/home', status: 302, res: { Location: '/home' } })).toEqual([]);
    });

    it('flags error messages, but not inside scripts', () => {
        const body = 'at com.acme.Foo(Foo.java:12)';
        expect(check({ body })).toEqual(['error']);
        expect(check({ body, mime: 'text/javascript' })).toEqual([]);
    });

    it('inspects JWTs and secrets in URLs', () => {
        expect(check({ req: { Authorization: `Bearer ${jwt({ alg: 'none' }, { sub: 'alice', exp: 1 })}` } })).toEqual(['jwt-none']);
        expect(check({ req: { Authorization: `Bearer ${jwt({ alg: 'HS256' }, { sub: 'alice' })}` } })).toEqual(['jwt-no-exp']);
        expect(check({ url: 'https://a.test/?api_key=1&page=2' })).toEqual(['secret-url']);
    });

    it('merges repeats, per host where that makes sense', () => {
        const result = (path, id, perHost) => ({ request: {}, url: new URL(`https://a.test${path}`), findings: [{ id, perHost, severity: 'info', title: id, detail: '' }] });
        const merged = mergeFindings([result('/1', 'host', true), result('/2', 'host', true), result('/1', 'page'), result('/2', 'page')]);
        expect(merged.map(f => [f.id, f.place, f.requests.size])).toEqual([
            ['host', 'https://a.test', 2], ['page', 'https://a.test/1', 1], ['page', 'https://a.test/2', 1]
        ]);
    });
});

describe('discovered links', () => {
    it('reads links and forms from HTML', () => {
        const body = '<base href="/app/"><a href="users?id=1#x">u</a><a href="javascript:alert(1)">j</a><a href="#top">t</a><a href="/p.png">i</a><form method="post" action="/login"></form>';
        expect(findLinks({ url: 'https://a.test/', mime: 'text/html', body })).toEqual([
            { method: 'GET', url: 'https://a.test/app/users?id=1' },
            { method: 'POST', url: 'https://a.test/login' }
        ]);
    });

    it('resolves script paths against the page, not the CDN', () => {
        const links = findLinks({ url: 'https://cdn.test/app.js', pageUrl: 'https://a.test/home', mime: 'application/javascript', body: 'get("/api/users/{id}")' });
        expect(links.map(l => l.url)).toEqual(['https://a.test/api/users/%7Bid%7D']);
    });

    it('adds only unrequested links to the site map', () => {
        const request = { request: { method: 'GET', url: 'https://a.test/api/me', headers: h({ Cookie: 's=1', 'X-Other': '1' }) } };
        const link = (url) => ({ method: 'GET', url });
        const hosts = buildSiteMap([request], [link('https://a.test/api/me'), link('https://a.test/api/{id}'), link('https://a.test/api/{id}')]);
        expect(hosts[0].count).toBe(1);
        expect(collectLinks(hosts[0])).toHaveLength(1);
        const node = findNode(hosts, 'https://a.test/api/%7Bid%7D');
        expect([node.label, node.count]).toEqual(['{id}', 0]);
        expect(toLinkRequest(node.links[0], [request]).headers.map(x => x.name)).toEqual(['Host', 'Cookie']);
    });
});
