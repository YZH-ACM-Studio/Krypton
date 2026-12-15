import { createRequire } from 'node:module';

const packageRequire = createRequire(new URL('./package.json', import.meta.url));
const viteRequire = createRequire(packageRequire.resolve('vite/package.json'));
const postcss = viteRequire('postcss');
const lightningcss = viteRequire('lightningcss');

const CHROME_86_TARGET = { chrome: 86 << 16 };
const CONDITIONAL_AT_RULES = new Set(['media', 'supports', 'container', 'document', 'scope', 'starting-style']);
const DYNAMIC_VH_PATTERN = /(?<![a-z0-9_-])(\d+(?:\.\d+)?|\.\d+)[dsl]vh(?![a-z0-9_-])/gi;
const SCALE_VAR_PROP_PATTERN = /^--tw-scale-[xyz]$/i;
const PERCENT_NUMBER_PATTERN = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))%\s*$/;
const ISOLATE_FORGIVING_PSEUDO_PATTERN = /(?<!\\):(?:(?:popover-open|open|modal|user-valid|user-invalid|focus-visible)\b|has\()/i;

/**
 * Derive the sibling legacy CSS path for a stylesheet path/URL.
 * Preserves query strings and hash fragments and is idempotent.
 *
 * @param {string} file - Stylesheet path or URL.
 * @returns {string} Legacy stylesheet path/URL with `.legacy.css` suffix.
 */
export function legacyCssFilename(file) {
  if (typeof file !== 'string' || !file) return file;
  const suffixIndex = file.search(/[?#]/);
  const pathname = suffixIndex === -1 ? file : file.slice(0, suffixIndex);
  const suffix = suffixIndex === -1 ? '' : file.slice(suffixIndex);
  if (!pathname.endsWith('.css') || pathname.endsWith('.legacy.css')) return file;
  return `${pathname.slice(0, -4)}.legacy.css${suffix}`;
}

// ---------------------------------------------------------------------------
// Low-level CSS scanning helpers (escape / quote / bracket / paren aware)
// ---------------------------------------------------------------------------

function skipEscape(str, index) {
  let i = index + 1;
  if (i >= str.length) return i;
  if (/[0-9a-fA-F]/.test(str[i])) {
    let hexCount = 0;
    while (i < str.length && hexCount < 6 && /[0-9a-fA-F]/.test(str[i])) {
      i += 1;
      hexCount += 1;
    }
    if (i < str.length && /\s/.test(str[i])) i += 1;
    return i;
  }
  return i + 1;
}

function skipString(str, quoteIndex) {
  const quote = str[quoteIndex];
  let i = quoteIndex + 1;
  while (i < str.length) {
    if (str[i] === '\\') {
      i = skipEscape(str, i);
      continue;
    }
    if (str[i] === quote) return i + 1;
    i += 1;
  }
  return str.length;
}

function findMatchingClose(str, openIndex, openChar, closeChar) {
  let depth = 1;
  let i = openIndex + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i = skipEscape(str, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipString(str, i);
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i = skipEscape(str, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipString(str, i);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const part = str.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
    i += 1;
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function splitCssValues(value) {
  const tokens = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = -1;
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === '\\') {
      if (start === -1) start = i;
      i = skipEscape(value, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (start === -1) start = i;
      i = skipString(value, i);
      continue;
    }
    if (ch === '(') {
      if (start === -1) start = i;
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '[') {
      if (start === -1) start = i;
      bracketDepth += 1;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (/\s/.test(ch) && parenDepth === 0 && bracketDepth === 0) {
      if (start !== -1) {
        tokens.push(value.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
    i += 1;
  }
  if (start !== -1) tokens.push(value.slice(start));
  return tokens;
}

// ---------------------------------------------------------------------------
// Pass 1a: Flatten @layer in CSS Cascade Level 5 order
// ---------------------------------------------------------------------------

function createLayerNode(name) {
  return {
    name,
    children: new Map(),
    order: [],
    nodes: [],
  };
}

function ensureLayerPath(rootTree, segments) {
  let current = rootTree;
  for (const segment of segments) {
    let next = current.children.get(segment);
    if (!next) {
      next = createLayerNode(segment);
      current.children.set(segment, next);
      current.order.push(next);
    }
    current = next;
  }
  return current;
}

function containsLayerAtRule(container) {
  let found = false;
  container.walkAtRules((atRule) => {
    if (atRule.name.toLowerCase() === 'layer') {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

function appendWrappedNode(bucket, wrappers, node) {
  if (wrappers.length === 0) {
    bucket.push(node);
    return;
  }
  // Reuse the trailing wrapper chain when consecutive nodes share identical enclosing at-rules.
  let container = bucket;
  let matchedDepth = 0;
  for (let i = 0; i < wrappers.length; i += 1) {
    const last = container[container.length - 1];
    if (
      last
      && last.type === 'atrule'
      && last.name === wrappers[i].name
      && last.params === wrappers[i].params
      && Array.isArray(last.nodes)
    ) {
      container = last.nodes;
      matchedDepth = i + 1;
    } else {
      break;
    }
  }

  let wrapped = node;
  for (let i = wrappers.length - 1; i >= matchedDepth; i -= 1) {
    const atRule = postcss.atRule({ name: wrappers[i].name, params: wrappers[i].params });
    atRule.append(wrapped);
    wrapped = atRule;
  }
  if (matchedDepth === 0) {
    bucket.push(wrapped);
  } else {
    // Walk down to the matching parent AtRule and append cleanly via PostCSS API.
    let targetAtRule = bucket[bucket.length - 1];
    for (let i = 1; i < matchedDepth; i += 1) {
      targetAtRule = targetAtRule.nodes[targetAtRule.nodes.length - 1];
    }
    targetAtRule.append(wrapped);
  }
}

function emitLayerTree(layerNode, output) {
  for (const childLayer of layerNode.order) {
    emitLayerTree(childLayer, output);
  }
  for (const node of layerNode.nodes) {
    output.push(node);
  }
}

function flattenCascadeLayers(root) {
  if (!containsLayerAtRule(root)) return;

  const layerTree = createLayerNode('__root__');
  const preambleNodes = [];
  const unlayeredNodes = [];
  let anonCounter = 0;

  function targetBucket(layerPath) {
    if (layerPath.length === 0) return unlayeredNodes;
    return ensureLayerPath(layerTree, layerPath).nodes;
  }

  function collect(container, layerPath, wrappers) {
    for (const child of container.nodes || []) {
      if (child.type === 'comment') continue;
      if (child.type === 'atrule') {
        const lowerName = child.name.toLowerCase();
        if ((lowerName === 'charset' || lowerName === 'import') && layerPath.length === 0 && wrappers.length === 0) {
          preambleNodes.push(child.clone());
          continue;
        }
        if (lowerName === 'layer') {
          if (!child.nodes) {
            // Statement form: @layer a, b, c;
            for (const rawName of splitTopLevelCommas(child.params)) {
              const segments = rawName.split('.').map((s) => s.trim()).filter(Boolean);
              if (segments.length > 0) {
                ensureLayerPath(layerTree, [...layerPath, ...segments]);
              }
            }
          } else {
            const trimmed = child.params.trim();
            const subSegments = trimmed
              ? trimmed.split('.').map((s) => s.trim()).filter(Boolean)
              : [`__anon_${anonCounter++}`];
            const nextPath = [...layerPath, ...subSegments];
            ensureLayerPath(layerTree, nextPath);
            collect(child, nextPath, wrappers);
          }
          continue;
        }
        if (CONDITIONAL_AT_RULES.has(lowerName) && Array.isArray(child.nodes)) {
          if (containsLayerAtRule(child)) {
            collect(child, layerPath, [...wrappers, { name: child.name, params: child.params }]);
          } else {
            appendWrappedNode(targetBucket(layerPath), wrappers, child.clone());
          }
          continue;
        }
        appendWrappedNode(targetBucket(layerPath), wrappers, child.clone());
        continue;
      }
      appendWrappedNode(targetBucket(layerPath), wrappers, child.clone());
    }
  }

  collect(root, [], []);

  const flattened = [...preambleNodes];
  emitLayerTree(layerTree, flattened);
  flattened.push(...unlayeredNodes);

  root.removeAll();
  for (const node of flattened) {
    root.append(node);
  }
}

// ---------------------------------------------------------------------------
// Pass 1b: Expand :where(...), :is(...), and multi-argument :not(a, b)
// ---------------------------------------------------------------------------

function splitComplexSelector(selector) {
  const trimmed = selector.trim();
  const compounds = [];
  const combinators = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let buf = '';
  let i = 0;

  const isCombinatorChar = (ch) => ch === '>' || ch === '+' || ch === '~';

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '\\') {
      const next = skipEscape(trimmed, i);
      buf += trimmed.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = skipString(trimmed, i);
      buf += trimmed.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && (/\s/.test(ch) || isCombinatorChar(ch))) {
      let j = i;
      let comb = ' ';
      while (j < trimmed.length && /\s/.test(trimmed[j])) j += 1;
      if (j < trimmed.length && isCombinatorChar(trimmed[j])) {
        comb = trimmed[j];
        j += 1;
        while (j < trimmed.length && /\s/.test(trimmed[j])) j += 1;
      }
      compounds.push(buf);
      combinators.push(comb);
      buf = '';
      i = j;
      continue;
    }
    buf += ch;
    i += 1;
  }
  compounds.push(buf);
  return { compounds, combinators };
}

function splitSubject(complexSelector) {
  const { compounds, combinators } = splitComplexSelector(complexSelector);
  if (combinators.length === 0) {
    return { ancestorPrefix: '', subject: compounds[0] ?? '' };
  }
  let ancestorPrefix = '';
  for (let i = 0; i < combinators.length; i += 1) {
    ancestorPrefix += compounds[i] + combinators[i];
  }
  return {
    ancestorPrefix,
    subject: compounds[compounds.length - 1] ?? '',
  };
}

function extractLeadingTypeSelector(compound) {
  if (!compound) return { type: '', rest: '' };
  const first = compound[0];
  if (first === '.' || first === '#' || first === '[' || first === ':' || first === '*') {
    return { type: '', rest: compound };
  }
  // Parse identifier (possibly with namespace prefix like svg|a or *|div)
  let i = 0;
  while (i < compound.length) {
    const ch = compound[i];
    if (ch === '\\') {
      i = skipEscape(compound, i);
      continue;
    }
    if (ch === '.' || ch === '#' || ch === '[' || ch === ':' || /\s/.test(ch)) break;
    i += 1;
  }
  return { type: compound.slice(0, i), rest: compound.slice(i) };
}

function splitTrailingPseudoElement(compound) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = 0;
  while (i < compound.length) {
    const ch = compound[i];
    if (ch === '\\') {
      i = skipEscape(compound, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipString(compound, i);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && parenDepth === 0 && bracketDepth === 0 && compound[i + 1] === ':') {
      return { base: compound.slice(0, i), pseudoElement: compound.slice(i) };
    }
    i += 1;
  }
  return { base: compound, pseudoElement: '' };
}

function mergeCompoundParts(prefix, subject, suffix) {
  if (!prefix && !suffix) return subject;
  if (!subject || subject === '*') return `${prefix}${suffix}`;
  if (prefix === '*') return `${subject}${suffix}`;

  const { base: prefixBase, pseudoElement: prefixPe } = splitTrailingPseudoElement(prefix);
  const { type: prefixType, rest: prefixRest } = extractLeadingTypeSelector(prefixBase);
  const { type: subjectType, rest: subjectRest } = extractLeadingTypeSelector(subject);

  if (prefixType && subjectType) {
    if (prefixType.toLowerCase() !== subjectType.toLowerCase()) {
      return null;
    }
    return `${prefixType}${prefixRest}${subjectRest}${prefixPe}${suffix}`;
  }
  if (subjectType && !prefixType) {
    return `${subjectType}${prefixBase}${subjectRest}${prefixPe}${suffix}`;
  }
  return `${prefixBase}${subject}${prefixPe}${suffix}`;
}

function findNextFunctionalPseudo(str, namesSet, fromIndex = 0) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = fromIndex;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i = skipEscape(str, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipString(str, i);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
      if (str[i + 1] === ':') {
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < str.length && /[a-zA-Z-]/.test(str[j])) j += 1;
      if (j > i + 1 && str[j] === '(') {
        const name = str.slice(i + 1, j).toLowerCase();
        const closeIndex = findMatchingClose(str, j, '(', ')');
        if (closeIndex !== -1) {
          if (namesSet.has(name)) {
            return { name, start: i, argStart: j + 1, end: closeIndex };
          }
          i = closeIndex + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  return null;
}

const MATCH_PSEUDO_NAMES = new Set(['where', 'is']);
const NOT_PSEUDO_NAMES = new Set(['not']);
const INNER_SELECTOR_PSEUDO_NAMES = new Set(['has']);

function expandNotAndInnerPseudos(compound) {
  let current = compound;

  // 1. Expand :not(a, b) and :not(:is(a, b)) -> :not(a):not(b)
  let searchFrom = 0;
  while (searchFrom < current.length) {
    const match = findNextFunctionalPseudo(current, NOT_PSEUDO_NAMES, searchFrom);
    if (!match) break;
    const inner = current.slice(match.argStart, match.end);
    const expandedArgs = expandSelectorList(inner);
    const replacement = expandedArgs.length > 0
      ? expandedArgs.map((arg) => `:not(${arg})`).join('')
      : `:not(${inner})`;
    current = current.slice(0, match.start) + replacement + current.slice(match.end + 1);
    searchFrom = match.start + replacement.length;
  }

  // 2. Also expand any :where()/:is()/:not(a,b) nested inside :has(...)
  searchFrom = 0;
  while (searchFrom < current.length) {
    const match = findNextFunctionalPseudo(current, INNER_SELECTOR_PSEUDO_NAMES, searchFrom);
    if (!match) break;
    const inner = current.slice(match.argStart, match.end);
    if (/:(?:where|is|not)\(/i.test(inner)) {
      const expandedArgs = expandSelectorList(inner);
      const replacement = `:${match.name}(${expandedArgs.join(',')})`;
      current = current.slice(0, match.start) + replacement + current.slice(match.end + 1);
      searchFrom = match.start + replacement.length;
    } else {
      searchFrom = match.end + 1;
    }
  }

  return current;
}

function expandCompound(compound) {
  const match = findNextFunctionalPseudo(compound, MATCH_PSEUDO_NAMES, 0);
  if (!match) {
    return [{ ancestorPrefix: '', subject: expandNotAndInnerPseudos(compound) }];
  }

  const prefix = compound.slice(0, match.start);
  const inner = compound.slice(match.argStart, match.end);
  const suffix = compound.slice(match.end + 1);

  const innerSelectors = expandSelectorList(inner);
  const results = [];

  for (const arg of innerSelectors) {
    const { ancestorPrefix: argAncestor, subject: argSubject } = splitSubject(arg);
    const merged = mergeCompoundParts(prefix, argSubject, suffix);
    if (merged === null) continue;

    // Recursively expand any remaining :where()/:is() in suffix
    const further = expandCompound(merged);
    for (const item of further) {
      let combinedAncestor = '';
      if (argAncestor && item.ancestorPrefix) {
        combinedAncestor = `${argAncestor}${item.ancestorPrefix}`;
      } else {
        combinedAncestor = argAncestor || item.ancestorPrefix;
      }
      results.push({ ancestorPrefix: combinedAncestor, subject: item.subject });
    }
  }

  return results;
}

function expandSingleComplexSelector(selector) {
  const { compounds, combinators } = splitComplexSelector(selector);
  let partials = [''];

  for (let i = 0; i < compounds.length; i += 1) {
    const expanded = expandCompound(compounds[i]);
    const comb = i > 0 ? combinators[i - 1] : '';
    const nextPartials = [];

    for (const base of partials) {
      for (const item of expanded) {
        if (!item.ancestorPrefix) {
          nextPartials.push(i === 0 ? item.subject : `${base}${comb}${item.subject}`);
        } else if (i === 0) {
          nextPartials.push(`${item.ancestorPrefix}${item.subject}`);
        } else if (item.ancestorPrefix.endsWith(' ')) {
          // Compound has both an external ancestor (`base` + `comb`) and an internal ancestor (`item.ancestorPrefix`).
          nextPartials.push(`${item.ancestorPrefix}${base}${comb}${item.subject}`);
          if (comb === ' ') {
            nextPartials.push(`${base} ${item.ancestorPrefix}${item.subject}`);
          }
        } else {
          nextPartials.push(`${base}${comb}${item.ancestorPrefix}${item.subject}`);
        }
      }
    }
    partials = nextPartials;
    if (partials.length > 512) {
      partials = partials.slice(0, 512);
    }
  }

  return partials.map((s) => s.trim()).filter(Boolean);
}

function expandSelectorList(selectorList) {
  const seen = new Set();
  const output = [];
  for (const item of splitTopLevelCommas(selectorList)) {
    const expanded = expandSingleComplexSelector(item);
    for (const sel of expanded) {
      if (!seen.has(sel)) {
        seen.add(sel);
        output.push(sel);
      }
    }
  }
  return output;
}

function isInsideKeyframes(rule) {
  let parent = rule.parent;
  while (parent) {
    if (parent.type === 'atrule' && /^(?:-webkit-|-moz-|-o-)?keyframes$/i.test(parent.name)) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function transformSelectors(root) {
  const rulesToProcess = [];
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule)) return;
    if (!/:(?:where|is|not)\(/i.test(rule.selector)) return;
    rulesToProcess.push(rule);
  });

  for (const rule of rulesToProcess) {
    const hadForgivingPseudo = /:(?:where|is)\(/i.test(rule.selector);
    const expanded = expandSelectorList(rule.selector);
    if (expanded.length === 0) continue;

    if (hadForgivingPseudo && expanded.length > 1) {
      const safe = [];
      const isolated = [];
      for (const sel of expanded) {
        if (ISOLATE_FORGIVING_PSEUDO_PATTERN.test(sel)) {
          isolated.push(sel);
        } else {
          safe.push(sel);
        }
      }
      if (safe.length > 0 && isolated.length > 0) {
        rule.selector = safe.join(',');
        let anchor = rule;
        for (const isoSel of isolated) {
          const clone = rule.clone({ selector: isoSel });
          anchor.after(clone);
          anchor = clone;
        }
        continue;
      }
    }

    rule.selector = expanded.join(',');
  }
}

// ---------------------------------------------------------------------------
// Pass 1c: Expand Chrome 87+ logical properties to LTR physical properties
// ---------------------------------------------------------------------------

const DIRECT_LOGICAL_PROP_MAP = new Map([
  ['inset-inline-start', 'left'],
  ['inset-inline-end', 'right'],
  ['inset-block-start', 'top'],
  ['inset-block-end', 'bottom'],
  ['padding-inline-start', 'padding-left'],
  ['padding-inline-end', 'padding-right'],
  ['padding-block-start', 'padding-top'],
  ['padding-block-end', 'padding-bottom'],
  ['margin-inline-start', 'margin-left'],
  ['margin-inline-end', 'margin-right'],
  ['margin-block-start', 'margin-top'],
  ['margin-block-end', 'margin-bottom'],
  ['border-inline-start', 'border-left'],
  ['border-inline-end', 'border-right'],
  ['border-block-start', 'border-top'],
  ['border-block-end', 'border-bottom'],
  ['border-inline-start-width', 'border-left-width'],
  ['border-inline-end-width', 'border-right-width'],
  ['border-block-start-width', 'border-top-width'],
  ['border-block-end-width', 'border-bottom-width'],
  ['border-inline-start-style', 'border-left-style'],
  ['border-inline-end-style', 'border-right-style'],
  ['border-block-start-style', 'border-top-style'],
  ['border-block-end-style', 'border-bottom-style'],
  ['border-inline-start-color', 'border-left-color'],
  ['border-inline-end-color', 'border-right-color'],
  ['border-block-start-color', 'border-top-color'],
  ['border-block-end-color', 'border-bottom-color'],
  ['border-start-start-radius', 'border-top-left-radius'],
  ['border-start-end-radius', 'border-top-right-radius'],
  ['border-end-start-radius', 'border-bottom-left-radius'],
  ['border-end-end-radius', 'border-bottom-right-radius'],
  ['inline-size', 'width'],
  ['min-inline-size', 'min-width'],
  ['max-inline-size', 'max-width'],
  ['block-size', 'height'],
  ['min-block-size', 'min-height'],
  ['max-block-size', 'max-height'],
]);

const TWO_SIDED_VALUE_PAIR_MAP = new Map([
  ['inset-inline', ['left', 'right']],
  ['inset-block', ['top', 'bottom']],
  ['padding-inline', ['padding-left', 'padding-right']],
  ['padding-block', ['padding-top', 'padding-bottom']],
  ['margin-inline', ['margin-left', 'margin-right']],
  ['margin-block', ['margin-top', 'margin-bottom']],
  ['border-inline-width', ['border-left-width', 'border-right-width']],
  ['border-block-width', ['border-top-width', 'border-bottom-width']],
  ['border-inline-style', ['border-left-style', 'border-right-style']],
  ['border-block-style', ['border-top-style', 'border-bottom-style']],
  ['border-inline-color', ['border-left-color', 'border-right-color']],
  ['border-block-color', ['border-top-color', 'border-bottom-color']],
]);

const TWO_SIDED_FULL_VALUE_MAP = new Map([
  ['border-inline', ['border-left', 'border-right']],
  ['border-block', ['border-top', 'border-bottom']],
]);

function expandLogicalProperties(root) {
  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (prop.startsWith('--')) return;

    if (prop === 'inset') {
      const vals = splitCssValues(decl.value);
      if (vals.length === 0) return;
      const top = vals[0];
      const right = vals[1] ?? top;
      const bottom = vals[2] ?? top;
      const left = vals[3] ?? right;
      decl.cloneBefore({ prop: 'top', value: top });
      decl.cloneBefore({ prop: 'right', value: right });
      decl.cloneBefore({ prop: 'bottom', value: bottom });
      decl.cloneBefore({ prop: 'left', value: left });
      decl.remove();
      return;
    }

    const directTarget = DIRECT_LOGICAL_PROP_MAP.get(prop);
    if (directTarget) {
      decl.prop = directTarget;
      return;
    }

    const valuePairTargets = TWO_SIDED_VALUE_PAIR_MAP.get(prop);
    if (valuePairTargets) {
      const vals = splitCssValues(decl.value);
      if (vals.length === 0) return;
      const startVal = vals[0];
      const endVal = vals[1] ?? startVal;
      decl.cloneBefore({ prop: valuePairTargets[0], value: startVal });
      decl.cloneBefore({ prop: valuePairTargets[1], value: endVal });
      decl.remove();
      return;
    }

    const fullValueTargets = TWO_SIDED_FULL_VALUE_MAP.get(prop);
    if (fullValueTargets) {
      decl.cloneBefore({ prop: fullValueTargets[0], value: decl.value });
      decl.cloneBefore({ prop: fullValueTargets[1], value: decl.value });
      decl.remove();
    }
  });
}

// ---------------------------------------------------------------------------
// Pass 1d: Prepend vh fallback for dvh / svh / lvh declarations
// ---------------------------------------------------------------------------

function replaceDynamicVhWithVh(value) {
  DYNAMIC_VH_PATTERN.lastIndex = 0;
  return value.replace(DYNAMIC_VH_PATTERN, '$1vh');
}

function addDynamicViewportFallbacks(root) {
  root.walkDecls((decl) => {
    const fallbackValue = replaceDynamicVhWithVh(decl.value);
    if (fallbackValue === decl.value) return;

    if (decl.prop.startsWith('--')) {
      // Custom properties accept arbitrary token streams at parse time, so leaving
      // a second `--x: ...dvh` declaration after `--x: ...vh` overwrites the fallback
      // and causes IACVT in Chrome 86-107 (and lightningcss drops the earlier decl).
      decl.value = fallbackValue;
      return;
    }

    const parent = decl.parent;
    if (parent && Array.isArray(parent.nodes)) {
      const index = parent.index(decl);
      for (let i = index - 1; i >= 0; i -= 1) {
        const prev = parent.nodes[i];
        if (
          prev.type === 'decl'
          && prev.prop.toLowerCase() === decl.prop.toLowerCase()
          && prev.value === fallbackValue
          && Boolean(prev.important) === Boolean(decl.important)
        ) {
          return;
        }
      }
    }
    decl.cloneBefore({ value: fallbackValue });
  });
}

// ---------------------------------------------------------------------------
// Pass 1e: Lower standalone translate / rotate / scale into transform
// ---------------------------------------------------------------------------

function percentToUnitless(token) {
  const match = PERCENT_NUMBER_PATTERN.exec(token);
  if (!match) return token;
  const num = Number(match[1]) / 100;
  if (!Number.isFinite(num)) return token;
  return String(Number(num.toPrecision(12)));
}

function translateToFunction(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  const vals = splitCssValues(trimmed);
  if (vals.length === 1) return `translate(${vals[0]})`;
  if (vals.length === 2) return `translate(${vals[0]}, ${vals[1]})`;
  if (vals.length >= 3) return `translate3d(${vals[0]}, ${vals[1]}, ${vals[2]})`;
  return null;
}

function rotateToFunction(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  const vals = splitCssValues(trimmed);
  if (vals.length === 1) return `rotate(${vals[0]})`;
  if (vals.length === 2) {
    const axis = vals[0].toLowerCase();
    if (axis === 'x') return `rotateX(${vals[1]})`;
    if (axis === 'y') return `rotateY(${vals[1]})`;
    if (axis === 'z') return `rotateZ(${vals[1]})`;
    return `rotate(${vals[0]} ${vals[1]})`;
  }
  if (vals.length >= 4) return `rotate3d(${vals[0]}, ${vals[1]}, ${vals[2]}, ${vals[3]})`;
  return null;
}

function scaleToFunction(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  const vals = splitCssValues(trimmed).map(percentToUnitless);
  if (vals.length === 1) return `scale(${vals[0]})`;
  if (vals.length === 2) return `scale(${vals[0]}, ${vals[1]})`;
  if (vals.length >= 3) return `scale3d(${vals[0]}, ${vals[1]}, ${vals[2]})`;
  return null;
}

function lowerIndividualTransforms(root) {
  // Tailwind v4 emits `--tw-scale-x: 0%` / `100%`, which is invalid inside
  // `transform: scale(...)` on Chrome < 118. Normalize to unitless numbers.
  root.walkDecls((decl) => {
    if (SCALE_VAR_PROP_PATTERN.test(decl.prop) && PERCENT_NUMBER_PATTERN.test(decl.value)) {
      decl.value = percentToUnitless(decl.value);
    }
  });

  root.walkRules((rule) => {
    const transformDecls = [];
    for (const child of rule.nodes || []) {
      if (child.type !== 'decl') continue;
      const prop = child.prop.toLowerCase();
      if (prop === 'translate' || prop === 'rotate' || prop === 'scale' || prop === 'transform') {
        transformDecls.push({ prop, decl: child });
      }
    }

    const hasIndividual = transformDecls.some((item) => item.prop !== 'transform');
    if (!hasIndividual) return;

    const winners = {
      translate: null,
      rotate: null,
      scale: null,
      transform: null,
    };

    for (const item of transformDecls) {
      const current = winners[item.prop];
      // Important declaration beats non-important; otherwise later declaration wins.
      if (!current || item.decl.important || !current.important) {
        winners[item.prop] = item.decl;
      }
    }

    const parts = [];
    let hadNone = false;
    let anyImportant = false;

    if (winners.translate) {
      anyImportant ||= Boolean(winners.translate.important);
      const fn = translateToFunction(winners.translate.value);
      if (fn) parts.push(fn);
      else if (winners.translate.value.trim().toLowerCase() === 'none') hadNone = true;
    }
    if (winners.rotate) {
      anyImportant ||= Boolean(winners.rotate.important);
      const fn = rotateToFunction(winners.rotate.value);
      if (fn) parts.push(fn);
      else if (winners.rotate.value.trim().toLowerCase() === 'none') hadNone = true;
    }
    if (winners.scale) {
      anyImportant ||= Boolean(winners.scale.important);
      const fn = scaleToFunction(winners.scale.value);
      if (fn) parts.push(fn);
      else if (winners.scale.value.trim().toLowerCase() === 'none') hadNone = true;
    }
    if (winners.transform) {
      anyImportant ||= Boolean(winners.transform.important);
      const val = winners.transform.value.trim();
      if (val && val.toLowerCase() !== 'none') parts.push(val);
      else if (val.toLowerCase() === 'none') hadNone = true;
    }

    const anchor = transformDecls[transformDecls.length - 1].decl;
    if (parts.length > 0 || hadNone) {
      anchor.cloneAfter({
        prop: 'transform',
        value: parts.length > 0 ? parts.join(' ') : 'none',
        important: anyImportant,
      });
    }
    for (const item of transformDecls) {
      item.decl.remove();
    }
  });
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Transform modern Tailwind v4 / CSS4 stylesheet output into a Chrome 86+
 * compatible stylesheet via PostCSS structural lowering + LightningCSS.
 *
 * @param {string} css - Source stylesheet text.
 * @param {string} [filename] - Optional filename for diagnostics.
 * @returns {string} Chrome 86+ compatible minified CSS string.
 */
export function transformToLegacyCss(css, filename = 'legacy.css') {
  if (typeof css !== 'string') {
    throw new TypeError('transformToLegacyCss requires a CSS string');
  }

  const root = postcss.parse(css, { from: filename });
  flattenCascadeLayers(root);
  transformSelectors(root);
  expandLogicalProperties(root);
  lowerIndividualTransforms(root);
  addDynamicViewportFallbacks(root);

  const lowered = root.toString();
  const transformed = lightningcss.transform({
    filename,
    code: Buffer.from(lowered, 'utf8'),
    targets: CHROME_86_TARGET,
    minify: true,
  });

  let output = transformed.code.toString('utf8');

  // If LightningCSS lowered native CSS nesting (`&`) on a selector list into `:is(...)`,
  // run one final selector expansion pass so 0 `:is(` / `:where(` remain.
  if (/:(?:where|is)\(/i.test(output)) {
    const postRoot = postcss.parse(output, { from: filename });
    transformSelectors(postRoot);
    output = postRoot.toString();
  }

  return output;
}
