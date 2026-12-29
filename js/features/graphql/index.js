// GraphQL view of the request editor: the query and variables as separate, readable fields
import { state } from '../../core/state.js';
import { events, EVENT_NAMES } from '../../core/events.js';
import { highlightHTTP } from '../../core/utils/network.js';
import { isJson } from '../../core/utils/json-text.js';
import { elements } from '../../ui/main-ui.js';
import { switchRequestView } from '../../ui/request-editor.js';
import { formatGraphql } from './document.js';
import { describeItem, readRawRequest } from './request.js';

let ui = {};
let items = [];
let selected = 0;
let pending = {}; // Edits that are not in items yet
let shownText = null; // Request text the fields were filled from
let syncTimer = null;

// While the raw view is typed in, the hidden editor behind it loses its line breaks.
// Every other view leaves plain line breaks in it.
function editorText() {
    const inRaw = document.querySelector('.view-tab.active[data-pane="request"]')?.dataset.view === 'raw';
    return inRaw ? document.getElementById('raw-request-textarea').value : elements.rawRequestInput.innerText;
}
const isOpen = () => ui.tab.classList.contains('active');
const current = () => items[selected];

function showItem() {
    const item = current();
    ui.name.value = item.operationName;
    ui.query.value = item.query;
    ui.variables.value = item.variables;
    ui.name.disabled = ui.variables.disabled = Boolean(item.queryOnly);
    ui.format.disabled = !item.query;
    ui.error.textContent = '';
    ui.note.textContent = item.persisted
        ? item.query ? 'The request also has a persisted query id. The server may use that and ignore a changed query.'
            : `The query is stored on the server (${item.persisted.slice(0, 16)}). Only its id is sent.`
        : '';
}

function showOperations() {
    selected = Math.min(selected, items.length - 1);
    ui.operation.replaceChildren(...items.map((item, i) => new Option(`${i + 1}. ${describeItem(item)}`, i)));
    ui.operation.value = selected;
    ui.operation.hidden = items.length < 2;
}

// Follow the editor: another request, undo, or a change made elsewhere
function sync() {
    clearTimeout(syncTimer);
    syncTimer = null;
    const text = editorText();
    if (text === shownText) return;
    items = readRawRequest(text);
    shownText = text;
    pending = {};
    ui.tab.hidden = items.length === 0;
    if (items.length) {
        showOperations();
        showItem();
    } else if (isOpen()) {
        switchRequestView('pretty');
    }
}

function scheduleSync() {
    if (syncTimer === null) syncTimer = setTimeout(sync, 100);
}

function write(name, value) {
    pending[name] = value;
    const text = current().write(pending);
    events.emit(EVENT_NAMES.UI_UPDATE_REQUEST_CONTENT, { text, highlighted: highlightHTTP(text) });
    shownText = editorText();
    // A half-typed query is not GraphQL yet. Until it is, changes collect on top of the last text that was.
    const updated = readRawRequest(text);
    if (updated.length !== items.length) return;
    items = updated;
    pending = {};
}

function selectOperation() {
    if (Object.keys(pending).length) {
        ui.operation.value = selected;
        ui.error.textContent = 'Finish the query first. It is not valid GraphQL yet.';
        return;
    }
    selected = Number(ui.operation.value);
    showItem();
}

function handleVariables() {
    const { value } = ui.variables;
    // Broken JSON here would break the whole body and hide which part is the query
    if (value.trim() && !isJson(value)) {
        ui.error.textContent = 'The variables are not valid JSON yet, so this change is not in the request. To send broken JSON, edit it in Pretty.';
        return;
    }
    ui.error.textContent = '';
    write('variables', value);
}

// One undo step per field edit, like the other editors
function saveUndoStep() {
    const text = editorText();
    if (state.undoStack.at(-1) === text) return;
    state.undoStack.push(text);
    state.redoStack = [];
    events.emit(EVENT_NAMES.UI_UPDATE_HISTORY_BUTTONS);
}

export function setupGraphqlView() {
    const byId = (id) => document.getElementById(id);
    ui = {
        tab: document.querySelector('.view-tab[data-view="graphql"]'), operation: byId('graphql-operation'), name: byId('graphql-name'),
        query: byId('graphql-query'), variables: byId('graphql-variables'), format: byId('graphql-format-btn'),
        note: byId('graphql-note'), error: byId('graphql-error')
    };

    ui.operation.addEventListener('change', selectOperation);
    ui.name.addEventListener('input', () => write('operationName', ui.name.value));
    ui.query.addEventListener('input', () => write('query', ui.query.value));
    ui.variables.addEventListener('input', handleVariables);
    [ui.name, ui.query, ui.variables].forEach(input => input.addEventListener('change', saveUndoStep));
    ui.format.addEventListener('click', () => {
        ui.query.value = formatGraphql(ui.query.value);
        write('query', ui.query.value);
        saveUndoStep();
    });

    new MutationObserver(scheduleSync).observe(elements.rawRequestInput, { childList: true, characterData: true, subtree: true });
    events.on(EVENT_NAMES.UI_VIEW_SWITCHED, ({ pane, view }) => {
        // Runs before the switch, wait until the editor has the text of the view that was left
        if (pane === 'request' && view === 'graphql') queueMicrotask(sync);
    });
    ui.tab.hidden = true;
}
