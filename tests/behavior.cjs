// Execute the production ESM graph; only GNOME platform imports are doubles.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runtime} = require('./gnome-runtime.cjs');

test('repository validation executes the guard before sending credentials', async () => {
    const r = await runtime();
    for (const repo of ['owner/name', 'a/b', 'x-y/a_b-c.d', 'A0/z9'])
        assert.equal(r.github.isValidRepo(repo), true, repo);
    for (const repo of ['', null, 4, 'o/..', 'o/.', 'o/n/issues', 'o/n?x',
        'o/n#x', 'o/n\n', '-o/n', 'a'.repeat(600) + '/b']) {
        assert.equal(r.github.isValidRepo(repo), false, String(repo));
        const before = r.requests.length;
        let errors = 0;
        r.github.fileIssue(r.indicator._session, r.indicator._ideaCancel,
            repo, 'secret', [], 'title', '', {onError() { errors++; }});
        assert.equal(errors, 1);
        assert.equal(r.requests.length, before);
    }
});

test('settings replace status ownership, preserve idea POST, and gate late replies', async () => {
    const r = await runtime();
    const old = r.requests[0];
    r.indicator._fileIdea('o/n', 'github', 'title', 'body');
    const idea = r.requests[1];
    assert.notEqual(old.cancel, idea.cancel);
    r.change('hive-token', 'new-token');
    assert.equal(old.cancel.cancelled, true);
    assert.equal(idea.cancel.cancelled, undefined);
    const fresh = r.requests[2];
    assert.equal(fresh.msg.headers['X-Hive-Internal'], 'new-token');
    fresh.reply(200, '{"mode":"busy","issues":3,"prs":2}');
    assert.equal(r.indicator._label.text, 'BUSY 3/2');
    for (const [code, body, error] of [[200, '{"mode":"old"}'], [401, ''],
        [500, ''], [200, 'bad'], [0, '', new Error('offline')]]) {
        old.reply(code, body, error);
        assert.equal(r.indicator._label.text, 'BUSY 3/2');
    }
    // `fresh` is answered. Disable ends a poll that is still in flight.
    r.indicator._refresh();
    const pending = r.requests.at(-1);
    r.ext.disable();
    assert.equal(pending.cancel.cancelled, true);
    assert.equal(idea.cancel.cancelled, true);
});

test('HTTP status callback contract: success, auth, HTTP, JSON, network, cancellation', async () => {
    const r = await runtime();
    for (const [code, body, error, expected] of [
        [200, '{"issues":7}', null, 'onSuccess'],
        [401, '', null, 'onAuthError'], [403, '', null, 'onAuthError'],
        [500, '', null, 'onError'], [200, 'bad', null, 'onError'],
        [0, '', new Error('offline'), 'onError'],
        [0, '', {matches: () => true}, null]]) {
        const calls = [];
        const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
            .map(name => [name, (...args) => calls.push([name, ...args])]));
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', callbacks);
        r.requests.at(-1).reply(code, body, error);
        assert.deepEqual(calls.map(call => call[0]), expected ? [expected] : []);
        if (expected === 'onSuccess') assert.equal(calls[0][1].issues, 7);
    }
});

test('HTTP status boundaries: each code reports its own error text, exactly', async () => {
    const r = await runtime();
    const poll = (code, hiveSession) => {
        const calls = [];
        const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
            .map(name => [name, (...args) => calls.push([name, ...args])]));
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', {...callbacks, hiveSession});
        r.requests.at(-1).reply(code, '');
        return calls;
    };
    // 300 to 399 is a redirect; the codes on either side are not.
    for (const code of [300, 399]) {
        assert.deepEqual(poll(code), [['onError', `Hive redirected the request (HTTP ${code}).`,
            'Set the final HTTPS address of the hive in Settings.']]);
    }
    for (const code of [299, 400, 500])
        assert.deepEqual(poll(code), [['onError', `Hive returned HTTP ${code}.`, '']]);

    for (const code of [401, 403]) {
        assert.deepEqual(poll(code), [['onAuthError', 'Hive rejected the token.',
            `Check the hive token in Settings (HTTP ${code}).`]]);
    }
    // With a session, 401 means it ended and 403 that it was refused.
    assert.deepEqual(poll(401, 'abc'), [['onAuthError', 'Hive session ended.',
        'Sign in to the hive again as the read-role account, copy the new hive_session cookie value into Settings (HTTP 401).']]);
    assert.deepEqual(poll(403, 'abc'), [['onAuthError', 'Hive rejected the session.',
        'Check the hive session in Settings (HTTP 403).']]);
});

