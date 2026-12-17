// The GNOME runtime the Node behaviour tests run in.
//
// Loads the production ESM graph (extension.js, prefs.js and every module they
// import) with vm.SourceTextModule. Only GNOME platform imports (gi://,
// resource://) are doubles; a relative import resolves to the real file, so a
// module split out of extension.js needs no change here.
//
// This file holds no tests. Run the tests that use it with
// --experimental-vm-modules.
const vm = require('node:vm');
const fs = require('node:fs/promises');
const path = require('node:path');

// The keyring, as libsecret's password functions reach it. One item per
// `credential` attribute. An answer comes in a later turn, never inside the
// call, as in GJS. hold() keeps the answers back until release(), so a test
// can act between a call and its answer. `error` fails every call. `locked`
// stands for a keyring that stays locked: a lookup then answers null with no
// error, a store fails, and a clear removes nothing and reports no error.
// That is what libsecret 0.21 does with gnome-keyring 48.
function makeKeyring() {
    const keyring = {items: new Map(), calls: [], error: null, locked: false,
        held: null,
        hold() { keyring.held = []; },
        release() {
            const held = keyring.held ?? [];
            keyring.held = null;
            for (const answer of held) answer();
        }};
    const run = (method, args, work) => {
        const cancel = args.at(-2);
        const callback = args.at(-1);
        const key = args[1].credential;
        keyring.calls.push(`${method} ${key}`);
        const answer = () => queueMicrotask(() => {
            let result;
            if (cancel?.cancelled) result = {error: {message: 'Operation was cancelled'}};
            else if (keyring.error) result = {error: keyring.error};
            else {
                try { result = {value: work(key)}; } catch (error) { result = {error}; }
            }
            callback(null, result);
        });
        if (keyring.held) keyring.held.push(answer);
        else answer();
    };
    const finish = result => {
        if (result.error) throw result.error;
        return result.value;
    };
    const Secret = {
        Schema: class { constructor(name, flags, attributes) { Object.assign(this, {name, flags, attributes}); } },
        SchemaFlags: {NONE: 0}, SchemaAttributeType: {STRING: 0}, COLLECTION_DEFAULT: 'default',
        password_lookup: (...args) => run('lookup', args,
            key => keyring.locked ? null : keyring.items.get(key) ?? null),
        password_store: (...args) => run('store', args, key => {
            if (keyring.locked) throw new Error('Cannot create an item in a locked collection');
            keyring.items.set(key, args[4]);
            return true;
        }),
        password_clear: (...args) => run('clear', args,
            key => keyring.locked ? false : keyring.items.delete(key)),
        password_lookup_finish: finish, password_store_finish: finish, password_clear_finish: finish,
    };
    return {keyring, Secret};
}

// Every turn that is already due has run when this resolves: each keyring
// answer and each step that waits for one.
const settle = () => new Promise(resolve => setImmediate(resolve));

