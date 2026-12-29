// Site map: Burp-style target tree with a contents table above the request/response panes
import { state } from '../../core/state.js';
import { events, EVENT_NAMES } from '../../core/events.js';
import { matchesFilters } from '../../core/utils/request-filter.js';
import { copyToClipboard } from '../../core/utils/dom.js';
import { isInScope } from '../../core/utils/scope.js';
import { toRawRequest } from '../../network/request-sender.js';
import { getAnalysis, PASSIVE_UPDATED } from '../passive/index.js';
import { mergeFindings } from '../passive/checks.js';
import { selectRequest, showUnsentRequest } from '../../ui/request-editor.js';
import { proposeScopeRule } from '../scope/index.js';
import { testCapturedRequests } from '../access-control/index.js';
import {
    buildSiteMap, sortedChildren, walk, collectRequests, collectLinks, findNode,
    toRow, toLinkRow, toLinkRequest, sortRows, urlOfNode
} from './model.js';

const VIEW_KEY = 'rep_sidebar_view';
const HIDE_LINKS_KEY = 'rep_site_map_hide_links';
const REFRESH_DELAY = 150;
const MAX_ROWS = 1000; // Keep the table responsive on large captures

const COLUMNS = [
    { key: 'number', label: '#', numeric: true },
    { key: 'host', label: 'Host' },
    { key: 'method', label: 'Method' },
    { key: 'path', label: 'URL' },
    { key: 'params', label: 'Params' },
    { key: 'status', label: 'Status', numeric: true },
    { key: 'length', label: 'Length', numeric: true },
    { key: 'mime', label: 'MIME type' },
    { key: 'time', label: 'Time' }
];

const ICONS = {
    host: 'M12 2a10 10 0 100 20 10 10 0 000-20zm6.9 6h-2.9a15.6 15.6 0 00-1.4-3.6A8 8 0 0118.9 8zM12 4c.8 1.2 1.5 2.5 1.9 4h-3.800c.4-1.5 1.1-2.8 1.9-4zM4.3 14a8 8 0 010-4h3.300a16.5 16.5 0 000 4H4.300zm.8 2H8c.3 1.3.8 2.5 1.4 3.600A8 8 0 015.1 16zM8 8H5.100a8 8 0 014.3-3.600C8.8 5.5 8.3 6.7 8 8zm4 12c-.8-1.2-1.5-2.5-1.9-4h3.800c-.4 1.5-1.1 2.8-1.9 4zm2.3-6H9.700a14.7 14.7 0 010-4h4.600a14.7 14.7 0 010 4zm.3 5.600c.6-1.1 1.1-2.3 1.4-3.600h2.900a8 8 0 01-4.3 3.600zm1.8-5.600a16.5 16.5 0 000-4h3.300a8 8 0 010 4h-3.300z',
    folder: 'M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z',
    operation: 'M12 2l8.700 5v10L12 22l-8.700-5V7L12 2zm0 2.300L5.300 8.200v7.600l6.700 3.900 6.700-3.900V8.200L12 4.300zM12 9a3 3 0 110 6 3 3 0 010-6z',
    file: 'M6 2a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6H6zm7 7V3.500L18.5 9H13z'
};

let active = false;
let hosts = [];
let selectedId = null; // null = all hosts
let expanded = new Set();
let sort = { column: 'number', descending: false };
let visibleRows = [];
let visibleIssues = [];
let showIssues = false;
let refreshTimer = null;
let ui = {};

export function isSiteMapActive() {
    return active;
}

function createIcon(type) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', `site-map-icon ${type}`);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', ICONS[type]);
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
}

function createSpan(className, text) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    return span;
}

// --- Tree ---

function createTreeRow({ id, label, type, count, hasParams, level, expandable }) {
    const row = document.createElement('div');
    row.className = 'site-map-node';
    row.classList.toggle('unrequested', count === 0);
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', level);
    row.style.paddingLeft = `${8 + (level - 1) * 14}px`;
    row.dataset.id = id;
    row.title = (type === 'operation' ? `${urlOfNode(id)} ${label}` : id || label) + (count === 0 ? ' (not requested yet)' : '');

    const isOpen = expanded.has(id);
    if (expandable) row.setAttribute('aria-expanded', isOpen);
    row.appendChild(createSpan('site-map-toggle', expandable ? (isOpen ? '▼' : '▶') : ''));
    row.appendChild(createIcon(type));
    row.appendChild(createSpan('site-map-label', label));
    if (hasParams) row.appendChild(createSpan('site-map-params', '?'));
    row.appendChild(createSpan('site-map-count', count || ''));

    const isSelected = id === (selectedId ?? '');
    row.classList.toggle('selected', isSelected);
    row.setAttribute('aria-selected', isSelected);
    row.tabIndex = isSelected ? 0 : -1;
    return row;
}

