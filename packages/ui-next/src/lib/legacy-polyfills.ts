/**
 * Minimal, zero-dependency runtime polyfills for legacy Chromium (Chrome 86+).
 *
 * Loaded as the very first import in `src/main.tsx` so third-party libraries
 * (`@uppy/xhr-upload`, `@xyflow/react`, `react-markdown`, etc.) and app code
 * observe missing ES2022+/DOM APIs before module evaluation or first render.
 *
 * Only installs a method/global when it is absent on the target.
 */

interface PrototypeCarrier {
  prototype: object;
}

interface ObjectConstructorLike {
  defineProperty: typeof Object.defineProperty;
  prototype: typeof Object.prototype;
  hasOwn?: (target: object, key: PropertyKey) => boolean;
}

interface AbortSignalConstructorLike {
  prototype?: object;
  any?: (signals: AbortSignal[]) => AbortSignal;
  timeout?: (milliseconds: number) => AbortSignal;
}

interface TimeoutScheduler {
  (callback: () => void, ms?: number): unknown;
}

export interface LegacyPolyfillTarget {
  Object?: ObjectConstructorLike;
  Array?: PrototypeCarrier;
  String?: PrototypeCarrier;
  Int8Array?: PrototypeCarrier;
  Uint8Array?: PrototypeCarrier;
  Uint8ClampedArray?: PrototypeCarrier;
  Int16Array?: PrototypeCarrier;
  Uint16Array?: PrototypeCarrier;
  Int32Array?: PrototypeCarrier;
  Uint32Array?: PrototypeCarrier;
  Float32Array?: PrototypeCarrier;
  Float64Array?: PrototypeCarrier;
  Element?: PrototypeCarrier;
  Document?: PrototypeCarrier;
  DocumentFragment?: PrototypeCarrier;
  AbortController?: typeof AbortController;
  AbortSignal?: AbortSignalConstructorLike;
  DOMException?: typeof DOMException;
  Node?: typeof Node;
  Blob?: typeof Blob;
  structuredClone?: <T>(value: T) => T;
  setTimeout?: TimeoutScheduler;
}

interface ParentNodeLike {
  firstChild: Node | null;
  removeChild: (child: Node) => Node;
  append?: (...nodes: Array<Node | string>) => void;
  appendChild: (child: Node) => Node;
  ownerDocument?: Document | null;
  createTextNode?: (data: string) => Text;
}

type TypedArrayCtor = new (buffer: ArrayBufferLike, byteOffset?: number, length?: number) => ArrayBufferView;

function defineNonEnumerable(
  objectCtor: ObjectConstructorLike,
  target: object,
  key: string,
  value: unknown,
): void {
  objectCtor.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

function toIntegerOrInfinity(value: unknown): number {
  const num = Number(value);
  if (Number.isNaN(num) || num === 0) return 0;
  return Math.trunc(num);
}

function toLength(value: unknown): number {
  const len = toIntegerOrInfinity(value);
  if (len <= 0) return 0;
  return Math.min(len, Number.MAX_SAFE_INTEGER);
}

function arrayLikeAt<T>(this: ArrayLike<T>, index: number): T | undefined {
  if (this === null || this === undefined) {
    throw new TypeError('Array.prototype.at called on null or undefined');
  }
  const obj = new Object(this) as ArrayLike<T>;
  const len = toLength(obj.length);
  let k = toIntegerOrInfinity(index);
  if (k < 0) k += len;
  if (k < 0 || k >= len) return undefined;
  return obj[k];
}

function stringAt(this: string, index: number): string | undefined {
  if (this === null || this === undefined) {
    throw new TypeError('String.prototype.at called on null or undefined');
  }
  const str = String(this);
  const len = str.length;
  let k = toIntegerOrInfinity(index);
  if (k < 0) k += len;
  if (k < 0 || k >= len) return undefined;
  return str.charAt(k);
}

function arrayFindLast<T>(
  this: ArrayLike<T>,
  predicate: (value: T, index: number, obj: ArrayLike<T>) => unknown,
  thisArg?: unknown,
): T | undefined {
  if (this === null || this === undefined) {
    throw new TypeError('Array.prototype.findLast called on null or undefined');
  }
  if (typeof predicate !== 'function') {
    throw new TypeError('predicate must be a function');
  }
  const obj = new Object(this) as ArrayLike<T>;
  const len = toLength(obj.length);
  for (let k = len - 1; k >= 0; k -= 1) {
    const value = obj[k];
    if (predicate.call(thisArg, value, k, obj)) return value;
  }
  return undefined;
}

function arrayFindLastIndex<T>(
  this: ArrayLike<T>,
  predicate: (value: T, index: number, obj: ArrayLike<T>) => unknown,
  thisArg?: unknown,
): number {
  if (this === null || this === undefined) {
    throw new TypeError('Array.prototype.findLastIndex called on null or undefined');
  }
  if (typeof predicate !== 'function') {
    throw new TypeError('predicate must be a function');
  }
  const obj = new Object(this) as ArrayLike<T>;
  const len = toLength(obj.length);
  for (let k = len - 1; k >= 0; k -= 1) {
    const value = obj[k];
    if (predicate.call(thisArg, value, k, obj)) return k;
  }
  return -1;
}

function parentReplaceChildren(this: ParentNodeLike, ...nodes: Array<Node | string>): void {
  while (this.firstChild) {
    this.removeChild(this.firstChild);
  }
  if (nodes.length === 0) return;
  if (typeof this.append === 'function') {
    this.append(...nodes);
    return;
  }
  const doc = this.ownerDocument ?? (typeof this.createTextNode === 'function' ? this : null);
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (doc && typeof doc.createTextNode === 'function') {
        this.appendChild(doc.createTextNode(node));
      }
    } else {
      this.appendChild(node);
    }
  }
}

