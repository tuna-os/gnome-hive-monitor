// The credentials are kept in the keyring. These tests run the production
// modules against the keyring double of gnome-runtime.cjs.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runtime} = require('./gnome-runtime.cjs');

const sent = r => r.requests.map(q =>
    [q.msg.url, q.msg.headers['X-Hive-Internal'], q.msg.headers.Cookie]);
// What an earlier version left in the settings, with an empty keyring.
const earlier = extra => ({keyring: {hive: null, 'github-token': null},
    values: {'hive-token': 'old-token', 'hive-session': 'old-session',
        'github-token': 'old-github'}, ...extra});

test('credentials an earlier version left in the settings move to the keyring', async () => {
    const r = await runtime(earlier());
    assert.deepEqual(r.hiveKept(),
        {url: 'https://hive.example', token: 'old-token', session: 'old-session'});
    assert.equal(r.keyring.items.get('github-token'), 'old-github');
    for (const key of ['hive-token', 'hive-session', 'github-token'])
        assert.equal(r.values[key], '', key);
    // The set goes out as before: the session, in place of the token.
    assert.deepEqual(sent(r), [['https://hive.example/api/widget', undefined, 'hive_session=old-session']]);
    // The idea dialog finds the GitHub token where it now is.
    await r.indicator._openIdeaDialog();
    assert.equal(r.dialogs.length, 1);
});

test('a keyring that cannot store keeps the settings as they are, and nothing is sent', async () => {
    // A keyring that stays locked, and one that is not there at all.
    for (const state of [{locked: true}, {error: new Error('no such service')}]) {
        const r = await runtime(earlier(state));
        const where = Object.keys(state)[0];
        assert.equal(r.values['hive-token'], 'old-token', where);
        assert.equal(r.values['hive-session'], 'old-session', where);
        assert.equal(r.values['github-token'], 'old-github', where);
        assert.equal(r.keyring.items.size, 0, where);
        // No request with the values that are still in the settings.
        assert.deepEqual(sent(r), [], where);
        assert.equal(r.indicator._statusItem.text, 'Could not read the keyring.', where);
        await r.indicator._openIdeaDialog();
        assert.equal(r.dialogs.length, 0, where);
        assert.match(r.notices.at(-1)[1], /keyring/, where);
        // The timer does not try the keyring again. Refresh Now does.
        r.keyring.locked = false;
        r.keyring.error = null;
        const calls = r.keyring.calls.length;
        r.tick();
        await r.settle();
        assert.equal(r.keyring.calls.length, calls, where);
        assert.deepEqual(sent(r), [], where);
        await r.indicator._readKeyring();
        assert.equal(r.values['hive-token'], '', where);
        assert.equal(r.hiveKept().token, 'old-token', where);
        assert.equal(sent(r).length, 1, where);
    }
});

test('a value written to an old settings key is moved, with the address saved then', async () => {
    const r = await runtime({keyring: {hive: null}});
    assert.deepEqual(sent(r), []);
    // As `gsettings set` writes it.
    r.settings.set_string('hive-token', 'scripted');
    await r.settle();
    assert.equal(r.values['hive-token'], '');
    assert.deepEqual(r.hiveKept(), {url: 'https://hive.example', token: 'scripted', session: ''});
    assert.deepEqual(sent(r), [['https://hive.example/api/widget', 'scripted', undefined]]);
});

test('an address that reaches the settings alone is sent no credential', async () => {
    const r = await runtime();
    const from = r.requests.length;
    // Any program that runs as the user can write the address. The token
    // was saved for https://hive.example and goes nowhere else: not to
    // another host, and not to another path or spelling of the same one.
    for (const other of ['https://evil.example', 'https://hive.example/other',
        'https://hive.example/', 'https://HIVE.example']) {
        r.change('hive-url', other);
        await r.settle();
        assert.deepEqual(sent(r).slice(from), [], other);
        assert.equal(r.indicator._statusItem.text, 'No hive token set.', other);
    }
    // And the other way: the keyring item names another address than the
    // saved one, as between the two writes of a save.
    r.change('hive-url', 'https://hive.example');
    await r.settle();
    assert.equal(sent(r).length, from + 1);
    r.keyring.items.set('hive', JSON.stringify(
        {url: 'https://other.example', token: 'other-secret', session: ''}));
    await r.indicator._readKeyring();
    assert.equal(sent(r).length, from + 1);
    assert.equal(r.indicator._statusItem.text, 'No hive token set.');
    // When the address follows, the set goes out whole.
    r.change('hive-url', 'https://other.example');
    await r.settle();
    assert.deepEqual(sent(r).at(-1), ['https://other.example/api/widget', 'other-secret', undefined]);
    // The address is reason enough to read the keyring: here the item
    // changed and nothing but the address said so.
    r.keyring.items.set('hive', JSON.stringify(
        {url: 'https://third.example', token: 'third-secret', session: ''}));
    r.change('hive-url', 'https://third.example');
    await r.settle();
    assert.deepEqual(sent(r).at(-1), ['https://third.example/api/widget', 'third-secret', undefined]);
});