function renderTree() {
    const hadFocus = ui.tree.contains(document.activeElement);
    const scrollTop = ui.tree.scrollTop;
    const fragment = document.createDocumentFragment();

    if (hosts.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = state.requests.length > 0
            ? 'No requests match your filter.'
            : 'Listening for requests...';
        fragment.appendChild(empty);
    } else {
        fragment.appendChild(createTreeRow({
            id: '', label: 'All hosts', type: 'host', level: 1, expandable: false,
            count: hosts.reduce((sum, host) => sum + host.count, 0)
        }));

        const addNode = (node, level) => {
            fragment.appendChild(createTreeRow({ ...node, level, expandable: node.children.size > 0 }));
            if (expanded.has(node.id)) {
                sortedChildren(node).forEach(child => addNode(child, level + 1));
            }
        };
        hosts.forEach(host => addNode(host, 1));
    }

    ui.tree.replaceChildren(fragment);
    ui.tree.scrollTop = scrollTop;
    if (hadFocus) ui.tree.querySelector('.site-map-node.selected')?.focus({ preventScroll: true });
}

function setExpanded(id, open) {
    if (open) expanded.add(id);
    else expanded.delete(id);
    renderTree();
}

function setBranchExpanded(node, open) {
    walk(node, n => {
        if (open && n.children.size > 0) expanded.add(n.id);
        else expanded.delete(n.id);
    });
}

function selectNode(id) {
    selectedId = id || null;
    renderTree();
    renderTable();
    ui.tableWrapper.scrollTop = 0;
    ui.tree.querySelector('.site-map-node.selected')?.scrollIntoView?.({ block: 'nearest' });
}

export function toggleAllSiteMapNodes() {
    const open = expanded.size === 0;
    hosts.forEach(host => setBranchExpanded(host, open));
    if (!open) expanded.clear();
    renderTree();
}

function handleTreeClick(e) {
    const row = e.target.closest('.site-map-node');
    if (!row) return;
    const { id } = row.dataset;

    if (e.target.closest('.site-map-toggle') && row.hasAttribute('aria-expanded')) {
        setExpanded(id, !expanded.has(id));
        return;
    }
    selectNode(id);
    ui.tree.querySelector('.site-map-node.selected')?.focus({ preventScroll: true });
}

function handleTreeKeydown(e) {
    const row = e.target.closest('.site-map-node');
    if (!row) return;
    const rows = [...ui.tree.querySelectorAll('.site-map-node')];
    const index = rows.indexOf(row);
    const { id } = row.dataset;
    const isOpen = row.getAttribute('aria-expanded') === 'true';
    const level = Number(row.getAttribute('aria-level'));
    let target = null;

    if (e.key === 'ArrowDown') target = rows[index + 1];
    else if (e.key === 'ArrowUp') target = rows[index - 1];
    else if (e.key === 'Home') target = rows[0];
    else if (e.key === 'End') target = rows[rows.length - 1];
    else if (e.key === 'ArrowRight') {
        if (isOpen) target = rows[index + 1];
        else if (row.hasAttribute('aria-expanded')) setExpanded(id, true);
    } else if (e.key === 'ArrowLeft') {
        if (isOpen) setExpanded(id, false);
        else target = rows.slice(0, index).reverse().find(r => Number(r.getAttribute('aria-level')) < level);
    } else return;

    e.preventDefault();
    if (target) selectNode(target.dataset.id);
}

// --- Tree context menu ---

function closeMenu() {
    ui.menu.hidden = true;
}

function openMenu(e) {
    const row = e.target.closest('.site-map-node');
    if (!row) return;
    e.preventDefault();
    selectNode(row.dataset.id);

    // Scope rules need a specific branch
    ui.menu.querySelectorAll('[data-needs-branch]').forEach(item => { item.hidden = selectedId === null; });
    ui.menu.hidden = false;
    // Keep the menu inside the panel
    ui.menu.style.left = `${Math.max(0, Math.min(e.clientX, window.innerWidth - ui.menu.offsetWidth))}px`;
    ui.menu.style.top = `${Math.max(0, Math.min(e.clientY, window.innerHeight - ui.menu.offsetHeight))}px`;
    ui.menu.querySelector('button').focus();
}

