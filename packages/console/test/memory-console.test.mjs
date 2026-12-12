import assert from "node:assert/strict";
import test from "node:test";
import vm from 'node:vm';

import { getMemoryConsoleAsset, memoryConsolePaths } from "../src/index.mjs";

test("console exposes a self-contained review application without a build step", () => {
  assert.deepEqual(memoryConsolePaths(), [
    "/console",
    "/console/",
    "/console/app.js",
    "/console/styles.css",
    "/console/icon.svg",
  ]);
  const page = getMemoryConsoleAsset("/console/");
  assert.equal(page.contentType, "text/html; charset=utf-8");
  const html = page.content.toString("utf8");
  assert.match(html, /记忆审核台/u);
  assert.match(html, /已自动生效/u);
  assert.doesNotMatch(html, /尚未进入正式长期记忆|进入正式长期记忆前|准备写入/u);
  const application = getMemoryConsoleAsset("/console/app.js");
  assert.equal(application.contentType, 'text/javascript; charset=utf-8');
  const script = application.content.toString("utf8");
  assert.ok(application.content.length > 0);
  assert.match(script, /已自动生效，待按需审计复核或撤回/u);
  assert.doesNotMatch(script, /尚未进入正式长期记忆|进入正式长期记忆前/u);
  assert.equal(getMemoryConsoleAsset("/console/unknown"), null);
});

test('switching reviews preserves the new selection and draft when an old read or action finishes', async () => {
  const elements = new Map(), requests = new Map();
  const detail = id => ({ id, type: 'relation', title: `Candidate ${id}`, reviewState: 'pending', applied: true,
    permissions: { canAccept: true, canDismiss: true }, writePreview: {} });
  let draft = null;
  const element = selector => {
    if (selector === '#decision-reason') return draft;
    if (selector.startsWith('meta[')) return null;
    if (!elements.has(selector)) {
      const item = { value: selector === '#state-filter' ? 'pending' : '', addEventListener() {}, classList: { toggle() {} }, append() {} };
      let html = '';
      Object.defineProperty(item, 'innerHTML', { get: () => html, set: value => {
        html = value;
        if (selector === '#review-detail') draft = value.includes('id="decision-reason"') ? { value: '' } : null;
      } });
      elements.set(selector, item);
    }
    return elements.get(selector);
  };
  const context = vm.createContext({ URL, URLSearchParams, location: { href: 'http://console.test/' },
    sessionStorage: { getItem() { return ''; } }, setTimeout() {},
    document: { querySelector: element, querySelectorAll: () => [], createElement: () => ({ remove() {} }) },
    fetch: async (endpoint, options = {}) => {
      const key = `${options.method || 'GET'} ${endpoint}`;
      const result = requests.get(key);
      if (result) requests.delete(key);
      const data = result ? await result : String(endpoint).startsWith('/v1/review-console?')
        ? { agentId: 'owner', reviews: { items: [{ id: 'C', type: 'relation' }], total: 1 } }
        : detail(String(endpoint).split('/').at(-1));
      return { ok: true, json: async () => ({ status: 'success', data }) };
    } });
  const source = getMemoryConsoleAsset('/console/app.js').content.toString('utf8')
    .replace(/loadOverview\(\{ preserveSelection: false \}\);\s*$/u, '');
  vm.runInContext(`${source}\nglobalThis.review = { loadDetail, resolveSelected, state };`, context);
  const { review } = context;
  let rejectRead;
  requests.set('GET /v1/review-console/proposals/relation/A', new Promise((_, reject) => { rejectRead = reject; }));
  const oldRead = review.loadDetail('relation', 'A');
  await review.loadDetail('relation', 'B'); draft.value = 'Unsent B reason';
  rejectRead(new Error('Old A failed')); await oldRead;
  assert.match(element('#review-detail').innerHTML, /Candidate B/);
  assert.match(element('#review-detail').innerHTML, /当前结果已自动生效/);
  assert.match(element('#review-detail').innerHTML, /确认复核/);
  assert.doesNotMatch(element('#review-detail').innerHTML, /接受并写入|准备写入/);
  assert.equal(draft.value, 'Unsent B reason');
  await review.loadDetail('relation', 'A');
  let resolveAction;
  requests.set('POST /v1/high-level-proposals/relation/A/resolve', new Promise(resolve => { resolveAction = resolve; }));
  const oldAction = review.resolveSelected('accept');
  await review.loadDetail('relation', 'B'); draft.value = 'New B draft';
  resolveAction({ status: 'accepted' }); await oldAction;
  assert.equal(review.state.selected.id, 'B');
  assert.match(element('#review-detail').innerHTML, /Candidate B/);
  assert.equal(draft.value, 'New B draft');
});

