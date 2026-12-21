// SPDX-License-Identifier: GPL-2.0-or-later
//
// Text and pattern helpers with no shell state.

import GLib from 'gi://GLib';

export const TAG = '[locus]';

export function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function describeItem(item) {
    return item.app ?? item.argv.join(' ');
}

// 1280 → 1280; "50%" of 2560 → 1280.
export function resolveLength(v, total) {
    if (typeof v === 'string' && v.trim().endsWith('%'))
        return Math.round(parseFloat(v) * total / 100);
    return Number(v) || 0;
}

// "~" or "~/x" as a whole argument; nothing else is expanded (there is no shell).
export function expandHome(arg) {
    if (arg === '~')
        return GLib.get_home_dir();
    if (arg.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), arg.slice(2)]);
    return arg;
}

export function compilePattern(pattern, where) {
    if (typeof pattern !== 'string' || pattern === '')
        throw new Error(`${where}: pattern must be a non-empty string`);
    try {
        return new RegExp(pattern, 'i');
    } catch (e) {
        throw new Error(`${where}: bad pattern "${pattern}": ${e.message}`);
    }
}

// "a.b" → "^a\.b$": an app name as a pattern that matches only that name.
export function exactPattern(name) {
    return `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

// JSON laid out the way config.json is written by hand: an object or array
// holding only plain values goes on one line, anything else is spread out.
export function formatJson(v, indent = '') {
    const plain = x => x === null || typeof x !== 'object';
    if (plain(v))
        return JSON.stringify(v);
    const inner = `${indent}  `;
    if (Array.isArray(v)) {
        if (v.every(plain))
            return `[${v.map(x => JSON.stringify(x)).join(', ')}]`;
        return `[\n${v.map(x => inner + formatJson(x, inner)).join(',\n')}\n${indent}]`;
    }
    const entries = Object.entries(v);
    if (entries.length === 0)
        return '{}';
    if (entries.every(([, x]) => plain(x)))
        return `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(', ')} }`;
    return `{\n${entries.map(([k, x]) => `${inner}${JSON.stringify(k)}: ${formatJson(x, inner)}`).join(',\n')}\n${indent}}`;
}
