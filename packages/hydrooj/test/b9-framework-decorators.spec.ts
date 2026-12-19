import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Schema from 'schemastery';
import {
    get,
    lookupErrorMessageTranslation,
    param,
    post,
    query,
    resolveErrorTransport,
    route,
    Types,
    ValidationError,
} from '@hydrooj/framework';

class DecoratorTestHandler {
    request: { query?: any; body?: any; params?: any } = { query: {}, body: {}, params: {} };
    args: Record<string, any> = { domainId: 'system' };

    @param('pin', Types.Boolean, true)
    @param('hidden', Types.Boolean, true)
    @param('implicitFlag', Types.Boolean)
    updateBooleans(_ctx: { domainId: string }, pin?: boolean, hidden?: boolean, implicitFlag?: boolean) {
        return { pin, hidden, implicitFlag };
    }

    @post('expectedStructureRevision', Types.UnsignedInt, true)
    @post('difficulty', Types.UnsignedInt, true)
    @post('lockHidden', Types.Boolean, true)
    @param('offset', Types.Int, true)
    @param('score', Types.Float, true)
    updateNumbers(
        domainId: string,
        expectedStructureRevision?: number,
        difficulty?: number,
        lockHidden?: boolean,
        offset?: number,
        score?: number,
    ) {
        return { domainId, expectedStructureRevision, difficulty, lockHidden, offset, score };
    }

    @param('seatPlanRevision', Types.PositiveInt, true)
    @param('level', Types.Range([0, 1, 2]), true)
    @param('positiveRange', Types.Range([1, 2]), true)
    validatePositiveAndRange(
        _ctx: { domainId: string },
        seatPlanRevision?: number,
        level?: number,
        positiveRange?: number,
    ) {
        return { seatPlanRevision, level, positiveRange };
    }

    @param('schemaNum', Schema.number().min(0), true)
    @param('schemaBool', Schema.boolean(), true)
    validateSchemas(_ctx: { domainId: string }, schemaNum?: number, schemaBool?: boolean) {
        return { schemaNum, schemaBool };
    }

    @post('title', Types.Title)
    @post('optionalNote', Types.String, true)
    postWithRequiredBody(domainId: string, title: string, optionalNote?: string) {
        return { domainId, title, optionalNote };
    }

    @post('lockHidden', Types.Boolean, true)
    postWithOptionalOnly(domainId: string, lockHidden?: boolean) {
        return { domainId, lockHidden };
    }

    @get('page', Types.PositiveInt)
    @query('tag', Types.String, true)
    getWithQuery(domainId: string, page: number, tag?: string) {
        return { domainId, page, tag };
    }

    @route('id', Types.PositiveInt)
    @route('sub', Types.String, true)
    getWithRoute(domainId: string, id: number, sub?: string) {
        return { domainId, id, sub };
    }

    @param('mode', [(v: unknown) => (v === undefined ? 'default' : String(v)), (v: unknown) => v !== 'bad', 'convert'] as any)
    withConvertOptional(_ctx: { domainId: string }, mode: string) {
        return { mode };
    }
}

function invoke(handler: any, method: string, rawArgs: any) {
    return handler[method](rawArgs);
}

