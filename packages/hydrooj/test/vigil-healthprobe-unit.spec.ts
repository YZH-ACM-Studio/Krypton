import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const REPO_ROOT = resolve(__dirname, '../../..');
const UNIT_PATH = resolve(REPO_ROOT, 'ops/systemd/vigil-healthprobe.service');

describe('vigil-healthprobe systemd unit', () => {
    it('exists and loads /opt/krypton-vigil/.env via EnvironmentFile', () => {
        assert.equal(existsSync(UNIT_PATH), true, `Missing systemd unit: ${UNIT_PATH}`);
        const content = readFileSync(UNIT_PATH, 'utf8');
        assert.ok(
            content.includes('EnvironmentFile=-/opt/krypton-vigil/.env'),
            'vigil-healthprobe.service must contain EnvironmentFile=-/opt/krypton-vigil/.env',
        );
    });
});
