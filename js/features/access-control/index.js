// Access control test: replay requests as other users and compare the responses
import { state } from '../../core/state.js';
import { isInScope } from '../../core/utils/scope.js';
import { renderDiff } from '../../core/utils/misc.js';
import { parseRequest } from '../../network/capture.js';
import { sendRequest, ensureSendPermission } from '../../network/request-sender.js';
import { formatRawResponse } from '../../network/response-parser.js';
import { elements } from '../../ui/main-ui.js';
import { VERDICTS, parseHeaderLines, authHeaderNames, applyRole, judge } from './compare.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const NO_AUTH = { name: 'No auth', headers: [] };

let ui = {};
let requests = [];
let running = false;
let stopRequested = false;

// Roles live in the dialog only: session tokens are not written to disk
function addRole(name = '', headerText = '') {
    const role = ui.roleTemplate.content.firstElementChild.cloneNode(true);
    role.querySelector('.ac-role-name').value = name;
    role.querySelector('.ac-role-headers').value = headerText;
    role.querySelector('.ac-role-remove').addEventListener('click', () => {
        role.remove();
        updateSummary();
    });
    role.querySelector('.ac-role-current').addEventListener('click', () => {
        const names = authHeaderNames([]);
        const current = state.selectedRequest?.request.headers.filter(h => names.has(h.name.toLowerCase())) || [];
        if (current.length === 0) {
            showMessage('The selected request has no Cookie or Authorization header.');
            return;
        }
        role.querySelector('.ac-role-headers').value = current.map(h => `${h.name}: ${h.value}`).join('\n');
    });
    ui.roles.appendChild(role);
}

function readRoles() {
    const roles = [...ui.roles.children].map((element, index) => {
        const { headers, invalid } = parseHeaderLines(element.querySelector('.ac-role-headers').value);
        const name = element.querySelector('.ac-role-name').value.trim() || `Role ${index + 1}`;
        if (invalid.length > 0) throw new Error(`${name}: "${invalid[0]}" is not a "Name: value" header.`);
        return { name, headers };
    }).filter(role => role.headers.length > 0);

    return ui.noAuth.checked ? [...roles, NO_AUTH] : roles;
}

function requestsToTest() {
    return requests.filter(r => ui.unsafe.checked || SAFE_METHODS.has(r.method));
}

function showMessage(text) {
    ui.message.textContent = text;
}

function updateSummary() {
    const testing = requestsToTest().length;
    const skipped = requests.length - testing;
    ui.summary.textContent = `${testing} request${testing === 1 ? '' : 's'} to test` +
        (skipped > 0 ? `, ${skipped} skipped because they can change data` : '');
}

