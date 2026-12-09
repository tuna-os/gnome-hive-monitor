/* Maps a hive widget status reply to the text and icon names the indicator
 * shows. Pure: translation and the clock are inputs, so this module needs no
 * GNOME Shell and creates no actors. */

const WARNING_ICON = 'dialog-warning-symbolic';
const NORMAL_ICON = 'system-run-symbolic';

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

/* Returns {label, icon, status, detail, capacity} for a widget reply `d`.
 * `gettext` must return strings that support `.format()` (as GJS does). */
export function renderStatus(d, {showCounts, gettext, now = Date.now()}) {
    const mode = String(d.mode ?? '?').toUpperCase();
    const issues = Number(d.issues ?? 0);
    const prs = Number(d.prs ?? 0);
    const running = Number(d.running ?? 0);
    const paused = Number(d.paused ?? 0);

    const agents = paused > 0
        ? gettext('%d agents running, %d paused').format(running, paused)
        : gettext('%d agents running').format(running);
    const ago = d.last_eval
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
