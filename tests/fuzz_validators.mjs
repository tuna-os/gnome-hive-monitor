// Property tests for the validators that decide where a credential is sent.
// A seeded generator makes every run identical, so a failure reproduces.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import gnome from './gnome-runtime.cjs';

const SEED = 178;
const ITERATIONS = 30000;

const {github, hive} = await gnome.runtime();
const source = await readFile(new URL('../ideaValidation.js', import.meta.url), 'utf8');
const {parseLabels} = await import(`data:text/javascript,${encodeURIComponent(source)}`);

const ALNUM = [...'abcXYZ019'];
const HOSTILE = [...'/..#?%;,"\\\n\r\t\0 @:&=+-_~<>[]{}|^`\'\x01\x1b\x7f\x85\xa0\u00e9\u4e2d\u2028\u202e\ufeff\uff0f\uff0e',
    '\u{1f600}', '\ud800', '%2e', '%2F', '../'];
const ANY = [...HOSTILE, ...ALNUM];

// mulberry32: a small PRNG with a 32-bit seed.
function generator(seed) {
    let state = seed;
    const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const int = max => Math.floor(random() * max);
    const pick = list => list[int(list.length)];
    const text = (alphabet, max) => Array.from({length: int(max + 1)}, () => pick(alphabet)).join('');
    // Put one hostile piece at a random place, the ends included.
    const spoil = value => {
        const at = int(value.length + 1);
        return value.slice(0, at) + pick(HOSTILE) + value.slice(at);
    };
    return {int, pick, text, spoil};
}

// Plain random text is almost never accepted, so a property about accepted
// values would check nothing. Most candidates are therefore a plausible value,
// and half of those have one hostile piece added.
function candidate(g, plausible) {
    if (g.int(4) === 0)
        return g.text(ANY, 12);
    const value = plausible();
    return g.int(2) === 0 ? value : g.spoil(value);
}

function fuzzAccepted(isValid, plausible, check) {
    const g = generator(SEED);
    let accepted = 0;
    for (let i = 0; i < ITERATIONS; i++) {
        const value = candidate(g, () => plausible(g));
        if (!isValid(value))
            continue;
        accepted++;
        check(value, `seed ${SEED}, iteration ${i}: ${JSON.stringify(value)}`);
    }
    assert.ok(accepted > ITERATIONS / 10, `only ${accepted} values were accepted`);
}

test('an accepted repo always gives the issues path of that repo on api.github.com', () => {
    const chars = [...ALNUM, '.', '.', '.', '.', '-', '_'];
    fuzzAccepted(github.isValidRepo, g => `${g.pick(ALNUM)}${g.text(chars, 4)}/${g.text(chars, 4)}`,
        (repo, where) => {
            const raw = `https://api.github.com/repos/${repo}/issues`;
            const url = new URL(raw);
            assert.equal(url.origin, 'https://api.github.com', where);
            assert.equal(url.username + url.password, '', where);
            // href keeps a bare '?' or '#', which search and hash hide.
            assert.equal(url.href, raw, where);
            assert.equal(url.search, '', where);
            assert.equal(url.hash, '', where);
            assert.equal(url.pathname, `/repos/${repo}/issues`, where);
            const segments = url.pathname.split('/');
            assert.equal(segments.length, 5, where);
            for (const segment of segments.slice(1))
                assert.ok(!['', '.', '..'].includes(segment), where);
        });
});

test('an accepted session is always one cookie value', () => {
    const chars = [...ALNUM, ...'-_.~=+/%!#$&\'()*:<>?@[]^`{|}'];
    fuzzAccepted(hive.isValidSession, g => g.text(chars, 12), (session, where) => {
        assert.notEqual(session, '', where);
        for (const char of session) {
            // Printable ASCII only: no control character, space or non-ASCII.
            assert.ok(char > ' ' && char <= '~', where);
            assert.ok(!';,"\\'.includes(char), where);
        }
    });
});

test('parsed labels are never empty, untrimmed or repeated', () => {
    const g = generator(SEED);
    // Few distinct labels and many separators, so that repeats are common.
    const chars = ['a', 'b', ',', ',', ' ', '\t'];
    let repeats = 0;
    for (let i = 0; i < ITERATIONS; i++) {
        const raw = candidate(g, () => g.text(chars, 24));
        const where = `seed ${SEED}, iteration ${i}: ${JSON.stringify(raw)}`;
        let labels;
        assert.doesNotThrow(() => { labels = parseLabels(raw); }, where);
        assert.ok(Array.isArray(labels), where);
        for (const label of labels) {
            assert.notEqual(label, '', where);
            assert.equal(label, label.trim(), where);
            assert.ok(!label.includes(','), where);
        }
        assert.equal(new Set(labels).size, labels.length, where);
        // Nothing is lost or invented: the same set as the pieces of raw.
        const pieces = raw.split(',').map(piece => piece.trim()).filter(Boolean);
        assert.deepEqual(new Set(labels), new Set(pieces), where);
        if (pieces.length > labels.length)
            repeats++;
    }
    assert.ok(repeats > ITERATIONS / 10, `only ${repeats} inputs had a repeated label`);
});

test('labels that are not a string parse to an empty list', () => {
    const g = generator(SEED);
    const makers = [
        () => null, () => undefined, () => NaN, () => g.int(1000), () => g.int(2) === 1,
        () => BigInt(g.int(1000)), () => Symbol(g.text(ANY, 4)), () => () => 'a,b',
        () => [g.text(ANY, 6)], () => ({length: g.int(9), split: () => ['a']}),
        () => new String(g.text(ANY, 6)), () => Object.create(null),
        () => ({toString() { throw new Error('must not be converted'); }}),
    ];
    for (let i = 0; i < ITERATIONS; i++) {
        const maker = g.int(makers.length);
        assert.deepEqual(parseLabels(makers[maker]()), [],
            `seed ${SEED}, iteration ${i}, maker ${maker}`);
    }
});