test('a failure while handling a reply reports the message, or a thrown non-Error itself', async t => {
    const r = await runtime();
    const log = t.mock.method(console, 'error', () => {});
    for (const [thrown, text] of [[new Error('broken'), 'broken'], ['plain text', 'plain text']]) {
        const errors = [];
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', {
                onSuccess() { throw thrown; },
                onError: (...args) => errors.push(args),
            });
        r.requests.at(-1).reply(200, '{}');
        assert.deepEqual(errors, [['Unreadable response.', text]]);
        assert.equal(log.mock.calls.at(-1).arguments[0],
            `[HiveMonitor] Failed to parse hive JSON response: ${text}`);
    }
});

test('GitHub POST serializes payload and maps filed, malformed, refused and cancelled replies', async () => {
    const r = await runtime();
    for (const [code, body, error, expected] of [
        [201, '{"number":42,"html_url":"https://github.com/o/n/issues/42"}', null, 'filed'],
        [201, 'bad', null, 'filed'], [422, '{"message":"denied"}', null, 'error'],
        [500, 'bad', null, 'error'], [0, '', new Error('offline'), 'error'],
        [0, '', {matches: () => true}, null]]) {
        const calls = [];
        r.github.fileIssue(r.indicator._session, r.indicator._ideaCancel,
            'o/n', 'token', ['idea'], 'Title', 'Body', {
                onFiled: (...args) => calls.push(['filed', ...args]),
                onError: (...args) => calls.push(['error', ...args]),
            });
        const request = r.requests.at(-1);
        assert.equal(request.msg.method, 'POST');
        assert.equal(request.msg.url, 'https://api.github.com/repos/o/n/issues');
        assert.equal(request.msg.headers.Authorization, 'Bearer token');
        const payload = JSON.parse(new TextDecoder().decode(request.msg.body.data));
        assert.equal(payload.title, 'Title');
        assert.deepEqual(payload.labels, ['idea']);
        request.reply(code, body, error);
        assert.deepEqual(calls.map(call => call[0]), expected ? [expected] : []);
        if (code === 201 && body !== 'bad') assert.equal(calls[0][1], '#42');
    }
});


test('overlapping polls render only the newest generation', async () => {
    const r = await runtime();
    r.indicator._refresh();
    r.indicator._refresh();
    r.requests[1].reply(200, '{"mode":"second"}');
    assert.equal(r.indicator._label.text, '…');
    r.requests[2].reply(200, '{"mode":"third"}');
    r.requests[0].reply(200, '{"mode":"first"}');
    assert.equal(r.indicator._label.text, 'THIRD 0/0');
});

test('invalid transport URLs call only onInvalidUrl without sending a request', async () => {
    const r = await runtime();
    for (const url of ['http://hive.example', 'https://invalid']) {
        const before = r.requests.length;
        const calls = [];
        const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
            .map(name => [name, () => calls.push(name)]));
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            url, 'token', callbacks);
        assert.deepEqual(calls, ['onInvalidUrl']);
        assert.equal(r.requests.length, before);
    }
});