function createDomException(
  DomExceptionCtor: typeof DOMException | undefined,
  message: string,
  name: string,
): Error {
  if (typeof DomExceptionCtor === 'function') {
    try {
      return new DomExceptionCtor(message, name);
    } catch {
      // Fallback below when a custom or legacy environment rejects the constructor.
    }
  }
  const err = new TypeError(message);
  err.name = name;
  return err;
}

const UNCLONEABLE_TAGS = new Set([
  '[object Window]',
  '[object Document]',
  '[object HTMLDocument]',
  '[object EventTarget]',
  '[object WeakMap]',
  '[object WeakSet]',
  '[object Promise]',
  '[object AbortSignal]',
  '[object AbortController]',
  '[object MessagePort]',
]);

function isDomNodeLike(value: object, nodeCtor: typeof Node | undefined): boolean {
  if (typeof nodeCtor === 'function' && value instanceof nodeCtor) {
    return true;
  }
  const record = value as { nodeType?: unknown; cloneNode?: unknown };
  return typeof record.nodeType === 'number' && typeof record.cloneNode === 'function';
}

function cloneBuffer(buffer: ArrayBufferLike, visited: WeakMap<object, unknown>): ArrayBufferLike {
  const existing = visited.get(buffer);
  if (existing !== undefined) return existing as ArrayBufferLike;
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer) {
    visited.set(buffer, buffer);
    return buffer;
  }
  const copy = buffer.slice(0);
  visited.set(buffer, copy);
  return copy;
}

