import { describe, expect, it } from 'vitest';
import {
  COMMON_LANG_OPTIONS,
  LANG_LABEL_MAP,
  type LangOption,
  resolveLangs,
} from '../src/lib/multi-select-presets.ts';

describe('language preset constants', () => {
  it('exposes one label per unique language id', () => {
    expect(Object.keys(LANG_LABEL_MAP).length).to.equal(COMMON_LANG_OPTIONS.length);
  });

  it('maps well-known hydro lang ids to display labels', () => {
    expect(LANG_LABEL_MAP['cc.cc20']).to.equal('C++20');
    expect(LANG_LABEL_MAP['py.py3']).to.equal('Python 3');
    expect(LANG_LABEL_MAP.java).to.equal('Java');
  });

  it('lists each C++ O2 submit id beside its standard', () => {
    const ids = COMMON_LANG_OPTIONS.map((option) => option.value);
    for (const standard of ['cc.cc20', 'cc.cc17', 'cc.cc14', 'cc.cc11']) {
      expect(ids.indexOf(`${standard}o2`)).to.equal(ids.indexOf(standard) + 1);
      expect(LANG_LABEL_MAP[`${standard}o2`]).to.equal(`${LANG_LABEL_MAP[standard]} (O2)`);
    }
    expect(LANG_LABEL_MAP['cc.cc98o2']).to.equal('C++98 (O2)');
    expect(ids.filter((id) => id.endsWith('o2'))).to.deep.equal(['cc.cc20o2', 'cc.cc17o2', 'cc.cc14o2', 'cc.cc11o2', 'cc.cc98o2']);
  });
});

describe('resolveLangs', () => {
  it('resolves known ids to their labels', () => {
    const resolved: LangOption[] = resolveLangs(['cc.cc17', 'rs']);
    expect(resolved).to.deep.equal([
      { value: 'cc.cc17', label: 'C++17' },
      { value: 'rs', label: 'Rust' },
    ]);
  });

  it('falls back to the id as label for unknown ids', () => {
    expect(resolveLangs(['scratch'])).to.deep.equal([{ value: 'scratch', label: 'scratch' }]);
  });

  it('drops empty ids and handles empty input', () => {
    expect(resolveLangs(['', 'go', ''])).to.deep.equal([{ value: 'go', label: 'Go' }]);
    expect(resolveLangs([])).to.deep.equal([]);
  });
});
