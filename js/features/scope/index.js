// Target scope: settings dialog and helpers for features that need a scope check
import { state } from '../../core/state.js';
import { events, EVENT_NAMES } from '../../core/events.js';
import { parseRules, isInScope } from '../../core/utils/scope.js';
import { parseRequest } from '../../network/capture.js';
import { elements } from '../../ui/main-ui.js';

const STORAGE_KEY = 'rep_scope';
let ui = {};

function loadScope() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (saved && Array.isArray(saved.include) && Array.isArray(saved.exclude)) {
            state.scope = { enabled: saved.enabled === true, include: saved.include, exclude: saved.exclude };
        }
    } catch (e) {
        console.warn('Ignoring invalid saved scope:', e);
    }
}

function updateButton() {
    ui.button.textContent = state.scope.enabled ? 'Scope: on' : 'Scope: off';
    ui.button.classList.toggle('active', state.scope.enabled);
}

function applyScope(scope) {
    state.scope = scope;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(scope));
    updateButton();
    events.emit(EVENT_NAMES.UI_UPDATE_REQUEST_LIST);
}

export function openScopeDialog(scope = state.scope) {
    ui.enabled.checked = scope.enabled;
    ui.include.value = scope.include.join('\n');
    ui.exclude.value = scope.exclude.join('\n');
    ui.error.textContent = '';
    ui.modal.style.display = 'block';
    ui.include.focus();
}

function save() {
    const include = parseRules(ui.include.value);
    const exclude = parseRules(ui.exclude.value);
    const invalid = [...include.invalid, ...exclude.invalid];

    if (invalid.length > 0) {
        ui.error.textContent = `Invalid rule: ${invalid.join(', ')}`;
        return;
    }
    if (ui.enabled.checked && include.rules.length === 0) {
        ui.error.textContent = 'Add at least one include rule, or turn scope off.';
        return;
    }
    applyScope({ enabled: ui.enabled.checked, include: include.rules, exclude: exclude.rules });
    ui.modal.style.display = 'none';
}

/**
 * Open the dialog with a rule added, so the user can review it before saving
 * @param {'include'|'exclude'} list
 */
export function proposeScopeRule(list, rule) {
    openScopeDialog({
        ...state.scope,
        enabled: true,
        [list]: [...new Set([...state.scope[list], rule])]
    });
}

/**
 * Whether the request on screen may be shared with an AI provider.
 * Checks both the captured request and the edited text.
 */
export function confirmAiScope() {
    const urls = [];
    if (state.selectedRequest) urls.push(state.selectedRequest.request.url);
    try {
        urls.push(parseRequest(elements.rawRequestInput.innerText, elements.useHttpsCheckbox.checked).url);
    } catch (e) {
        // The editor does not hold a complete request
    }
    if (urls.every(url => isInScope(url, state.scope))) return true;
    alert('This request is out of scope, so it was not sent to the AI provider.');
    return false;
}

export function setupScope() {
    ui = {
        button: document.getElementById('scope-btn'),
        modal: document.getElementById('scope-modal'),
        enabled: document.getElementById('scope-enabled'),
        include: document.getElementById('scope-include'),
        exclude: document.getElementById('scope-exclude'),
        error: document.getElementById('scope-error'),
        saveBtn: document.getElementById('scope-save-btn')
    };
    loadScope();
    updateButton();
    ui.button.addEventListener('click', () => openScopeDialog());
    ui.saveBtn.addEventListener('click', save);

    // Keep other open panels on the same scope
    window.addEventListener('storage', (e) => {
        if (e.key !== STORAGE_KEY) return;
        loadScope();
        updateButton();
        events.emit(EVENT_NAMES.UI_UPDATE_REQUEST_LIST);
    });
}
