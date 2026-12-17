/* Preferences for Hive Monitor.
 *
 * Two credentials, deliberately kept in separate groups: the hive token reads
 * status from YOUR hive, the GitHub token files the issue. They are different
 * secrets for different services and conflating them in one "token" field is
 * how people end up pasting a GitHub PAT into a hive header.
 *
 * The credentials are kept in the keyring, not in GSettings. See
 * credentials.js.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    hiveFor, loadGithubToken, loadHive, migrate, saveGithubToken, saveHive,
} from './credentials.js';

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

/* Tell the extension that the keyring holds something new. The keyring does
 * not say so itself, and the extension reads it again when this changes. */
function keyringChanged(settings) {
    settings.set_uint('credentials-generation',
        (settings.get_uint('credentials-generation') + 1) >>> 0);
}

/* Save the address and the credentials the rows showed at an apply, as one set.
 *
 * `want` is that set, and `saved` is the set the keyring holds for the saved
 * address. `rows` are the token and session rows. Throws when the keyring
 * cannot store: the keyring and the saved address are unchanged then. */
async function saveConnection(settings, window, rows, want, saved) {
    const was = settings.get_string('hive-url');
    const moved = want.url !== was;
    // A saved credential was entered for the old host. Left in its
    // row unchanged, it is still that one: forget it rather than send
    // it to a server it was never meant for. The user enters the one
    // for the new host.
    const host = hiveHost(was);
    const hostChanged = host && hiveHost(want.url) !== host;
    let forgot = false;
    for (const key of ['token', 'session']) {
        if (hostChanged && saved[key] && want[key] === saved[key]) {
            want[key] = '';
            if (rows[key].get_text() === saved[key])
                rows[key].set_text('');
            forgot = true;
        }
    }
    if (forgot) {
        window.add_toast(new Adw.Toast({
            title: _('Enter the token or session for the new hive address.'),
        }));
    }
    const changed = want.token !== saved.token || want.session !== saved.session;
    if (!moved && !changed)
        return;

    // The address, the token and the session go to the keyring as one item,
    // in one write. The extension sends a token or a session only to the
    // address in the item it read, so each request carries a set that one
    // apply showed together: the old set, the new set, or no credential.
    // No order of writes has to hold for that. Between the keyring write
    // and the address below, the saved address and the item differ, and
    // nothing is polled.
    //
    // A session is used in place of the token. Both are in the one item,
    // so the token is never read without the session that replaces it.
    await saveHive(want);
    Object.assign(saved, want);
    if (moved)
        settings.set_string('hive-url', want.url);
    keyringChanged(settings);
}

/* Fill the rows that show what the keyring holds, and save them on apply. */
function connectKeyring(settings, window, {url, token, session, ghTok}) {
    const toast = title => window.add_toast(new Adw.Toast({title}));
    // What the keyring holds for the saved address. Read below, and kept
    // up to date by each save.
    const saved = {url: '', token: '', session: ''};
    // One save at a time, in the order of the applies.
    let saving = Promise.resolve();
    const queue = write => {
        saving = saving.then(write).catch(() =>
            toast(_('Could not save to the keyring. Unlock it and apply again.')));
    };

    // Apply on any row saves the set the rows show at that moment. The
    // extension sends a saved credential only to the address it was
    // saved with, so the three are stored as one set.
    const save = () => {
        const want = {
            url: url.get_text(),
            token: token.get_text(),
            session: session.get_text(),
        };
        queue(() => saveConnection(settings, window, {token, session}, want, saved));
    };
    url.connect('apply', save);
    token.connect('apply', save);
    session.connect('apply', save);
    ghTok.connect('apply', () => {
        const want = ghTok.get_text();
        queue(() => saveGithubToken(want));
    });

    // The keyring answers later. Until it does, the rows that show what
    // it holds cannot be edited, and a row that cannot be edited cannot be
    // applied. When the keyring cannot be read they stay that way: an edit
    // would be saved over credentials nobody has seen.
    const kept = [url, token, session, ghTok];
    for (const row of kept)
        row.set_sensitive(false);
    (async () => {
        try {
            await migrate(settings);
            Object.assign(saved,
                hiveFor(await loadHive(), settings.get_string('hive-url')));
            token.set_text(saved.token);
            session.set_text(saved.session);
            ghTok.set_text(await loadGithubToken());
        } catch {
            toast(_('Could not read the keyring. Unlock it and open Settings again.'));
            return;
        }
        for (const row of kept)
            row.set_sensitive(true);
    })();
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
        conn.add(token);

        // Saved on apply too, for the same reason as the token. A session
        // is the read-role credential and is used in place of the token.
        const session = new Adw.PasswordEntryRow({
            title: _('Hive Session'),
            show_apply_button: true,
        });
        conn.add(session);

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

        // Saved on apply: each save is a write to the keyring, and a token
        // is not a token until it is whole.
        const ghTok = new Adw.PasswordEntryRow({
            title: _('GitHub Token'),
            show_apply_button: true,
        });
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

        connectKeyring(settings, window, {url, token, session, ghTok});
    }
}