test('an item this extension did not write counts as nothing saved', async () => {
    const r = await runtime();
    const from = r.requests.length;
    for (const value of ['not json', '"text"', 'null', '{"url":"https://hive.example"}',
        '{"url":"https://hive.example","token":1,"session":""}']) {
        r.keyring.items.set('hive', value);
        await r.indicator._readKeyring();
        assert.equal(r.requests.length, from, value);
        assert.equal(r.indicator._statusItem.text, 'No hive token set.', value);
    }
});

test('the keyring is read at the start, after a save and on Refresh Now, not on the timer', async () => {
    const r = await runtime();
    assert.deepEqual(r.keyring.calls, ['lookup hive']);
    for (let i = 0; i < 3; i++)
        r.tick();
    await r.settle();
    assert.equal(r.requests.length, 4);
    assert.deepEqual(r.keyring.calls, ['lookup hive']);
    // A setting that says nothing about the keyring does not read it.
    r.change('show-counts', false);
    await r.settle();
    assert.deepEqual(r.keyring.calls, ['lookup hive']);
    await r.keep({token: 'next'});
    assert.deepEqual(r.keyring.calls, ['lookup hive', 'lookup hive']);
    assert.equal(sent(r).at(-1)[1], 'next');
});

test('once Settings has saved, nothing is polled until the keyring has answered', async () => {
    const r = await runtime();
    const from = r.requests.length;
    r.keyring.hold();
    // Settings stored a new token and raised the count.
    r.keyring.items.set('hive', JSON.stringify(
        {url: 'https://hive.example', token: 'next', session: ''}));
    r.change('credentials-generation', 1);
    // A poll that is due now does not go out with the token that was
    // replaced, and the panel does not say that no token is set.
    r.tick();
    await r.settle();
    assert.equal(r.requests.length, from);
    assert.equal(r.indicator._statusItem.text, 'Refreshing hive status…');
    r.keyring.release();
    await r.settle();
    assert.deepEqual(sent(r).slice(from), [['https://hive.example/api/widget', 'next', undefined]]);
});

test('disable ends a keyring read, and its answer does nothing', async () => {
    const r = await runtime();
    const from = r.requests.length;
    const indicator = r.indicator;
    r.keyring.hold();
    r.change('credentials-generation', 1);
    const dialog = indicator._openIdeaDialog();
    r.ext.disable();
    r.keyring.release();
    await dialog;
    await r.settle();
    assert.equal(r.requests.length, from);
    assert.equal(r.dialogs.length, 0);
    assert.deepEqual(r.notices, []);
});

test('Settings shows what the keyring holds, and takes no edit before the keyring answers', async () => {
    const r = await runtime({keyring: {hive: {token: 'secret', session: 'kept'}}});
    r.keyring.hold();
    const rows = await r.openPrefs();
    const kept = ['Hive URL', 'Hive Token', 'Hive Session', 'GitHub Token'];
    for (const title of kept) {
        assert.equal(rows[title].sensitive, false, title);
        rows[title].type('typed too early');
        rows[title].apply();
    }
    r.keyring.release();
    await r.settle();
    for (const title of kept)
        assert.equal(rows[title].sensitive, true, title);
    assert.equal(rows['Hive Token'].get_text(), 'secret');
    assert.equal(rows['Hive Session'].get_text(), 'kept');
    assert.equal(rows['GitHub Token'].get_text(), 'github');
    assert.equal(r.values['hive-url'], 'https://hive.example');
    assert.deepEqual(r.hiveKept(), {url: 'https://hive.example', token: 'secret', session: 'kept'});
    assert.deepEqual(r.toasts, []);
});

test('Settings saves nothing when the keyring cannot be read', async () => {
    const r = await runtime();
    r.keyring.error = new Error('no such service');
    const rows = await r.openPrefs();
    assert.equal(r.toasts.length, 1);
    assert.match(r.toasts[0].title, /keyring/);
    r.keyring.error = null;
    const calls = r.keyring.calls.length;
    for (const title of ['Hive URL', 'Hive Token', 'Hive Session', 'GitHub Token']) {
        assert.equal(rows[title].sensitive, false, title);
        rows[title].type('');
        rows[title].apply();
    }
    await r.settle();
    assert.equal(r.keyring.calls.length, calls);
    assert.equal(r.hiveKept().token, 'secret');
    assert.equal(r.keyring.items.get('github-token'), 'github');
});