test('status request refuses redirects, so the token stays on the configured address', async () => {
    const r = await runtime();
    const noRedirect = r.Soup.MessageFlags.NO_REDIRECT;
    // The poll the indicator sent on enable carries the token and the flag.
    assert.equal(r.requests[0].msg.headers['X-Hive-Internal'], 'secret');
    assert.equal(r.requests[0].msg.flags & noRedirect, noRedirect);
    for (const code of [301, 302, 303, 307, 308]) {
        const calls = [];
        const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
            .map(name => [name, (...args) => calls.push([name, ...args])]));
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', callbacks);
        const request = r.requests.at(-1);
        assert.equal(request.msg.flags & noRedirect, noRedirect);
        // A redirect is reported as itself, with the fix, not as a bare status.
        request.reply(code, '{"mode":"elsewhere"}');
        assert.deepEqual(calls, [['onError', `Hive redirected the request (HTTP ${code}).`,
            'Set the final HTTPS address of the hive in Settings.']]);
    }
});

test('the hive URL saves on apply, so a half-typed address is never sent the token', async () => {
    const r = await runtime();
    // "hive.example.co" is a registrable host on the way to "hive.example.com",
    // and port 443 of that host is not the hive on 8443.
    const final = 'https://hive.example.com:8443';
    // The saved address is on the same host, so the token stays with it.
    r.change('hive-url', `${final}/old`);
    const rows = await r.openPrefs();
    const before = r.requests.length;
    for (let i = 1; i <= final.length; i++)
        rows['Hive URL'].type(final.slice(0, i));
    assert.equal(r.values['hive-url'], `${final}/old`);
    assert.equal(r.requests.length, before);
    rows['Hive URL'].apply();
    assert.equal(r.values['hive-url'], final);
    assert.deepEqual(r.requests.slice(before).map(q => q.msg.url), [`${final}/api/widget`]);
    assert.equal(r.requests.at(-1).msg.headers['X-Hive-Internal'], 'secret');
});

test('a new hive host is not sent the token saved for the old one', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    const sent = () => r.requests.map(q => [q.msg.url, q.msg.headers['X-Hive-Internal']]);
    const before = r.requests.length;
    // Another host, and the same host on another port: both are a different
    // server, and "secret" was entered for https://hive.example.
    for (const next of ['https://other.example', 'https://hive.example:8443', '']) {
        r.change('hive-token', 'secret');
        r.change('hive-url', 'https://hive.example');
        rows['Hive Token'].set_text('secret');
        const from = r.requests.length;
        const shown = r.toasts.length;
        rows['Hive URL'].type(next);
        rows['Hive URL'].apply();
        assert.equal(r.values['hive-url'], next);
        assert.equal(r.values['hive-token'], '', next);
        assert.equal(rows['Hive Token'].get_text(), '', next);
        assert.equal(r.toasts.length, shown + 1, next);
        assert.deepEqual(sent().slice(from), [], next);
    }
    // The token typed after the address goes to that address.
    rows['Hive URL'].type('https://other.example');
    rows['Hive URL'].apply();
    rows['Hive Token'].type('other-secret');
    rows['Hive Token'].apply();
    assert.deepEqual(sent().at(-1), ['https://other.example/api/widget', 'other-secret']);
    // A new path on the same host, and a first address, keep the token.
    const shown = r.toasts.length;
    rows['Hive URL'].type('https://other.example/base');
    rows['Hive URL'].apply();
    assert.deepEqual(sent().at(-1), ['https://other.example/base/api/widget', 'other-secret']);
    r.change('hive-url', '');
    rows['Hive URL'].type('https://first.example');
    rows['Hive URL'].apply();
    assert.deepEqual(sent().at(-1), ['https://first.example/api/widget', 'other-secret']);
    assert.equal(r.toasts.length, shown);
    assert.ok(before > 0);
});

