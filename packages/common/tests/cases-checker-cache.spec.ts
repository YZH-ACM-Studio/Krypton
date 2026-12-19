import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

function loadFreshCasesModule(): typeof import('../cases') {
    const resolved = require.resolve('../cases.ts');
    delete require.cache[resolved];
    return require(resolved) as typeof import('../cases');
}

describe('PERF-090 builtinCheckerPath lazy directory cache', () => {
    it('scans the testlib checkers directory once on first valid lookup and performs zero repeat fs calls', () => {
        const cases = loadFreshCasesModule();

        let readdirCalls = 0;
        let statCalls = 0;
        const origReaddirSync = fs.readdirSync;
        const origStatSync = fs.statSync;
        (fs as any).readdirSync = function (...args: any[]) {
            readdirCalls++;
            return (origReaddirSync as any).apply(this, args);
        };
        (fs as any).statSync = function (...args: any[]) {
            statCalls++;
            return (origStatSync as any).apply(this, args);
        };

        try {
            // Invalid names with '.', '/', '\', or empty string must return null immediately with zero fs I/O.
            for (const bad of ['', 'wcmp.cpp', 'my.checker', '../wcmp', 'sub/wcmp', 'sub\\wcmp', '.gitignore']) {
                assert.equal(cases.builtinCheckerPath(bad), null, `expected null for ${JSON.stringify(bad)}`);
            }
            assert.equal(readdirCalls, 0, 'invalid checker names must not trigger directory scan');
            assert.equal(statCalls, 0, 'invalid checker names must not trigger stat calls');

            // First valid lookup triggers exactly one directory scan.
            const wcmpPath = cases.builtinCheckerPath('wcmp');
            assert.equal(typeof wcmpPath, 'string');
            assert.equal(path.basename(wcmpPath!), 'wcmp.cpp');
            assert.equal(fs.existsSync(wcmpPath!), true);
            assert.equal(readdirCalls, 1, 'first valid lookup should scan checkers directory exactly once');

            const statsAfterFirstScan = statCalls;

            // Subsequent lookups (both hits and misses) must incur zero repeat fs calls.
            for (let i = 0; i < 50; i++) {
                const ncmp = cases.builtinCheckerPath('ncmp');
                const icmp = cases.builtinCheckerPath('icmp');
                const yesno = cases.builtinCheckerPath('yesno');
                const missing = cases.builtinCheckerPath(`nonexistent_checker_${i}`);
                assert.equal(path.basename(ncmp!), 'ncmp.cpp');
                assert.equal(path.basename(icmp!), 'icmp.cpp');
                assert.equal(path.basename(yesno!), 'yesno.cpp');
                assert.equal(missing, null);
            }

            assert.equal(readdirCalls, 1, 'repeated lookups must not rescan checkers directory');
            assert.equal(statCalls, statsAfterFirstScan, 'repeated lookups must not call fs.statSync again');
        } finally {
            (fs as any).readdirSync = origReaddirSync;
            (fs as any).statSync = origStatSync;
        }
    });
});
