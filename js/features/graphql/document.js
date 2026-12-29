// GraphQL query text: list its operations and lay it out readably

const TOKEN = /"""(?:\\"""|[^])*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*|\.\.\.|[A-Za-z_]\w*|-?\d[\w.+-]*|[^\s\ufeff]/g;
const NAME = /^[A-Za-z_]/;

export function looksLikeGraphql(text) {
    return typeof text === 'string' && /^(?:\s|\ufeff|#[^\n]*(?:\n|$))*(?:\{|(?:query|mutation|subscription|fragment)\b[^{]*\{)/.test(text);
}

/** @returns {Array<{ type: string, name: string, fields: string[] }>} */
export function listOperations(text) {
    const tokens = (text.match(TOKEN) || []).filter(token => token !== ',' && token[0] !== '#');
    const operations = [];
    let current = null;
    let braces = 0;
    let parens = 0;
    tokens.forEach((token, i) => {
        if (token === '(') parens++;
        else if (token === ')') parens--;
        if (parens > 0) return;

        if (token === '{') {
            if (braces === 0 && !current) operations.push(current = { type: 'query', name: '', fields: [] });
            braces++;
        } else if (token === '}') {
            braces--;
            if (braces === 0) current = null;
        } else if (braces === 0 && !current && NAME.test(token)) {
            current = { type: token, name: NAME.test(tokens[i + 1] || '') ? tokens[i + 1] : '', fields: [] };
            if (token !== 'fragment') operations.push(current);
        } else if (braces === 1 && NAME.test(token) && tokens[i + 1] !== ':') {
            const before = tokens[i - 1];
            if (before === '@' || before === '...' || (before === 'on' && tokens[i - 2] === '...')) return;
            current?.fields.push(token);
        }
    });
    return operations;
}

/** Only whitespace and optional commas change. */
export function formatGraphql(text) {
    const tokens = text.match(TOKEN) || [];
    let out = '';
    let depth = 0;
    let parens = 0;
    let before = '';
    let beforeThat = '';
    const newline = () => { out = out.replace(/[ \t]+$/, '') + '\n' + '  '.repeat(depth); };

    for (const token of tokens) {
        if (parens > 0) {
            if (before[0] === '#') newline();
            else if (!/^[([{$@!]$/.test(before) && !/^[)\]}:!,]$/.test(token) || before === ',' || (before === '!' && /^[$@=]$/.test(token))) out += ' ';
            out += token;
        } else if (token === ',') {
            continue;
        } else if (token === '}') {
            depth--;
            newline();
            out += token;
        } else {
            const joined = before === '@' || before === '$' || token === '(' || token === ':' || (before === '...' && token !== 'on' && token !== '@' && token !== '{');
            const sameLine = before === ':' || before === '...' || token === '@' || token === '{' || (before === 'on' && beforeThat === '...');
            if (before[0] === '#') newline();
            else if (before === '}' && depth === 0) out += '\n\n';
            else if (before === '' || joined) { /* no space */ }
            else if (before === '{' || (depth > 0 && !sameLine)) newline();
            else out += ' ';
            out += token;
            if (token === '{') depth++;
        }
        if (token === '(') parens++;
        else if (token === ')') parens--;
        beforeThat = before;
        before = token;
    }
    return out;
}
