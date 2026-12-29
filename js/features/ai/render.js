// Turns AI output into safe HTML. The AI reads responses from the tested site, so its
// output is untrusted: an image URL alone would be enough to send data to another server.
import { escapeHtml } from '../../core/utils/dom.js';

const OPTIONS = {
    ALLOWED_TAGS: [
        'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'del', 's', 'sub', 'sup',
        'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'span', 'div'
    ],
    ALLOWED_ATTR: ['href', 'class', 'align', 'start'],
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false
};

let purifier = null;

function getPurifier() {
    if (purifier || !window.DOMPurify) return purifier;
    purifier = window.DOMPurify(window);
    // Only code-language classes, so output cannot borrow the look of the extension's own UI
    purifier.addHook('uponSanitizeAttribute', (node, data) => {
        if (data.attrName !== 'class') return;
        data.attrValue = data.attrValue.split(/\s+/).filter(name => /^(?:hljs|language-[\w+#-]+)$/.test(name)).join(' ');
        if (!data.attrValue) data.keepAttr = false;
    });
    purifier.addHook('afterSanitizeAttributes', (node) => {
        if (node.tagName !== 'A' || !node.hasAttribute('href')) return;
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
        // The link text may claim another destination
        node.setAttribute('title', node.getAttribute('href'));
    });
    return purifier;
}

const plainText = (text) => `<pre style="white-space: pre-wrap; font-family: sans-serif;">${escapeHtml(text)}</pre>`;

export function renderMarkdown(text) {
    const source = String(text ?? '');
    const purify = getPurifier();
    if (!purify?.isSupported || !window.marked?.parse) return plainText(source);
    try {
        return purify.sanitize(window.marked.parse(source), OPTIONS);
    } catch (e) {
        console.warn('Could not render AI output as Markdown:', e);
        return plainText(source);
    }
}

export function errorHtml(message) {
    return `<div style="color: var(--error-color); padding: 20px;">${escapeHtml(message)}</div>`;
}