test('no order of edits sends a token to a hive it was not confirmed for', async () => {
    // The saved hive and its token, and the hive the user moves to.
    const old = ['https://hive.example', 'secret'];
    const next = ['https://other.example', 'other-secret'];
    const steps = {
        'type address': rows => rows['Hive URL'].type(next[0]),
        'apply address': rows => rows['Hive URL'].apply(),
        // One character at a time, as a keyboard does.
        'type token': rows => {
            for (let i = 1; i <= next[1].length; i++)
                rows['Hive Token'].type(next[1].slice(0, i));
        },
        'apply token': rows => rows['Hive Token'].apply(),
    };
    const names = Object.keys(steps);
    const length = 4;
    let requests = 0;
    // Every sequence of four steps, repeats included.
    for (let n = 0; n < names.length ** length; n++) {
        const order = Array.from({length},
            (_, i) => names[Math.floor(n / names.length ** i) % names.length]);
        const r = await runtime();
        const rows = await r.openPrefs();
        const from = r.requests.length;
        // A pair may go out after an apply showed its two halves together.
        const confirmed = [old.join(' ')];
        for (const name of order) {
            if (name.startsWith('apply'))
                confirmed.push(`${rows['Hive URL'].get_text()} ${rows['Hive Token'].get_text()}`);
            steps[name](rows);
        }
        for (const request of r.requests.slice(from)) {
            const pair = `${request.msg.url.replace(/\/api\/widget$/, '')} ` +
                request.msg.headers['X-Hive-Internal'];
            assert.ok(confirmed.includes(pair), `${order.join(', ')}: sent ${pair}`);
            // Nobody typed the old token for the new hive, whatever was applied.
            assert.notEqual(pair, `${next[0]} ${old[1]}`, order.join(', '));
            requests++;
        }
    }
    // The orders that end with both halves applied do reach the new hive.
    assert.ok(requests > 0);
});

test('no order of edits sends the token while a session is in use', async () => {
    // What the extension sends for a set of saved values: the address and the
    // one credential that goes to it. A session is used in place of the token.
    const inUse = values => {
        if (values['hive-session'])
            return `${values['hive-url']} session ${values['hive-session']}`;
        if (values['hive-token'])
            return `${values['hive-url']} token ${values['hive-token']}`;
        return 'nothing';
    };
    const sent = msg => {
        const address = msg.url.replace(/\/api\/widget$/, '');
        // The two credentials never go out together.
        assert.equal('Cookie' in msg.headers && 'X-Hive-Internal' in msg.headers, false);
        return 'Cookie' in msg.headers
            ? `${address} ${msg.headers.Cookie.replace('hive_session=', 'session ')}`
            : `${address} token ${msg.headers['X-Hive-Internal']}`;
    };
    // The saved hive is https://hive.example. It has a token, a session, or both.
    const saved = [['secret', ''], ['secret', 'old-session'], ['', 'old-session']];
    const other = 'https://other.example';
    const steps = {
        'type another host': rows => rows['Hive URL'].type(other),
        // The same host is the same hive, so its credentials stay.
        'type another path': rows => rows['Hive URL'].type('https://hive.example/base'),
        'type token': rows => rows['Hive Token'].type('other-secret'),
        'clear token': rows => rows['Hive Token'].type(''),
        'type session': rows => rows['Hive Session'].type('other-session'),
        'clear session': rows => rows['Hive Session'].type(''),
        // Apply on any row saves the three rows.
        'apply': rows => rows['Hive URL'].apply(),
    };
    const names = Object.keys(steps);
    const length = 5;
    const seen = new Set();
    for (const [token, session] of saved) {
        // One window for all orders. A save reads only the rows and the
        // saved values, so each order starts again from the saved set.
        const r = await runtime();
        const rows = await r.openPrefs();
        const start = {'hive-url': 'https://hive.example', 'hive-token': token,
            'hive-session': session};
        // Every sequence of five steps, repeats included.
        for (let n = 0; n < names.length ** length; n++) {
            const order = Array.from({length},
                (_, i) => names[Math.floor(n / names.length ** i) % names.length]);
            Object.assign(r.values, start);
            rows['Hive URL'].set_text(start['hive-url']);
            rows['Hive Token'].set_text(token);
            rows['Hive Session'].set_text(session);
            for (const name of order) {
                const from = r.requests.length;
                const before = inUse(r.values);
                steps[name](rows);
                const after = inUse(r.values);
                for (const request of r.requests.slice(from)) {
                    const pair = sent(request.msg);
                    const where = `saved ${token || 'no token'}, ${session || 'no session'}; ` +
                        `${order.join(', ')}; at ${name}`;
                    // A save sends what was in use before it, or what is in
                    // use after it. While a session is in use, that is the
                    // session and not the token.
                    assert.ok(pair === before || pair === after,
                        `${where}: sent ${pair}, in use before: ${before}, after: ${after}`);
                    // Nobody typed the old credentials for the other host.
                    assert.notEqual(pair, `${other} token secret`, where);
                    assert.notEqual(pair, `${other} session old-session`, where);
                    seen.add(pair);
                }
            }
        }
    }
    // The orders that end with a new set applied do reach the hive with it.
    assert.ok(seen.has(`${other} session other-session`));
    assert.ok(seen.has(`${other} token other-secret`));
    assert.ok(seen.has('https://hive.example/base session old-session'));
});

