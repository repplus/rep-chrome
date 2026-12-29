// Hides credentials from AI providers. Every secret is swapped for a stable label
// such as REDACTED_COOKIE_1 before a prompt leaves the browser. The label -> value
// map lives in memory only, and labels are turned back into values only when the
// user applies a suggestion to the editor.

const LABEL = /REDACTED_[A-Z]+_\d+/g;
const ONLY_LABEL = /^REDACTED_[A-Z]+_\d+$/;
const JWT = /(?:\b|(?<=%[0-9a-f]{2}))eyJ[\w-]{8,}(?:\.[\w-]*){0,4}/gi;
const ONLY_JWT = /^eyJ[\w-]{8,}(?:\.[\w-]*){0,4}$/;

const SECRET_NAME = new RegExp([
    'passw(?:or)?d(?:[-_]?(?:confirm(?:ation)?|again|repeat|new|old|current|hash))?',
    'passphrase', 'pwd', 'secret', 'token', 'jwt', 'signature', 'credential', 'cookie',
    '(?:api|access|private|secret|auth)[-_]?key', 'csrf', 'xsrf',
    'sess(?:ion)?[-_]?(?:id|key)?', 'saml(?:response|request)', 'assertion', 'id_token_hint',
    '(?:^|[-_.[])(?:sid|sig|otp|auth|authorization|pin|pass)'
].map(part => `(?:${part})`).join('|').replace(/^/, '(?:') + ')\\]?\\d*$', 'i');

// Secrets that are recognisable without a name next to them
const KNOWN_FORMATS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\bsk-[\w-]{16,}/g,
    /\b[sr]k_(?:live|test)_\w{10,}/g,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    /\bAIza[\w-]{30,}/g,
    /\bgh[pousr]_\w{20,}/g,
    /\bgithub_pat_\w{20,}/g,
    /\bglpat-[\w-]{16,}/g,
    /\bxox[abeoprs]-[\w-]{10,}/g
];

const PROMPT_NOTE = 'Credentials in this conversation were replaced with labels such as REDACTED_COOKIE_1. ' +
    'The same label always stands for the same hidden value. When you write a request, copy the labels exactly ' +
    'where the value belongs; the tool puts the real values back locally. Do not guess the values or report the labels as a finding.';

const labelByValue = new Map();
const valueByLabel = new Map();
const counters = {};

export function clearSecrets() {
    labelByValue.clear();
    valueByLabel.clear();
    Object.keys(counters).forEach(kind => delete counters[kind]);
}

export function restoreSecrets(text) {
    return String(text ?? '').replace(LABEL, label => valueByLabel.get(label) ?? label);
}

function mask(value, kind) {
    if (!value || !/\w/.test(value) || /^(?:true|false|null|undefined)$/i.test(value) || ONLY_LABEL.test(value)) return value;
    const real = restoreSecrets(value);
    if (!labelByValue.has(real)) {
        const type = ONLY_JWT.test(real) ? 'JWT' : kind;
        counters[type] = (counters[type] || 0) + 1;
        const label = `REDACTED_${type}_${counters[type]}`;
        labelByValue.set(real, label);
        valueByLabel.set(label, real);
    }
    return labelByValue.get(real);
}

function isSecretName(name) {
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch (e) { /* keep as written */ }
    return SECRET_NAME.test(decoded);
}

const kindOf = (name) => /pass|pwd/i.test(name) ? 'PASSWORD' : /cookie/i.test(name) ? 'COOKIE' : 'TOKEN';

// Flags like admin=true, lang=en or role=user matter for the analysis and are not credentials
const isPlainCookie = (name, value) => !isSecretName(name) && /^(?:[a-z]{1,5}|\d{1,2})$/i.test(value);

function maskCookiePair(pair) {
    const eq = pair.indexOf('=');
    if (eq === -1) return mask(pair, 'COOKIE');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    return `${name}=${isPlainCookie(name.trim(), value) ? value : mask(value, 'COOKIE')}`;
}