function handleMenuClick(e) {
    const action = e.target.closest('button')?.dataset.action;
    if (!action) return;
    closeMenu();

    const branches = selectedBranches();
    if (action === 'copy-urls') {
        const urls = [
            ...branches.flatMap(collectRequests).map(r => r.request.url),
            ...branches.flatMap(collectLinks).map(link => link.url)
        ];
        copyToClipboard([...new Set(urls)].join('\n'));
        return;
    }
    if (action === 'test-access') {
        testCapturedRequests(branches.flatMap(collectRequests));
        return;
    }
    if (action === 'include' || action === 'exclude') {
        proposeScopeRule(action, urlOfNode(selectedId));
        return;
    }
    branches.forEach(node => setBranchExpanded(node, action === 'expand'));
    renderTree();
}

// --- Contents table ---

function selectedBranches() {
    if (selectedId === null) return hosts;
    const node = findNode(hosts, selectedId);
    return node ? [node] : [];
}

function createTableRow(row) {
    const tr = document.createElement('tr');
    tr.tabIndex = -1;
    if (row.link) {
        tr.className = 'unrequested';
        tr.title = 'Not requested yet. Select to open it in the editor.';
    }

    COLUMNS.forEach(({ key, numeric }) => {
        const td = document.createElement('td');
        if (numeric) td.className = 'numeric';
        const value = row[key];

        if (key === 'method') {
            td.appendChild(createSpan(`req-method ${value}`, value));
        } else if (key === 'params') {
            td.textContent = value ? '✓' : '';
        } else if (key === 'time') {
            td.textContent = value ? new Date(value).toLocaleTimeString() : '';
        } else {
            td.textContent = value ?? '';
            if (key === 'path') {
                td.title = [value, row.operation].filter(Boolean).join('\n');
                if (row.operation) td.prepend(createSpan('site-map-operation', row.operation), ' ');
            }
            if (key === 'status' && value) td.classList.add(`site-map-status-${Math.floor(value / 100)}`);
        }
        tr.appendChild(td);
    });
    return tr;
}

function renderTable() {
    const hadFocus = ui.tbody.contains(document.activeElement);
    const numbers = new Map(state.requests.map((request, index) => [request, index + 1]));
    const branches = selectedBranches();
    const requests = branches.flatMap(collectRequests);
    const links = branches.flatMap(collectLinks);
    const rows = sortRows([
        ...requests.map(request => toRow(request, numbers.get(request))),
        ...links.map(toLinkRow)
    ], sort.column, sort.descending);
    visibleRows = rows.slice(0, MAX_ROWS);

    ui.tbody.replaceChildren(...visibleRows.map(createTableRow));
    ui.summary.textContent = rows.length > MAX_ROWS
        ? `First ${MAX_ROWS} of ${rows.length} items. Select a smaller branch to see the rest.`
        : `${requests.length} requested${links.length > 0 ? `, ${links.length} not requested` : ''}`;
    ui.location.textContent = selectedId?.replace('/#', ' ') ?? 'All hosts';

    ui.thead.querySelectorAll('th').forEach(th => {
        const isSorted = th.dataset.column === sort.column;
        th.setAttribute('aria-sort', isSorted ? (sort.descending ? 'descending' : 'ascending') : 'none');
    });
    renderIssues(requests);
    highlightSelectedRequest();
    if (hadFocus) ui.tbody.querySelector('tr.selected')?.focus({ preventScroll: true });
}

// --- Issues ---

function renderIssues(requests) {
    const issues = mergeFindings(requests
        .map(request => ({ request, ...getAnalysis(request) }))
        .filter(result => result.url));
    visibleIssues = issues.slice(0, MAX_ROWS);

    ui.issuesBody.replaceChildren(...visibleIssues.map(issue => {
        const tr = document.createElement('tr');
        tr.tabIndex = 0;
        const severity = document.createElement('td');
        severity.appendChild(createSpan(`issue-severity ${issue.severity}`, issue.severity));
        tr.appendChild(severity);
        [issue.title, issue.detail, issue.place, issue.requests.size].forEach(value => {
            const td = document.createElement('td');
            td.textContent = value;
            td.title = value;
            tr.appendChild(td);
        });
        return tr;
    }));
    ui.issuesTab.textContent = `Issues (${issues.length})`;
    ui.issuesEmpty.hidden = issues.length > 0;
}

