import { after, before, beforeEach } from 'node:test';
import { type Db, MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

/** Keep real deadline and feedback queries isolated even when the rest of the handler uses model doubles. */
export function useExamControlStore() {
    let mongo: MongoMemoryServer;
    let client: MongoClient;
    let db: Db;
    let sequence = 0;
    let control: typeof import('../../src/model/exam-control');
    before(async () => {
        control = require('../../src/model/exam-control');
        mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        client = await new MongoClient(mongo.getUri()).connect();
    });
    beforeEach(() => {
        db = client.db(`exam_control_${++sequence}`);
        control.setExamControlDbForTest(db);
    });
    after(async () => {
        control?.setExamControlDbForTest(null);
        try {
            await client?.close();
        } finally {
            await mongo?.stop();
        }
    });
    return () => db;
}
