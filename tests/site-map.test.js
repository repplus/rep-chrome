import { describe, it, expect } from 'vitest';
import { buildSiteMap, sortedChildren, collectRequests, findNode, toRow, sortRows } from '../js/features/site-map/model.js';
import { matchesFilters, hasRegexError } from '../js/core/utils/request-filter.js';

const req = (url, { method = 'GET', body, ...rest } = {}) => ({
    request: { method, url, headers: [], postData: body ? { text: body } : undefined },
    response: { status: 200, headers: [] },
    ...rest
});

describe('site map model', () => {
    const requests = [
        req('https://b.test/api/users/10?x=1'),
        req('https://b.test/api/users/2'),
        req('https://b.test/api/'),
        req('https://b.test/api'),
        req('http://b.test:8080/'),
        req('https://a.test/login', { method: 'POST', body: 'u=1' }),
        req('not a url')
    ];
    const hosts = buildSiteMap(requests);

    it('separates origins and skips invalid URLs', () => {
        expect(hosts.map(h => [h.label, h.count])).toEqual([
            ['http://b.test:8080', 1], ['https://a.test', 1], ['https://b.test', 4]
        ]);
    });

    it('nests paths, sorts naturally and keeps /api and /api/ apart', () => {
        const api = findNode(hosts, 'https://b.test/api');
        expect(api.type).toBe('folder');
        expect(api.count).toBe(4);
        expect(api.requests).toEqual([requests[3]]);
        expect(sortedChildren(api).map(n => n.label)).toEqual(['users', '/']);
        expect(sortedChildren(findNode(hosts, 'https://b.test/api/users')).map(n => n.label)).toEqual(['2', '10']);
    });

    it('collects a whole branch and flags parameters', () => {
        expect(collectRequests(findNode(hosts, 'https://b.test/api/users'))).toHaveLength(2);
        expect(findNode(hosts, 'https://b.test/api/users/10').hasParams).toBe(true);
        expect(findNode(hosts, 'https://a.test/login').hasParams).toBe(true);
        expect(findNode(hosts, 'https://b.test/api/users/2').hasParams).toBe(false);
        expect(findNode(hosts, 'https://b.test/missing')).toBeNull();
    });

    it('builds rows and sorts empty values last in both directions', () => {
        const text = toRow(req('https://a.test/x', { responseBody: 'აბ' }), 1);
        const binary = toRow(req('https://a.test/y', { responseBody: 'AAAA', responseEncoding: 'base64' }), 2);
        const none = toRow(req('https://a.test/z'), 3);
        expect([text.length, binary.length, none.length]).toEqual([6, 3, null]);
        expect(sortRows([none, text, binary], 'length', false).map(r => r.number)).toEqual([2, 1, 3]);
        expect(sortRows([none, text, binary], 'length', true).map(r => r.number)).toEqual([1, 2, 3]);
    });
});

describe('request filters', () => {
    const none = {
        currentSearchTerm: '', useRegex: false, selectedMethods: new Set(), currentFilter: 'all',
        starFilterActive: false, currentColorFilter: 'all', timelineFilterTimestamp: null
    };
    const post = req('https://a.test/Login', { method: 'POST', body: 'user=Bob', starred: true, color: 'red', capturedAt: 5 });
    const matches = (filters) => matchesFilters(post, { ...none, ...filters });

    it('matches everything by default', () => expect(matches({})).toBe(true));

    it('searches url, body and regex', () => {
        expect(matches({ currentSearchTerm: 'login' })).toBe(true);
        expect(matches({ currentSearchTerm: 'user=bob' })).toBe(true);
        expect(matches({ currentSearchTerm: 'nothing' })).toBe(false);
        expect(matches({ currentSearchTerm: '^https://a', useRegex: true })).toBe(true);
        expect(matches({ currentSearchTerm: '(', useRegex: true })).toBe(false);
        expect(hasRegexError({ ...none, currentSearchTerm: '(', useRegex: true })).toBe(true);
    });

    it('combines method, star, color and timeline filters', () => {
        expect(matches({ selectedMethods: new Set(['POST']) })).toBe(true);
        expect(matches({ selectedMethods: new Set(['GET']) })).toBe(false);
        expect(matches({ selectedMethods: new Set(['XHR']) })).toBe(true);
        expect(matches({ starFilterActive: true, currentColorFilter: 'red' })).toBe(true);
        expect(matches({ currentColorFilter: 'blue' })).toBe(false);
        expect(matches({ timelineFilterTimestamp: 4 })).toBe(false);
    });

    it('excludes images from XHR', () => {
        expect(matchesFilters(req('https://a.test/i.png'), { ...none, selectedMethods: new Set(['XHR']) })).toBe(false);
    });
});
