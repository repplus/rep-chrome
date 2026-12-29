// Passive checks: look for leads in captured traffic. Nothing is sent.
// Every finding needs manual confirmation.

export const SEVERITIES = ['high', 'medium', 'low', 'info'];

const JWT = /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*/g;
const SESSION_COOKIE = /sess|sid|auth|token|jwt|login|user/i;
const SECRET_PARAM = /^(access_?token|auth_?token|id_?token|refresh_?token|token|jwt|api_?key|apikey|secret|client_secret|password|passwd|pwd|session_?id|sid)$/i;
const MIN_REFLECTED_LENGTH = 6;

const ERROR_PATTERNS = [
    ['Java stack trace', /\bat [\w$.]+\([\w$]+\.java:\d+\)/],
    ['Python traceback', /Traceback \(most recent call last\):/],
    ['PHP error', /(?:Fatal error|Parse error|Warning)(?:<\/b>)?:.{1,300}? in (?:<b>)?\/[^\s<]+\.php/],
    ['.NET stack trace', /\bat [\w.`<>]+\([^)]{0,200}\) in [^\n]{1,200}:line \d+/],
    ['Node.js stack trace', /\bat [^\n(]{1,100}\((?:\/|[A-Z]:\\)[^\n)]{1,200}\.js:\d+:\d+\)/],
    ['Database error', /You have an error in your SQL syntax|ORA-\d{5}:|PG::\w+Error|SQLSTATE\[\w+\]|Unclosed quotation mark after|sqlite3?\.OperationalError/]
];

const shorten = (text, length = 120) => text.length > length ? `${text.slice(0, length)}…` : text;

function decodeJwtPart(part) {
    try {
        return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    } catch (e) {
        return null;
    }
}

function checkCors({ url, requestHeader, header }) {
    const allowed = header('access-control-allow-origin');
    if (!allowed || header('access-control-allow-credentials')?.toLowerCase() !== 'true') return [];

    if (allowed === 'null') {
        return [{ id: 'cors-null', severity: 'medium', title: 'CORS trusts the null origin with credentials', detail: 'Access-Control-Allow-Origin: null' }];
    }
    if (allowed === requestHeader('origin') && allowed !== url.origin) {
        return [{ id: 'cors-origin', severity: 'info', title: 'CORS allows another origin with credentials', detail: `${allowed}. Resend with a different Origin to see if any value is accepted` }];
    }
    return [];
}

function checkCookies({ url, headers }) {
    return headers('set-cookie').flatMap(value => value.split('\n')).flatMap(cookie => {
        const [pair, ...attributes] = cookie.split(';').map(part => part.trim());
        const name = pair.split('=')[0];
        if (!SESSION_COOKIE.test(name)) return [];

        const names = attributes.map(attribute => attribute.split('=')[0].toLowerCase());
        const missing = [
            !names.includes('httponly') && 'HttpOnly',
            url.protocol === 'https:' && !names.includes('secure') && 'Secure',
            !names.includes('samesite') && 'SameSite'
        ].filter(Boolean);
        return missing.length === 0 ? [] : [{
            id: 'cookie-flags', perHost: true, severity: 'low', title: 'Session-like cookie without protective flags',
            detail: `${name}: no ${missing.join(', ')}`
        }];
    });
}

function checkReflection({ params, mime, body }) {
    if (!mime.includes('html')) return [];
    return params
        .filter(([, value]) => value.length >= MIN_REFLECTED_LENGTH && body.includes(value))
        .map(([name, value]) => /[<>"']/.test(value)
            ? { id: 'reflected-raw', severity: 'medium', title: 'Parameter reflected without encoding', detail: `${name}=${shorten(value)}` }
            : { id: 'reflected', severity: 'info', title: 'Parameter reflected in HTML', detail: `${name}=${shorten(value)}` });
}

function checkRedirect({ url, status, params, header }) {
    const location = header('location');
    if (status < 300 || status >= 400 || !location) return [];

    return params.filter(([, value]) => {
        if (!/^(https?:)?\/\//i.test(value)) return false;
        try {
            return new URL(location, url).href === new URL(value, url).href;
        } catch (e) {
            return false;
        }
    }).map(([name, value]) => ({
        id: 'redirect-param', severity: 'medium', title: 'Parameter controls the redirect target', detail: `${name}=${shorten(value)}`
    }));
}

function checkErrors({ mime, body }) {
    // Scripts contain such messages as ordinary strings
    if (mime.includes('javascript')) return [];
    return ERROR_PATTERNS.flatMap(([title, pattern]) => {
        const match = body.match(pattern);
        return match ? [{ id: 'error', severity: 'low', title: `${title} in response`, detail: shorten(match[0]) }] : [];
    });
}

function checkJwt({ url, requestText, responseText }) {
    const tokens = new Set([...requestText.matchAll(JWT), ...responseText.matchAll(JWT)].map(match => match[0]));
    return [...tokens].flatMap(token => {
        const [head, payload] = token.split('.').map(decodeJwtPart);
        if (!head || !payload) return [];

        const findings = [];
        const label = `${shorten(token, 24)} (alg ${head.alg})`;
        if (String(head.alg).toLowerCase() === 'none') {
            findings.push({ id: 'jwt-none', perHost: true, severity: 'high', title: 'JWT without a signature', detail: label });
        }
        if (payload.exp === undefined) {
            findings.push({ id: 'jwt-no-exp', perHost: true, severity: 'low', title: 'JWT never expires', detail: label });
        }
        if (url.search.includes(token)) {
            findings.push({ id: 'jwt-url', severity: 'low', title: 'JWT in the URL', detail: label });
        }
        return findings;
    });
}

function checkSecretParams({ url }) {
    return [...url.searchParams]
        .filter(([name, value]) => value && SECRET_PARAM.test(name))
        .map(([name]) => ({ id: 'secret-url', severity: 'low', title: 'Secret in the URL', detail: name }));
}

function checkPageHeaders({ status, mime, header }) {
    if (status !== 200 || !mime.includes('html')) return [];
    const csp = header('content-security-policy') || '';
    const findings = [];
    if (!csp) {
        findings.push({ id: 'no-csp', perHost: true, severity: 'info', title: 'No Content-Security-Policy', detail: '' });
    }
    if (!header('x-frame-options') && !csp.includes('frame-ancestors')) {
        findings.push({ id: 'framing', perHost: true, severity: 'info', title: 'Page can be framed', detail: 'No X-Frame-Options or frame-ancestors' });
    }
    return findings;
}

function checkVersions({ header }) {
    return ['server', 'x-powered-by', 'x-aspnet-version']
        .filter(name => /\d/.test(header(name) || ''))
        .map(name => ({ id: 'version', perHost: true, severity: 'info', title: 'Software version disclosed', detail: `${name}: ${header(name)}` }));
}

function checkSourceMap({ mime, body }) {
    if (!mime.includes('javascript')) return [];
    const match = body.slice(-2000).match(/\/\/[#@] sourceMappingURL=(?!data:)(\S+)/);
    return match ? [{ id: 'source-map', severity: 'info', title: 'Source map referenced', detail: match[1] }] : [];
}

const CHECKS = [
    checkCors, checkCookies, checkReflection, checkRedirect, checkErrors,
    checkJwt, checkSecretParams, checkPageHeaders, checkVersions, checkSourceMap
];

/**
 * Run all checks on one exchange
 * @param {Object} exchange - { url: URL, status, requestHeaders, responseHeaders, requestBody, mime, body }
 * @returns {Array<{ id, severity, title, detail, perHost? }>}
 */
export function runChecks(exchange) {
    const { url, requestHeaders, responseHeaders, requestBody, body } = exchange;
    const find = (list, name) => list.filter(h => h.name.toLowerCase() === name).map(h => h.value ?? '');
    const headerText = (list) => list.map(h => `${h.name}: ${h.value}`).join('\n');
    const isForm = (find(requestHeaders, 'content-type')[0] || '').includes('x-www-form-urlencoded');

    const context = {
        ...exchange,
        params: [...url.searchParams, ...(isForm ? new URLSearchParams(requestBody) : [])],
        requestHeader: (name) => find(requestHeaders, name)[0],
        header: (name) => find(responseHeaders, name)[0],
        headers: (name) => find(responseHeaders, name),
        requestText: `${url.href}\n${headerText(requestHeaders)}\n${requestBody}`,
        responseText: `${headerText(responseHeaders)}\n${body}`
    };
    return CHECKS.flatMap(check => check(context));
}

/**
 * Merge findings of many requests, so each issue is listed once with a count
 * @param {Array<{ request, url: URL, findings }>} results
 */
export function mergeFindings(results) {
    const merged = new Map();
    for (const { request, url, findings } of results) {
        for (const finding of findings) {
            const place = finding.perHost ? url.origin : `${url.origin}${url.pathname}`;
            const key = [finding.id, finding.title, finding.detail, place].join('\n');
            if (merged.has(key)) merged.get(key).requests.add(request);
            else merged.set(key, { ...finding, place, request, requests: new Set([request]) });
        }
    }
    return [...merged.values()].sort((a, b) =>
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
        a.title.localeCompare(b.title) || a.place.localeCompare(b.place));
}
