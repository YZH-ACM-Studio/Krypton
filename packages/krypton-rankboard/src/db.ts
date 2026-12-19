import { db } from 'hydrooj';
import type { AwardType, ImportBatch, PersonRecord, RankBoardConfig } from './types';

export const awardTypesColl = db.collection<AwardType>('rankboard.award_types');
export const peopleColl = db.collection<PersonRecord>('rankboard.people');
export const configColl = db.collection<RankBoardConfig>('rankboard.config');
export const importBatchesColl = db.collection<ImportBatch>('rankboard.import_batches');

let indexesPromise: Promise<void> | null = null;

export async function ensureIndexes(): Promise<void> {
    const pending = (indexesPromise ||= Promise.all([
        awardTypesColl.createIndex({ key: 1 }, { unique: true }),
        awardTypesColl.createIndex({ order: 1, hidden: 1 }),
        peopleColl.createIndex({ studentDocId: 1 }, { unique: true }),
        peopleColl.createIndex({ updatedAt: -1 }),
        peopleColl.createIndex({ 'awards.type': 1 }),
        peopleColl.createIndex({ 'awards.importBatchId': 1 }, { partialFilterExpression: { 'awards.importBatchId': { $exists: true } } }),
        // 未回滚批次的 contentHash 唯一——把 check-then-insert 的并发竞态
        // 关死（第二个同内容 insert 直接 E11000）；已回滚批次不占位。
        // partial index 只支持等值，故用布尔 `rolledBack:false` 而非
        // `rolledBackAt $exists`（后者内部转 $not，partial index 不允许）。
        importBatchesColl.createIndex({ contentHash: 1 }, { unique: true, partialFilterExpression: { rolledBack: false } }),
        importBatchesColl.createIndex({ createdAt: -1 }),
    ]).then(() => undefined));
    try {
        await pending;
    } catch (error) {
        if (indexesPromise === pending) indexesPromise = null;
        throw error;
    }
}

/**
 * Preset 22 award types from the legacy CAUCOJRankBoard. Seeded on first
 * boot if `rankboard.award_types` is empty.
 */
export const PRESET_AWARD_TYPES: Array<Omit<AwardType, '_id'>> = [
    { key: 'icpc_gold', name: 'ICPC-金奖', weight: 6.0, hidden: false, order: 10, builtin: true },
    { key: 'icpc_silver', name: 'ICPC-银奖', weight: 4.0, hidden: false, order: 20, builtin: true },
    { key: 'icpc_bronze', name: 'ICPC-铜奖', weight: 2.0, hidden: false, order: 30, builtin: true },
    { key: 'icpc_ec_gold', name: 'ICPC-EC-金奖', weight: 4.5, hidden: false, order: 40, builtin: true },
    { key: 'icpc_ec_silver', name: 'ICPC-EC-银奖', weight: 3.5, hidden: false, order: 50, builtin: true },
    { key: 'icpc_ec_bronze', name: 'ICPC-EC-铜奖', weight: 2.5, hidden: false, order: 60, builtin: true },
    { key: 'ccpc_gold', name: 'CCPC-金奖', weight: 6.0, hidden: false, order: 70, builtin: true },
    { key: 'ccpc_silver', name: 'CCPC-银奖', weight: 4.0, hidden: false, order: 80, builtin: true },
    { key: 'ccpc_bronze', name: 'CCPC-铜奖', weight: 2.0, hidden: false, order: 90, builtin: true },
    { key: 'baidu_gold', name: '百度之星-金奖', weight: 3.5, hidden: false, order: 100, builtin: true },
    { key: 'baidu_silver', name: '百度之星-银奖', weight: 2.5, hidden: false, order: 110, builtin: true },
    { key: 'baidu_bronze', name: '百度之星-铜奖', weight: 1.5, hidden: false, order: 120, builtin: true },
    { key: 'pat_top', name: 'PAT-顶级', weight: 3.0, hidden: false, order: 130, builtin: true },
    { key: 'pat_a', name: 'PAT-甲级', weight: 1.5, hidden: false, order: 140, builtin: true },
    { key: 'pat_b', name: 'PAT-乙级', weight: 0.8, hidden: false, order: 150, builtin: true },
    { key: 'ladder_team_special', name: '天梯赛-团队特等奖', weight: 3.0, hidden: false, order: 160, builtin: true },
    { key: 'ladder_team_1', name: '天梯赛-团队一等奖', weight: 2.5, hidden: false, order: 170, builtin: true },
    { key: 'ladder_team_2', name: '天梯赛-团队二等奖', weight: 1.8, hidden: false, order: 180, builtin: true },
    { key: 'ladder_team_3', name: '天梯赛-团队三等奖', weight: 1.2, hidden: false, order: 190, builtin: true },
    { key: 'ladder_individual_1', name: '天梯赛-个人一等奖', weight: 2.0, hidden: false, order: 200, builtin: true },
    { key: 'ladder_individual_2', name: '天梯赛-个人二等奖', weight: 1.5, hidden: false, order: 210, builtin: true },
    { key: 'ladder_individual_3', name: '天梯赛-个人三等奖', weight: 1.0, hidden: false, order: 220, builtin: true },
];

export async function seedAwardTypesIfEmpty(): Promise<void> {
    try {
        await awardTypesColl.bulkWrite(
            PRESET_AWARD_TYPES.map((preset) => ({
                updateOne: {
                    filter: { key: preset.key },
                    update: { $setOnInsert: { ...preset } as AwardType },
                    upsert: true,
                },
            })),
            { ordered: false },
        );
    } catch (error: unknown) {
        const bulkErr = error as {
            code?: number;
            writeErrors?: Array<{ code?: number }>;
            result?: { hasWriteConcernError?: () => boolean };
        };
        const hasWriteConcernError = Boolean(bulkErr?.result?.hasWriteConcernError?.());
        const writeErrors = Array.isArray(bulkErr?.writeErrors) ? bulkErr.writeErrors : null;
        const onlyDuplicateKeys = !hasWriteConcernError && (
            (writeErrors !== null && writeErrors.length > 0 && writeErrors.every((entry) => entry.code === 11000))
            || (writeErrors === null && bulkErr?.code === 11000)
        );
        if (onlyDuplicateKeys) return;
        throw error;
    }
}

export async function getConfig(): Promise<{ baseScore: number }> {
    const doc = await configColl.findOne({ _id: 'global' });
    return { baseScore: doc ? doc.baseScore : 100 };
}

export async function setConfig(input: { baseScore: number }): Promise<void> {
    await configColl.updateOne(
        { _id: 'global' },
        {
            $set: { baseScore: input.baseScore, updatedAt: new Date() },
        },
        { upsert: true },
    );
}