// `start` replaces what the keyring and the settings hold when the extension
// is enabled, and the state of the keyring:
// {keyring: {hive, 'github-token'}, values: {...}, locked, error}.
async function runtime(start = {}) {
    const requests = [];
    const {keyring, Secret} = makeKeyring();
    keyring.locked = start.locked ?? false;
    keyring.error = start.error ?? null;
    class Actor {
        constructor(props = {}) {
            Object.assign(this, props);
            this.label = {set_text: text => { this.text = text; }};
            this.menu = {addMenuItem() {}};
            this._init(props);
        }
        _init() {}
        add_child() {}
        connect() {}
        set_text(text) { this.text = text; }
        destroy() { this.destroyed = true; }
    }
    // As Gio.Cancellable: connect() runs the callback at once on a cancelled
    // object and returns 0, cancel() runs each connected callback once.
    class Cancellable {
        constructor() { this.handlers = new Map(); this.connected = 0; }
        cancel() {
            if (this.cancelled) return;
            this.cancelled = true;
            for (const callback of this.handlers.values()) callback();
        }
        is_cancelled() { return this.cancelled === true; }
        connect(callback) {
            if (this.cancelled) { callback(); return 0; }
            this.handlers.set(++this.connected, callback);
            return this.connected;
        }
        disconnect(id) { this.handlers.delete(id); }
    }
    const cancelledError = () => ({matches: () => true, message: 'Operation was cancelled'});
    // Preferences doubles. A row has only members the real Adw rows have, so
    // a call to a method libadwaita lacks fails here as it does in GJS.
    const rows = {};
    const toasts = [];
    class Widget {
        constructor(props = {}) { Object.assign(this, props); this.sensitive = true; }
        add() {}
        add_css_class() {}
        set_sensitive(sensitive) { this.sensitive = sensitive; }
    }
    class Row extends Widget {
        constructor(props) {
            super(props);
            this.handlers = {};
            rows[this.title] = this;
        }
        set_text(text) { this.text = text; }
        get_text() { return this.text; }
        connect(signal, callback) { this.handlers[signal] = callback; }
        // Typing changes the text and emits `changed`, once per character.
        // A row that is not sensitive takes no input.
        type(text) {
            if (!this.sensitive) return;
            this.text = text;
            this.handlers.changed?.();
        }
        // Adw emits `apply` only from a row that shows the apply button.
        apply() { if (this.sensitive && this.show_apply_button) this.handlers.apply?.(); }
    }
    // The pieces a body arrives in. Soup hands over what it has, not what was
    // asked for.
    const PIECE = 4096;
    class Session {
        // As Soup.Session.send_async: the callback runs when the status is
        // known, and the body is read from the stream that send_finish
        // returns. reply() answers the request:
        //   reply(code, body, error, {compressed})
        // `compressed` stands for a reply that is small on the wire and
        // `body` after decoding. The request records what the client took:
        // `read` bytes from the stream, `collected` bytes that Soup itself
        // read before it reported the status, and `closed`.
        send_async(msg, priority, cancel, callback) {
            const request = {msg, cancel, read: 0, collected: 0, closed: false,
                reply(code, body, error, {compressed = false} = {}) {
                    msg.code = code;
                    const bytes = new TextEncoder().encode(body);
                    const arrive = length => msg.handlers['got-body-data']?.(msg, compressed ? 1 : length);
                    let gathered = null;
                    // Soup reads the whole body of these replies before it
                    // reports them, to answer a challenge or to send again.
                    if (!error && [401, 407, 421].includes(code)) {
                        while (request.collected < bytes.length && !cancel.cancelled) {
                            const length = Math.min(PIECE, bytes.length - request.collected);
                            request.collected += length;
                            arrive(length);
                        }
                        if (cancel.cancelled) gathered = cancelledError();
                    }
                    let offset = gathered === null && request.collected ? bytes.length : 0;
                    const stream = {
                        read_bytes_async(count, priority_, cancel_, done) {
                            done({read_bytes_finish() {
                                if (cancel_.cancelled) throw cancelledError();
                                const piece = bytes.subarray(offset, offset + Math.min(count, PIECE));
                                offset += piece.length;
                                request.read += piece.length;
                                if (piece.length) arrive(piece.length);
                                if (cancel_.cancelled) throw cancelledError();
                                return {get_size: () => piece.length, get_data: () => piece};
                            }}, {});
                        },
                        close_async() { request.closed = true; },
                    };
                    callback({send_finish() {
                        if (error) throw error;
                        if (gathered) throw gathered;
                        return stream;
                    }}, {});
                }};
            requests.push(request);
        }
        send_and_read_async(msg, priority, cancel, callback) {
            requests.push({msg, cancel, reply(code, body, error) {
                msg.code = code;
                callback({send_and_read_finish() {
                    if (error) throw error;
                    return {get_data: () => new TextEncoder().encode(body)};
                }}, {});
            }});
        }
        abort() { this.aborted = true; }
    }
    const Soup = {Session, MessageFlags: {NO_REDIRECT: 2}, Message: {new(method, url) {
        if (url.includes('invalid')) return null;
        return {method, url, headers: {}, flags: 0, request_headers: {append(key, value) {
            this.owner.headers[key] = value;
        }}, set_request_body_from_bytes(type, bytes) { this.body = bytes; },
        add_flags(flags) { this.flags |= flags; },
        handlers: {}, connect(signal, callback) { this.handlers[signal] = callback; },
        set_force_http1(value) { this.forceHttp1 = value; },
        get_status() { return this.code; }};
    }}};
    const makeMessage = Soup.Message.new;
    Soup.Message.new = (...args) => {
        const msg = makeMessage(...args);
        if (msg) msg.request_headers.owner = msg;
        return msg;
    };
    // The one timer the extension keeps. tick() runs it as when it is due.
    let timer = null;
    const GLib = {PRIORITY_DEFAULT: 0, SOURCE_CONTINUE: true,
        Bytes: class { constructor(data) { this.data = data; } },
        Source: {remove() { timer = null; }},
        timeout_add_seconds(priority, seconds, callback) { timer = callback; return 1; },
        UriFlags: {NONE: 0}, Uri: {parse(raw) {
            const url = new URL(raw);
            return {get_scheme: () => url.protocol.slice(0, -1),
                get_host: () => url.hostname, get_userinfo: () => url.username,
                get_port: () => url.port ? Number(url.port) : -1,
                to_string: () => url.href};
        }}};
    // St.Entry holds one line of text. ModalDialog keeps what the extension
    // hands it, so a test can press a button or read what the dialog shows.
    class Entry extends Actor {
        constructor(props) { super(props); this.clutter_text = {}; }
        get_text() { return this.text ?? ''; }
    }
    const dialogs = [];
    class Dialog extends Actor {
        _init() {
            this.contentLayout = new Actor();
            this.buttons = [];
            this.opened = false;
            this.closed = false;
            dialogs.push(this);
        }
        setButtons(buttons) { this.buttons = buttons; }
        setInitialKeyFocus() {}
        open() { this.opened = true; }
        close() { this.closed = true; }
    }
    let indicator;
    const notices = [];
    const platform = {
        'gi://Gio': {default: {Cancellable, IOErrorEnum: {CANCELLED: 1},
            SettingsBindFlags: {DEFAULT: 0}}},
        'gi://Adw': {default: {PreferencesPage: Widget, PreferencesGroup: Widget,
            ActionRow: Widget, SpinRow: Widget, SwitchRow: Widget, Toast: Widget,
            EntryRow: Row, PasswordEntryRow: Row}},
        'gi://Gtk': {default: {Adjustment: Widget}},
        'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js': {
            ExtensionPreferences: class {}, gettext: text => text},
        'gi://GLib': {default: GLib},
        'gi://Soup?version=3.0': {default: Soup},
        'gi://Secret?version=1': {default: Secret},
        'gi://Clutter': {default: {ActorAlign: {CENTER: 0}, KEY_Escape: 65307}},
        'gi://St': {default: {BoxLayout: Actor, Icon: Actor, Label: Actor, Entry}},
        'gi://GObject': {default: {registerClass: klass => klass}},
        'resource:///org/gnome/shell/ui/main.js': {
            panel: {addToStatusArea(uuid, value) { indicator = value; }},
            notify(title, message) { notices.push([title, message]); }},
        'resource:///org/gnome/shell/ui/panelMenu.js': {Button: Actor},
        'resource:///org/gnome/shell/ui/popupMenu.js': {
            PopupMenuItem: Actor, PopupSeparatorMenuItem: Actor},
        'resource:///org/gnome/shell/ui/modalDialog.js': {ModalDialog: Dialog},
        'resource:///org/gnome/shell/extensions/extension.js': {
            Extension: class {}, gettext: text => text},
    };
    const context = vm.createContext({TextEncoder, TextDecoder, console, URL});
    vm.runInContext('Date.now = () => 1700000000000;', context);
    vm.runInContext(`String.prototype.format = function(...args) {
        let i = 0; return this.replace(/%[sd]/g, () => String(args[i++]));
    };`, context);
    const cache = new Map();
    async function load(id) {
        if (cache.has(id)) return cache.get(id);
        let module;
        if (platform[id]) {
            const exports = platform[id];
            module = new vm.SyntheticModule(Object.keys(exports), function() {
                for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
            }, {context, identifier: id});
        } else {
            module = new vm.SourceTextModule(await fs.readFile(id, 'utf8'),
                {context, identifier: id});
        }
        cache.set(id, module);
        await module.link((specifier, parent) => load(specifier.startsWith('.')
            ? path.resolve(path.dirname(parent.identifier), specifier) : specifier));
        return module;
    }
    const root = path.resolve(__dirname, '..');
    const extension = await load(path.join(root, 'extension.js'));
    await extension.evaluate();
    const github = cache.get(path.join(root, 'githubClient.js')).namespace;
    const hive = cache.get(path.join(root, 'hiveClient.js')).namespace;
    // The three credential keys are empty: the credentials are in the keyring.
    const values = {'hive-url': 'https://hive.example', 'hive-token': '', 'hive-session': '',
        'github-repo': 'o/n', 'github-token': '', 'idea-labels': 'idea, test',
        'credentials-generation': 0, ...start.values};
    const hiveItem = hive => JSON.stringify({url: values['hive-url'], session: '', ...hive});
    const kept = {hive: {token: 'secret'}, 'github-token': 'github', ...start.keyring};
    if (kept.hive) keyring.items.set('hive', hiveItem(kept.hive));
    if (kept['github-token']) keyring.items.set('github-token', kept['github-token']);
    let changed;
    // Every value the extension or Settings wrote to the settings, in order.
    const written = [];
    const write = (key, value) => {
        written.push([key, value]);
        values[key] = value;
        changed?.(settings, key);
    };
    // As Gio.Settings: `changed` names the key, and reset() puts the default back.
    const settings = {get_string: key => values[key], get_int: () => 60,
        get_uint: key => values[key],
        get_boolean: () => true, connect(signal, callback) { changed = callback; return 1; },
        disconnect() { changed = null; },
        set_string: write, set_uint: write,
        reset(key) { values[key] = ''; changed?.(settings, key); }, bind() {}};
    const ext = new extension.namespace.default();
    ext.getSettings = () => settings;
    const preferences = [];
    ext.openPreferences = () => { preferences.push(true); };
    ext.enable();
    // The extension reads the keyring before its first poll.
    await settle();
    // Build the preferences window against the settings the extension reads.
    async function openPrefs() {
        const module = await load(path.join(root, 'prefs.js'));
        await module.evaluate();
        const prefs = new module.namespace.default();
        prefs.getSettings = () => settings;
        const window = new Widget();
        window.add_toast = toast => toasts.push(toast);
        prefs.fillPreferencesWindow(window);
        // The rows fill in when the keyring has answered.
        await settle();
        return rows;
    }
    // What the keyring holds for the hive: {url, token, session}, or null.
    const hiveKept = () => keyring.items.has('hive') ? JSON.parse(keyring.items.get('hive')) : null;
    return {github, hive, requests, indicator, values, ext, Soup, openPrefs, toasts, notices,
        dialogs, preferences, keyring, settings, settle, hiveKept, written,
        tick() { return timer?.(); },
        // A setting changes, as when another program writes it.
        change(key, value) { values[key] = value; changed(settings, key); },
        // A saved hive set changes, as Settings saves it: the keyring item
        // first, then the address when it is new, then the count of writes.
        // `hive` holds the parts that change: url, token, session.
        async keep(hive) {
            const next = {url: values['hive-url'], token: '', session: '', ...hiveKept(), ...hive};
            if (next.token || next.session) keyring.items.set('hive', JSON.stringify(next));
            else keyring.items.delete('hive');
            if (next.url !== values['hive-url']) settings.set_string('hive-url', next.url);
            settings.set_uint('credentials-generation', values['credentials-generation'] + 1);
            await settle();
        }};
}

module.exports = {runtime, settle};
