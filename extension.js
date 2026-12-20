/* Hive Monitor — a top-bar indicator for a kubestellar/hive instance.
 *
 * Deliberately NOT bound to any particular hive: every endpoint, credential
 * and target repo comes from GSettings, so the same extension works against
 * a self-hosted spoke, the hosted hub, or a colleague's instance.
 *
 * Two things it does:
 *   1. Polls GET /api/widget — the hive's own compact status endpoint
 *      ({issues, prs, mode, running, paused, last_eval}) — and renders it.
 *   2. Files an idea as a GitHub issue on a configured repo, labelled so the
 *      hive's governor treats it as work. Ideas go to GitHub rather than to a
 *      hive bead because GitHub issues ARE the hive's work queue: the governor
 *      polls them and its SURGE/BUSY modes are driven by their depth. Beads
 *      are per-agent internal state, and Inception is for scaffolding whole
 *      new projects — neither is an intake channel for "I had an idea".
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {
    Extension,
    gettext as _,
} from 'resource:///org/gnome/shell/extensions/extension.js';

import {fetchWidgetStatus} from './hiveClient.js';
import {fileIssue} from './githubClient.js';
import {validateIdea} from './ideaValidation.js';
import {renderStatus} from './statusRenderer.js';

const AGENT_URL = 'gnome-shell-hive-monitor/1';

/* A single Soup session for the extension. Created once and cancelled on
 * disable(), so no request outlives the extension (the "no lingering async
 * work after disable" rule extensions get unlisted for breaking). */
function newSession() {
    const s = new Soup.Session({timeout: 15});
    s.user_agent = AGENT_URL;
    return s;
}

/* ── Idea entry dialog ────────────────────────────────────────────────── */
const IdeaDialog = GObject.registerClass(
class IdeaDialog extends ModalDialog.ModalDialog {
    _init(onSubmit) {
        super._init({styleClass: 'hive-idea-dialog'});
        this._onSubmit = onSubmit;

        const box = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 12px; min-width: 420px;',
        });
        this.contentLayout.add_child(box);

        box.add_child(new St.Label({
            text: _('New idea'),
            style: 'font-weight: 800; font-size: 1.1em;',
        }));
        box.add_child(new St.Label({
            text: _('Becomes a labelled issue the hive can pick up.'),
            style: 'color: rgba(255,255,255,0.7);',
        }));

        this._title = new St.Entry({
            hint_text: _('Title'),
            can_focus: true,
            style: 'margin-top: 6px;',
        });
        box.add_child(this._title);

        this._body = new St.Entry({
            hint_text: _('Detail (optional)'),
            can_focus: true,
        });
        // St.Entry is single-line; keep the body one line rather than pretend
        // otherwise. Anything longer belongs in the issue itself on the web.
        box.add_child(this._body);

        this._status = new St.Label({text: '', style: 'color: #f66;'});
        box.add_child(this._status);

        this.setButtons([
            {
                label: _('Cancel'),
                action: () => this.close(),
                key: Clutter.KEY_Escape,
            },
            {
                label: _('File Idea'),
                action: () => this._submit(),
                default: true,
            },
        ]);
        this.setInitialKeyFocus(this._title.clutter_text);
    }

    setErrors(errors) {
        this._status.set_text(errors.join('\n'));
    }

    _submit() {
        this._onSubmit(this._title.get_text(), this._body.get_text());
    }
});