function setContentsTab(issues) {
    showIssues = issues;
    ui.tableWrapper.hidden = showIssues;
    ui.issuesWrapper.hidden = !showIssues;
    [[ui.contentsTab, !showIssues], [ui.issuesTab, showIssues]].forEach(([tab, isActive]) => {
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-pressed', isActive);
    });
}

function openIssue(tr) {
    const issue = visibleIssues[tr.sectionRowIndex];
    const index = issue ? state.requests.indexOf(issue.request) : -1;
    if (index !== -1) selectRequest(index);
}

function highlightSelectedRequest() {
    [...ui.tbody.rows].forEach((tr, i) => {
        const isSelected = visibleRows[i].request !== null && visibleRows[i].request === state.selectedRequest;
        tr.classList.toggle('selected', isSelected);
        tr.setAttribute('aria-selected', isSelected);
        tr.tabIndex = isSelected ? 0 : -1;
    });
    // Keep the table reachable by keyboard when nothing is selected
    if (!ui.tbody.querySelector('tr.selected') && ui.tbody.rows[0]) ui.tbody.rows[0].tabIndex = 0;
}

function openRow(tr) {
    const row = visibleRows[tr.sectionRowIndex];
    if (row?.link) {
        const request = toLinkRequest(row.link, state.requests);
        showUnsentRequest(toRawRequest(request), request.url.startsWith('https:'));
        tr.focus({ preventScroll: true });
        return;
    }
    // Look the index up now: requests may have been removed since rendering
    const index = row ? state.requests.indexOf(row.request) : -1;
    if (index === -1) return;
    selectRequest(index);
    tr.focus({ preventScroll: true });
    tr.scrollIntoView?.({ block: 'nearest' });
}

function handleTableKeydown(e) {
    const tr = e.target.closest('tr');
    if (!tr) return;
    let target = null;
    if (e.key === 'ArrowDown') target = tr.nextElementSibling;
    else if (e.key === 'ArrowUp') target = tr.previousElementSibling;
    else if (e.key === 'Enter') target = tr;
    else return;
    e.preventDefault();
    if (target) openRow(target);
}

function setupTableHeader() {
    COLUMNS.forEach(({ key, label }) => {
        const th = document.createElement('th');
        th.scope = 'col';
        th.dataset.column = key;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.addEventListener('click', () => {
            sort = { column: key, descending: sort.column === key && !sort.descending };
            renderTable();
        });
        th.appendChild(button);
        ui.thead.appendChild(th);
    });
}

function setupContentsResize() {
    let resizing = false;

    ui.resizeHandle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        resizing = true;
        document.body.style.cursor = 'row-resize';
    });
    document.addEventListener('mousemove', (e) => {
        if (!resizing) return;
        const top = ui.contents.getBoundingClientRect().top;
        const max = ui.contents.parentElement.clientHeight - 150;
        ui.contents.style.height = `${Math.max(80, Math.min(e.clientY - top, max))}px`;
    });
    document.addEventListener('mouseup', () => {
        if (!resizing) return;
        resizing = false;
        document.body.style.cursor = '';
    });
}

// --- View ---

// Links from responses, limited to hosts that were visited or are explicitly in scope
function discoveredLinks(requests) {
    const filtered = state.selectedMethods.size > 0 || state.currentFilter !== 'all' || state.starFilterActive ||
        state.currentColorFilter !== 'all' || state.timelineFilterTimestamp !== null || (state.useRegex && state.currentSearchTerm !== '');
    if (!ui.showLinks.checked || filtered) return [];

    const origins = new Set(state.requests.map(r => getAnalysis(r)?.url?.origin));
    const term = state.currentSearchTerm.toLowerCase();
    // With a search term, the requests that mention a link may be filtered out themselves
    return (term ? state.requests : requests)
        .flatMap(request => getAnalysis(request)?.links || [])
        .filter(({ url }) => url.toLowerCase().includes(term) &&
            (state.scope.enabled ? isInScope(url, state.scope) : origins.has(new URL(url).origin)));
}

