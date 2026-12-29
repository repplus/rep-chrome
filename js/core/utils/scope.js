// Target scope rules, e.g. "example.com", "*.example.com", "https://example.com:8443/api"

const RULE = /^(?:(https?):\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9*_.-]+)(?::(\d+))?(\/\S*)?$/i;
const compiled = new Map();

function toPattern(text) {
    return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
}

function compile(rule) {
    if (compiled.has(rule)) return compiled.get(rule);

    const match = rule.match(RULE);
    let result = null;
    if (match) {
        const [, scheme, host, port, path] = match;
        // "/api" covers "/api", "/api/x" and "/api?x", but not "/apix"
        const pathEnd = !path || /[/*]$/.test(path) ? '' : '(?:[/?]|$)';
        result = {
            protocol: scheme ? `${scheme.toLowerCase()}:` : null,
            host: new RegExp(`^${toPattern(host)}$`, 'i'),
            port: port || null,
            path: path ? new RegExp(`^${toPattern(path)}${pathEnd}`) : null
        };
    }
    compiled.set(rule, result);
    return result;
}

function matchesRule(url, rule) {
    const compiledRule = compile(rule);
    if (!compiledRule) return false;
    const { protocol, host, port, path } = compiledRule;
    const urlPort = url.port || (url.protocol === 'https:' ? '443' : '80');

    return (!protocol || protocol === url.protocol) &&
        host.test(url.hostname) &&
        (!port || port === urlPort) &&
        (!path || path.test(url.pathname + url.search));
}

/**
 * Split textarea content into rules, one per line
 * @returns {{ rules: string[], invalid: string[] }}
 */
export function parseRules(text) {
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
    return {
        rules: [...new Set(lines)],
        invalid: lines.filter(line => !compile(line))
    };
}

/**
 * Exclude rules win over include rules. Everything is in scope while scope is off.
 */
export function isInScope(rawUrl, scope) {
    if (!scope || !scope.enabled) return true;

    let url;
    try {
        url = new URL(rawUrl);
    } catch (e) {
        return false;
    }
    return scope.include.some(rule => matchesRule(url, rule)) &&
        !scope.exclude.some(rule => matchesRule(url, rule));
}