function open(items, includeUnsafe) {
    if (!running) {
        const seen = new Set();
        requests = items.filter(({ url, method, body }) => {
            const key = `${method} ${url}\n${body || ''}`;
            if (!isInScope(url, state.scope) || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        ui.unsafe.checked = includeUnsafe;
        ui.results.hidden = true;
        ui.detail.replaceChildren();
        showMessage(requests.length === 0 ? 'None of these requests are in scope.' : '');
        updateSummary();
    }
    if (ui.roles.children.length === 0) addRole();
    ui.modal.style.display = 'block';
}

/**
 * Test the request in the editor
 */
export function testCurrentRequest() {
    try {
        open([parseRequest(elements.rawRequestInput.innerText, elements.useHttpsCheckbox.checked)], true);
    } catch (e) {
        alert(`Select a request first. (${e.message})`);
    }
}

/**
 * Test captured requests, e.g. a site map branch
 */
export function testCapturedRequests(captured) {
    open(captured.map(({ request }) => ({
        url: request.url,
        method: request.method.toUpperCase(),
        headers: request.headers.filter(h => !h.name.startsWith(':')),
        body: request.postData?.text || null
    })), false);
}

async function send(request) {
    try {
        return await sendRequest(request);
    } catch (e) {
        return { error: e.message };
    }
}

function fillCell(cell, result, verdict, showDetail) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `ac-result ${verdict || ''}`;
    button.textContent = result.error
        ? VERDICTS.error
        : `${result.status} · ${result.size} B${verdict ? ` · ${VERDICTS[verdict]}` : ''}`;
    button.title = result.error || 'Show the response';
    button.addEventListener('click', showDetail);
    cell.replaceChildren(button);
}

function showDetail(title, result, baseline) {
    const heading = document.createElement('h4');
    heading.textContent = title;
    const content = document.createElement('div');

    if (result.error) {
        content.textContent = result.error;
    } else if (baseline && !baseline.error && baseline !== result) {
        content.innerHTML = renderDiff(formatRawResponse(baseline), formatRawResponse(result));
    } else {
        const pre = document.createElement('pre');
        pre.textContent = formatRawResponse(result);
        content.appendChild(pre);
    }
    ui.detail.replaceChildren(heading, content);
    ui.detail.scrollIntoView?.({ block: 'nearest' });
}

function renderHeader(roles) {
    const row = document.createElement('tr');
    ['Request', 'Original', ...roles.map(role => role.name)].forEach(text => {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = text;
        row.appendChild(th);
    });
    ui.thead.replaceChildren(row);
    ui.tbody.replaceChildren();
    ui.detail.replaceChildren();
    ui.results.hidden = false;
}

async function run(items, roles, delay) {
    const authNames = authHeaderNames(roles);
    const total = items.length * (roles.length + 1);
    let sent = 0;

    const sendNext = async (request) => {
        if (sent > 0) await new Promise(resolve => setTimeout(resolve, delay));
        if (stopRequested) return null;
        const result = await send(request);
        sent++;
        showMessage(`${sent} of ${total} sent`);
        return result;
    };

    for (const request of items) {
        const row = ui.tbody.insertRow();
        const { host, pathname, search } = new URL(request.url);
        const label = `${request.method} ${host}${pathname}${search}`;
        const labelCell = row.insertCell();
        labelCell.textContent = label;
        labelCell.title = label;
        const cells = [null, ...roles].map(() => row.insertCell());

        const baseline = await sendNext(request);
        if (!baseline) return;
        fillCell(cells[0], baseline, null, () => showDetail(`Original: ${label}`, baseline));

        for (const [index, role] of roles.entries()) {
            const result = await sendNext(applyRole(request, role, authNames));
            if (!result) return;
            let verdict = 'error';
            if (baseline.error) verdict = 'baseline';
            else if (!result.error) verdict = judge(baseline, result);
            fillCell(cells[index + 1], result, verdict, () => showDetail(`${role.name}: ${label}`, result, baseline));
        }
    }
}

async function start() {
    if (running) {
        stopRequested = true;
        return;
    }

    let roles;
    try {
        roles = readRoles();
    } catch (e) {
        showMessage(e.message);
        return;
    }
    const items = requestsToTest();
    if (items.length === 0) return showMessage('There is nothing to test.');
    if (roles.length === 0) return showMessage('Add headers for a role, or turn on "No auth".');
    if (!await ensureSendPermission()) return showMessage('Permission to send requests was not granted.');

    running = true;
    stopRequested = false;
    ui.startBtn.textContent = 'Stop';
    renderHeader(roles);
    try {
        await run(items, roles, Math.max(0, Number(ui.delay.value) || 0));
        showMessage(stopRequested ? 'Stopped.' : 'Done. Select a result to see the difference.');
    } finally {
        running = false;
        ui.startBtn.textContent = 'Start';
    }
}

export function setupAccessControl() {
    const byId = (id) => document.getElementById(id);
    ui = {
        modal: byId('access-control-modal'),
        roles: byId('ac-roles'),
        roleTemplate: byId('ac-role-template'),
        noAuth: byId('ac-no-auth'),
        unsafe: byId('ac-unsafe'),
        delay: byId('ac-delay'),
        summary: byId('ac-summary'),
        message: byId('ac-message'),
        startBtn: byId('ac-start-btn'),
        results: byId('ac-results'),
        thead: byId('ac-results').querySelector('thead'),
        tbody: byId('ac-results').querySelector('tbody'),
        detail: byId('ac-detail')
    };
    byId('access-control-btn').addEventListener('click', testCurrentRequest);
    byId('ac-add-role-btn').addEventListener('click', () => addRole());
    ui.unsafe.addEventListener('change', updateSummary);
    ui.startBtn.addEventListener('click', start);
}