test('a filed idea is announced and refreshes the queue at once; a refused one only reports', async () => {
    const r = await runtime();
    const before = r.requests.length;
    r.indicator._fileIdea('o/n', 'github', 'Title', 'Body');
    const post = r.requests.at(-1);
    assert.equal(post.msg.method, 'POST');
    const payload = JSON.parse(new TextDecoder().decode(post.msg.body.data));
    assert.deepEqual(payload.labels, ['idea', 'test']);
    post.reply(201, '{"number":42,"html_url":"https://github.com/o/n/issues/42"}');
    assert.deepEqual(r.notices, [['Hive Monitor', 'Filed #42 on o/n.']]);
    // The POST plus one immediate status poll, not a wait for the next interval.
    assert.equal(r.requests.length, before + 2);
    assert.equal(r.requests.at(-1).msg.method, 'GET');

    r.indicator._fileIdea('o/n', 'github', 'Title', 'Body');
    const refused = r.requests.at(-1);
    const polls = r.requests.length;
    refused.reply(422, '{"message":"denied"}');
    assert.equal(r.notices.length, 2);
    assert.equal(r.notices[1][0], 'Hive Monitor');
    assert.notEqual(r.notices[1][1], '');
    assert.equal(r.requests.length, polls, 'a refusal must not trigger a poll');
});

test('the idea dialog needs a repository and token, then files only an idea with a title', async () => {
    const r = await runtime();
    const press = (dialog, label) => dialog.buttons.find(button => button.label === label).action();

    // Without a repository or a token it sends the user to Settings, not to a dialog.
    for (const key of ['github-repo', 'github-token']) {
        const saved = r.values[key];
        r.values[key] = '  ';
        r.indicator._openIdeaDialog();
        r.values[key] = saved;
    }
    assert.equal(r.dialogs.length, 0);
    assert.equal(r.preferences.length, 2);
    assert.equal(r.notices.length, 2);
    assert.equal(r.notices[0][0], 'Hive Monitor');

    r.indicator._openIdeaDialog();
    assert.equal(r.dialogs.length, 1);
    const dialog = r.dialogs[0];
    assert.equal(dialog.opened, true);
    const posts = r.requests.length;

    // A blank title keeps the dialog open, shows why, and sends nothing.
    dialog._title.set_text('   ');
    dialog._body.set_text('detail');
    press(dialog, 'File Idea');
    assert.equal(dialog.closed, false);
    assert.equal(dialog._status.text, 'A title is required.');
    assert.equal(r.requests.length, posts);

    // A title closes the dialog and files the idea with the text trimmed.
    dialog._title.set_text('  A title  ');
    dialog._body.set_text('  Some detail ');
    press(dialog, 'File Idea');
    assert.equal(dialog.closed, true);
    assert.equal(r.requests.length, posts + 1);
    const post = r.requests.at(-1);
    assert.equal(post.msg.method, 'POST');
    assert.equal(post.msg.url, 'https://api.github.com/repos/o/n/issues');
    const sent = JSON.parse(new TextDecoder().decode(post.msg.body.data));
    assert.equal(sent.title, 'A title');
    assert.match(sent.body, /Some detail/);
    assert.doesNotMatch(sent.body, /^\s|\s$/);

    // Cancel closes without sending.
    r.indicator._openIdeaDialog();
    const second = r.dialogs[1];
    press(second, 'Cancel');
    assert.equal(second.closed, true);
    assert.equal(r.requests.length, posts + 1);
});

