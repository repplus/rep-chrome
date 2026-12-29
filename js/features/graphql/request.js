// Finds GraphQL operations in a request and edits them in place, so everything
// else in the request stays exactly as the user wrote it.
import { formatJson, isJson, jsonMembers, setJsonMember } from '../../core/utils/json-text.js';
import { listOperations, looksLikeGraphql } from './document.js';

// Ids that stand in for the query text
const DOCUMENT_IDS = ['doc_id', 'documentId', 'queryId', 'id'];

const pretty = (text) => isJson(text) ? formatJson(text) : text;

// "query" alone is also a common search field, so its value has to be a GraphQL document
function toItem(fields) {
    if (!fields || typeof fields !== 'object') return null;
    const query = looksLikeGraphql(fields.query) ? fields.query : '';
    const hash = fields.extensions?.persistedQuery?.sha256Hash;
    const documentId = 'variables' in fields && DOCUMENT_IDS.map(name => fields[name]).find(value => /^(string|number)$/.test(typeof value));
    const persisted = hash || documentId || '';
    if (!query && !persisted) return null;
    return {
        query,
        operationName: typeof fields.operationName === 'string' ? fields.operationName : '',
        persisted: String(persisted)
    };
}

function readJson(body) {
    let data;
    try { data = JSON.parse(body); } catch (e) { return []; }
    const isBatch = Array.isArray(data);
    const spans = isBatch ? jsonMembers(body) : [{ start: 0, end: body.length }];
    return (isBatch ? data : [data]).flatMap((fields, i) => {
        const item = toItem(fields);
        if (!item) return [];
        const { start, end } = spans[i];
        const text = body.slice(start, end);
        const member = jsonMembers(text).findLast(m => m.key === 'variables');
        // Some clients send variables as a string of JSON
        const nested = typeof fields.variables === 'string';
        const variables = !member || fields.variables === null ? '' : nested ? fields.variables : text.slice(member.start, member.end);
        return [{
            ...item,
            variables: pretty(variables),
            write: (changes) => {
                const changed = Object.entries(changes).reduce((json, [name, value]) => setJsonMember(json, name,
                    name !== 'variables' || nested ? JSON.stringify(value) : value.trim() || '{}'), text);
                return body.slice(0, start) + changed + body.slice(end);
            }
        }];
    });
}

function setParam(params, name, value) {
    let found = false;
    const pair = `${name}=${encodeURIComponent(value)}`;
    const parts = params.split('&').map(part => {
        if (found || part.split('=')[0] !== name) return part;
        found = true;
        return pair;
    });
    return found ? parts.join('&') : [...parts.filter(Boolean), pair].join('&');
}

function readParams(params) {
    const fields = Object.fromEntries(new URLSearchParams(params));
    try { fields.extensions = JSON.parse(fields.extensions); } catch (e) { /* missing or broken */ }
    const item = toItem(fields);
    if (!item) return [];
    return [{ ...item, variables: pretty(fields.variables || ''), write: (changes) =>
        Object.entries(changes).reduce((text, [name, value]) => setParam(text, name, value), params) }];
}

function readBody(body, contentType) {
    if (/application\/graphql\b(?!-)/i.test(contentType)) {
        return looksLikeGraphql(body)
            ? [{ query: body, operationName: '', persisted: '', variables: '', queryOnly: true, write: ({ query = body }) => query }]
            : [];
    }
    if (/^\s*[{[]/.test(body)) return readJson(body);
    return /^[\w.%[\]-]+=/.test(body) ? readParams(body) : [];
}

/**
 * GraphQL operations in the raw text of a request
 * @returns {Array} Items { query, variables, operationName, persisted, queryOnly, write(changes) }
 *          where write({ query, variables, operationName }) returns the whole request with those fields changed
 */
export function readRawRequest(raw) {
    const blank = raw.slice(raw.indexOf('\n') + 1).match(/^[ \t\r]*\n/m);
    const bodyStart = raw.includes('\n') && blank ? raw.indexOf('\n') + 1 + blank.index + blank[0].length : raw.length;
    const head = raw.slice(0, bodyStart);
    const body = raw.slice(bodyStart);
    const contentType = head.match(/^content-type[ \t]*:(.*)$/im)?.[1] || '';
    const inBody = readBody(body, contentType);
    if (inBody.length) return inBody.map(item => ({ ...item, write: (changes) => head + item.write(changes) }));

    const url = raw.match(/^(\S+[ \t]+[^\s?]+\?)([^\s#]*)/);
    if (!url) return [];
    return readParams(url[2]).map(item => ({
        ...item, write: (changes) => url[1] + item.write(changes) + raw.slice(url[0].length)
    }));
}

/** Short name of an item, e.g. "mutation UpdateUser" or "query { me, posts }" */
export function describeItem({ query, operationName, persisted }) {
    const operations = listOperations(query);
    const operation = operations.find(o => o.name && o.name === operationName) || operations[0];
    if (!operation) return operationName || `persisted ${persisted.slice(0, 12)}`;
    if (operation.name) return `${operation.type} ${operation.name}`;
    const fields = [...new Set(operation.fields)];
    return `${operation.type} { ${fields.slice(0, 3).join(', ')}${fields.length > 3 ? ', …' : ''} }`;
}

const cache = new WeakMap();

/** Names of the GraphQL operations in a captured request */
export function operationNames(request) {
    if (!cache.has(request)) {
        const { url, headers = [], postData } = request.request;
        const contentType = (Array.isArray(headers) ? headers : []).find(h => h.name.toLowerCase() === 'content-type')?.value || '';
        const search = url.split('#')[0].split('?').slice(1).join('?');
        let items = postData?.text ? readBody(postData.text, contentType) : [];
        if (!items.length && search) items = readParams(search);
        cache.set(request, [...new Set(items.map(describeItem))]);
    }
    return cache.get(request);
}
