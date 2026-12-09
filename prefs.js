/* Preferences for Hive Monitor.
 *
 * Two credentials, deliberately kept in separate groups: the hive token reads
 * status from YOUR hive, the GitHub token files the issue. They are different
 * secrets for different services and conflating them in one "token" field is
 * how people end up pasting a GitHub PAT into a hive header.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

/* The host and port a hive address names, or '' when it names none.
 *
 * The hive token belongs to the server it was entered for, and this is what
 * identifies that server. A path is not part of it: "/hive" on the same host
 * is the same server. */
function hiveHost(raw) {
    try {
        const uri = GLib.Uri.parse(raw.trim(), GLib.UriFlags.NONE);
        const host = uri.get_host();
        return host ? `${host.toLowerCase()}:${uri.get_port()}` : '';
    } catch {
        return '';
    }
}

/* Save the address and the credentials the rows show, as one set.
 *
 * `secrets` lists the token before the session. The order matters, see below. */
function saveConnection(settings, window, url, secrets) {
    const next = url.get_text();
    const moved = next !== settings.get_string('hive-url');
    // A saved credential was entered for the old host. Left in its
    // row unchanged, it is still that one: forget it rather than send
    // it to a server it was never meant for. The user enters the one
    // for the new host.
    const was = hiveHost(settings.get_string('hive-url'));
    const hostChanged = was && hiveHost(next) !== was;
    let forgot = false;
    for (const {key, row} of secrets) {
        const saved = settings.get_string(key);
        if (hostChanged && saved && row.get_text() === saved) {
            row.set_text('');
            forgot = true;
        }
    }
    if (forgot) {
        window.add_toast(new Adw.Toast({
            title: _('Enter the token or session for the new hive address.'),
        }));
    }
    const changed = secrets.some(({key, row}) => row.get_text() !== settings.get_string(key));
    if (!moved && !changed)
        return;

    // The extension polls after each value that is stored here, with the
    // values that are stored at that moment. So every step has to leave a
    // set that may be sent: the old set, the new set, or no credential.
    // When a credential changes, take both away, change the address, and
    // put both back. Nothing is polled while both are empty, so neither
    // the old address gets a new credential nor the new address an old one.
    //
    // A session is used in place of the token. The token goes away first
    // and comes back last, so it is never stored without the session that
    // replaces it: a poll in between sends the session, not the token.
    const store = (key, value) => {
        if (value !== settings.get_string(key))
            settings.set_string(key, value);
    };
    if (changed) {
        for (const {key} of secrets)
            store(key, '');
    }
    if (moved)
        settings.set_string('hive-url', next);
    for (const {key, row} of [...secrets].reverse())
        store(key, row.get_text());
}

export default class HiveMonitorPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: _('Hive'),
            icon_name: 'network-server-symbolic',
        });
        window.add(page);

        // ── Connection ────────────────────────────────────────────────
        const conn = new Adw.PreferencesGroup({
            title: _('Connection'),
            description: _('Which hive to watch. Nothing is polled until both fields are set.'),
        });
        page.add(conn);

        // Saved on apply (Enter or the row's apply button), not on every
        // keystroke. The extension polls as soon as the address changes, so
        // a half-typed one would be sent the token: "https://hive.example.co"
        // is a real host on the way to "https://hive.example.com".
        const url = new Adw.EntryRow({
            title: _('Hive URL'),
            show_apply_button: true,
        });
        url.set_text(settings.get_string('hive-url'));
        conn.add(url);

        // Saved on apply too. Saved on every keystroke, a token typed for an
        // address still waiting in the row above went to the old address.
        const token = new Adw.PasswordEntryRow({
            title: _('Hive Token'),
            show_apply_button: true,
        });
        token.set_text(settings.get_string('hive-token'));
        conn.add(token);

        // Saved on apply too, for the same reason as the token. A session
        // is the read-role credential and is used in place of the token.
        const session = new Adw.PasswordEntryRow({
            title: _('Hive Session'),
            show_apply_button: true,
        });
        session.set_text(settings.get_string('hive-session'));
        conn.add(session);

        // Apply on any row saves the set the rows show. The extension sends
        // the saved credential to the saved address as soon as one of them
        // changes, so they are never stored half old and half new. The token
        // is listed before the session: saveConnection needs that order.
        const secrets = [
            {key: 'hive-token', row: token},
            {key: 'hive-session', row: session},
        ];
        const save = () => saveConnection(settings, window, url, secrets);
        url.connect('apply', save);
        token.connect('apply', save);
        session.connect('apply', save);

        const hint = new Adw.ActionRow({
            title: _('Where the token comes from'),
            subtitle: _('The hive’s HIVE_DASHBOARD_TOKEN, sent as the X-Hive-Internal header. The extension only reads status with it. The token itself gives the owner role on the hive, so keep it secret.'),
            activatable: false,
        });
        hint.add_css_class('dim-label');
        conn.add(hint);

        const sessionHint = new Adw.ActionRow({
            title: _('Where the session comes from'),
            subtitle: _('Prefer a session on a hive that has user sign-in. Add a read-role account to the access list of the hive, sign in as that account in a browser, and paste the value of its hive_session cookie. A session can only read and ends after 30 days. When a session is set, the token is not sent. Keep the token for a hive that has no user sign-in.'),
            activatable: false,
        });
        sessionHint.add_css_class('dim-label');
        conn.add(sessionHint);

        const poll = new Adw.SpinRow({
            title: _('Refresh Interval'),
            subtitle: _('Seconds between status checks.'),
            adjustment: new Gtk.Adjustment({
                lower: 15, upper: 3600, step_increment: 15, page_increment: 60,
            }),
            numeric: true,
        });
        settings.bind('poll-seconds', poll, 'value', Gio.SettingsBindFlags.DEFAULT);
        conn.add(poll);

        // ── Appearance ────────────────────────────────────────────────
        const look = new Adw.PreferencesGroup({title: _('Appearance')});
        page.add(look);

        const counts = new Adw.SwitchRow({
            title: _('Show Queue Counts'),
            subtitle: _('Display open issues and PRs next to the governor mode.'),
        });
        settings.bind('show-counts', counts, 'active', Gio.SettingsBindFlags.DEFAULT);
        look.add(counts);

        // ── Ideas ─────────────────────────────────────────────────────
        const ideas = new Adw.PreferencesGroup({
            title: _('Ideas'),
            description: _('An idea becomes a GitHub issue. Use one of the hive’s managed repositories, or its governor will never see it.'),
        });
        page.add(ideas);

        const repo = new Adw.EntryRow({title: _('Repository')});
        repo.set_text(settings.get_string('github-repo'));
        repo.connect('changed', () => settings.set_string('github-repo', repo.get_text()));
        ideas.add(repo);

        const ghTok = new Adw.PasswordEntryRow({title: _('GitHub Token')});
        ghTok.set_text(settings.get_string('github-token'));
        ghTok.connect('changed', () => settings.set_string('github-token', ghTok.get_text()));
        ideas.add(ghTok);

        const labels = new Adw.EntryRow({title: _('Labels')});
        labels.set_text(settings.get_string('idea-labels'));
        labels.connect('changed', () => settings.set_string('idea-labels', labels.get_text()));
        ideas.add(labels);

        const labelHint = new Adw.ActionRow({
            title: _('About the default label'),
            subtitle: _('ai-fix-requested is the label hive’s own issue creator applies to mean “an agent should pick this up”. Comma-separated.'),
            activatable: false,
        });
        labelHint.add_css_class('dim-label');
        ideas.add(labelHint);
    }
}