// The extension runs inside GNOME Shell: a reply held in memory is held in
// the memory of the Shell. The hive sends the reply, so the hive must not
// decide how much of it is held.
test('a status reply is read up to a limit, whatever its status or encoding', async () => {
    const r = await runtime();
    const limit = 64 * 1024;
    const status = '{"mode":"busy","issues":1,"prs":1}';
    const padded = length => status + ' '.repeat(length - status.length);
    const huge = padded(8 * 1024 * 1024);
    const poll = (code, body, options) => {
        const calls = [];
        const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
            .map(name => [name, (...args) => calls.push([name, ...args])]));
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', callbacks);
        const request = r.requests.at(-1);
        request.reply(code, body, null, options);
        return {request, calls};
    };
    const tooLong = [['onError', 'Unreadable response.', `The reply is longer than ${limit} bytes.`]];

    // The limit itself is a good reply; one byte more is not.
    const atLimit = poll(200, padded(limit));
    assert.deepEqual(atLimit.calls.map(call => call[0]), ['onSuccess']);
    assert.equal(atLimit.calls[0][1].issues, 1);
    assert.equal(atLimit.request.closed, true);
    assert.deepEqual(poll(200, padded(limit + 1)).calls, tooLong);

    // A long reply is refused, and the rest of it is not taken.
    const long = poll(200, huge);
    assert.deepEqual(long.calls, tooLong);
    assert.ok(long.request.read <= limit + 1, `read ${long.request.read}`);
    assert.equal(long.request.closed, true);

    // Small on the wire, long after decoding: the decoded bytes count.
    const packed = poll(200, huge, {compressed: true});
    assert.deepEqual(packed.calls, tooLong);
    assert.ok(packed.request.read <= limit + 1, `read ${packed.request.read}`);

    // Soup collects these bodies itself before it reports the status. That
    // must stop at the limit too.
    for (const code of [401, 407, 421]) {
        const {request, calls} = poll(code, huge);
        assert.deepEqual(calls, tooLong, String(code));
        assert.ok(request.collected <= limit + 4096, `${code}: collected ${request.collected}`);
    }
    // A refusal of ordinary size is still reported as what it is.
    assert.deepEqual(poll(401, '{"error":"bad token"}').calls.map(call => call[0]), ['onAuthError']);

    // The body of any other status is not read at all, and the transfer ends.
    for (const [code, expected] of [[403, 'onAuthError'], [302, 'onError'], [500, 'onError']]) {
        const {request, calls} = poll(code, huge);
        assert.deepEqual(calls.map(call => call[0]), [expected], String(code));
        assert.equal(request.read, 0, String(code));
        assert.equal(request.closed, true, String(code));
    }

    // HTTP/1.1: Soup then takes a body from the socket only when it is read.
    assert.equal(long.request.msg.forceHttp1, true);
});

