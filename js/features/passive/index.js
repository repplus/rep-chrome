// Passive analysis: runs once per captured request, in small steps, without network traffic
import { state } from '../../core/state.js';
import { events, EVENT_NAMES } from '../../core/events.js';
import { findLinks } from './links.js';
import { runChecks } from './checks.js';

export const PASSIVE_UPDATED = 'passive:updated';

const MAX_BODY_LENGTH = 3000000;
const STEP_MS = 12; // Work per step, so the panel stays responsive
const EMPTY = { url: null, findings: [], links: [] };

const results = new WeakMap(); // Results disappear together with their requests
let scheduled = false;

function analyze(request) {
    let url;
    try {
        url = new URL(request.request.url);
    } catch (e) {
        return EMPTY;
    }
    const responseHeaders = request.response?.headers || request.responseHeaders || [];
    const contentType = responseHeaders.find(h => h.name.toLowerCase() === 'content-type')?.value;
    const mime = (contentType || request.response?.content?.mimeType || '').toLowerCase();
    const isText = request.responseEncoding !== 'base64';
    const body = isText ? (request.responseBody ?? request.response?.content?.text ?? '').slice(0, MAX_BODY_LENGTH) : '';

    return {
        url,
        findings: runChecks({
            url, mime, body, responseHeaders,
            status: Number(request.responseStatus || request.response?.status) || 0,
            requestHeaders: request.request.headers || [],
            requestBody: request.request.postData?.text || ''
        }),
        links: body ? findLinks({ url: url.href, pageUrl: request.pageUrl, mime, body }) : []
    };
}

function runStep() {
    scheduled = false;
    const deadline = performance.now() + STEP_MS;
    let changed = false;

    for (const request of state.requests) {
        if (results.has(request)) continue;
        if (performance.now() > deadline) {
            schedule();
            break;
        }
        try {
            results.set(request, analyze(request));
        } catch (e) {
            console.error('Passive analysis failed for', request.request?.url, e);
            results.set(request, EMPTY);
        }
        changed = true;
    }
    if (changed) events.emit(PASSIVE_UPDATED);
}

function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(runStep, 30);
}

/**
 * Analysis result of a request, or null while it is waiting
 */
export function getAnalysis(request) {
    return results.get(request) || null;
}

export function setupPassiveAnalysis() {
    events.on(EVENT_NAMES.REQUEST_RENDERED, schedule);
}