function createStructuredClone(
  domExceptionCtor: typeof DOMException | undefined,
  nodeCtor: typeof Node | undefined,
  blobCtor: typeof Blob | undefined,
): <T>(value: T) => T {
  const throwDataClone = (detail: string): never => {
    throw createDomException(domExceptionCtor, detail, 'DataCloneError');
  };

  function cloneValue(value: unknown, visited: WeakMap<object, unknown>): unknown {
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (type === 'boolean' || type === 'number' || type === 'string' || type === 'bigint') {
      return value;
    }
    if (type === 'function' || type === 'symbol') {
      return throwDataClone(`Value of type ${type} could not be cloned.`);
    }

    const obj = value as object;
    if (visited.has(obj)) {
      return visited.get(obj);
    }

    if (isDomNodeLike(obj, nodeCtor)) {
      return throwDataClone('DOM Node could not be cloned.');
    }

    const tag = Object.prototype.toString.call(obj);
    if (UNCLONEABLE_TAGS.has(tag) || obj instanceof WeakMap || obj instanceof WeakSet || obj instanceof Promise) {
      return throwDataClone(`${tag} could not be cloned.`);
    }

    if (obj instanceof Date) {
      const copy = new Date(obj.getTime());
      visited.set(obj, copy);
      return copy;
    }

    if (obj instanceof RegExp) {
      const copy = new RegExp(obj.source, obj.flags);
      copy.lastIndex = obj.lastIndex;
      visited.set(obj, copy);
      return copy;
    }

    if (obj instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && obj instanceof SharedArrayBuffer)) {
      return cloneBuffer(obj, visited);
    }

    if (ArrayBuffer.isView(obj)) {
      const copiedBuffer = cloneBuffer(obj.buffer, visited);
      if (obj instanceof DataView) {
        const copy = new DataView(copiedBuffer, obj.byteOffset, obj.byteLength);
        visited.set(obj, copy);
        return copy;
      }
      const TypedCtor = obj.constructor as TypedArrayCtor;
      const bpe = 'BYTES_PER_ELEMENT' in obj && typeof obj.BYTES_PER_ELEMENT === 'number' ? obj.BYTES_PER_ELEMENT : 1;
      const copy = new TypedCtor(copiedBuffer, obj.byteOffset, obj.byteLength / bpe);
      visited.set(obj, copy);
      return copy;
    }

    if (typeof blobCtor === 'function' && obj instanceof blobCtor) {
      const copy = obj.slice(0, obj.size, obj.type);
      visited.set(obj, copy);
      return copy;
    }

    if (typeof domExceptionCtor === 'function' && obj instanceof domExceptionCtor) {
      const copy = createDomException(domExceptionCtor, obj.message, obj.name);
      visited.set(obj, copy);
      return copy;
    }

    if (obj instanceof Error) {
      let copy: Error;
      if (obj instanceof TypeError) copy = new TypeError(obj.message);
      else if (obj instanceof RangeError) copy = new RangeError(obj.message);
      else if (obj instanceof ReferenceError) copy = new ReferenceError(obj.message);
      else if (obj instanceof SyntaxError) copy = new SyntaxError(obj.message);
      else if (obj instanceof URIError) copy = new URIError(obj.message);
      else if (obj instanceof EvalError) copy = new EvalError(obj.message);
      else {
        copy = new Error(obj.message);
        if (obj.name !== 'Error') copy.name = obj.name;
      }
      if (obj.stack !== undefined) copy.stack = obj.stack;
      visited.set(obj, copy);
      return copy;
    }

    if (obj instanceof Boolean || obj instanceof Number || obj instanceof String) {
      const copy = new Object(obj.valueOf());
      visited.set(obj, copy);
      return copy;
    }

    if (obj instanceof Map) {
      const copy = new Map<unknown, unknown>();
      visited.set(obj, copy);
      obj.forEach((entryValue, entryKey) => {
        copy.set(cloneValue(entryKey, visited), cloneValue(entryValue, visited));
      });
      return copy;
    }

    if (obj instanceof Set) {
      const copy = new Set<unknown>();
      visited.set(obj, copy);
      obj.forEach((entryValue) => {
        copy.add(cloneValue(entryValue, visited));
      });
      return copy;
    }

    if (Array.isArray(obj)) {
      const copy: unknown[] = [];
      copy.length = obj.length;
      visited.set(obj, copy);
      for (let i = 0; i < obj.length; i += 1) {
        if (i in obj) {
          copy[i] = cloneValue(obj[i], visited);
        }
      }
      return copy;
    }

    const proto = Object.getPrototypeOf(obj);
    const copy: Record<string, unknown> = proto === null ? (Object.create(null) as Record<string, unknown>) : {};
    visited.set(obj, copy);
    const source = obj as Record<string, unknown>;
    for (const key of Object.keys(source)) {
      copy[key] = cloneValue(source[key], visited);
    }
    return copy;
  }

  return function structuredClonePolyfill<T>(value: T): T {
    return cloneValue(value, new WeakMap<object, unknown>()) as T;
  };
}

