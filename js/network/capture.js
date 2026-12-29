// Network Operations

export function setupNetworkListener(onRequestCaptured) {
    // Get the current page URL once at setup
    let currentPageUrl = '';
    if (chrome.devtools && chrome.devtools.inspectedWindow) {
        chrome.devtools.inspectedWindow.eval('window.location.href', (result, isException) => {
            if (!isException && result) {
                currentPageUrl = result;
            }
        });
    }

    // Update page URL when navigation occurs
    chrome.devtools.network.onNavigated.addListener((url) => {
        currentPageUrl = url;
    });

    chrome.devtools.network.onRequestFinished.addListener((request) => {
        // Filter out data URLs or extension schemes
        if (!request.request.url.startsWith('http')) return;

        // Filter out Chrome extension requests
        // Extension IDs are 32-character alphanumeric strings
        const extensionIdPattern = /^[a-z]{32}$/i;
        try {
            const urlObj = new URL(request.request.url);
            const hostname = urlObj.hostname.toLowerCase();
            
            // Check if hostname is an extension ID (32 alphanumeric chars)
            // or contains chrome-extension:// scheme
            if (extensionIdPattern.test(hostname) || 
                request.request.url.startsWith('chrome-extension://') ||
                request.request.url.startsWith('chrome://') ||
                request.request.url.startsWith('moz-extension://')) {
                return;
            }
        } catch (e) {
            // If URL parsing fails, continue with other checks
        }

        // Filter out static resources (JS, CSS, images, fonts, etc.)
        const url = request.request.url.toLowerCase();
        const staticExtensions = [
            '.css', '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.ico',
            '.woff', '.woff2', '.ttf', '.eot', '.otf',
            '.mp4', '.webm', '.mp3', '.wav',
            '.pdf'
        ];

        // Check if URL ends with any static extension
        const isStatic = staticExtensions.some(ext => {
            return url.endsWith(ext) || url.includes(ext + '?');
        });

        if (isStatic) {
            // console.log('Skipping static resource:', request.request.url);
            return;
        }

        // Store the capture time for relative time display
        request.capturedAt = Date.now();

        // Store the page URL that this request belongs to
        // Filter out requests from extension contexts
        const pageUrl = currentPageUrl || request.request.url;
        
        // Skip if pageUrl is from an extension (chrome-extension:// or extension ID hostname)
        try {
            const pageUrlObj = new URL(pageUrl);
            const pageHostname = pageUrlObj.hostname.toLowerCase();
            if (extensionIdPattern.test(pageHostname) || 
                pageUrl.startsWith('chrome-extension://') ||
                pageUrl.startsWith('chrome://') ||
                pageUrl.startsWith('moz-extension://')) {
                return;
            }
        } catch (e) {
            // If URL parsing fails, continue
        }
        
        request.pageUrl = pageUrl;

        // Fetch response content so we can show it without switching tabs
        request.getContent((body, encoding) => {
            const responseStatus = request.response?.status || request.response?.statusCode || '';
            const responseStatusText = request.response?.statusText || '';
            const responseHeaders = request.response?.headers || [];

            const enhancedRequest = {
                ...request,
                responseBody: body || '',
                responseEncoding: encoding || '',
                responseStatus,
                responseStatusText,
                responseHeaders
            };

            onRequestCaptured(enhancedRequest);
        });
    });
}

/**
 * Parse raw HTTP text from the editor. Nothing is dropped except HTTP/2 pseudo-headers.
 * An absolute URL in the request line sets the server, so Host can differ from it.
 * @returns {{ url: string, method: string, headers: Array<{name, value}>, body: string|null }}
 */
export function parseRequest(rawContent, useHttps) {
    const lines = rawContent.split('\n');

    // Parse Request Line
    const [method, path] = lines[0].trim().split(/\s+/);
    if (!method || !path) {
        throw new Error('Invalid Request Line. Format: METHOD PATH HTTP/1.1');
    }

    // Split Headers and Body
    const blankLine = lines.findIndex((line, i) => i > 0 && line.trim() === '');
    const headerLines = lines.slice(1, blankLine === -1 ? undefined : blankLine);
    const body = blankLine === -1 ? '' : lines.slice(blankLine + 1).join('\n');

    const headers = [];
    for (const line of headerLines) {
        const colonIndex = line.indexOf(':');
        const name = line.substring(0, colonIndex).trim();
        // No name: not a header, or an HTTP/2 pseudo-header such as ":path"
        if (name) headers.push({ name, value: line.substring(colonIndex + 1).trim() });
    }

    let url = path;
    if (!/^https?:\/\//i.test(path)) {
        const host = headers.find(h => h.name.toLowerCase() === 'host')?.value;
        if (!host) {
            throw new Error('Host header is missing!');
        }
        url = `${useHttps ? 'https' : 'http'}://${host}${path.startsWith('/') ? '' : '/'}${path}`;
    }

    return { url, method: method.toUpperCase(), headers, body: body || null };
}