test('a status request ends with the caller, and a finished one lets go of the caller', async () => {
    const r = await runtime();
    const calls = [];
    const callbacks = Object.fromEntries(['onSuccess', 'onAuthError', 'onError', 'onInvalidUrl']
        .map(name => [name, () => calls.push(name)]));
    const caller = r.indicator._statusCancel;
    const held = caller.handlers.size;

    r.hive.fetchWidgetStatus(r.indicator._session, caller, 'https://hive.example', 'token', callbacks);
    const answered = r.requests.at(-1);
    assert.equal(caller.handlers.size, held + 1);
    answered.reply(200, '{"mode":"busy"}');
    assert.deepEqual(calls, ['onSuccess']);
    // One poll a minute for days: nothing may pile up on the caller.
    assert.equal(caller.handlers.size, held);

    for (const code of [200, 500]) {
        r.hive.fetchWidgetStatus(r.indicator._session, caller, 'https://hive.example', 'token', callbacks);
        const failed = r.requests.at(-1);
        failed.reply(code, 'bad');
        assert.equal(caller.handlers.size, held, String(code));
    }
    r.hive.fetchWidgetStatus(r.indicator._session, caller, 'https://hive.example', 'token', callbacks);
    r.requests.at(-1).reply(0, '', new Error('offline'));
    assert.equal(caller.handlers.size, held);

    // The request has its own cancellable, and the caller's still ends it.
    calls.length = 0;
    r.hive.fetchWidgetStatus(r.indicator._session, caller, 'https://hive.example', 'token', callbacks);
    const pending = r.requests.at(-1);
    assert.notEqual(pending.cancel, caller);
    assert.equal(pending.cancel.cancelled, undefined);
    caller.cancel();
    assert.equal(pending.cancel.cancelled, true);
    // A reply that arrives after that is not reported, not even as an error.
    pending.reply(200, '{"mode":"late"}');
    assert.deepEqual(calls, []);
});

test('the panel sends the token only to a plain https hive address', async () => {
    const r = await runtime();
    // None of these may reach the network: cleartext, credentials in the
    // address, no host, text that is not an address, and nothing at all.
    for (const bad of ['http://hive.example', 'https://user:pass@hive.example',
        'ftp://hive.example', 'hive.example', '   ', '']) {
        const before = r.requests.length;
        r.change('hive-url', bad);
        assert.equal(r.requests.length, before, `request sent for "${bad}"`);
        assert.equal(r.indicator._label.text, 'hive?');
        assert.equal(r.indicator._statusItem.text, 'No hive URL set.');
    }
    // A good address is trimmed of trailing slashes and used for the poll.
    const before = r.requests.length;
    r.change('hive-url', '  https://hive.example///  ');
    assert.deepEqual(r.requests.slice(before).map(q => q.msg.url),
        ['https://hive.example/api/widget']);
    assert.equal(r.requests.at(-1).msg.headers['X-Hive-Internal'], 'secret');
});

test('a hive session is sent as the cookie and replaces the token', async () => {
    const r = await runtime();
    r.change('hive-session', 'abc.DEF_123-xyz');
    const request = r.requests.at(-1);
    assert.equal(request.msg.headers.Cookie, 'hive_session=abc.DEF_123-xyz');
    assert.equal('X-Hive-Internal' in request.msg.headers, false);
    // With no session the token is sent and no cookie.
    r.change('hive-session', '');
    const plain = r.requests.at(-1);
    assert.equal(plain.msg.headers['X-Hive-Internal'], 'secret');
    assert.equal('Cookie' in plain.msg.headers, false);
    // A session alone is enough to poll.
    r.change('hive-token', '');
    r.change('hive-session', 'only');
    assert.equal(r.requests.at(-1).msg.headers.Cookie, 'hive_session=only');
});

