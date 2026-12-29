// Sends replayed requests exactly as written.
// fetch() cannot set headers such as Cookie, Origin, Referer or Host, and adds its own.
// A temporary declarativeNetRequest rule sets the headers on the way out, and webRequest
// reports what was really sent and received (including redirects and Set-Cookie).

const SEND_RULE_ID = 1;
const SEND_TIMEOUT_MS = 60000;
const EXTENSION_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, '');

// The browser manages message framing and connections itself
const BROWSER_MANAGED = new Set([
    'content-length', 'connection', 'keep-alive', 'proxy-connection',
    'transfer-encoding', 'te', 'trailer', 'expect', 'upgrade', 'http2-settings'
]);
const SILENTLY_MANAGED = new Set(['content-length', 'connection', 'keep-alive', 'proxy-connection']);

// Headers the browser would add by itself; removed unless the request contains them
const BROWSER_DEFAULTS = [
    'accept', 'accept-encoding', 'accept-language', 'content-type', 'cookie', 'origin', 'priority', 'referer',
    'sec-ch-ua', 'sec-ch-ua-arch', 'sec-ch-ua-bitness', 'sec-ch-ua-full-version', 'sec-ch-ua-full-version-list',
    'sec-ch-ua-mobile', 'sec-ch-ua-model', 'sec-ch-ua-platform', 'sec-ch-ua-platform-version', 'sec-ch-ua-wow64',
    'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-storage-access', 'sec-gpc', 'dnt',
    'user-agent', 'x-client-data'
];

let sendQueue = Promise.resolve();

function planHeaders(headers, url, notices) {
    const wanted = new Map();
    for (const { name, value } of headers) {
        const key = name.toLowerCase();
        if (BROWSER_MANAGED.has(key)) {
            if (!SILENTLY_MANAGED.has(key)) notices.push(`${name} was not sent: the browser controls it`);
            continue;
        }
        if (key === 'host' && value.toLowerCase() === url.host) continue;
        // Repeated headers are combined, as HTTP allows
        const previous = wanted.get(key);
        wanted.set(key, previous === undefined ? value : previous + (key === 'cookie' ? '; ' : ', ') + value);
    }
    return wanted;
}

async function sendExact({ url: rawUrl, method, headers, body }) {
    const url = new URL(rawUrl);
    url.hash = '';
    const notices = [];
    const wanted = planHeaders(headers, url, notices);

    const hasBody = body !== null && body !== undefined && body !== '';
    const canHaveBody = method !== 'GET' && method !== 'HEAD';
    if (hasBody && !canHaveBody) notices.push(`The body was not sent: the browser does not allow one with ${method}`);

    let requestId = null;
    let sentHeaders = null;
    let received = null;

    const onSend = (details) => {
        if (requestId !== null || details.initiator !== EXTENSION_ORIGIN ||
            details.url !== url.href || details.method !== method) return;
        requestId = details.requestId;
        sentHeaders = details.requestHeaders;
    };
    const onHeaders = (details) => {
        if (details.requestId === requestId) received = details;
    };
    const filter = { urls: ['<all_urls>'] };

    await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [SEND_RULE_ID],
        addRules: [{
            id: SEND_RULE_ID,
            action: {
                type: 'modifyHeaders',
                requestHeaders: [
                    ...[...wanted].map(([header, value]) => ({ header, operation: 'set', value })),
                    ...BROWSER_DEFAULTS.filter(header => !wanted.has(header))
                        .map(header => ({ header, operation: 'remove' }))
                ]
            },
            // Only this extension's requests to this host, so credentials can't reach another server
            condition: {
                initiatorDomains: [chrome.runtime.id],
                requestDomains: [url.hostname],
                resourceTypes: ['xmlhttprequest']
            }
        }]
    });
    chrome.webRequest.onSendHeaders.addListener(onSend, filter, ['requestHeaders', 'extraHeaders']);
    chrome.webRequest.onHeadersReceived.addListener(onHeaders, filter, ['responseHeaders', 'extraHeaders']);

    try {
        const startTime = performance.now();
        const response = await fetch(url.href, {
            method,
            // Bytes, not a string: a string body would get a default Content-Type
            body: hasBody && canHaveBody ? new TextEncoder().encode(body) : undefined,
            credentials: 'omit',
            redirect: 'manual',
            cache: 'no-store',
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        });
        const isRedirect = response.type === 'opaqueredirect';
        const responseBody = isRedirect ? '' : await response.text();
        const duration = (performance.now() - startTime).toFixed(0);

        if (isRedirect) notices.push('The browser does not expose the body of redirect responses');
        if (sentHeaders) {
            const sent = new Map(sentHeaders.map(h => [h.name.toLowerCase(), h.value]));
            wanted.forEach((value, name) => {
                if (sent.get(name) !== value) notices.push(`${name} was not sent as written`);
            });
            sent.forEach((value, name) => {
                if (!wanted.has(name)) notices.push(`The browser added ${name}: ${value}`);
            });
        } else {
            notices.push('Could not verify which headers were sent');
        }

        return {
            status: received?.statusCode ?? response.status,
            statusText: received ? received.statusLine.split(' ').slice(2).join(' ') : response.statusText,
            headers: received?.responseHeaders?.map(h => ({ name: h.name, value: h.value ?? '' })) ??
                [...response.headers].map(([name, value]) => ({ name, value })),
            body: responseBody,
            size: new TextEncoder().encode(responseBody).length,
            duration,
            notices
        };
    } finally {
        chrome.webRequest.onSendHeaders.removeListener(onSend);
        chrome.webRequest.onHeadersReceived.removeListener(onHeaders);
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [SEND_RULE_ID] });
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type !== 'send-exact' || sender.id !== chrome.runtime.id) return;

    // One at a time: the header rule must only ever apply to its own request
    const job = sendQueue.then(() => sendExact(message.request));
    sendQueue = job.catch(() => {});
    job.then(
        result => sendResponse({ result }),
        error => sendResponse({
            error: error.name === 'TimeoutError'
                ? `No response within ${SEND_TIMEOUT_MS / 1000} seconds`
                : error.message
        })
    );
    return true; // Respond asynchronously
});