/* ── Panel indicator ──────────────────────────────────────────────────── */
const HiveIndicator = GObject.registerClass(
class HiveIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, 'Hive Monitor');
        this._ext = ext;
        this._settings = ext.getSettings();
        this._session = newSession();
        // One cancellable per concern, not one for the extension. A settings
        // change has to abort the in-flight status poll, and must NOT abort
        // an idea POST the user already confirmed: that request targets
        // GitHub, which a hive-url/hive-token edit says nothing about. A
        // single shared cancellable cannot express that difference.
        this._statusCancel = new Gio.Cancellable();
        this._ideaCancel = new Gio.Cancellable();
        this._timer = null;
        this._ideaDialog = null;
        this._destroyed = false;
        // Bumped on every status request; a reply carrying a stale generation
        // is dropped rather than rendered. Cancelling is not sufficient on its
        // own: Soup can still deliver a reply that was already in flight when
        // its cancellable was cancelled, and two overlapping polls can
        // complete out of order.
        this._statusGen = 0;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({
            icon_name: 'system-run-symbolic',
            style_class: 'system-status-icon',
        });
        this._label = new St.Label({
            text: '…',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'margin-left: 4px;',
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();

        // Re-read on any settings change: a corrected URL or token should take
        // effect immediately, not after the next poll interval.
        this._settingsId = this._settings.connect('changed', () => {
            this._abortStatus();
            // Do not show the previous endpoint's state while the new one
            // is in flight.
            this._label.set_text('…');
            this._icon.icon_name = 'system-run-symbolic';
            this._statusItem.label.set_text(_('Refreshing hive status…'));
            this._detailItem.label.set_text('');
            this._capacityItem.label.set_text('');
            this._restartTimer();
            this._refresh();
        });

        this._restartTimer();
        this._refresh();
    }

    _buildMenu() {
        this._statusItem = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            style_class: 'popup-inactive-menu-item',
        });
        this.menu.addMenuItem(this._statusItem);

        this._detailItem = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            style_class: 'popup-inactive-menu-item',
        });
        this.menu.addMenuItem(this._detailItem);

        this._capacityItem = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            style_class: 'popup-inactive-menu-item',
        });
        this.menu.addMenuItem(this._capacityItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const idea = new PopupMenu.PopupMenuItem(_('New Idea…'));
        idea.connect('activate', () => this._openIdeaDialog());
        this.menu.addMenuItem(idea);

        const open = new PopupMenu.PopupMenuItem(_('Open Dashboard'));
        open.connect('activate', () => {
            const url = this._url();
            if (url)
                Gio.AppInfo.launch_default_for_uri(url, null);
        });
        this.menu.addMenuItem(open);

        const refresh = new PopupMenu.PopupMenuItem(_('Refresh Now'));
        refresh.connect('activate', () => this._refresh());
        this.menu.addMenuItem(refresh);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const prefs = new PopupMenu.PopupMenuItem(_('Settings'));
        prefs.connect('activate', () => this._ext.openPreferences());
        this.menu.addMenuItem(prefs);
    }

    _url() {
        const raw = this._settings.get_string('hive-url').trim();
        if (!raw)
            return '';

        // GJS has no WHATWG URL global; GLib.Uri is the available parser.
        let parsed;
        try {
            parsed = GLib.Uri.parse(raw, GLib.UriFlags.NONE);
        } catch {
            return '';
        }

        // The token or session is sent on every poll, so never over cleartext or with
        // credentials embedded in the URL.
        if (parsed.get_scheme()?.toLowerCase() !== 'https' ||
            !parsed.get_host() || parsed.get_userinfo())
            return '';

        return parsed.to_string().replace(/\/+$/, '');
    }

    /* Abort the in-flight status poll and invalidate its reply, so a status
     * fetched with the previous URL or token can never render over one
     * fetched with the current pair. Deliberately leaves the idea POST
     * running. */
    _abortStatus() {
        // Invalidate even when the new settings are incomplete and no new
        // request will be sent. A cancelled reply may still arrive.
        this._statusGen++;
        this._statusCancel.cancel();
        this._statusCancel = new Gio.Cancellable();
    }

    _restartTimer() {
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = null;
        }
        const secs = this._settings.get_int('poll-seconds');
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _setUnconfigured(msg) {
        this._label.set_text(_('hive?'));
        this._icon.icon_name = 'dialog-question-symbolic';
        this._statusItem.label.set_text(msg);
        this._detailItem.label.set_text(_('Open Settings to configure.'));
        this._capacityItem.label.set_text('');
    }

    _refresh() {
        if (this._destroyed)
            return;
        const url = this._url();
        const token = this._settings.get_string('hive-token').trim();
        const hiveSession = (this._settings.get_string('hive-session') ?? '').trim();
        if (!url) {
            this._setUnconfigured(_('No hive URL set.'));
            return;
        }
        if (!token && !hiveSession) {
            this._setUnconfigured(_('No hive token set.'));
            return;
        }

        // Claim this generation before sending. Every outcome below is gated
        // on still owning it, so the newest request is the only one that can
        // touch the panel, whichever order the replies arrive in.
        const gen = ++this._statusGen;
        const current = () => gen === this._statusGen;

        fetchWidgetStatus(this._session, this._statusCancel, url, token, {
            hiveSession,
            onSuccess: data => {
                if (current())
                    this._render(data);
            },
            onInvalidUrl: message => {
                if (current())
                    this._setUnconfigured(message);
            },
            onError: (short, detail) => {
                if (current())
                    this._showError(short, detail);
            },
            onAuthError: (short, detail) => {
                if (current())
                    this._showError(short, detail);
            },
        });
    }

    _showError(short, detail) {
        this._icon.icon_name = 'dialog-warning-symbolic';
        this._label.set_text(_('hive!'));
        this._statusItem.label.set_text(short);
        this._detailItem.label.set_text(detail || '');
        this._capacityItem.label.set_text('');
    }

    _render(d) {
        const view = renderStatus(d, {
            showCounts: this._settings.get_boolean('show-counts'),
            gettext: _,
        });
        this._label.set_text(view.label);
        this._icon.icon_name = view.icon;
        this._statusItem.label.set_text(view.status);
        this._detailItem.label.set_text(view.detail);
        this._capacityItem.label.set_text(view.capacity);
    }

    _openIdeaDialog() {
        const repo = this._settings.get_string('github-repo').trim();
        const tok = this._settings.get_string('github-token').trim();
        if (!repo || !tok) {
            Main.notify(_('Hive Monitor'),
                _('Set a repository and GitHub token in Settings first.'));
            this._ext.openPreferences();
            return;
        }
        this._ideaDialog?.close();
        const dialog = new IdeaDialog((title, body) => {
            const {valid, errors} = validateIdea(title, body);
            if (!valid) {
                dialog.setErrors(errors.map(error => {
                    if (error === 'title-required')
                        return _('A title is required.');
                    return error;
                }));
                return;
            }
            dialog.close();
            if (this._ideaDialog === dialog)
                this._ideaDialog = null;
            this._fileIdea(repo, tok, title.trim(), body.trim());
        });
        this._ideaDialog = dialog;
        dialog.open();
    }

    _fileIdea(repo, token, title, body) {
        if (this._destroyed)
            return;
        const labels = this._settings.get_string('idea-labels')
            .split(',').map(s => s.trim()).filter(s => s.length > 0);

        fileIssue(this._session, this._ideaCancel, repo, token, labels, title, body, {
            onFiled: num => {
                if (this._destroyed)
                    return;
                Main.notify(_('Hive Monitor'),
                    _('Filed %s on %s.').format(num, repo));
                // Ideas change the queue depth, so reflect it immediately
                // instead of waiting out the poll interval.
                this._refresh();
            },
            onError: message => {
                if (!this._destroyed)
                    Main.notify(_('Hive Monitor'), message);
            },
        });
    }

    destroy() {
        this._destroyed = true;
        this._ideaDialog?.close();
        this._ideaDialog = null;
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = null;
        }
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = null;
        }
        // Cancel in-flight requests, then drop the session: a reply arriving
        // after destroy() would touch freed actors.
        this._statusGen++;
        this._statusCancel.cancel();
        this._ideaCancel.cancel();
        this._session?.abort();
        this._session = null;
        super.destroy();
    }
});

export default class HiveMonitorExtension extends Extension {
    enable() {
        this._indicator = new HiveIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