test('console lists all 8 proposal types and shows accurate revoke labels for non-relation proposals', async () => {
  const expectedTypes = [
    'ingestion',
    'reported-state',
    'preference-state',
    'state-promotion',
    'structure',
    'relation',
    'event-continuity',
    'maintenance-failure',
  ];
  const html = getMemoryConsoleAsset('/console/').content.toString('utf8');
  const selectMatch = html.match(/<select id="type-filter"[^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(selectMatch);
  const optionValues = [...selectMatch[1].matchAll(/<option value="([^"]*)">/gu)]
    .map(match => match[1])
    .filter(Boolean);
  assert.deepEqual(optionValues, expectedTypes);

  const elements = new Map();
  const toasts = [];
  const element = selector => {
    if (selector === '#decision-reason') return { value: 'withdraw reason' };
    if (selector.startsWith('meta[')) return null;
    if (!elements.has(selector)) {
      const item = {
        value: selector === '#state-filter' ? 'accepted' : '',
        innerHTML: '',
        textContent: '',
        className: '',
        addEventListener() {},
        classList: { toggle() {} },
        append(node) { toasts.push(node.textContent); },
      };
      elements.set(selector, item);
    }
    return elements.get(selector);
  };
  const detailsByKey = new Map([
    ['preference-state:p1', {
      id: 'p1', type: 'preference-state', title: '抹茶偏好', reviewState: 'accepted', applied: true,
      permissions: { canAccept: false, canDismiss: false, canRevoke: true }, writePreview: {},
    }],
    ['structure:s1', {
      id: 's1', type: 'structure', title: '周末活动', reviewState: 'accepted', applied: true,
      permissions: { canAccept: false, canDismiss: false, canRevoke: true }, writePreview: {},
    }],
    ['relation:r1', {
      id: 'r1', type: 'relation', title: '因果关系', reviewState: 'accepted', applied: true,
      permissions: { canAccept: false, canDismiss: false, canRevoke: true }, writePreview: {},
    }],
  ]);
  const revokedEndpoints = [];
  const context = vm.createContext({
    URL,
    URLSearchParams,
    location: { href: 'http://console.test/' },
    sessionStorage: { getItem() { return ''; } },
    setTimeout() {},
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      createElement: () => ({ className: '', textContent: '', remove() {} }),
    },
    fetch: async (endpoint, options = {}) => {
      const target = String(endpoint);
      if (options.method === 'POST') {
        revokedEndpoints.push(target);
        return { ok: true, json: async () => ({ status: 'success', data: { status: 'revoked' } }) };
      }
      if (target.startsWith('/v1/review-console?')) {
        return { ok: true, json: async () => ({ status: 'success', data: { agentId: 'owner', reviews: { items: [], total: 0 } } }) };
      }
      const match = target.match(/\/v1\/review-console\/proposals\/([^/]+)\/([^/]+)$/u);
      const data = detailsByKey.get(`${decodeURIComponent(match[1])}:${decodeURIComponent(match[2])}`);
      return { ok: true, json: async () => ({ status: 'success', data }) };
    },
  });
  const source = getMemoryConsoleAsset('/console/app.js').content.toString('utf8')
    .replace(/loadOverview\(\{ preserveSelection: false \}\);\s*$/u, '');
  vm.runInContext(`${source}\nglobalThis.review = { TYPE_LABELS, loadDetail, resolveSelected };`, context);

  assert.deepEqual(Object.keys(context.review.TYPE_LABELS), expectedTypes);

  await context.review.loadDetail('preference-state', 'p1');
  assert.match(element('#review-detail').innerHTML, /data-action="revoke">撤回本次结果<\/button>/u);
  assert.doesNotMatch(element('#review-detail').innerHTML, /撤销关系/u);
  await context.review.resolveSelected('revoke');
  assert.equal(revokedEndpoints.at(-1), '/v1/high-level-proposals/preference-state/p1/revoke');
  assert.equal(toasts.at(-1), '已撤回本次结果');

  await context.review.loadDetail('structure', 's1');
  assert.match(element('#review-detail').innerHTML, /data-action="revoke">撤回本次结果<\/button>/u);
  await context.review.resolveSelected('revoke');
  assert.equal(toasts.at(-1), '已撤回本次结果');

  await context.review.loadDetail('relation', 'r1');
  assert.match(element('#review-detail').innerHTML, /data-action="revoke">撤销关系<\/button>/u);
  await context.review.resolveSelected('revoke');
  assert.equal(revokedEndpoints.at(-1), '/v1/high-level-proposals/relation/r1/revoke');
  assert.equal(toasts.at(-1), '关系已安全撤销');
});
