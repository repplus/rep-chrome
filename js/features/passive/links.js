// Finds URLs that responses mention, for the unrequested items of the site map
import { extractEndpoints } from '../extractors/endpoints.js';

const ASSET = /\.(css|jpe?g|png|gif|svg|webp|ico|bmp|tiff?|avif|woff2?|ttf|eot|otf|mp[34]|webm|wav)$/i;
const LINK_SELECTORS = [
    ['a[href], area[href], link[rel~="canonical"][href], link[rel~="alternate"][href]', 'href'],
    ['iframe[src], frame[src], script[src]', 'src']
];

function resolve(raw, base) {
    if (!raw || raw.trim() === '' || raw.trim().startsWith('#')) return null;
    try {
        const url = new URL(raw, base);
        url.hash = '';
        return /^https?:$/.test(url.protocol) && !ASSET.test(url.pathname) ? url.href : null;
    } catch (e) {
        return null;
    }
}

function linksFromHtml(body, pageUrl) {
    // DOMParser neither runs scripts nor loads resources
    const doc = new DOMParser().parseFromString(body, 'text/html');
    const base = resolve(doc.querySelector('base[href]')?.getAttribute('href'), pageUrl) || pageUrl;
    const links = [];

    for (const [selector, attribute] of LINK_SELECTORS) {
        doc.querySelectorAll(selector).forEach(element => {
            links.push({ method: 'GET', url: resolve(element.getAttribute(attribute), base) });
        });
    }
    doc.querySelectorAll('form').forEach(form => {
        const method = (form.getAttribute('method') || 'GET').toUpperCase();
        links.push({
            method: method === 'POST' ? 'POST' : 'GET',
            url: resolve(form.getAttribute('action') || pageUrl, base)
        });
    });
    return links;
}

function linksFromScript(body, scriptUrl, pageUrl) {
    // Paths in a script belong to the page that loads it, not to the CDN that hosts it
    const base = pageUrl || scriptUrl;
    return extractEndpoints(body)
        .filter(({ endpoint }) => !endpoint.includes('${'))
        .map(({ endpoint, method }) => ({ method, url: resolve(endpoint, base) }));
}

/**
 * @param {Object} page - { url, pageUrl, mime, body }
 * @returns {Array<{ method, url }>} Unique links
 */
export function findLinks({ url, pageUrl, mime, body }) {
    let links = [];
    if (mime.includes('html')) links = linksFromHtml(body, url);
    else if (mime.includes('javascript') || mime.includes('ecmascript')) links = linksFromScript(body, url, pageUrl);

    const unique = new Map();
    links.filter(link => link.url).forEach(link => unique.set(`${link.method} ${link.url}`, link));
    return [...unique.values()];
}
