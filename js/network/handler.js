// Request Handler Module - High-level orchestrator for sending requests
import { state, addToHistory } from '../core/state.js';
import { elements } from '../ui/main-ui.js';
import { events, EVENT_NAMES } from '../core/events.js';
import { parseRequest } from './capture.js';
import { sendRequest, ensureSendPermission, buildRedirectRequest, toRawRequest } from './request-sender.js';
import { formatRawResponse, getStatusClass } from './response-parser.js';
import { formatBytes } from '../core/utils/format.js';
import { renderDiff } from '../core/utils/misc.js';
import { highlightHTTP } from '../core/utils/network.js';
import { generateHexView } from '../ui/hex-view.js'
import { generateJsonView } from '../ui/json-view.js'
import { saveEditorState } from '../ui/request-editor.js';

export async function handleSendRequest() {
    const rawContent = elements.rawRequestInput.innerText;
    const useHttps = elements.useHttpsCheckbox.checked;

    // Save editor state before sending (preserve modifications)
    if (state.selectedRequest) {
        const requestIndex = state.requests.indexOf(state.selectedRequest);
        if (requestIndex !== -1) {
            saveEditorState(requestIndex);
        }
    }

    // Add to history
    addToHistory(rawContent, useHttps);
    events.emit(EVENT_NAMES.UI_UPDATE_HISTORY_BUTTONS);

    try {
        const request = parseRequest(rawContent, useHttps);
        showSendInfo([]);

        elements.resStatus.textContent = 'Sending...';
        elements.resStatus.className = 'status-badge';

        console.log('Sending request to:', request.url);

        const result = await sendRequest(request);
        showSendInfo(result.notices, getRedirect(request, result));

        elements.resTime.textContent = `${result.duration}ms`;
        elements.resSize.textContent = formatBytes(result.size);

        elements.resStatus.textContent = `${result.status} ${result.statusText}`;
        elements.resStatus.className = getStatusClass(result.status);

        // Format raw HTTP response
        const rawResponse = formatRawResponse(result);

        // Store current response
        state.currentResponse = rawResponse;
        
        // Save editor state (including response) after receiving response
        if (state.selectedRequest) {
            const requestIndex = state.requests.indexOf(state.selectedRequest);
            if (requestIndex !== -1) {
                saveEditorState(requestIndex);
            }
        }

        // Handle Diff Baseline
        if (!state.regularRequestBaseline) {
            state.regularRequestBaseline = rawResponse;
            elements.diffToggle.style.display = 'none';
        } else {
            elements.diffToggle.style.display = 'flex';
            if (elements.showDiffCheckbox && elements.showDiffCheckbox.checked) {
                elements.rawResponseDisplay.innerHTML = renderDiff(state.regularRequestBaseline, rawResponse);
            } else {
                elements.rawResponseDisplay.innerHTML = highlightHTTP(rawResponse);
            }
        }

        // If diff not enabled or first response
        if (!elements.showDiffCheckbox || !elements.showDiffCheckbox.checked || !state.regularRequestBaseline || state.regularRequestBaseline === rawResponse) {
            elements.rawResponseDisplay.innerHTML = highlightHTTP(rawResponse);
        }

        elements.rawResponseDisplay.style.display = 'block';
        elements.rawResponseDisplay.style.visibility = 'visible';

        // Update other tabs as well
        elements.rawResponseText.textContent = rawResponse;
        elements.hexResponseDisplay.textContent = generateHexView(rawResponse);
        elements.jsonResponseDisplay.innerHTML = '';
        elements.jsonResponseDisplay.appendChild(generateJsonView(rawResponse));

    } catch (err) {
        console.error('Request Failed:', err);

        if (err.code === 'permission') {
            showPermissionRequest();
        } else {
            showError(err);
        }
    }
}

function showPermissionRequest() {
    elements.resStatus.textContent = 'Permission Required';
    elements.resStatus.className = 'status-badge status-4xx';
    elements.resTime.textContent = '0ms';

    elements.rawResponseDisplay.innerHTML = `
        <div style="padding: 20px; text-align: center;">
            <h3 style="margin-top: 0;">Permission Required</h3>
            <p>To replay requests to any domain, Rep+ needs the <code>&lt;all_urls&gt;</code> permission.</p>
            <p>This permission is optional and only requested when you use this feature.</p>
            <button id="grant-perm-btn" class="primary-btn" style="margin-top: 10px;">Grant Permission & Retry</button>
        </div>
    `;
    elements.rawResponseDisplay.style.display = 'block';

    document.getElementById('grant-perm-btn').addEventListener('click', async () => {
        if (await ensureSendPermission()) {
            handleSendRequest();
        } else {
            elements.rawResponseDisplay.insertAdjacentHTML('beforeend',
                '<p style="color: var(--error-color); margin-top: 10px;">Permission denied.</p>');
        }
    });
}

/**
 * The request a redirect response points to, or null
 */
function getRedirect(request, result) {
    const location = result.headers.find(h => h.name.toLowerCase() === 'location')?.value;
    if (!location || result.status < 300 || result.status >= 400) return null;
    try {
        return buildRedirectRequest(request, result.status, location);
    } catch (e) {
        return null; // Not an HTTP address
    }
}

/**
 * Show what differs from the written request, and offer to follow a redirect
 */
function showSendInfo(notices, redirect = null) {
    const info = document.getElementById('send-info');
    info.replaceChildren(...notices.map(text => {
        const line = document.createElement('div');
        line.textContent = text;
        return line;
    }));

    if (redirect) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary-btn';
        button.textContent = 'Follow redirect';
        button.title = redirect.url;
        button.addEventListener('click', () => {
            const raw = toRawRequest(redirect);
            elements.useHttpsCheckbox.checked = redirect.url.startsWith('https:');
            events.emit(EVENT_NAMES.UI_UPDATE_REQUEST_CONTENT, { text: raw, highlighted: highlightHTTP(raw) });
            handleSendRequest();
        });
        info.appendChild(button);
    }
    info.hidden = !info.hasChildNodes();
}

// The notes belong to the last sent request, not to the next selected one
events.on(EVENT_NAMES.REQUEST_SELECTED, () => showSendInfo([]));
events.on(EVENT_NAMES.UI_CLEAR_ALL, () => showSendInfo([]));

function showError(err) {
    elements.resStatus.textContent = 'Error';
    elements.resStatus.className = 'status-badge status-5xx';
    elements.resTime.textContent = '0ms';
    elements.rawResponseDisplay.textContent = `Error: ${err.message}\n\nStack: ${err.stack}`;
    elements.rawResponseDisplay.style.display = 'block';
}
