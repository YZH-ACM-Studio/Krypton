export type TrainingProblemSearchStatus = 'accepted' | 'partiallyAccepted' | 'previouslyAccepted' | 'attempted' | 'unattempted';

export interface TrainingProblemSearchChapter {
  id: number;
  title: string;
  completed?: boolean;
}

export interface TrainingProblemSearchRow {
  docId: number;
  displayPid: string;
  title: string;
  status: TrainingProblemSearchStatus;
  completedChapterCount: number;
  chapters: TrainingProblemSearchChapter[];
}

interface TrainingSearchNode {
  _id: number;
  title?: string;
  pids?: Array<number | string>;
}

interface TrainingSearchProblem {
  docId?: number;
  pid?: string;
  title?: string;
}

interface TrainingSearchStatus {
  status?: number;
}

interface TrainingSearchNodeStatus {
  donePids?: number[];
}

export interface TrainingListContextualProgress {
  completedProblemCount?: number;
  doneNids?: number[];
  nsdict?: Record<string, TrainingSearchNodeStatus & { isDone?: boolean; isProgress?: boolean; isOpen?: boolean; isInvalid?: boolean }>;
}

export function resolveTrainingListProgress(
  legacyStatus: { donePids?: number[]; doneNids?: number[] },
  contextualProgress?: TrainingListContextualProgress,
): { completedProblemCount: number; doneNids: number[]; nsdict: TrainingListContextualProgress['nsdict'] } {
  if (contextualProgress) {
    return {
      completedProblemCount:
        Number.isSafeInteger(contextualProgress.completedProblemCount) && Number(contextualProgress.completedProblemCount) >= 0
          ? Number(contextualProgress.completedProblemCount)
          : 0,
      doneNids: Array.isArray(contextualProgress.doneNids) ? contextualProgress.doneNids.map(Number) : [],
      nsdict: contextualProgress.nsdict,
    };
  }
  return {
    completedProblemCount: Array.isArray(legacyStatus.donePids) ? legacyStatus.donePids.length : 0,
    doneNids: Array.isArray(legacyStatus.doneNids) ? legacyStatus.doneNids.map(Number) : [],
    nsdict: undefined,
  };
}

export interface TrainingProblemSearchIndexEntry {
  row: TrainingProblemSearchRow;
  displayPidLower: string;
  docIdStr: string;
  titleLower: string;
}

export type TrainingProblemSearchIndex = readonly TrainingProblemSearchIndexEntry[];

export function buildTrainingProblemIndex({
  dag,
  pdict,
  psdict,
  nsdict = {},
  controlled = false,
}: {
  dag: TrainingSearchNode[];
  pdict: Record<string, TrainingSearchProblem | undefined>;
  psdict: Record<string, TrainingSearchStatus | undefined>;
  nsdict?: Record<string, TrainingSearchNodeStatus | undefined>;
  controlled?: boolean;
}): TrainingProblemSearchIndex {
  const doneByChapter = new Map<number, Set<number>>();
  if (controlled) {
    for (const chapter of dag) {
      if (doneByChapter.has(chapter._id)) continue;
      const donePids = nsdict[String(chapter._id)]?.donePids;
      doneByChapter.set(chapter._id, new Set((donePids || []).map(Number)));
    }
  }

  const rows = new Map<number, TrainingProblemSearchRow>();
  const seenChaptersByDocId = new Map<number, Set<number>>();
  for (const chapter of dag) {
    const chapterDone = controlled ? doneByChapter.get(chapter._id) : undefined;
    for (const rawPid of chapter.pids || []) {
      const pdoc = pdict[String(rawPid)];
      const docId = Number(pdoc?.docId);
      if (!Number.isSafeInteger(docId) || docId <= 0) continue;

      let row = rows.get(docId);
      let seenChapters = seenChaptersByDocId.get(docId);
      if (!row || !seenChapters) {
        const psdoc = psdict[String(docId)];
        row = {
          docId,
          displayPid: String(pdoc?.pid || docId),
          title: String(pdoc?.title || '未命名'),
          status: psdoc?.status === 1 ? 'accepted' : psdoc ? 'attempted' : 'unattempted',
          completedChapterCount: 0,
          chapters: [],
        };
        seenChapters = new Set<number>();
        rows.set(docId, row);
        seenChaptersByDocId.set(docId, seenChapters);
      }
      if (!seenChapters.has(chapter._id)) {
        seenChapters.add(chapter._id);
        const completed = controlled && (chapterDone?.has(docId) ?? false);
        row.chapters.push({
          id: chapter._id,
          title: String(chapter.title || `阶段 ${chapter._id}`),
          ...(controlled ? { completed } : {}),
        });
        if (completed) row.completedChapterCount += 1;
      }
    }
  }

  const index: TrainingProblemSearchIndexEntry[] = [];
  for (const row of rows.values()) {
    if (controlled) {
      if (row.completedChapterCount === row.chapters.length) row.status = 'accepted';
      else if (row.completedChapterCount > 0) row.status = 'partiallyAccepted';
      else if (psdict[String(row.docId)]?.status === 1) row.status = 'previouslyAccepted';
      else row.status = 'unattempted';
    }
    index.push({
      row,
      displayPidLower: row.displayPid.toLocaleLowerCase(),
      docIdStr: String(row.docId),
      titleLower: row.title.toLocaleLowerCase(),
    });
  }
  return index;
}

export function filterTrainingProblemIndex(
  index: TrainingProblemSearchIndex,
  query: string,
  limit = 20,
): { total: number; results: TrainingProblemSearchRow[] } {
  const keyword = query.trim().toLocaleLowerCase();
  if (!keyword) return { total: 0, results: [] };

  const maxResults = Math.max(0, limit);
  const results: TrainingProblemSearchRow[] = [];
  let total = 0;
  for (const entry of index) {
    if (
      entry.displayPidLower.includes(keyword)
      || entry.docIdStr.includes(keyword)
      || entry.titleLower.includes(keyword)
    ) {
      total += 1;
      if (results.length < maxResults) results.push(entry.row);
    }
  }
  return { total, results };
}

export function searchTrainingProblems({
  dag,
  pdict,
  psdict,
  nsdict = {},
  controlled = false,
  query,
  limit = 20,
}: {
  dag: TrainingSearchNode[];
  pdict: Record<string, TrainingSearchProblem | undefined>;
  psdict: Record<string, TrainingSearchStatus | undefined>;
  nsdict?: Record<string, TrainingSearchNodeStatus | undefined>;
  controlled?: boolean;
  query: string;
  limit?: number;
}): { total: number; results: TrainingProblemSearchRow[] } {
  if (!query.trim()) return { total: 0, results: [] };
  const index = buildTrainingProblemIndex({ dag, pdict, psdict, nsdict, controlled });
  return filterTrainingProblemIndex(index, query, limit);
}
