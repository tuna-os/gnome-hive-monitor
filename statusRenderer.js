/* Maps a hive widget status reply to the text and icon names the indicator
 * shows. Pure: translation and the clock are inputs, so this module needs no
 * GNOME Shell and creates no actors. */

const WARNING_ICON = 'dialog-warning-symbolic';
const NORMAL_ICON = 'system-run-symbolic';
const MAX_MODE_LENGTH = 16;

/* Relative time for an ISO date. An unparsable date is returned unchanged. */
export function formatAgo(iso, {gettext, now = Date.now()}) {
    const then = Date.parse(iso);
    if (Number.isNaN(then))
        return iso;
    const s = Math.max(0, Math.round((now - then) / 1000));
    if (s < 60)
        return gettext('%ds ago').format(s);
    if (s < 3600)
        return gettext('%dm ago').format(Math.round(s / 60));
    return gettext('%dh ago').format(Math.round(s / 3600));
}

/* Only fixed, translated strings are shown. Server-provided capacity text is
 * never echoed, because it could include account or provider details. */
function capacityText(state, gettext) {
    switch (state) {
    case 'queue_limited':
        return gettext('Queued work is capacity limited');
    case 'available':
        return gettext('Capacity available');
    case 'stale':
        return gettext('Capacity status is stale');
    default:
        return gettext('Capacity status is unknown');
    }
}

/* The reply is untrusted JSON. Anything but a non-negative integer counts as
 * 0; unsafe integers are rejected too, as they can print as '1e+21'. */
function toCount(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/* Capped so that a reply cannot flood the panel. Spreading keeps surrogate
 * pairs whole. */
function modeText(mode) {
    if (typeof mode !== 'string')
        return '?';
    return [...mode.toUpperCase()].slice(0, MAX_MODE_LENGTH).join('');
}

/* Returns {label, icon, status, detail, capacity} for a widget reply `d`.
 * `gettext` must return strings that support `.format()` (as GJS does). */
export function renderStatus(d, {showCounts, gettext, now = Date.now()}) {
    const mode = modeText(d.mode);
    const issues = toCount(d.issues);
    const prs = toCount(d.prs);
    const running = toCount(d.running);
    const paused = toCount(d.paused);

    const agents = paused > 0
        ? gettext('%d agents running, %d paused').format(running, paused)
        : gettext('%d agents running').format(running);
    const ago = d.last_eval && typeof d.last_eval === 'string'
        ? formatAgo(d.last_eval, {gettext, now})
        : null;

    return {
        label: showCounts ? `${mode} ${issues}/${prs}` : mode,
        // Unknown capacity is not evidence of a limit.
        icon: paused > 0 || d.capacity_state === 'queue_limited'
            ? WARNING_ICON
            : NORMAL_ICON,
        status: gettext('%s — %d issues, %d PRs').format(mode, issues, prs),
        detail: ago === null
            ? agents
            : `${agents} · ${gettext('last eval %s').format(ago)}`,
        capacity: capacityText(d.capacity_state, gettext),
    };
}
