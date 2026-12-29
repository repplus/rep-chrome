// Request filter matching, shared by the request list and the site map
import { getHostname } from './network.js';
import { isInScope } from './scope.js';

const NON_XHR_TYPES = [
    'image/', 'font/', 'text/html', 'text/plain', 'text/xml',
    'application/font', 'application/x-font'
];

const NON_XHR_EXTENSIONS = [
    '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.ico', '.bmp',
    '.woff', '.woff2', '.ttf', '.eot', '.otf',
    '.txt', '.xml', '.html', '.htm'
];

// XHR filter: exclude images, fonts, and text files based on Content-Type and extension
function looksLikeXhr(request) {
    const urlLower = request.request.url.toLowerCase();
    const header = (request.response?.headers || []).find(h => h.name.toLowerCase() === 'content-type');
    const contentType = header ? header.value.toLowerCase() : '';

    return !NON_XHR_TYPES.some(type => contentType.includes(type)) &&
        !NON_XHR_EXTENSIONS.some(ext => urlLower.endsWith(ext) || urlLower.includes(ext + '?'));
}

function matchesSearch(request, filters) {
    const term = filters.currentSearchTerm;
    if (term === '') return true;

    const url = request.request.url;
    const fields = [
        url,
        request.request.method.toUpperCase(),
        getHostname(url),
        (request.request.headers || []).map(h => `${h.name}: ${h.value} `).join(''),
        request.request.postData?.text || '',
        typeof request.name === 'string' ? request.name : ''
    ];

    if (filters.useRegex) {
        const regex = new RegExp(term);
        return fields.some(field => regex.test(field));
    }
    const termLower = term.toLowerCase();
    return fields.some(field => field.toLowerCase().includes(termLower));
}

function matchesMethod(request, filters) {
    const method = request.request.method.toUpperCase();

    // Multi-select method filter
    if (filters.selectedMethods && filters.selectedMethods.size > 0) {
        return filters.selectedMethods.has(method) ||
            (filters.selectedMethods.has('XHR') && looksLikeXhr(request));
    }

    // Legacy single-select filter support (for backward compatibility)
    if (filters.currentFilter === 'all') return true;
    if (filters.currentFilter === 'starred') return request.starred;
    if (filters.currentFilter === 'XHR') return looksLikeXhr(request);
    return method === filters.currentFilter;
}

/**
 * Whether the search term is an invalid regular expression
 */
export function hasRegexError(filters) {
    if (!filters.useRegex || !filters.currentSearchTerm) return false;
    try {
        new RegExp(filters.currentSearchTerm);
        return false;
    } catch (e) {
        return true;
    }
}

/**
 * Check a request against all active filters (AND logic)
 * @param {Object} request - Captured request
 * @param {Object} filters - Filter fields of the app state
 * @returns {boolean}
 */
export function matchesFilters(request, filters) {
    if (hasRegexError(filters)) return false;

    return Boolean(
        isInScope(request.request.url, filters.scope) &&
        matchesSearch(request, filters) &&
        matchesMethod(request, filters) &&
        (!filters.starFilterActive || request.starred === true) &&
        (filters.currentColorFilter === 'all' || request.color === filters.currentColorFilter) &&
        (filters.timelineFilterTimestamp === null || request.capturedAt <= filters.timelineFilterTimestamp)
    );
}
