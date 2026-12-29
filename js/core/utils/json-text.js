// Works on JSON as text. Parsing and rebuilding would round large ids
// (12345678901234567890) and drop duplicate keys.

const JSON_TOKEN = /"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/** Whether the text may hold a number that JSON.parse would round */
export const hasLongNumber = (text) => /\d{16}/.test(text);

export function isJson(text) {
    try {
        JSON.parse(text);
        return true;
    } catch (e) {
        return false;
    }
}

export function minifyJson(text) {
    return (text.match(JSON_TOKEN) || []).join('');
}

export function formatJson(text) {
    let depth = 0;
    let out = '';
    const tokens = text.match(JSON_TOKEN) || [];
    const newline = () => '\n' + '  '.repeat(depth);
    tokens.forEach((token, i) => {
        const before = tokens[i - 1];
        if (token === '}' || token === ']') {
            depth--;
            out += (before === '{' || before === '[' ? '' : newline()) + token;
            return;
        }
        if (before === '{' || before === '[') out += newline();
        out += token;
        if (token === '{' || token === '[') depth++;
        else if (token === ',') out += newline();
        else if (token === ':') out += ' ';
    });
    return out;
}

/**
 * Where the direct members of valid JSON are in the text.
 * @returns {Array<{ key: string|number, start: number, end: number }>} Positions of the values
 */
export function jsonMembers(text) {
    const members = [];
    let depth = 0;
    let isObject = false;
    let key = 0;
    let current = null;
    for (const { 0: token, index } of text.matchAll(JSON_TOKEN)) {
        if (depth === 0) {
            isObject = token === '{';
            depth = 1;
            continue;
        }
        const closes = token === '}' || token === ']';
        if (depth === 1 && (token === ',' || closes)) {
            if (current) members.push(current);
            current = null;
            if (closes) break;
            key++;
            continue;
        }
        if (depth === 1 && isObject && typeof key === 'number') {
            key = JSON.parse(token); // Name of the next member
            continue;
        }
        if (depth === 1 && isObject && token === ':' && !current) continue;
        if (!current) current = { key, start: index, end: index };
        if (closes) depth--;
        else if (token === '{' || token === '[') depth++;
        current.end = index + token.length;
        if (isObject && depth === 1) key = 0;
    }
    return members;
}

/** Replace or add one member of a JSON object, leaving the other text as it is. */
export function setJsonMember(text, key, value) {
    const members = jsonMembers(text);
    const member = members.findLast(m => m.key === key); // The last duplicate is the one that counts
    if (member) return text.slice(0, member.start) + value + text.slice(member.end);
    const at = members.length ? members.at(-1).end : text.indexOf('{') + 1;
    const indent = members.length ? text.slice(0, members[0].start).match(/\{(\s*)"/)?.[1] || '' : '';
    return `${text.slice(0, at)}${members.length ? ',' : ''}${indent}${JSON.stringify(key)}: ${value}${text.slice(at)}`;
}
