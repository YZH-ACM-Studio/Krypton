import { expect } from 'chai';
import type { AddressInfo } from 'node:net';
import { before, describe, it } from 'node:test';
import Koa from 'koa';
import Body from 'koa-body';
import { BODY_OPTIONS, FORM_ARRAY_LIMIT, FORM_PARAMETER_LIMIT } from '../body-options';
import { Types } from '../validator';

interface ParsedFormResponse {
    status: number;
    handlerCalled: boolean;
    body: Record<string, unknown> | null;
    errors: Error[];
}

/** Posts a urlencoded body through koa-body and returns response status, parsed body, and errors. */
async function postForm(options: Parameters<typeof Body>[0], form: URLSearchParams): Promise<ParsedFormResponse> {
    const app = new Koa();
    const errors: Error[] = [];
    let handlerCalled = false;
    app.on('error', (err: Error) => {
        errors.push(err);
    });
    app.use(Body(options));
    app.use((ctx) => {
        handlerCalled = true;
        ctx.body = ctx.request.body;
    });
    const server = app.listen(0);
    try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: form });
        const body = response.ok ? ((await response.json()) as Record<string, unknown>) : null;
        return { status: response.status, handlerCalled, body, errors };
    } finally {
        server.close();
    }
}

/** Posts a urlencoded body through koa-body and returns what the handler would see for `uids`. */
async function parsedUids(options: Parameters<typeof Body>[0], count: number): Promise<unknown> {
    const form = new URLSearchParams({ operation: 'unrank_roster_save' });
    for (let index = 1; index <= count; index++) form.append('uids', String(index));
    const { body } = await postForm(options, form);
    return body?.uids;
}

describe('form body options', () => {
    let defaults: unknown;
    let configured: unknown;
    before(async () => {
        defaults = await parsedUids({ multipart: true }, 21);
        configured = await parsedUids(BODY_OPTIONS, 21);
    });

    it('reproduces the qs default: 21 repeated fields stop being an array and fail NumericArray', () => {
        expect(Array.isArray(defaults)).to.equal(false);
        expect(() => Types.NumericArray(defaults)).to.throw();
    });

    it('keeps 21 repeated form fields as an array that NumericArray accepts', () => {
        expect(configured).to.deep.equal(Array.from({ length: 21 }, (_, index) => String(index + 1)));
        expect(Types.NumericArray(configured)).to.deep.equal(Array.from({ length: 21 }, (_, index) => index + 1));
    });

    it('keeps a full contest-sized list as an array', async () => {
        const uids = await parsedUids(BODY_OPTIONS, 600);
        expect(Array.isArray(uids)).to.equal(true);
        expect((uids as unknown[]).length).to.equal(600);
    });

    it('preserves 1,200 repeated fields and trailing form parameters past qs default parameterLimit(1000)', async () => {
        const form = new URLSearchParams();
        for (let index = 1; index <= 1200; index++) form.append('uids', String(index));
        form.append('operation', 'unrank_roster_save');
        form.append('trailing', 'preserved');

        const legacy = await postForm({ multipart: true, formLimit: '8mb', queryString: { arrayLimit: FORM_ARRAY_LIMIT } }, form);
        expect(legacy.status).to.equal(200);
        expect((legacy.body?.uids as unknown[]).length).to.equal(1000);
        expect(legacy.body?.operation).to.equal(undefined);
        expect(legacy.body?.trailing).to.equal(undefined);

        const configuredResult = await postForm(BODY_OPTIONS, form);
        expect(configuredResult.status).to.equal(200);
        expect(configuredResult.handlerCalled).to.equal(true);
        expect(Array.isArray(configuredResult.body?.uids)).to.equal(true);
        const uids = configuredResult.body?.uids as string[];
        expect(uids).to.have.lengthOf(1200);
        expect(uids[0]).to.equal('1');
        expect(uids[1199]).to.equal('1200');
        expect(configuredResult.body?.operation).to.equal('unrank_roster_save');
        expect(configuredResult.body?.trailing).to.equal('preserved');
    });

    it('fails fast with HTTP 400 when total form parameters exceed FORM_PARAMETER_LIMIT', async () => {
        expect(FORM_PARAMETER_LIMIT).to.equal(FORM_ARRAY_LIMIT + 1000);
        const form = new URLSearchParams();
        for (let index = 0; index <= FORM_PARAMETER_LIMIT; index++) form.append(`k${index}`, '1');

        const result = await postForm(BODY_OPTIONS, form);
        expect(result.status).to.equal(400);
        expect(result.handlerCalled).to.equal(false);
        expect(result.errors[0]).to.be.instanceOf(RangeError);
    });

    it('fails fast with HTTP 400 when repeated array elements exceed FORM_ARRAY_LIMIT', async () => {
        const form = new URLSearchParams();
        for (let index = 1; index <= FORM_ARRAY_LIMIT + 1; index++) form.append('uids', String(index));

        const result = await postForm(BODY_OPTIONS, form);
        expect(result.status).to.equal(400);
        expect(result.handlerCalled).to.equal(false);
        expect(result.errors[0]).to.be.instanceOf(RangeError);
    });
});
