/* Where the credentials are kept: the keyring, through libsecret.
 *
 * GSettings is dconf, and any program that runs as the user can read dconf.
 * The keyring is encrypted on disk and is opened when the user signs in.
 *
 * Two items. The hive item holds the address with the token and the session
 * that were saved for it, as one value. One value is read and written whole,
 * so a reader never gets the token of one save with the session of the next,
 * and the address in it says where the two may go. The GitHub token is the
 * other item. It only ever goes to api.github.com.
 *
 * The three GSettings keys that held these values stay in the schema. They are
 * read once more to move what they hold, and are emptied after that.
 */

import Secret from 'gi://Secret?version=1';

const SCHEMA = new Secret.Schema('org.gnome.shell.extensions.hive-monitor',
    Secret.SchemaFlags.NONE, {credential: Secret.SchemaAttributeType.STRING});

const HIVE = {credential: 'hive'};
const GITHUB = {credential: 'github-token'};

/* No hive credentials: nothing is saved, or nothing for this address. */
export const NO_HIVE = Object.freeze({url: '', token: '', session: ''});

function call(method, ...args) {
    return new Promise((resolve, reject) => {
        Secret[`password_${method}`](...args, (_source, result) => {
            try {
                resolve(Secret[`password_${method}_finish`](result));
            } catch (error) {
                reject(error);
            }
        });
    });
}

/* Store `value` as the item with `attributes`, or remove the item when
 * `value` is empty. */
async function keep(attributes, label, value, cancellable) {
    if (!value) {
        await call('clear', SCHEMA, attributes, cancellable);
        return;
    }
    const stored = await call('store', SCHEMA, attributes,
        Secret.COLLECTION_DEFAULT, label, value, cancellable);
    if (!stored)
        throw new Error('The keyring did not store the value');
}

/* The saved hive address with its token and session.
 *
 * A keyring that stays locked answers as if it held nothing, with no error.
 * So an empty answer is never a reason to remove or replace what is saved. */
export async function loadHive(cancellable = null) {
    const value = await call('lookup', SCHEMA, HIVE, cancellable);
    if (!value)
        return NO_HIVE;
    try {
        const {url, token, session} = JSON.parse(value);
        if ([url, token, session].every(part => typeof part === 'string'))
            return {url, token, session};
    } catch {
        // Not a value this extension wrote. Treat it as nothing saved.
    }
    return NO_HIVE;
}

/* Save the address with its token and session as one item. With neither a
 * token nor a session there is nothing to keep, and the item is removed. */
export async function saveHive({url, token, session}, cancellable = null) {
    const value = token || session ? JSON.stringify({url, token, session}) : '';
    await keep(HIVE, 'Hive Monitor: hive token and session', value, cancellable);
}

/* The token and session that may go to `url`: the saved ones when they were
 * saved for exactly this address, and none for any other address. So an
 * address that reaches the settings alone, from any program that can write
 * dconf, is sent nothing. */
export function hiveFor(saved, url) {
    return saved.url === url ? saved : NO_HIVE;
}

export async function loadGithubToken(cancellable = null) {
    return await call('lookup', SCHEMA, GITHUB, cancellable) ?? '';
}

export async function saveGithubToken(token, cancellable = null) {
    await keep(GITHUB, 'Hive Monitor: GitHub token', token, cancellable);
}

/* Move credentials that an earlier version left in GSettings to the keyring.
 *
 * The earlier version sent the saved token and session to the saved address,
 * so the three are moved as that set. A value is emptied in GSettings only
 * after the keyring has it: when the keyring cannot store, this throws and
 * the value stays where it was. */
export async function migrate(settings, cancellable = null) {
    const token = settings.get_string('hive-token');
    const session = settings.get_string('hive-session');
    if (token || session) {
        await saveHive({url: settings.get_string('hive-url'), token, session}, cancellable);
        settings.reset('hive-token');
        settings.reset('hive-session');
    }
    const github = settings.get_string('github-token');
    if (github) {
        await saveGithubToken(github, cancellable);
        settings.reset('github-token');
    }
}