function abortControllerWithReason(
  controller: AbortController,
  reason: unknown,
  objectCtor: ObjectConstructorLike,
): void {
  const signal = controller.signal;
  // Chrome 86-98 lacked AbortSignal.prototype.reason; define it ahead of abort()
  // so synchronous 'abort' listeners can inspect `signal.reason`.
  if (!('reason' in signal)) {
    try {
      objectCtor.defineProperty(signal, 'reason', {
        value: reason,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    } catch {
      // Ignore if signal does not allow defining own properties.
    }
  }
  controller.abort(reason);
  if (signal.reason === undefined && reason !== undefined) {
    try {
      objectCtor.defineProperty(signal, 'reason', {
        value: reason,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    } catch {
      // Ignore if signal reason is non-configurable.
    }
  }
}

function readAbortReason(signal: AbortSignal, domExceptionCtor: typeof DOMException | undefined): unknown {
  if ('reason' in signal && signal.reason !== undefined) {
    return signal.reason;
  }
  return createDomException(domExceptionCtor, 'signal is aborted without reason', 'AbortError');
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value && typeof (value as AbortSignal).addEventListener === 'function';
}

export function installLegacyPolyfills(target: LegacyPolyfillTarget = globalThis): void {
  const objectCtor = target.Object ?? Object;

  // 1. Object.hasOwn (Chrome 93+)
  if (typeof objectCtor.hasOwn !== 'function') {
    const hasOwn = (obj: object, prop: PropertyKey): boolean => {
      if (obj === null || obj === undefined) {
        throw new TypeError('Cannot convert undefined or null to object');
      }
      return objectCtor.prototype.hasOwnProperty.call(new Object(obj), prop);
    };
    defineNonEnumerable(objectCtor, objectCtor, 'hasOwn', hasOwn);
  }

  // 2. Array.prototype.at / String.prototype.at / TypedArray.prototype.at (Chrome 92+)
  if (target.Array?.prototype && typeof (target.Array.prototype as { at?: unknown }).at !== 'function') {
    defineNonEnumerable(objectCtor, target.Array.prototype, 'at', arrayLikeAt);
  }
  if (target.String?.prototype && typeof (target.String.prototype as { at?: unknown }).at !== 'function') {
    defineNonEnumerable(objectCtor, target.String.prototype, 'at', stringAt);
  }

  const typedArrayCtors: Array<PrototypeCarrier | undefined> = [
    target.Int8Array,
    target.Uint8Array,
    target.Uint8ClampedArray,
    target.Int16Array,
    target.Uint16Array,
    target.Int32Array,
    target.Uint32Array,
    target.Float32Array,
    target.Float64Array,
  ];
  for (const ctor of typedArrayCtors) {
    if (ctor?.prototype && typeof (ctor.prototype as { at?: unknown }).at !== 'function') {
      defineNonEnumerable(objectCtor, ctor.prototype, 'at', arrayLikeAt);
    }
  }

  // 3. Array.prototype.findLast / findLastIndex (Chrome 97+)
  if (target.Array?.prototype) {
    if (typeof (target.Array.prototype as { findLast?: unknown }).findLast !== 'function') {
      defineNonEnumerable(objectCtor, target.Array.prototype, 'findLast', arrayFindLast);
    }
    if (typeof (target.Array.prototype as { findLastIndex?: unknown }).findLastIndex !== 'function') {
      defineNonEnumerable(objectCtor, target.Array.prototype, 'findLastIndex', arrayFindLastIndex);
    }
  }

  // 4. ParentNode.replaceChildren (Chrome 86+ edge safeguard)
  const parentNodeCtors: Array<PrototypeCarrier | undefined> = [
    target.Element,
    target.Document,
    target.DocumentFragment,
  ];
  for (const ctor of parentNodeCtors) {
    if (ctor?.prototype && typeof (ctor.prototype as { replaceChildren?: unknown }).replaceChildren !== 'function') {
      defineNonEnumerable(objectCtor, ctor.prototype, 'replaceChildren', parentReplaceChildren);
    }
  }

  // 5. structuredClone (Chrome 98+)
  if (typeof target.structuredClone !== 'function') {
    defineNonEnumerable(
      objectCtor,
      target,
      'structuredClone',
      createStructuredClone(target.DOMException, target.Node, target.Blob),
    );
  }

  // 6. AbortSignal.any (Chrome 116+) & AbortSignal.timeout (Chrome 103+)
  const AbortControllerCtor = target.AbortController;
  const abortSignalCtor = target.AbortSignal;
  if (typeof AbortControllerCtor === 'function' && abortSignalCtor) {
    if (typeof abortSignalCtor.any !== 'function') {
      const abortSignalAny = (signals: Iterable<AbortSignal>): AbortSignal => {
        if (signals === null || signals === undefined || typeof signals[Symbol.iterator] !== 'function') {
          throw new TypeError('AbortSignal.any requires an iterable of AbortSignal objects');
        }
        const uniqueSignals = new Set<AbortSignal>();
        for (const item of signals) {
          if (!isAbortSignalLike(item)) {
            throw new TypeError('AbortSignal.any received a non-AbortSignal value');
          }
          uniqueSignals.add(item);
        }

        const controller = new AbortControllerCtor();
        for (const signal of uniqueSignals) {
          if (signal.aborted) {
            abortControllerWithReason(controller, readAbortReason(signal, target.DOMException), objectCtor);
            return controller.signal;
          }
        }

        const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
        const cleanup = () => {
          for (const entry of listeners) {
            entry.signal.removeEventListener('abort', entry.handler);
          }
          listeners.length = 0;
        };

        for (const signal of uniqueSignals) {
          const handler = () => {
            cleanup();
            abortControllerWithReason(controller, readAbortReason(signal, target.DOMException), objectCtor);
          };
          listeners.push({ signal, handler });
          signal.addEventListener('abort', handler, { once: true });
        }

        return controller.signal;
      };
      defineNonEnumerable(objectCtor, abortSignalCtor, 'any', abortSignalAny);
    }

    if (typeof abortSignalCtor.timeout !== 'function') {
      const scheduleTimeout = target.setTimeout ?? globalThis.setTimeout;
      const abortSignalTimeout = (milliseconds: number): AbortSignal => {
        const ms = Math.trunc(Number(milliseconds));
        if (!Number.isFinite(ms) || ms < 0) {
          throw new TypeError('AbortSignal.timeout requires a non-negative finite number');
        }
        const controller = new AbortControllerCtor();
        scheduleTimeout(() => {
          abortControllerWithReason(
            controller,
            createDomException(target.DOMException, 'signal timed out', 'TimeoutError'),
            objectCtor,
          );
        }, ms);
        return controller.signal;
      };
      defineNonEnumerable(objectCtor, abortSignalCtor, 'timeout', abortSignalTimeout);
    }
  }
}

installLegacyPolyfills();
