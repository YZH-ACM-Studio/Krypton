import { expect } from 'chai';
import { describe, it } from 'node:test';
import { resolveHttpCompressionEnabled } from '..';

describe('WebService HTTP compression gating', () => {
    it('disables Node HTTP compression by default when behind a reverse proxy', () => {
        expect(resolveHttpCompressionEnabled({ proxy: true }, {})).to.equal(false);
    });

    it('enables Node HTTP compression when running without a reverse proxy', () => {
        expect(resolveHttpCompressionEnabled({ proxy: false }, {})).to.equal(true);
    });

    it('allows explicit env override KRYPTON_NODE_COMPRESS=1 behind proxy', () => {
        expect(resolveHttpCompressionEnabled({ proxy: true }, { KRYPTON_NODE_COMPRESS: '1' })).to.equal(true);
    });

    it('honors explicit config.compress boolean over proxy and env', () => {
        expect(resolveHttpCompressionEnabled({ proxy: true, compress: true }, {})).to.equal(true);
        expect(resolveHttpCompressionEnabled({ proxy: false, compress: false }, { KRYPTON_NODE_COMPRESS: '1' })).to.equal(false);
    });
});
