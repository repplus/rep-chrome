// Request Sender Module - the single way out for replayed requests
import { state } from '../core/state.js';
import { isInScope } from '../core/utils/scope.js';

const SEND_PERMISSIONS = { permissions: ['webRequest'], origins: ['<all_urls>'] };

export function hasSendPermission() {
    return chrome.permissions.contains(SEND_PERMISSIONS);
}

/**
 * Ask for the permission if needed. Must be called from a user action.
 * @returns {Promise<boolean>}
 */
export async function ensureSendPermission() {
    return await hasSendPermission() || chrome.permissions.request(SEND_PERMISSIONS);
}

/**
 * Sends an HTTP request exactly as given. Redirects are not followed.
 * @param {Object} request - { url, method, headers: [{ name, value }], body }
 * @returns {Promise<Object>} { status, statusText, headers, body, size, duration, notices }
 */
export async function sendRequest({ url, method, headers, body }) {
    if (!isInScope(url, state.scope)) {
        throw new Error(`Not sent: ${new URL(url).host} is out of scope`);
    }
    if (!await hasSendPermission()) {
        const error = new Error('Permission required');
        error.code = 'permission';
        throw error;
    }

    const response = await chrome.runtime.sendMessage({
        type: 'send-exact',
        request: { url, method, headers, body }
    });
    if (!response) throw new Error('The extension background did not respond. Reload the extension.');
    if (response.error) throw new Error(response.error);

    // The URL parser rewrites some paths, which matters for traversal tests
    const target = new URL(url);
    const written = url.replace(/^https?:\/\/[^/?#]*/i, '').split('#')[0] || '/';
    if (target.pathname + target.search !== written) {
        response.result.notices.push(`The browser changed the path to ${target.pathname}${target.search}`);
    }
    return response.result;
}

const BODY_HEADERS = /^(content-|origin$)/i;
const CREDENTIAL_HEADERS = /^(cookie|authorization)$/i;

/**
 * Build the request that follows a redirect, the way a browser would
 * @returns {{ url, method, headers, body }}
 */
export function buildRedirectRequest({ url, method, headers, body }, status, location) {
    const from = new URL(url);
    const target = new URL(location, from);
    if (!/^https?:$/.test(target.protocol)) throw new Error(`Cannot follow a redirect to ${target.protocol}`);

    const toGet = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
    return {
        url: target.href,
        method: toGet ? 'GET' : method,
        body: toGet ? null : body,
        headers: [
            { name: 'Host', value: target.host },
            ...headers.filter(({ name }) =>
                name.toLowerCase() !== 'host' &&
                !(toGet && BODY_HEADERS.test(name)) &&
                !(target.origin !== from.origin && CREDENTIAL_HEADERS.test(name)))
        ]
    };
}

/**
 * Raw HTTP text for the editor
 */
export function toRawRequest({ url, method, headers, body }) {
    const { pathname, search } = new URL(url);
    const lines = [`${method} ${pathname}${search} HTTP/1.1`, ...headers.map(h => `${h.name}: ${h.value}`)];
    return lines.join('\n') + (body ? `\n\n${body}` : '');
}
