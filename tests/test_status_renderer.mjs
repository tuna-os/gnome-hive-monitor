import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const source = await readFile(new URL('../statusRenderer.js', import.meta.url), 'utf8');
const {renderStatus, formatAgo} = await import(`data:text/javascript,${encodeURIComponent(source)}`);

// GJS strings have .format(); emulate it for %s and %d.
const format = (template, args) => {
    let i = 0;
    return String(template).replace(/%[sd]/g, () => String(args[i++]));
};
// Install the same on String.prototype, as GJS does.
String.prototype.format = function (...args) { return format(this, args); };
const tr = text => text;
const now = Date.parse('2026-01-01T12:00:00Z');
const opts = {showCounts: true, gettext: tr, now};
const base = {mode: 'idle', issues: 3, prs: 2, running: 4, paused: 0};

let v = renderStatus(base, opts);
assert.equal(v.label, 'IDLE 3/2');
assert.equal(v.status, 'IDLE — 3 issues, 2 PRs');
assert.equal(v.detail, '4 agents running');
assert.equal(v.icon, 'system-run-symbolic');
assert.equal(v.capacity, 'Capacity status is unknown');

assert.equal(renderStatus(base, {...opts, showCounts: false}).label, 'IDLE');

// Paused agents warn and appear in the detail.
v = renderStatus({...base, paused: 1}, opts);
assert.equal(v.icon, 'dialog-warning-symbolic');
assert.equal(v.detail, '4 agents running, 1 paused');

// Missing fields fall back to defaults.
v = renderStatus({}, opts);
assert.equal(v.label, '? 0/0');
assert.equal(v.detail, '0 agents running');

// Malformed fields never reach the panel: counts fall back to 0, mode to '?'.
const assertClean = view => {
    for (const [key, text] of Object.entries(view))
        assert.doesNotMatch(text, /NaN|undefined|Infinity|\[object/i, key);
};
for (const bad of ['abc', '5', {a: 1}, [], [7], true, null, undefined,
    NaN, Infinity, -Infinity, -5, 1.5, 1e21]) {
    v = renderStatus({mode: 'idle', issues: bad, prs: bad, running: bad, paused: bad}, opts);
    assertClean(v);
    assert.equal(v.label, 'IDLE 0/0');
    assert.equal(v.status, 'IDLE — 0 issues, 0 PRs');
    assert.equal(v.detail, '0 agents running');
    assert.equal(v.icon, 'system-run-symbolic');
}
for (const bad of [{a: 1}, ['idle'], 7, true, null, undefined, NaN, Infinity]) {
    v = renderStatus({...base, mode: bad}, opts);
    assertClean(v);
    assert.equal(v.label, '? 3/2');
    assert.equal(v.status, '? — 3 issues, 2 PRs');
}
for (const bad of [{a: 1}, ['x'], 7, true, Infinity]) {
    v = renderStatus({...base, last_eval: bad}, opts);
    assertClean(v);
    assert.equal(v.detail, '4 agents running');
}

// An over-long mode is capped at 16 characters, after uppercasing and
// without splitting a surrogate pair.
for (const [mode, shown] of [
    ['a'.repeat(16), 'A'.repeat(16)],
    ['a'.repeat(17), 'A'.repeat(16)],
    ['a'.repeat(100000), 'A'.repeat(16)],
    ['\u00df'.repeat(16), 'S'.repeat(16)],
    ['\u{1f41d}'.repeat(17), '\u{1f41d}'.repeat(16)],
    [`a${'\u{1f41d}'.repeat(16)}`, `A${'\u{1f41d}'.repeat(15)}`],
]) {
    v = renderStatus({...base, mode}, opts);
    assert.equal(v.label, `${shown} 3/2`);
    assert.equal(v.status, `${shown} — 3 issues, 2 PRs`);
}

// Capacity states are fixed strings; unknown values are never echoed.
for (const [state, text, icon] of [
    ['available', 'Capacity available', 'system-run-symbolic'],
    ['queue_limited', 'Queued work is capacity limited', 'dialog-warning-symbolic'],
    ['stale', 'Capacity status is stale', 'system-run-symbolic'],
    ['acct-secret', 'Capacity status is unknown', 'system-run-symbolic'],
    [{a: 1}, 'Capacity status is unknown', 'system-run-symbolic'],
]) {
    v = renderStatus({...base, capacity_state: state}, opts);
    assert.equal(v.capacity, text);
    assert.equal(v.icon, icon);
}

// Relative time, invalid dates and injected translation.
const ago = secs => new Date(now - secs * 1000).toISOString();
assert.equal(formatAgo(ago(5), opts), '5s ago');
assert.equal(formatAgo(ago(120), opts), '2m ago');
assert.equal(formatAgo(ago(7200), opts), '2h ago');
assert.equal(formatAgo(ago(-30), opts), '0s ago');
assert.equal(formatAgo(ago(0.5), opts), '1s ago');
assert.equal(formatAgo(ago(59.5), opts), '1m ago');
assert.equal(formatAgo(ago(3599), opts), '60m ago');
assert.equal(formatAgo(ago(3600), opts), '1h ago');
assert.equal(formatAgo(ago(3601), opts), '1h ago');
assert.equal(formatAgo(ago(86400), opts), '24h ago');
assert.equal(formatAgo('not a date', opts), 'not a date');
assert.equal(renderStatus({...base, last_eval: ago(120)}, opts).detail,
    '4 agents running · last eval 2m ago');
assert.equal(renderStatus({...base, last_eval: 'garbage'}, opts).detail,
    '4 agents running · last eval garbage');
const fr = text => ({'%d agents running': '%d agents en cours'}[text] ?? text);
assert.equal(renderStatus(base, {...opts, gettext: fr}).detail, '4 agents en cours');

console.log('Status renderer tests passed');
