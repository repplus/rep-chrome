// Site map model: turns captured requests into a host > folder > file tree
import { operationNames } from '../graphql/request.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function createNode(id, label, type) {
    return { id, label, type, children: new Map(), requests: [], links: [], count: 0, hasParams: false };
}

// Show route templates such as {id} readably
function toLabel(segment) {
    return segment.replace(/%7B/gi, '{').replace(/%7D/gi, '}') || '/';
}

// "#" cannot start a path segment, so an operation never collides with a real path
const operationKey = (name) => `#${name.replace(/\//g, '_')}`;

/** URL prefix of a node id, without the GraphQL operation */
export const urlOfNode = (id) => id.split('/#')[0];

function hasBody(request) {
    return Boolean(request.request.postData && request.request.postData.text);
}

/**
 * Build the tree. Node ids are URL prefixes, so they stay stable between rebuilds.
 * "/api" and "/api/" are different resources: the second is a "/" file inside "api".
 * @param {Array} requests - Requests to include
 * @param {Array} links - Discovered { method, url } items that may not have been requested
 * @returns {Array} Sorted host nodes. Nodes with a count of 0 were never requested.
 */
export function buildSiteMap(requests, links = []) {
    const hosts = new Map();

    // Find or create the node of a URL, adding to the count of every level
    const addPath = (url, count) => {
        if (!hosts.has(url.origin)) {
            hosts.set(url.origin, createNode(url.origin, url.origin, 'host'));
        }

        let node = hosts.get(url.origin);
        node.count += count;

        for (const segment of url.pathname.split('/').slice(1)) {
            if (!node.children.has(segment)) {
                node.children.set(segment, createNode(`${node.id}/${segment}`, toLabel(segment), 'file'));
                if (node.type === 'file') node.type = 'folder';
            }
            node = node.children.get(segment);
            node.count += count;
        }
        return node;
    };

    for (const request of requests) {
        let url;
        try {
            url = new URL(request.request.url);
        } catch (e) {
            continue;
        }
        const node = addPath(url, 1);
        node.requests.push(request);
        if (url.search || hasBody(request)) node.hasParams = true;
        // One GraphQL URL serves many operations, so each gets its own entry below it
        for (const name of operationNames(request)) {
            const key = operationKey(name);
            if (!node.children.has(key)) node.children.set(key, createNode(`${node.id}/${key}`, name, 'operation'));
            const operation = node.children.get(key);
            operation.requests.push(request);
            operation.count++;
        }
    }

    const seen = new Set();
    for (const link of links) {
        const key = `${link.method} ${link.url}`;
        const url = new URL(link.url);
        const known = findNode([...hosts.values()], url.origin + url.pathname);
        if (seen.has(key) || known?.requests.length > 0) continue;
        seen.add(key);
        const node = addPath(url, 0);
        node.links.push(link);
        if (url.search) node.hasParams = true;
    }

    return [...hosts.values()].sort((a, b) => collator.compare(a.label, b.label));
}

/**
 * Children in display order: folders first, then files, each by name
 */
export function sortedChildren(node) {
    return [...node.children.values()].sort((a, b) =>
        (a.type === 'file') - (b.type === 'file') || collator.compare(a.label, b.label));
}

/**
 * Visit a node and all its descendants
 */
export function walk(node, visit) {
    visit(node);
    node.children.forEach(child => walk(child, visit));
}

/**
 * All requests in a branch, each once: a GraphQL request is also listed under its operations
 */
export function collectRequests(node) {
    const result = new Set();
    walk(node, n => n.requests.forEach(request => result.add(request)));
    return [...result];
}

/**
 * All unrequested links in a branch
 */
export function collectLinks(node) {
    const result = [];
    walk(node, n => result.push(...n.links));
    return result;
}

export function findNode(hosts, id) {
    const host = hosts.find(h => id === h.id || id.startsWith(`${h.id}/`));
    if (!host) return null;
    let node = host;
    if (id !== host.id) {
        for (const segment of id.slice(host.id.length + 1).split('/')) {
            node = node.children.get(segment);
            if (!node) return null;
        }
    }
    return node;
}

const lengthCache = new WeakMap();

function bodyLength(request) {
    if (lengthCache.has(request)) return lengthCache.get(request);

    const body = request.responseBody ?? request.response?.content?.text;
    let length = null;
    if (body) {
        length = request.responseEncoding === 'base64'
            ? Math.floor(body.replace(/=+$/, '').length * 3 / 4)
            : new TextEncoder().encode(body).length;
    }
    lengthCache.set(request, length);
    return length;
}

/**
 * Values for one row of the contents table
 */
export function toRow(request, number) {
    const url = new URL(request.request.url);
    const header = (request.response?.headers || request.responseHeaders || [])
        .find(h => h.name.toLowerCase() === 'content-type');
    const mime = header?.value || request.response?.content?.mimeType || '';

    return {
        request,
        number,
        host: url.origin,
        method: request.request.method.toUpperCase(),
        path: url.pathname + url.search,
        operation: operationNames(request).join(', '),
        params: Boolean(url.search) || hasBody(request),
        status: Number(request.responseStatus || request.response?.status) || null,
        length: bodyLength(request),
        mime: mime.split(';')[0].trim(),
        time: request.capturedAt || null
    };
}

/**
 * Sort rows by a column. Empty values always go last.
 */
export function sortRows(rows, column, descending) {
    const direction = descending ? -1 : 1;
    return [...rows].sort((a, b) => {
        const x = a[column];
        const y = b[column];
        const xEmpty = x === null || x === '';
        const yEmpty = y === null || y === '';
        if (xEmpty || yEmpty) return xEmpty - yEmpty;
        return direction * (typeof x === 'string' ? collator.compare(x, y) : x - y);
    });
}

/**
 * Table row of a link that was not requested yet
 */
export function toLinkRow(link) {
    const url = new URL(link.url);
    return {
        link, request: null, number: null, host: url.origin, method: link.method,
        path: url.pathname + url.search, params: Boolean(url.search),
        status: null, length: null, mime: '', time: null
    };
}

/**
 * Build an editable request for a link, with the session of the newest request to the same origin
 */
export function toLinkRequest(link, requests) {
    const { origin, host } = new URL(link.url);
    const donor = requests.findLast(r => r.request.url.startsWith(`${origin}/`));
    const reused = /^(user-agent|accept|accept-language|cookie|authorization)$/i;
    return {
        url: link.url,
        method: link.method,
        headers: [
            { name: 'Host', value: host },
            ...(donor?.request.headers || []).filter(h => reused.test(h.name)).map(({ name, value }) => ({ name, value }))
        ],
        body: null
    };
}