test('a session that is not a cookie value sends no request', async () => {
    const r = await runtime();
    for (const bad of ['a b', 'a;b=c', 'a\nb', 'a\r\nX: y', 'a\tb', 'a"b', 'a,b', 'a\\b', 'é', 'a\x7f']) {
        assert.equal(r.hive.isValidSession(bad), false, JSON.stringify(bad));
        const before = r.requests.length;
        let invalid = 0;
        r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
            'https://hive.example', 'token', {hiveSession: bad, onInvalidUrl() { invalid++; },
                onError() {}, onAuthError() {}, onSuccess() {}});
        assert.equal(invalid, 1, JSON.stringify(bad));
        assert.equal(r.requests.length, before, JSON.stringify(bad));
    }
    assert.equal(r.hive.isValidSession('Ab1-_.~=+/'), true);
});

test('a session keeps the HTTPS-only and no-redirect rules', async () => {
    const r = await runtime();
    let invalid = 0;
    const before = r.requests.length;
    r.hive.fetchWidgetStatus(r.indicator._session, r.indicator._statusCancel,
        'http://hive.example', '', {hiveSession: 'abc', onInvalidUrl() { invalid++; },
            onError() {}, onAuthError() {}, onSuccess() {}});
    assert.equal(invalid, 1);
    assert.equal(r.requests.length, before);
    r.change('hive-session', 'abc');
    const request = r.requests.at(-1);
    assert.equal(request.msg.flags & 2, 2);
});

test('HTTP 401 with a session says the session ended', async () => {
    const r = await runtime();
    r.change('hive-session', 'abc');
    r.requests.at(-1).reply(401, '');
    assert.equal(r.indicator._statusItem.text, 'Hive session ended.');
    assert.match(r.indicator._detailItem.text, /hive_session/);
    r.change('hive-session', '');
    r.requests.at(-1).reply(401, '');
    assert.equal(r.indicator._statusItem.text, 'Hive rejected the token.');
});

test('the session is saved on apply and forgotten when the host changes', async () => {
    const r = await runtime();
    const rows = await r.openPrefs();
    const sent = () => r.requests.map(q => [q.msg.url, q.msg.headers.Cookie]);
    // Typing alone saves nothing.
    rows['Hive Session'].type('typed');
    assert.equal(r.values['hive-session'], '');
    rows['Hive Session'].apply();
    assert.equal(r.values['hive-session'], 'typed');
    assert.deepEqual(sent().at(-1), ['https://hive.example/api/widget', 'hive_session=typed']);
    // Another host: the session and the token entered for the old one are forgotten.
    const from = r.requests.length;
    rows['Hive URL'].type('https://other.example');
    rows['Hive URL'].apply();
    assert.equal(r.values['hive-session'], '');
    assert.equal(r.values['hive-token'], '');
    assert.equal(rows['Hive Session'].get_text(), '');
    // Nothing the old host was given reaches the new one.
    assert.deepEqual(sent().slice(from).filter(([u]) => u.includes('other.example')), []);
    // The session typed for the new address goes to it only.
    rows['Hive Session'].type('new');
    rows['Hive Session'].apply();
    assert.deepEqual(sent().at(-1), ['https://other.example/api/widget', 'hive_session=new']);
});

test('disable() closes an open idea dialog, so a later submit files nothing', async () => {
    const r = await runtime();
    r.indicator._openIdeaDialog();
    const dialog = r.dialogs[0];
    const posts = r.requests.length;
    r.ext.disable();
    assert.equal(dialog.closed, true);
    dialog._title.set_text('An idea');
    assert.doesNotThrow(() => dialog.buttons.find(b => b.label === 'File Idea').action());
    assert.equal(r.requests.length, posts);
});

test('an idea reply arriving after disable() neither throws, notifies nor refreshes', async () => {
    const r = await runtime();
    r.indicator._fileIdea('o/n', 'github', 'title', 'body');
    const idea = r.requests.at(-1);
    const requests = r.requests.length;
    r.ext.disable();
    assert.doesNotThrow(() => idea.reply(201, '{"number":42}'));
    assert.equal(r.notices.length, 0);
    assert.equal(r.requests.length, requests);

    r.indicator._fileIdea('o/n', 'github', 'title', 'body');
    assert.equal(r.requests.length, requests);
});
