// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const workspaceRoot = resolve(import.meta.dirname, '../../..');

// Kept apart from its closing brace so linters do not mistake assertion text for a live template placeholder.
const dollarBrace = '${';

function read(relative: string) {
  return readFileSync(resolve(workspaceRoot, relative), 'utf8');
}

describe('p3.25 structured programming statement UI contract', () => {
  it('uses one safe structured view in both normal and Exam Mode layouts', () => {
    const detail = read('packages/ui-next/src/pages/problem-detail.tsx');
    const view = read('packages/ui-next/src/components/programming-statement.tsx');

    expect(detail.match(/<ProgrammingStatementView/g)).to.have.length(1);
    expect(detail.match(/renderStatement\((?:true|false)\)/g)).to.have.length(2);
    expect(detail).to.include('structuredStatementSamples(structuredStatement)');
    expect(view).to.include('data-programming-statement="structured-v1"');
    expect(view).to.include('<Section title="题目描述">');
    expect(view).to.include('<Section title="输入格式">');
    expect(view).to.include('<Section title="输出格式">');
    expect(view).to.include('<Section title="样例">');
    expect(view).to.include('<Section title="时空限制">{limits}</Section>');
    expect(view).to.include('本题无输入。');
    expect(view).to.include('本题无输出。');
  });

  it('keeps one ordered card editor with explicit tri-state clearing and simple example controls', () => {
    const editor = read('packages/ui-next/src/components/programming-statement.tsx');

    for (const section of ['background', 'description', 'input', 'output', 'examples', 'hints']) {
      expect(editor).to.include(`sectionKey="${section}"`);
      expect(editor).to.include(`#statement-${dollarBrace}item.key}`);
    }
    expect(editor).to.include('<DialogTitle>确认清空区块</DialogTitle>');
    expect(editor).to.include('清空并标记为无');
    expect(editor).to.include('moveExample(index, -1)');
    expect(editor).to.include('moveExample(index, 1)');
    expect(editor).to.include('新增样例');
    expect(editor).not.to.include('sortable');
    expect(editor).not.to.include('drag');
  });

  it('packages the canonical JSON beside the readable Markdown projection', () => {
    const packaging = read('packages/ui-next/src/lib/problem-package.ts');

    expect(packaging).to.include(`name: \`${dollarBrace}folder}/problem.md\``);
    expect(packaging).to.include(`name: \`${dollarBrace}folder}/programming-statement.json\``);
    expect(packaging).to.include('JSON.stringify(pdoc.programmingStatement, null, 2)');
  });

  it('uses live server limits and rewrites structured attachment URLs in normal and Exam Mode responses', () => {
    const editor = read('packages/ui-next/src/pages/problem-edit.tsx');
    const handler = read('packages/hydrooj/src/handler/problem.ts');
    const paper = read('packages/hydrooj/src/handler/paper.ts');

    expect(editor).to.include('const statementLimits = data.programmingStatementLimits');
    expect(editor).to.include('limitsPreview={statementLimitsPreview}');
    expect(handler).to.include('this.response.body.programmingStatementLimits = programmingStatementLimits(rawPdoc.config)');
    const workspace = read('packages/hydrooj/src/lib/workspace-files.ts');
    const statement = read('packages/hydrooj/src/lib/teach-paper-statement.ts');
    // The JSON guard applies to legacy content only. Structured views must work on JSON responses too.
    expect(handler).to.match(/if \(!this\.request\.json \|\| pjax\) pdoc\.content = mapStatementLanguages\(pdoc\.content, rewrite\);\s+rewriteStatementDescriptors\(pdoc, rewrite\);/);
    expect(handler).to.include('projectWorkspaceFileUrls(this, pdoc, this.tdoc.docId, false, edition, origins)');
    expect(paper).to.include('await projectAndAbsolutizeStudentPdict(this, pdict, tdoc.docId, false, edition)');
    expect(workspace).to.include('projectWorkspaceFileUrls(handler, pdoc, tid, practice, edition, origins)');
    expect(workspace).to.include('rewriteStatementDescriptors(pdoc, rewrite)');
    expect(statement).to.include("view[key] = fields(view[key], ['content'])");
    expect(statement).to.include("view.examples.items.map((item) => fields(item, ['note']))");
    expect(statement).to.include('pdoc.programmingStatementView = view');
  });
});