test('a save the keyring refuses changes nothing, and says so', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    const from = r.requests.length;
    r.keyring.locked = true;
    rows['Hive URL'].type('https://hive.example/base');
    rows['Hive Token'].type('next');
    rows['Hive Token'].apply();
    rows['GitHub Token'].type('next-github');
    rows['GitHub Token'].apply();
    await r.settle();
    assert.equal(r.toasts.length, 2);
    for (const toast of r.toasts)
        assert.match(toast.title, /Could not save/);
    assert.equal(r.values['hive-url'], 'https://hive.example');
    assert.equal(r.values['credentials-generation'], 0);
    assert.deepEqual(r.hiveKept(), {url: 'https://hive.example', token: 'secret', session: ''});
    assert.equal(r.keyring.items.get('github-token'), 'github');
    assert.equal(r.requests.length, from);
    // The rows still show what was typed, and the next apply saves it.
    r.keyring.locked = false;
    rows['Hive Token'].apply();
    await r.settle();
    assert.equal(r.values['hive-url'], 'https://hive.example/base');
    assert.deepEqual(r.hiveKept(), {url: 'https://hive.example/base', token: 'next', session: ''});
    assert.deepEqual(sent(r).at(-1), ['https://hive.example/base/api/widget', 'next', undefined]);
});

test('the GitHub token is saved on apply, and an empty one is removed', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    for (let i = 1; i <= 'next-github'.length; i++)
        rows['GitHub Token'].type('next-github'.slice(0, i));
    await r.settle();
    assert.equal(r.keyring.items.get('github-token'), 'github');
    rows['GitHub Token'].apply();
    await r.settle();
    assert.equal(r.keyring.items.get('github-token'), 'next-github');
    assert.equal(r.values['github-token'], '');
    rows['GitHub Token'].type('');
    rows['GitHub Token'].apply();
    await r.settle();
    assert.equal(r.keyring.items.has('github-token'), false);
    assert.deepEqual(r.toasts, []);
});

test('no credential is written to the settings, whatever is saved', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    rows['Hive URL'].type('https://other.example');
    rows['Hive Token'].type('other-secret');
    rows['Hive Session'].type('other-session');
    rows['Hive Session'].apply();
    rows['GitHub Token'].type('other-github');
    rows['GitHub Token'].apply();
    await r.settle();
    assert.deepEqual(r.hiveKept(),
        {url: 'https://other.example', token: 'other-secret', session: 'other-session'});
    // Not now, and at no moment on the way. The values only: two key names
    // hold the word "github".
    const stored = [...Object.values(r.values), ...r.written.map(([, value]) => value)].join('\n');
    for (const secret of ['secret', 'other-session', 'github'])
        assert.equal(stored.includes(secret), false, secret);
    assert.ok(r.written.length > 0);
});

test('a save stores what the rows showed at the apply, not what was typed after it', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    rows['Hive Token'].type('applied');
    rows['Hive Token'].apply();
    rows['Hive Token'].type('typed after');
    rows['GitHub Token'].type('applied-github');
    rows['GitHub Token'].apply();
    rows['GitHub Token'].type('typed after');
    await r.settle();
    assert.equal(r.hiveKept().token, 'applied');
    assert.equal(r.keyring.items.get('github-token'), 'applied-github');
    assert.equal(sent(r).at(-1)[1], 'applied');
});

test('Settings does not show or re-save credentials that were saved for another address', async () => {
    const r = await runtime();
    // The address changed outside Settings. The token is for https://hive.example.
    r.change('hive-url', 'https://evil.example');
    await r.settle();
    const rows = await r.openPrefs();
    const from = r.requests.length;
    assert.equal(rows['Hive URL'].get_text(), 'https://evil.example');
    assert.equal(rows['Hive Token'].get_text(), '');
    assert.equal(rows['Hive Session'].get_text(), '');
    // An apply of what the window shows gives that address nothing.
    for (const title of ['Hive URL', 'Hive Token', 'Hive Session'])
        rows[title].apply();
    rows['Hive URL'].type('https://evil.example/base');
    rows['Hive URL'].apply();
    await r.settle();
    assert.equal(r.requests.length, from);
    assert.equal(r.hiveKept()?.url === r.values['hive-url'], false);
});