function maskHeaderValue(name, value) {
    const lower = name.toLowerCase();
    if (lower === 'cookie') {
        return value.split(/(;\s*)/).map((part, i) => i % 2 ? part : maskCookiePair(part)).join('');
    }
    if (lower === 'set-cookie') {
        // Several cookies may be joined with commas. Only the first pair of each is the cookie.
        const parts = value.split(/(;\s*|,\s*(?=[^\s;=,]+=))/);
        return parts.map((part, i) => i % 2 || (i && parts[i - 1].startsWith(';')) ? part : maskCookiePair(part)).join('');
    }
    if (lower === 'authorization' || lower === 'proxy-authorization') {
        const [, scheme, rest] = value.match(/^([\w-]+\s+)?([\s\S]*)$/);
        return (scheme || '') + mask(rest, 'AUTH');
    }
    return isSecretName(name) ? mask(value, kindOf(name)) : value;
}

function maskPatterns(input) {
    let text = input.replace(JWT, value => mask(value, 'JWT'));
    KNOWN_FORMATS.forEach(format => { text = text.replace(format, value => mask(value, 'KEY')); });

    // Name: value lines, and the same inside curl -H '...'
    text = text.replace(/^([ \t]*)([\w-]+)([ \t]*:[ \t]*)(\S[^\r\n]*)$/gm,
        (all, indent, name, sep, value) => indent + name + sep + maskHeaderValue(name, value));
    text = text.replace(/(-H\s+|--header\s+)(['"])([\w-]+)(\s*:\s*)([^'"\r\n]+)/g,
        (all, flag, quote, name, sep, value) => flag + quote + name + sep + maskHeaderValue(name, value));

    // "name": "value" in JSON, including strings cut off by truncation, numbers, and JSON inside a string
    text = text.replace(/(["'])([\w.$-]+)\1(\s*:\s*)(?:"((?:\\.|[^"\\\r\n])*)("?)|(\d{3,}))/g,
        (all, quote, name, sep, string, end, number) => {
            if (!isSecretName(name)) return all;
            // A label is not a number, so it needs quotes to keep the JSON readable
            if (number) return `${quote}${name}${quote}${sep}"${mask(number, kindOf(name))}"`;
            return `${quote}${name}${quote}${sep}"${mask(string, kindOf(name))}${end}`;
        });
    text = text.replace(/(\\+")([\w.$-]+)\1(\s*:\s*)\1([^\r\n]*?)\1/g,
        (all, quote, name, sep, value) => isSecretName(name) ? quote + name + quote + sep + quote + mask(value, kindOf(name)) + quote : all);

    // name=value in URLs, forms and cookies
    text = text.replace(/(^|[?&;\s#"'`(])([\w.%[\]-]+)=([^&\s"'`<>;#]+)/g, (all, before, name, value) => {
        const secret = isSecretName(name) || (/^code$/i.test(name) && value.length >= 16);
        return secret ? `${before}${name}=${mask(value, kindOf(name))}` : all;
    });

    // Multipart fields, HTML form fields and meta tags, XML elements, user:password@host
    text = text.replace(/(\bname="([^"\r\n]+)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n)([^\r\n]+)/g,
        (all, head, name, value) => isSecretName(name) && !value.startsWith('--') ? head + mask(value, kindOf(name)) : all);
    text = text.replace(/<(?:input|meta)\b[^>]*>/gi, tag => {
        const name = tag.match(/\bname\s*=\s*["']?([^"'\s>]+)/i)?.[1] || '';
        if (!isSecretName(name) && !/\btype\s*=\s*["']?password/i.test(tag)) return tag;
        return tag.replace(/(\b(?:value|content)\s*=\s*)(?:(["'])(.*?)\2|([^\s"'>]+))/i,
            (all, attr, quote, quoted, bare) => `${attr}${quote || ''}${mask(quoted ?? bare, kindOf(name))}${quote || ''}`);
    });
    text = text.replace(/<([\w:.-]+)>([^<]+)<\/\1>/g,
        (all, name, value) => isSecretName(name) ? `<${name}>${mask(value, kindOf(name))}</${name}>` : all);
    return text.replace(/(:\/\/[^\s/:@]+:)([^\s/@]+)(@)/g, (all, user, password, at) => user + mask(password, 'PASSWORD') + at);
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Finds a known secret where nothing names it, e.g. a session id reflected in a page.
// Short or word-like values are skipped, they would hit ordinary text.
function maskKnownValues(texts) {
    const variants = new Map();
    for (const [value, label] of labelByValue) {
        if (value.length < 8 || (!/\d/.test(value) && value.length < 20)) continue;
        variants.set(value, label);
        try { variants.set(decodeURIComponent(value), label); } catch (e) { /* not URL-encoded */ }
        variants.set(encodeURIComponent(value), label);
    }
    if (!variants.size) return texts;
    const values = [...variants.keys()].sort((a, b) => b.length - a.length).map(escapeRegex);
    const known = new RegExp(`${LABEL.source}|${values.join('|')}`, 'g');
    return texts.map(text => text.replace(known, found => variants.get(found) || found));
}

/** Mask secrets in several texts at once, so a value named in one is hidden in all of them. */
export function redactAll(texts) {
    return maskKnownValues(texts.map(text => maskPatterns(String(text ?? ''))));
}

export const redactSecrets = (text) => redactAll([text])[0];

/** Remember the secrets of a request or response without using the masked text. */
export function learnSecrets(...texts) {
    redactAll(texts);
}

export const hasLabels = (text) => text.search(LABEL) !== -1;

export function redactPrompt(prompt) {
    const text = redactSecrets(prompt);
    return hasLabels(text) ? `${PROMPT_NOTE}\n\n${text}` : text;
}

export function redactWithSystem(systemPrompt, userPrompt) {
    const user = redactSecrets(userPrompt);
    return { system: hasLabels(user) ? `${systemPrompt}\n\n${PROMPT_NOTE}` : systemPrompt, user };
}

export function redactMessages(messages) {
    const texts = redactAll(messages.map(m => m.role === 'system' ? '' : m.content));
    const masked = messages.map((m, i) => m.role === 'system' ? { ...m } : { ...m, content: texts[i] });
    if (texts.some(hasLabels)) {
        const system = masked.find(m => m.role === 'system');
        if (system) system.content += `\n\n${PROMPT_NOTE}`;
        else masked.unshift({ role: 'system', content: PROMPT_NOTE });
    }
    return masked;
}

function hostOf(raw) {
    const target = raw.match(/^\s*\S+\s+(https?:\/\/\S+)/i)?.[1];
    if (target) {
        try { return new URL(target).host.toLowerCase(); } catch (e) { return ''; }
    }
    const head = raw.split(/\r?\n\r?\n/)[0];
    const hosts = [...head.matchAll(/^\s*(?:host|:authority)\s*:\s*(\S*)/gim)].map(m => m[1].toLowerCase().replace(/:(?:80|443)$/, ''));
    return hosts.length > 1 && new Set(hosts).size > 1 ? '' : hosts[0];
}

/**
 * Put real values back into an AI-suggested request. A page can steer the AI into
 * pointing the request at another server, so values return only for the captured host.
 * @param {string} current - Editor content before the suggestion, to notice a changed host
 * @returns {{ text: string, warning: string }} A request with a warning must not be sent automatically
 */
export function restoreForRequest(suggested, capturedUrl, current = '') {
    const host = hostOf(suggested);
    const otherHost = host !== undefined && host !== new URL(capturedUrl).host.toLowerCase();
    if (otherHost && hasLabels(suggested)) {
        return { text: suggested, warning: 'This request goes to a different host, so your cookies and tokens were not filled in. Replace the REDACTED_ labels yourself if you trust that host.' };
    }
    if (otherHost && host !== hostOf(current)) {
        return { text: suggested, warning: 'This suggestion sends the request to a different host, and your real cookies and tokens may still be in it. Check the host before you send.' };
    }
    const text = restoreSecrets(suggested);
    const unknown = [...new Set(text.match(LABEL))];
    return { text, warning: unknown.length ? `No value is known for ${unknown.join(', ')}. Replace it before sending.` : '' };
}
