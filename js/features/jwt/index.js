// JWT editor dialog: decode a token from the request, change it, sign it and put it back
import { elements } from '../../ui/main-ui.js';
import { replaceRequestContent } from '../../ui/request-editor.js';
import { copyToClipboard } from '../../core/utils/dom.js';
import {
    HMAC_HASHES, buildToken, decodeToken, describeTimes, findTokens, secretBytes, secretMatches, setAlg
} from './token.js';
import { isJson } from '../../core/utils/json-text.js';

let ui = {};
let original = null; // Decoded token that is being edited
let originalToken = '';
let result = '';
let updateId = 0;

const requestText = () => elements.rawRequestInput?.innerText || '';

function showError(message) {
    result = '';
    ui.error.textContent = message;
    ui.result.value = '';
    ui.status.textContent = '';
    ui.apply.disabled = ui.copy.disabled = true;
}

async function update() {
    const id = ++updateId;
    if (!original) return;
    const mode = ui.mode.value;
    const signs = Object.hasOwn(HMAC_HASHES, mode);
    ui.secretRow.hidden = !signs;
    ui.times.textContent = describeTimes(ui.payload.value);

    let token;
    let matches = null;
    try {
        const secret = signs ? secretBytes(ui.secret.value, ui.secretBase64.checked) : null;
        token = await buildToken(original, { header: ui.header.value, payload: ui.payload.value, mode, secret });
        if (signs) matches = await secretMatches(original, secret);
    } catch (e) {
        if (id === updateId) showError(e.message);
        return;
    }
    if (id !== updateId) return; // A newer edit is already being signed

    result = token;
    ui.result.value = token;
    // Broken JSON is allowed, it is a useful test, but should not happen unnoticed
    const broken = [['header', ui.header.value], ['payload', ui.payload.value]].filter(([, text]) => !isJson(text)).map(([name]) => name);
    ui.error.textContent = broken.length ? `The ${broken.join(' and ')} is not valid JSON and will be sent as typed.` : '';

    const changed = token !== originalToken;
    const inRequest = requestText().includes(originalToken);
    ui.copy.disabled = false;
    ui.apply.disabled = !changed || !inRequest;
    ui.status.textContent = matches === true ? 'This secret made the original signature.'
        : matches === false ? 'This secret did not make the original signature.'
        : !inRequest ? 'This token is not in the request, so it can only be copied.' : '';
}

function load(token) {
    updateId++;
    originalToken = token.trim();
    original = null;
    ui.header.value = ui.payload.value = ui.times.textContent = '';
    ui.mode.value = 'keep';
    ui.secretRow.hidden = true;
    ui.editor.disabled = true;
    if (!originalToken) {
        showError('No JWT found in the request. Paste one above.');
        return;
    }
    try {
        original = decodeToken(originalToken);
    } catch (e) {
        showError(e.message);
        return;
    }
    ui.editor.disabled = false;
    ui.header.value = original.header;
    ui.payload.value = original.payload;
    update();
}

function open(selectedText = '') {
    const tokens = findTokens(requestText());
    const selected = findTokens(selectedText)[0]?.token || selectedText.trim();
    ui.found.replaceChildren(...tokens.map(({ token, place }) => new Option(`${place}: ${token.slice(0, 12)}…${token.slice(-8)}`, token)));
    ui.found.hidden = tokens.length < 2;
    ui.token.value = selected || tokens[0]?.token || '';
    ui.found.value = ui.token.value;
    ui.secret.value = '';
    ui.secretBase64.checked = false;
    load(ui.token.value);
    ui.modal.style.display = 'block';
}

export function setupJwtEditor() {
    const byId = (id) => document.getElementById(id);
    ui = {
        modal: byId('jwt-modal'), found: byId('jwt-found'), token: byId('jwt-token'), editor: byId('jwt-editor'),
        header: byId('jwt-header'), payload: byId('jwt-payload'), times: byId('jwt-times'), mode: byId('jwt-mode'),
        secretRow: byId('jwt-secret-row'), secret: byId('jwt-secret'), secretBase64: byId('jwt-secret-base64'),
        result: byId('jwt-result'), error: byId('jwt-error'), status: byId('jwt-status'),
        copy: byId('jwt-copy-btn'), apply: byId('jwt-apply-btn')
    };

    byId('jwt-btn').addEventListener('click', () => open());
    byId('ctx-jwt-edit').addEventListener('click', () => {
        const text = elements.contextMenu.dataset.selectedText;
        elements.contextMenu.classList.remove('show');
        elements.contextMenu.style.visibility = 'hidden';
        open(text);
    });
    ui.found.addEventListener('change', () => {
        ui.token.value = ui.found.value;
        load(ui.token.value);
    });
    ui.token.addEventListener('input', () => load(ui.token.value));
    [ui.header, ui.payload, ui.secret, ui.secretBase64].forEach(input => input.addEventListener('input', update));
    ui.mode.addEventListener('change', () => {
        ui.header.value = setAlg(ui.header.value, ui.mode.value === 'keep' ? original.alg : ui.mode.value);
        update();
    });
    ui.copy.addEventListener('click', () => copyToClipboard(result, ui.copy));
    ui.apply.addEventListener('click', () => {
        replaceRequestContent(requestText().replaceAll(originalToken, () => result));
        ui.modal.style.display = 'none';
    });
}
