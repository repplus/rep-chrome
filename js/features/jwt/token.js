// JWT parsing, editing and signing. Everything runs locally.
import { formatJson, isJson, minifyJson } from '../../core/utils/json-text.js';

// Three-part tokens, also behind URL-encoding (s%3AeyJ...). Encrypted five-part tokens are skipped.
const TOKEN = /(?:(?<![\w-])|(?<=%[0-9a-f]{2}))eyJ[\w-]+\.[\w-]+\.[\w-]*(?!\.[\w-]+\.[\w-])(?![\w-])/gi;

export const HMAC_HASHES = { HS256: 'SHA-256', HS384: 'SHA-384', HS512: 'SHA-512' };

function toBytes(segment) {
    const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function toSegment(bytes) {
    let binary = '';
    bytes.forEach(b => { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encodeText = (text) => new TextEncoder().encode(text);

function describePlace(text, index) {
    const lineStart = text.lastIndexOf('\n', index - 1) + 1;
    if (lineStart === 0) return 'URL';
    const blank = text.search(/\r?\n\r?\n/);
    if (blank !== -1 && index > blank) return 'Body';
    const name = text.slice(lineStart, index).match(/^\s*([\w-]+)\s*:/)?.[1] || 'Header';
    const cookie = /^cookie$/i.test(name) && text.slice(lineStart, index).match(/([^\s;=]+)=[^;]*$/)?.[1];
    return cookie ? `Cookie ${cookie}` : name;
}

/** All different JWTs in a raw request, with the place where each is seen first. */
export function findTokens(text) {
    const found = new Map();
    for (const match of text.matchAll(TOKEN)) {
        if (!found.has(match[0])) found.set(match[0], describePlace(text, match.index));
    }
    return [...found].map(([token, place]) => ({ token, place }));
}

/** @throws {Error} with a message for the user */
export function decodeToken(token) {
    const segments = token.trim().split('.');
    if (segments.length === 5) throw new Error('This is an encrypted token (JWE). Its content cannot be read without the key.');
    if (segments.length !== 3) throw new Error('A JWT has three parts separated by dots.');
    const [header, payload] = segments.slice(0, 2).map((segment, i) => {
        const part = i ? 'payload' : 'header';
        let text;
        try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(toBytes(segment));
        } catch (e) {
            throw new Error(`The ${part} is not valid Base64URL text.`);
        }
        if (!i && !isJson(text)) throw new Error('The header is not valid JSON.');
        return isJson(text) ? formatJson(text) : text;
    });
    return { segments, header, payload, alg: String(JSON.parse(header)?.alg ?? '') };
}

/** Change "alg" in the header text and leave the rest as the user wrote it. */
export function setAlg(headerText, alg) {
    return headerText.replace(/("alg"\s*:\s*)"(?:\\.|[^"\\])*"/, (all, name) => name + JSON.stringify(alg));
}

export function secretBytes(secret, isBase64) {
    if (!isBase64) return encodeText(secret);
    try {
        return toBytes(secret.replace(/\s+/g, ''));
    } catch (e) {
        throw new Error('The secret is not valid Base64.');
    }
}

export async function signHmac(input, alg, secret) {
    // WebCrypto refuses an empty key. HMAC pads keys with zeros, so one zero byte is the same key.
    const bytes = secret.length ? secret : new Uint8Array(1);
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: HMAC_HASHES[alg] }, false, ['sign']);
    return toSegment(new Uint8Array(await crypto.subtle.sign('HMAC', key, encodeText(input))));
}

/**
 * @param {object} original - Result of decodeToken
 * @param {{ header: string, payload: string, mode: string, secret: Uint8Array }} edit
 *        mode is "keep", "none" or a key of HMAC_HASHES
 */
export async function buildToken(original, { header, payload, mode, secret }) {
    // Untouched parts keep their exact bytes, otherwise the original signature would stop matching
    const encode = (text, before, segment) => text === before ? segment
        : toSegment(encodeText(isJson(text) ? minifyJson(text) : text));
    const input = `${encode(header, original.header, original.segments[0])}.${encode(payload, original.payload, original.segments[1])}`;
    if (mode === 'none') return `${input}.`;
    if (mode === 'keep') return `${input}.${original.segments[2]}`;
    return `${input}.${await signHmac(input, mode, secret)}`;
}

/** Whether the secret made the original signature. null when that cannot be told. */
export async function secretMatches(original, secret) {
    if (!Object.hasOwn(HMAC_HASHES, original.alg) || !original.segments[2]) return null;
    const signature = await signHmac(original.segments.slice(0, 2).join('.'), original.alg, secret);
    return signature === original.segments[2];
}

/** Time claims in words, e.g. "exp 2026-01-01 00:00:00 UTC (expired)" */
export function describeTimes(payloadText, now = Date.now()) {
    let claims;
    try { claims = JSON.parse(payloadText); } catch (e) { return ''; }
    return ['iat', 'nbf', 'exp'].flatMap(name => {
        const date = new Date(typeof claims?.[name] === 'number' ? claims[name] * 1000 : NaN);
        if (Number.isNaN(date.getTime())) return [];
        const note = name === 'exp' && date <= now ? ' (expired)' : name === 'nbf' && date > now ? ' (not valid yet)' : '';
        return [`${name} ${date.toISOString().slice(0, 19).replace('T', ' ')} UTC${note}`];
    }).join(' · ');
}
