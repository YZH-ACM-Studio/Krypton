import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { isPlainObject, isRecord } from '../object-guards';

describe('object guards', () => {
    it('rejects null, primitives, functions and arrays before reading fields', () => {
        for (const value of [null, undefined, false, true, 0, 1, 1n, '', 'text', Symbol('id'), () => 1, [], [{}]]) {
            assert.equal(isRecord(value), false);
            assert.equal(isPlainObject(value), false);
        }
    });

    it('accepts plain objects and null-prototype dictionaries even with shadowed keys', () => {
        for (const value of [{}, { constructor: false, hasOwnProperty: 'x' }, Object.create(null)]) {
            assert.equal(isRecord(value), true);
            assert.equal(isPlainObject(value), true);
        }
    });

    it('distinguishes instances and inherited properties from plain data', () => {
        for (const value of [new Date(), new Map(), Object.create({ inherited: true })]) {
            assert.equal(isRecord(value), true);
            assert.equal(isPlainObject(value), false);
        }
    });
});