function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = null;
    const requests = state.requests.filter(request => matchesFilters(request, state));
    // A link is only "not requested" if no captured request has it, filtered out or not
    const requested = new Set(state.requests.map(r => r.request.url.split(/[?#]/)[0]));
    const links = discoveredLinks(requests).filter(({ url }) => !requested.has(url.split('?')[0]));
    hosts = buildSiteMap(requests, links);
    if (selectedId !== null && !findNode(hosts, selectedId)) selectedId = null;
    renderTree();
    renderTable();
}

function scheduleRefresh() {
    // Throttle, not debounce: the map must keep updating during constant traffic
    if (active && refreshTimer === null) refreshTimer = setTimeout(refresh, REFRESH_DELAY);
}

function setView(view) {
    active = view === 'site-map';
    localStorage.setItem(VIEW_KEY, view);
    ui.container.classList.toggle('site-map-active', active);
    [ui.requestsTab, ui.siteMapTab].forEach(tab => {
        const isActive = (tab === ui.siteMapTab) === active;
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-pressed', isActive);
    });
    if (active) refresh();
}

export function setupSiteMap() {
    ui = {
        container: document.querySelector('.container'),
        requestsTab: document.getElementById('requests-view-btn'),
        siteMapTab: document.getElementById('site-map-view-btn'),
        tree: document.getElementById('site-map-tree'),
        contents: document.getElementById('site-map-contents'),
        location: document.getElementById('site-map-location'),
        summary: document.getElementById('site-map-summary'),
        tableWrapper: document.querySelector('.site-map-table-wrapper'),
        thead: document.querySelector('#site-map-table thead tr'),
        tbody: document.querySelector('#site-map-table tbody'),
        resizeHandle: document.querySelector('.site-map-resize-handle'),
        menu: document.getElementById('site-map-menu'),
        contentsTab: document.getElementById('site-map-contents-tab'),
        issuesTab: document.getElementById('site-map-issues-tab'),
        issuesWrapper: document.getElementById('site-map-issues'),
        issuesBody: document.querySelector('#site-map-issues tbody'),
        issuesEmpty: document.getElementById('site-map-issues-empty'),
        showLinks: document.getElementById('site-map-show-links')
    };

    setupTableHeader();
    setupContentsResize();

    ui.requestsTab.addEventListener('click', () => setView('requests'));
    ui.siteMapTab.addEventListener('click', () => setView('site-map'));

    ui.tree.addEventListener('click', handleTreeClick);
    ui.tree.addEventListener('dblclick', (e) => {
        const row = e.target.closest('.site-map-node[aria-expanded]');
        if (row && !e.target.closest('.site-map-toggle')) setExpanded(row.dataset.id, !expanded.has(row.dataset.id));
    });
    ui.tree.addEventListener('keydown', handleTreeKeydown);
    ui.tree.addEventListener('contextmenu', openMenu);

    ui.menu.addEventListener('click', handleMenuClick);
    document.addEventListener('mousedown', (e) => {
        if (!ui.menu.contains(e.target)) closeMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeMenu();
    });

    ui.tbody.addEventListener('click', (e) => {
        const tr = e.target.closest('tr');
        if (tr) openRow(tr);
    });
    ui.tbody.addEventListener('keydown', handleTableKeydown);

    ui.contentsTab.addEventListener('click', () => setContentsTab(false));
    ui.issuesTab.addEventListener('click', () => setContentsTab(true));
    ui.issuesBody.addEventListener('click', (e) => {
        const tr = e.target.closest('tr');
        if (tr) openIssue(tr);
    });
    ui.issuesBody.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') openIssue(e.target.closest('tr'));
    });
    ui.showLinks.checked = localStorage.getItem(HIDE_LINKS_KEY) !== 'true';
    ui.showLinks.addEventListener('change', () => {
        localStorage.setItem(HIDE_LINKS_KEY, String(!ui.showLinks.checked));
        refresh();
    });
    setContentsTab(false);
    events.on(PASSIVE_UPDATED, scheduleRefresh);

    events.on(EVENT_NAMES.UI_UPDATE_REQUEST_LIST, scheduleRefresh);
    events.on(EVENT_NAMES.UI_CLEAR_ALL, scheduleRefresh);
    events.on(EVENT_NAMES.REQUEST_SELECTED, () => {
        if (active) highlightSelectedRequest();
    });

    setView(localStorage.getItem(VIEW_KEY) === 'site-map' ? 'site-map' : 'requests');
}