describe('ARCH-068: parameter decorators preserve JSON false/0 values, validate them, and fail closed on missing @post body', () => {
    it('preserves explicit JSON false and 0 for optional Types.Boolean while keeping undefined/null/empty optional', () => {
        const h = new DecoratorTestHandler();

        const falsyJson = invoke(h, 'updateBooleans', {
            domainId: 'system',
            pin: false,
            hidden: false,
            implicitFlag: false,
        });
        assert.deepEqual(falsyJson, { pin: false, hidden: false, implicitFlag: false });

        const zeroAndFalseStrings = invoke(h, 'updateBooleans', {
            domainId: 'system',
            pin: 0,
            hidden: 'false',
            implicitFlag: '0',
        });
        assert.deepEqual(zeroAndFalseStrings, { pin: false, hidden: false, implicitFlag: false });

        const truthyValues = invoke(h, 'updateBooleans', {
            domainId: 'system',
            pin: true,
            hidden: 'true',
            implicitFlag: 1,
        });
        assert.deepEqual(truthyValues, { pin: true, hidden: true, implicitFlag: true });

        const omitted = invoke(h, 'updateBooleans', { domainId: 'system' });
        assert.deepEqual(omitted, { pin: undefined, hidden: undefined, implicitFlag: undefined });

        const emptyValues = invoke(h, 'updateBooleans', {
            domainId: 'system',
            pin: undefined,
            hidden: null,
            implicitFlag: '',
        });
        assert.deepEqual(emptyValues, { pin: undefined, hidden: undefined, implicitFlag: undefined });
    });

    it('preserves JSON 0 for optional UnsignedInt/Int/Float and rejects NaN instead of silently dropping it', () => {
        const h = new DecoratorTestHandler();
        h.request.body = {
            expectedStructureRevision: 0,
            difficulty: 0,
            lockHidden: false,
        };
        const res = invoke(h, 'updateNumbers', {
            domainId: 'cs101',
            offset: 0,
            score: 0,
        });
        assert.deepEqual(res, {
            domainId: 'cs101',
            expectedStructureRevision: 0,
            difficulty: 0,
            lockHidden: false,
            offset: 0,
            score: 0,
        });

        // Empty values remain undefined
        h.request.body = { expectedStructureRevision: '', difficulty: null };
        const emptyRes = invoke(h, 'updateNumbers', {
            domainId: 'cs101',
            offset: undefined,
            score: '',
        });
        assert.deepEqual(emptyRes, {
            domainId: 'cs101',
            expectedStructureRevision: undefined,
            difficulty: undefined,
            lockHidden: undefined,
            offset: undefined,
            score: undefined,
        });

        // NaN is falsy in JS, so it must NOT bypass validation!
        h.request.body = { expectedStructureRevision: Number.NaN };
        assert.throws(
            () => invoke(h, 'updateNumbers', { domainId: 'cs101' }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'expectedStructureRevision',
        );

        h.request.body = {};
        assert.throws(
            () => invoke(h, 'updateNumbers', { domainId: 'cs101', score: Number.NaN }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'score',
        );
    });

    it('rejects JSON 0 for optional PositiveInt and out-of-range Range instead of silently bypassing validation', () => {
        const h = new DecoratorTestHandler();

        assert.throws(
            () => invoke(h, 'validatePositiveAndRange', { domainId: 'system', seatPlanRevision: 0 }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'seatPlanRevision',
        );

        assert.throws(
            () => invoke(h, 'validatePositiveAndRange', { domainId: 'system', positiveRange: 0 }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'positiveRange',
        );

        const valid = invoke(h, 'validatePositiveAndRange', {
            domainId: 'system',
            seatPlanRevision: 3,
            level: 0,
            positiveRange: 1,
        });
        assert.deepEqual(valid, { seatPlanRevision: 3, level: 0, positiveRange: 1 });

        const omitted = invoke(h, 'validatePositiveAndRange', { domainId: 'system' });
        assert.deepEqual(omitted, { seatPlanRevision: undefined, level: undefined, positiveRange: undefined });
    });

    it('preserves JSON 0 and false for optional Schemastery Schema parameters', () => {
        const h = new DecoratorTestHandler();
        assert.deepEqual(
            invoke(h, 'validateSchemas', { domainId: 'system', schemaNum: 0, schemaBool: false }),
            { schemaNum: 0, schemaBool: false },
        );
        assert.deepEqual(
            invoke(h, 'validateSchemas', { domainId: 'system', schemaNum: null, schemaBool: '' }),
            { schemaNum: undefined, schemaBool: undefined },
        );
    });

    it('throws user-facing ValidationError instead of 500 TypeError when @post body (or @get query / @route params) is missing or non-object', () => {
        for (const badBody of [undefined, null, 'plain text body', ['array', 'body'], 42]) {
            const h = new DecoratorTestHandler();
            h.request.body = badBody;
            let caught: unknown;
            try {
                invoke(h, 'postWithRequiredBody', { domainId: 'system' });
            } catch (err) {
                caught = err;
            }
            assert.ok(caught instanceof ValidationError, `expected ValidationError for body=${String(badBody)}, got ${String(caught)}`);
            assert.equal((caught as any).params[0], 'title');
            const transport = resolveErrorTransport(caught, {
                locale: 'en',
                lookup: lookupErrorMessageTranslation,
            });
            assert.equal(transport.userFacing, true);
            assert.ok(transport.status >= 400 && transport.status < 500, `expected 4xx status, got ${transport.status}`);
            assert.equal(transport.error.name, 'ValidationError');

            // Optional-only @post handler cleanly receives undefined instead of crashing
            const optRes = invoke(h, 'postWithOptionalOnly', { domainId: 'system' });
            assert.deepEqual(optRes, { domainId: 'system', lockHidden: undefined });
        }

        // Missing query / params objects also fail closed with ValidationError, never TypeError
        const hQuery = new DecoratorTestHandler();
        hQuery.request.query = undefined;
        assert.throws(
            () => invoke(hQuery, 'getWithQuery', { domainId: 'system' }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'page',
        );

        const hRoute = new DecoratorTestHandler();
        hRoute.request.params = undefined;
        assert.throws(
            () => invoke(hRoute, 'getWithRoute', { domainId: 'system' }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'id',
        );

        // Missing domainId still fails with ValidationError('domainId')
        const hDomain = new DecoratorTestHandler();
        assert.throws(
            () => invoke(hDomain, 'postWithOptionalOnly', {}),
            (err: any) => err instanceof ValidationError && err.params[0] === 'domainId',
        );
    });

    it('preserves isOptional === "convert" semantics for empty vs falsy non-empty values', () => {
        const h = new DecoratorTestHandler();
        assert.deepEqual(invoke(h, 'withConvertOptional', { domainId: 'system' }), { mode: 'default' });
        assert.deepEqual(invoke(h, 'withConvertOptional', { domainId: 'system', mode: 0 }), { mode: '0' });
        assert.deepEqual(invoke(h, 'withConvertOptional', { domainId: 'system', mode: false }), { mode: 'false' });
        assert.throws(
            () => invoke(h, 'withConvertOptional', { domainId: 'system', mode: 'bad' }),
            (err: any) => err instanceof ValidationError && err.params[0] === 'mode',
        );
    });
});
