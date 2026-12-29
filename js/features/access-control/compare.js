// Access control test logic: role headers and response comparison

const SAME_THRESHOLD = 0.95;
const MAX_COMPARE_LENGTH = 200000;
const DEFAULT_AUTH_HEADERS = ['cookie', 'authorization'];

export const VERDICTS = {
    same: 'Same response',
    review: 'Different, review',
    blocked: 'Blocked',
    baseline: 'Original failed',
    error: 'Error'
};

/**
 * Parse "Name: value" lines
 * @returns {{ headers: Array, invalid: string[] }}
 */
export function parseHeaderLines(text) {
    const headers = [];
    const invalid = [];
    for (const line of text.split('\n').map(l => l.trim()).filter(Boolean)) {
        const match = line.match(/^([!#$%&'*+.^_`|~0-9A-Za-z-]+):\s*(.*)$/);
        if (match) headers.push({ name: match[1], value: match[2] });
        else invalid.push(line);
    }
    return { headers, invalid };
}

/**
 * Lowercase names of every header that identifies a user in any role
 */
export function authHeaderNames(roles) {
    return new Set([
        ...DEFAULT_AUTH_HEADERS,
        ...roles.flatMap(role => role.headers.map(h => h.name.toLowerCase()))
    ]);
}

/**
 * Replace the original user's identity with the role's
 */
export function applyRole(request, role, authNames) {
    return {
        ...request,
        headers: [
            ...request.headers.filter(h => !authNames.has(h.name.toLowerCase())),
            ...role.headers
        ]
    };
}

function countTokens(text) {
    const counts = new Map();
    for (const token of text.slice(0, MAX_COMPARE_LENGTH).split(/[\s"',:;{}[\]<>=&]+/)) {
        if (token) counts.set(token, (counts.get(token) || 0) + 1);
    }
    return counts;
}

/**
 * Similarity of two bodies from 0 to 1 (Dice coefficient over words)
 */
export function similarity(a, b) {
    if (a === b) return 1;
    const x = countTokens(a);
    const y = countTokens(b);
    let shared = 0;
    let total = 0;
    x.forEach((count, token) => {
        shared += Math.min(count, y.get(token) || 0);
        total += count;
    });
    y.forEach(count => { total += count; });
    return total === 0 ? 0 : (2 * shared) / total;
}

const isSuccess = (status) => status >= 200 && status < 300;

/**
 * Compare a role's response with the original user's response
 * @returns {keyof VERDICTS}
 */
export function judge(baseline, result) {
    if (!isSuccess(baseline.status)) return 'baseline';
    if (result.status >= 300 && result.status < 500) return 'blocked';
    if (!isSuccess(result.status)) return 'review';
    return similarity(baseline.body, result.body) >= SAME_THRESHOLD ? 'same' : 'review';
}
