import { describe, it, expect } from 'vitest';
import { formatGraphql, listOperations, looksLikeGraphql } from '../js/features/graphql/document.js';
import { describeItem, operationNames, readRawRequest } from '../js/features/graphql/request.js';
import { jsonMembers, setJsonMember } from '../js/core/utils/json-text.js';
import { buildSiteMap, collectRequests, findNode, toRow, urlOfNode } from '../js/features/site-map/model.js';

const QUERY = 'query Get($id: ID!, $n: [Int!] = [1, 2]) { me: user(id: $id, f: {a: "x } {"}) @include(if: true) { ...F ... on User { id, name } } posts(first: $n) { id } } fragment F on User { mail } # end';
const post = (body, type = 'application/json') => `POST /graphql HTTP/1.1\nHost: a.test\nContent-Type: ${type}\n\n${body}`;
const tokens = (text) => text.replace(/[\s,]+/g, '');

describe('GraphQL documents', () => {
    it('lists operations with their real root fields', () => {
        expect(listOperations(QUERY)).toEqual([{ type: 'query', name: 'Get', fields: ['user', 'posts'] }]);
        expect(listOperations('{ a b } mutation { c(x: {y: 1}) { d } } subscription S { e }')).toEqual([
            { type: 'query', name: '', fields: ['a', 'b'] }, { type: 'mutation', name: '', fields: ['c'] }, { type: 'subscription', name: 'S', fields: ['e'] }
        ]);
    });

    it('formats without changing the meaning', () => {
        const formatted = formatGraphql(QUERY);
        expect(tokens(formatted)).toBe(tokens(QUERY));
        expect(formatGraphql(formatted)).toBe(formatted);
        expect(formatted).toBe(`query Get($id: ID!, $n: [Int!] = [1, 2]) {
  me: user(id: $id, f: {a: "x } {"}) @include(if: true) {
    ...F
    ... on User {
      id
      name
    }
  }
  posts(first: $n) {
    id
  }
}

fragment F on User {
  mail
}

# end`);
    });

    it('keeps comments and block strings', () => {
        const text = '{\n  a(x: 1 # one\n  y: """b\n  } c""")\n  # note\n  d\n}';
        const formatted = formatGraphql(text);
        expect(tokens(formatted)).toBe(tokens(text));
        expect(formatted).toMatch(/# one\n[^]*"""b\n {2}} c"""[^]*# note\n {2}d/);
    });

    it('tells GraphQL from a search word', () => {
        for (const text of ['{ a }', '# c\nquery { a }', 'mutation X($a: Int) { b }']) expect(looksLikeGraphql(text)).toBe(true);
        for (const text of ['shoes', 'query', 'select {x}', '', undefined, 5]) expect(looksLikeGraphql(text)).toBe(false);
    });
});

describe('JSON text', () => {
    it('finds and sets members without touching the rest', () => {
        const json = '{"a": 1, "b":{"a":[1,{"c":2}]}, "s":"x,\\"}", "e":[]}';
        expect(jsonMembers(json).map(m => [m.key, json.slice(m.start, m.end)])).toEqual([['a', '1'], ['b', '{"a":[1,{"c":2}]}'], ['s', '"x,\\"}"'], ['e', '[]']]);
        expect(jsonMembers('[1,{"a":2},[3,4]]').map(m => [m.key, m.start, m.end])).toEqual([[0, 1, 2], [1, 3, 10], [2, 11, 16]]);
        expect(setJsonMember(json, 'b', '0')).toBe('{"a": 1, "b":0, "s":"x,\\"}", "e":[]}');
        expect(JSON.parse(setJsonMember('{}', 'x', '1'))).toEqual({ x: 1 });
        expect(setJsonMember('{\n  "a": 1\n}', 'x', '2')).toBe('{\n  "a": 1,\n  "x": 2\n}');
    });
});

describe('GraphQL requests', () => {
    it('edits a JSON body in place, keeping big ids and other members', () => {
        const raw = post('{"operationName":"Get","variables":{"id":12345678901234567890},"query":"query Get { me }","extra": 1}');
        const [item] = readRawRequest(raw);
        expect(item).toMatchObject({ query: 'query Get { me }', operationName: 'Get', variables: '{\n  "id": 12345678901234567890\n}' });
        expect(item.write({ query: 'query Get { "q" }' })).toBe(raw.replace('query Get { me }', 'query Get { \\"q\\" }'));
        expect(item.write({ variables: '{"id":1}', operationName: 'B' })).toBe(raw.replace('12345678901234567890', '1').replace('"Get"', '"B"'));
        expect(item.write({ variables: ' ' })).toContain('"variables":{},');
    });

    it('adds missing variables and keeps string variables a string', () => {
        const [item] = readRawRequest(post('{"query":"{ me }"}'));
        expect(JSON.parse(item.write({ variables: '{"a":1}' }).split('\n\n')[1])).toEqual({ query: '{ me }', variables: { a: 1 } });
        const [nested] = readRawRequest(post('{"query":"{ me }","variables":"{\\"a\\":1}"}'));
        expect(nested.variables).toBe('{\n  "a": 1\n}');
        expect(JSON.parse(nested.write({ variables: '{"a":2}' }).split('\n\n')[1]).variables).toBe('{"a":2}');
    });

    it('edits one entry of a batch', () => {
        const raw = post('[{"query":"{ a }"},{"query":"{ b }"}]');
        const items = readRawRequest(raw);
        expect(items.map(describeItem)).toEqual(['query { a }', 'query { b }']);
        expect(items[1].write({ query: '{ c }' })).toBe(raw.replace('{ b }', '{ c }'));
    });

    it('reads and edits GET, form and application/graphql requests', () => {
        const get = `GET /graphql?x=1&query=${encodeURIComponent('{ a }')}&variables=%7B%7D&y HTTP/1.1\nHost: a.test`;
        expect(readRawRequest(get)[0].write({ query: '{ b&c }' })).toBe(get.replace('%7B%20a%20%7D', '%7B%20b%26c%20%7D'));
        const form = post('doc_id=123&variables=%7B%22a%22%3A1%7D&lsd=x', 'application/x-www-form-urlencoded');
        expect(readRawRequest(form)[0]).toMatchObject({ query: '', persisted: '123', variables: '{\n  "a": 1\n}' });
        expect(readRawRequest(form)[0].write({ variables: '{}' })).toContain('doc_id=123&variables=%7B%7D&lsd=x');
        const plain = post('{ a }', 'application/graphql');
        expect(readRawRequest(plain)[0].write({ query: '{ b }' })).toBe(plain.replace('{ a }', '{ b }'));
    });

    it('recognizes persisted queries and ignores ordinary requests', () => {
        const persisted = '{"operationName":"Get","variables":{},"extensions":{"persistedQuery":{"version":1,"sha256Hash":"abc"}}}';
        expect(describeItem(readRawRequest(post(persisted))[0])).toBe('Get');
        for (const body of ['{"query":"shoes"}', '{"id":5,"name":"x"}', '{"query":{"match":{}}}', '[1,null]', 'null', '{broken', 'query=shoes']) {
            expect(readRawRequest(post(body))).toEqual([]);
        }
        for (const raw of ['', 'GET / HTTP/1.1', 'GET /s?query=shoes HTTP/1.1\nHost: a']) expect(readRawRequest(raw)).toEqual([]);
    });
});

describe('GraphQL in the site map', () => {
    const request = (body, url = 'https://a.test/graphql') => ({ request: { method: 'POST', url, headers: [], postData: { text: body } }, response: {} });
    const requests = [
        request('{"query":"query Get { me }"}'), request('{"query":"query Get { me }","variables":{"a":1}}'),
        request('[{"query":"query Get { me }"},{"query":"mutation Set { x }"}]'), request('{"a":1}'), request('{"a":1}', 'https://a.test/graphql/x')
    ];
    const hosts = buildSiteMap(requests);

    it('lists operations below the endpoint and counts each request once', () => {
        const node = findNode(hosts, 'https://a.test/graphql');
        expect([hosts[0].count, node.count]).toEqual([5, 5]);
        expect(collectRequests(node)).toHaveLength(5);
        const operation = findNode(hosts, 'https://a.test/graphql/#query Get');
        expect([operation.type, operation.label, operation.count]).toEqual(['operation', 'query Get', 3]);
        expect(collectRequests(operation)).toEqual(requests.slice(0, 3));
        expect(urlOfNode(operation.id)).toBe('https://a.test/graphql');
    });

    it('names the operations of a table row', () => {
        expect(operationNames(requests[2])).toEqual(['query Get', 'mutation Set']);
        expect(toRow(requests[2], 1).operation).toBe('query Get, mutation Set');
        expect(toRow(requests[3], 1).operation).toBe('');
    });
});
