import jsonLogic from 'json-logic-js';
import {
  compareOutputValues,
  canonicalize,
  isCanonicalDecimal,
  parsePointer,
  toCanonicalDecimal,
  comparePointers,
} from '@run-iq/spec/canonical';
import {
  copyJson,
  escapeSegment,
  JsonLogicError,
  operation,
  pointerOf,
  refExpression,
  varPath,
  MAX_EVALUATION_STEPS,
  MAX_EXPRESSION_DEPTH,
  MAX_VALUE_NODES,
} from './expression.js';
import type { JsonValue } from './expression.js';

export type TruthValue = boolean | 'unknown';
/** Standalone result; core integration follows in Task 12A. */
export interface TruthResult {
  value: TruthValue;
  boundedReads?: string[];
}
const UNKNOWN = Symbol('unknown');
type Endpoint = number | string;
interface Interval {
  min?: Endpoint;
  max?: Endpoint;
}
interface Result {
  value: JsonValue | typeof UNKNOWN;
  reads: string[];
  interval?: Interval;
  truth?: boolean;
  truthReads?: string[];
  absent?: true;
  pending?: true;
  pointer?: string;
}
interface Scope {
  data: JsonValue;
  root: boolean;
  locals?: Record<string, Result>;
  pointer: string;
  rootData: JsonValue;
  element?: JsonValue;
}
const known = (value: JsonValue, reads: string[] = []): Result => ({ value, reads });
const unknown = (interval?: Interval, reads: string[] = [], pending = false): Result => ({
  value: UNKNOWN,
  reads,
  ...(interval === undefined ? {} : { interval }),
  ...(pending ? { pending: true as const } : {}),
});
const unknownFrom = (results: Result[], interval?: Interval): Result =>
  unknown(
    interval,
    readsOf(results),
    results.some((result) => result.pending),
  );
const readsOf = (results: Result[]): string[] =>
  [...new Set(results.flatMap((r) => r.reads))].sort();
const truthy = (value: JsonValue): boolean =>
  Array.isArray(value) && value.length === 0 ? false : Boolean(value);
const truthOf = (result: Result): boolean | undefined =>
  result.value === UNKNOWN ? result.truth : truthy(result.value);
const truthReadsOf = (result: Result): string[] => result.truthReads ?? result.reads;
const withEvidence = (result: Result, dependencies: string[]): Result => ({
  ...result,
  reads: [...new Set([...result.reads, ...dependencies])].sort(),
  truthReads: [...new Set([...truthReadsOf(result), ...dependencies])].sort(),
});
const sameJson = (a: JsonValue, b: JsonValue, spend: (amount?: number) => void): boolean => {
  const left = canonicalize(a);
  const right = canonicalize(b);
  spend(left.length + right.length + 2);
  return left === right;
};
const equalValues = (a: JsonValue, b: JsonValue, spend: (amount?: number) => void): boolean => {
  const numeric = (value: JsonValue): value is Endpoint =>
    typeof value === 'number' || (typeof value === 'string' && isCanonicalDecimal(value));
  return numeric(a) && numeric(b) ? compare(a, b) === 0 : sameJson(a, b, spend);
};

/** Expand JavaScript's shortest number spelling; ordering remains delegated to spec. */
function decimal(value: Endpoint): string {
  if (typeof value === 'string') return value;
  const [mantissa = '', power] = String(value).split('e');
  if (power === undefined) return toCanonicalDecimal(mantissa);
  const negative = mantissa.startsWith('-');
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const [integer = '', fraction = ''] = unsigned.split('.');
  const digits = integer + fraction;
  const point = integer.length + Number(power);
  const expanded =
    point <= 0
      ? '0.' + '0'.repeat(-point) + digits
      : point >= digits.length
        ? digits + '0'.repeat(point - digits.length)
        : digits.slice(0, point) + '.' + digits.slice(point);
  return toCanonicalDecimal((negative ? '-' : '') + expanded);
}
function compare(a: Endpoint, b: Endpoint): number {
  return typeof a === 'number' && typeof b === 'number'
    ? compareOutputValues(a, b, { type: 'number', combine: 'max' })
    : compareOutputValues(decimal(a), decimal(b), { type: 'decimal', combine: 'max' });
}
function intervalOf(result: Result): Interval | undefined {
  if (result.value === UNKNOWN) return result.interval;
  const v = result.value;
  return typeof v === 'number' || (typeof v === 'string' && isCanonicalDecimal(v))
    ? { min: v, max: v }
    : undefined;
}
function boundsFor(path: string, data: JsonValue): Result {
  const parts = path.split('.');
  if (parts.length !== 2 || parts[0] !== '$outputs' || data === null || typeof data !== 'object')
    return unknown();
  const root = data as Record<string, JsonValue>;
  if (!Object.hasOwn(root, '$bounds')) return unknown();
  const bounds = root.$bounds;
  if (bounds === null || Array.isArray(bounds) || typeof bounds !== 'object')
    throw new JsonLogicError('INVALID_BOUNDS', '$bounds must be an object');
  if (!Object.hasOwn(bounds, parts[1]!)) return unknown();
  const entry = bounds[parts[1]!]!;
  if (entry === null || Array.isArray(entry) || typeof entry !== 'object')
    throw new JsonLogicError('INVALID_BOUNDS', `Invalid bounds for ${path}`);
  const keys = Object.keys(entry);
  if (!keys.length || keys.some((k) => k !== 'min' && k !== 'max'))
    throw new JsonLogicError('INVALID_BOUNDS', `Invalid bounds fields for ${path}`);
  const interval: Interval = {};
  for (const key of keys as ('min' | 'max')[]) {
    const value = entry[key];
    if (typeof value !== 'number' && !(typeof value === 'string' && isCanonicalDecimal(value)))
      throw new JsonLogicError('INVALID_BOUNDS', `Invalid ${key} for ${path}`);
    interval[key] = value;
  }
  if (
    interval.min !== undefined &&
    interval.max !== undefined &&
    compare(interval.min, interval.max) > 0
  )
    throw new JsonLogicError('INVALID_BOUNDS', `Reversed bounds for ${path}`);
  return unknown(interval, [pointerOf(path)]);
}
function boundedComparison(op: string, a: Result, b: Result): Result {
  const x = intervalOf(a),
    y = intervalOf(b);
  if (
    ['<', '<=', '>', '>='].includes(op) &&
    ((a.value !== UNKNOWN && !x) || (b.value !== UNKNOWN && !y))
  )
    throw new JsonLogicError(
      'INCOMPARABLE',
      'Ordering requires numbers or canonical decimal strings',
    );
  if (!x || !y) return unknownFrom([a, b]);
  const { min: lo, max: hi } = x,
    { min: otherLo, max: otherHi } = y;
  const evidence = readsOf([a, b]);
  if (op === '<' || op === '<=') return boundedComparison(op === '<' ? '>' : '>=', b, a);
  if (op === '>' || op === '>=') {
    if (
      lo !== undefined &&
      otherHi !== undefined &&
      (op === '>' ? compare(lo, otherHi) > 0 : compare(lo, otherHi) >= 0)
    )
      return known(true, evidence);
    if (
      hi !== undefined &&
      otherLo !== undefined &&
      (op === '>' ? compare(hi, otherLo) <= 0 : compare(hi, otherLo) < 0)
    )
      return known(false, evidence);
    return unknownFrom([a, b]);
  }
  if (['==', '!=', '===', '!=='].includes(op)) {
    const equal =
      lo !== undefined &&
      hi !== undefined &&
      otherLo !== undefined &&
      otherHi !== undefined &&
      compare(lo, hi) === 0 &&
      compare(otherLo, otherHi) === 0 &&
      compare(lo, otherLo) === 0;
    const disjoint =
      (hi !== undefined && otherLo !== undefined && compare(hi, otherLo) < 0) ||
      (lo !== undefined && otherHi !== undefined && compare(lo, otherHi) > 0);
    if (equal || disjoint) return known(op === '!=' || op === '!==' ? !equal : equal, evidence);
  }
  return unknown();
}
function native(
  op: string,
  results: Result[],
  spend: (amount?: number) => void,
  operatorPointer: string,
): Result {
  if (['+', '-', '*', '/', '%', 'min', 'max'].includes(op)) {
    for (const result of results) {
      if (result.value === UNKNOWN) continue;
      if (typeof result.value === 'string' && isCanonicalDecimal(result.value))
        throw new JsonLogicError(
          'NOT_YET_SUPPORTED',
          `Decimal arithmetic is not supported at ${operatorPointer}`,
        );
      if (typeof result.value !== 'number' || !Number.isFinite(result.value))
        throw new JsonLogicError(
          'INVALID_OPERAND',
          `${op} requires finite number operands at ${operatorPointer}`,
        );
    }
  }
  if (op === 'cat') {
    for (const result of results) {
      if (result.value === UNKNOWN) continue;
      if (
        (typeof result.value !== 'string' && typeof result.value !== 'number') ||
        (typeof result.value === 'number' && !Number.isFinite(result.value))
      )
        throw new JsonLogicError(
          'INVALID_OPERAND',
          `cat requires strings or finite numbers at ${operatorPointer}`,
        );
    }
  }
  if (op === 'substr') {
    for (const [index, result] of results.entries()) {
      if (result.value === UNKNOWN) continue;
      if (
        (index === 0 && typeof result.value !== 'string') ||
        (index > 0 && !Number.isSafeInteger(result.value))
      )
        throw new JsonLogicError(
          'INVALID_OPERAND',
          `substr requires a string and integer indexes at ${operatorPointer}`,
        );
    }
  }
  if (op === 'in' && results[1]?.value !== UNKNOWN) {
    const needle = results[0]?.value;
    const haystack = results[1]?.value;
    if (
      (!Array.isArray(haystack) && typeof haystack !== 'string') ||
      (typeof haystack === 'string' && needle !== UNKNOWN && typeof needle !== 'string')
    )
      throw new JsonLogicError(
        'INVALID_OPERAND',
        `in requires two strings or a list haystack at ${operatorPointer}`,
      );
  }
  if (results.some((r) => r.value === UNKNOWN)) return unknownFrom(results);
  const values = results.map((r) => r.value as JsonValue);
  if (['<', '<=', '>', '>=', 'between', '==', '!=', '===', '!=='].includes(op)) {
    const pair = (a: JsonValue, b: JsonValue, operator: string): boolean => {
      const numeric = (v: JsonValue): v is Endpoint =>
        typeof v === 'number' || (typeof v === 'string' && isCanonicalDecimal(v));
      const decimals = numeric(a) && numeric(b);
      if (['==', '!=', '===', '!=='].includes(operator)) {
        const equal = decimals ? compare(a, b) === 0 : equalValues(a, b, spend);
        return operator === '!=' || operator === '!==' ? !equal : equal;
      }
      if (!decimals)
        throw new JsonLogicError(
          'INCOMPARABLE',
          'Ordering requires numbers or canonical decimal strings',
        );
      const order = compare(a, b);
      return operator === '<'
        ? order < 0
        : operator === '<='
          ? order <= 0
          : operator === '>'
            ? order > 0
            : order >= 0;
    };
    return known(
      values
        .slice(1)
        .map((v, i) => pair(values[i]!, v, op === 'between' ? '<=' : op))
        .every(Boolean),
      readsOf(results),
    );
  }
  const operandError = (message: string): never => {
    throw new JsonLogicError('INVALID_OPERAND', `${message} at ${operatorPointer}`);
  };
  if (['+', '-', '*', '/', '%', 'min', 'max'].includes(op)) {
    for (const value of values) {
      if (typeof value === 'string' && isCanonicalDecimal(value))
        throw new JsonLogicError(
          'NOT_YET_SUPPORTED',
          `Decimal arithmetic is not supported at ${operatorPointer}`,
        );
      if (typeof value !== 'number' || !Number.isFinite(value))
        operandError(`${op} requires finite number operands`);
    }
    let result: number;
    switch (op) {
      case '+':
        result = (values as number[]).reduce((sum, value) => sum + value, 0);
        break;
      case '-':
        result =
          values.length === 1
            ? -(values[0] as number)
            : (values[0] as number) - (values[1] as number);
        break;
      case '*':
        result = (values as number[]).reduce((product, value) => product * value, 1);
        break;
      case '/':
        result = (values[0] as number) / (values[1] as number);
        break;
      case '%':
        result = (values[0] as number) % (values[1] as number);
        break;
      case 'min':
        result = Math.min(...(values as number[]));
        break;
      default:
        result = Math.max(...(values as number[]));
    }
    if (!Number.isFinite(result)) operandError(`${op} produced a non-finite result`);
    return known(Object.is(result, -0) ? 0 : result, readsOf(results));
  }
  if (op === 'cat') {
    for (const value of values)
      if (
        (typeof value !== 'string' && typeof value !== 'number') ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        operandError('cat requires strings or finite numbers');
    return known(
      values.map((value) => (typeof value === 'number' ? decimal(value) : value)).join(''),
      readsOf(results),
    );
  }
  if (op === 'substr') {
    if (
      typeof values[0] !== 'string' ||
      !Number.isSafeInteger(values[1]) ||
      (values.length === 3 && !Number.isSafeInteger(values[2]))
    )
      operandError('substr requires a string and integer indexes');
    const text = values[0] as string;
    const start = values[1] as number;
    const length = values[2] as number | undefined;
    const result =
      length === undefined
        ? text.substr(start)
        : length < 0
          ? text.slice(start, length)
          : text.substr(start, length);
    return known(result, readsOf(results));
  }
  if (op === 'in') {
    const [needle, haystack] = values;
    if (typeof needle === 'string' && typeof haystack === 'string')
      return known(haystack.includes(needle), readsOf(results));
    if (Array.isArray(haystack))
      return known(
        haystack.some((item) => equalValues(needle!, item, spend)),
        readsOf(results),
      );
    operandError('in requires two strings or a list haystack');
  }
  // Refuse the expanded argument tree before native merge/string operators allocate a result.
  copyJson(values, 'NON_JSON_RESULT', MAX_EXPRESSION_DEPTH, MAX_VALUE_NODES, spend);
  // A var wrapper hands the library already computed values without reinterpreting data as logic.
  const expression = { [op]: values.map((_, i) => ({ var: String(i) })) };
  let result: unknown;
  try {
    result = jsonLogic.apply(expression, values);
  } catch {
    throw new JsonLogicError('EVALUATION_FAILED', `JSONLogic ${op} failed`);
  }
  // Validate private values without replacing references: strict equality observes identity.
  copyJson(result, 'NON_JSON_RESULT', MAX_EXPRESSION_DEPTH, MAX_VALUE_NODES, spend);
  return known(result as JsonValue, readsOf(results));
}
function conjunction(results: Result[], isAnd: boolean): Result {
  const decisive = results.find((r) => r.value !== UNKNOWN && truthy(r.value) === !isAnd);
  if (decisive) return known(!isAnd, decisive.reads);
  return results.some((r) => r.value === UNKNOWN)
    ? unknownFrom(results)
    : known(isAnd, readsOf(results));
}
function validateReserved(context: JsonValue): void {
  const data = context as Record<string, JsonValue>;
  for (const key of ['$bounds', '$outputs']) {
    if (!Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new JsonLogicError(
        key === '$bounds' ? 'INVALID_BOUNDS' : 'INVALID_CONTEXT',
        `${key} must be an object`,
      );
  }
  const bounds = data.$bounds as Record<string, JsonValue> | undefined;
  const outputs = data.$outputs as Record<string, JsonValue> | undefined;
  if (!bounds) return;
  for (const key of Object.keys(bounds)) {
    let result: Result;
    try {
      result = boundsFor(`$outputs.${key}`, context);
    } catch {
      throw new JsonLogicError('INVALID_BOUNDS', `Invalid output name or bounds for ${key}`);
    }
    if (!result.interval)
      throw new JsonLogicError('INVALID_BOUNDS', 'Bounds require a single output name');
    if (outputs && Object.hasOwn(outputs, key)) {
      const actual = intervalOf(known(outputs[key]!));
      if (
        !actual ||
        (result.interval.min !== undefined && compare(actual.min!, result.interval.min) < 0) ||
        (result.interval.max !== undefined && compare(actual.max!, result.interval.max) > 0)
      )
        throw new JsonLogicError('INVALID_BOUNDS', `Output ${key} is outside its bounds`);
    }
  }
}
function hasPendingOutput(context: JsonValue): boolean {
  if (context === null || Array.isArray(context) || typeof context !== 'object') return false;
  const root = context as Record<string, JsonValue>;
  const bounds = root.$bounds;
  if (bounds === null || Array.isArray(bounds) || typeof bounds !== 'object') return false;
  const outputs = root.$outputs;
  return Object.keys(bounds).some(
    (key) =>
      outputs === undefined ||
      outputs === null ||
      Array.isArray(outputs) ||
      typeof outputs !== 'object' ||
      !Object.hasOwn(outputs, key),
  );
}
function hasBoundFor(context: JsonValue, name: string): boolean {
  if (context === null || Array.isArray(context) || typeof context !== 'object') return false;
  const bounds = (context as Record<string, JsonValue>).$bounds;
  return (
    bounds !== null &&
    !Array.isArray(bounds) &&
    typeof bounds === 'object' &&
    Object.hasOwn(bounds, name)
  );
}
function run(
  expression: JsonValue,
  context: JsonValue,
  strict: boolean,
  validateResults = true,
): Result {
  validateReserved(context);
  let steps = 0;
  const spend = (amount = 1): void => {
    steps += amount;
    if (steps > MAX_EVALUATION_STEPS)
      throw new JsonLogicError('LIMIT_EXCEEDED', 'Maximum evaluation steps exceeded');
  };
  const root: Scope = { data: context, root: true, pointer: '', rootData: context };
  // Presence is distinct from an existing intermediate value that is still unknown.
  const resolve = (path: string, scope: Scope): Result => {
    if (path === '') {
      if (!scope.locals)
        return scope.root && hasPendingOutput(context)
          ? unknown(undefined, [], true)
          : known(scope.data);
      const members = Object.entries(scope.locals);
      if (members.some(([, value]) => value.value === UNKNOWN))
        return { ...unknownFrom(members.map(([, value]) => value)), truth: true };
      return known(
        Object.fromEntries(members.map(([key, value]) => [key, value.value as JsonValue])),
        readsOf(members.map(([, value]) => value)),
      );
    }
    const segments = path.split('.');
    const dollarRoot = !scope.root && (segments[0]?.startsWith('$') ?? false);
    if (dollarRoot) {
      const element = scope.element;
      if (
        element !== null &&
        typeof element === 'object' &&
        !Array.isArray(element) &&
        Object.hasOwn(element, segments[0]!)
      )
        throw new JsonLogicError(
          'INVALID_PATH',
          `Ambiguous scoped member ${segments[0]} in ${path}`,
        );
    }
    let local =
      !dollarRoot && scope.locals && Object.hasOwn(scope.locals, segments[0]!)
        ? scope.locals[segments[0]!]
        : undefined;
    const localOffset = dollarRoot ? 0 : local ? 1 : 0;
    let current: JsonValue | typeof UNKNOWN = dollarRoot
      ? scope.rootData
      : local
        ? local.value
        : scope.data;
    const evidence = local?.reads ?? [];
    for (let i = local ? 1 : 0; i < segments.length; i++) {
      spend();
      if (current === UNKNOWN) return unknown(undefined, evidence, local?.pending === true);
      const segment = segments[i]!;
      if (typeof current === 'string')
        throw new JsonLogicError(
          'INVALID_PATH',
          `Cannot traverse string at ${scope.pointer || '/'}`,
        );
      if (Array.isArray(current)) {
        if (!/^(0|[1-9]\d*)$/.test(segment))
          throw new JsonLogicError(
            'INVALID_PATH',
            `Invalid list index ${segment} at ${scope.pointer || '/'}`,
          );
        if (Number(segment) >= current.length) {
          const tail = segments.slice(localOffset);
          return {
            ...unknown(undefined, evidence),
            absent: true,
            pointer: `${dollarRoot ? '' : scope.pointer}${tail.length ? pointerOf(tail.join('.')) : ''}`,
          };
        }
        current = current[Number(segment)]!;
        local = undefined;
        continue;
      }
      if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
        if (
          (scope.root || dollarRoot) &&
          segments[0] === '$outputs' &&
          hasPendingOutput(context) &&
          i <= 1 &&
          (segments.length === 1 || (segments.length > 2 && hasBoundFor(context, segments[1]!)))
        )
          return unknown(undefined, evidence, true);
        const tail = segments.slice(localOffset);
        return {
          ...unknown(undefined, evidence),
          absent: true,
          pointer: `${dollarRoot ? '' : scope.pointer}${tail.length ? pointerOf(tail.join('.')) : ''}`,
        };
      }
      current = current[segment]!;
      local = undefined;
    }
    if ((scope.root || dollarRoot) && path === '$outputs' && hasPendingOutput(context))
      return unknown(undefined, evidence, true);
    return local ?? known(current as JsonValue, evidence);
  };
  const resolvePointer = (pointer: string): Result => {
    const segments = parsePointer(pointer);
    let current: JsonValue = context;
    for (const [index, segment] of segments.entries()) {
      spend();
      if (Array.isArray(current)) {
        if (!/^(0|[1-9]\d*)$/.test(segment) || Number(segment) >= current.length)
          return {
            ...unknown(undefined, [pointer]),
            absent: true,
            pointer,
          };
        current = current[Number(segment)]!;
      } else if (
        current === null ||
        typeof current !== 'object' ||
        !Object.hasOwn(current, segment)
      ) {
        if (
          segments[0] === '$outputs' &&
          hasPendingOutput(context) &&
          hasBoundFor(context, segments[1] ?? '')
        )
          return unknown(undefined, [pointer], true);
        return { ...unknown(undefined, [pointer]), absent: true, pointer };
      } else current = current[segment]!;
      if (index === segments.length - 1) return known(current, [pointer]);
    }
    return known(current, [pointer]);
  };
  const evaluate = (expr: JsonValue, scope: Scope, expressionPointer = ''): Result => {
    const result = evaluateInner(expr, scope, expressionPointer);
    if (validateResults && result.value !== UNKNOWN)
      copyJson(result.value, 'NON_JSON_RESULT', MAX_EXPRESSION_DEPTH, MAX_VALUE_NODES, spend);
    return result;
  };
  const evaluateInner = (expr: JsonValue, scope: Scope, expressionPointer: string): Result => {
    spend();
    if (Array.isArray(expr)) {
      const items = expr.map((item, index) =>
        evaluate(item, scope, `${expressionPointer}/${index}`),
      );
      return items.some((item) => item.value === UNKNOWN)
        ? unknownFrom(items)
        : known(
            items.map((item) => item.value as JsonValue),
            readsOf(items),
          );
    }
    const entry = operation(expr);
    if (!entry) return known(expr);
    const { op, args } = entry;
    const operatorPointer = `${expressionPointer}/${escapeSegment(op)}`;
    const argumentPointer = (index: number): string => `${operatorPointer}/${index}`;
    if (op === 'var') {
      const path = varPath(args);
      const result = resolve(path, scope);
      if (!result.absent) return result;
      const dollarRoot = path.split('.')[0]?.startsWith('$') ?? false;
      const pending = scope.root || dollarRoot ? boundsFor(path, context) : unknown();
      if (pending.interval) return { ...pending, pending: true };
      if (args.length === 2)
        return withEvidence(evaluate(args[1]!, scope, argumentPointer(1)), result.reads);
      if (strict)
        throw new JsonLogicError(
          'MISSING_FACT',
          `Missing fact ${result.pointer ?? `${scope.pointer}${path === '' ? '' : pointerOf(path)}`}`,
        );
      return withEvidence(unknown(), result.reads);
    }
    if (op === 'ref') {
      const { collection, keyMember, keyValue } = refExpression(args);
      const collectionResult = resolvePointer(collection);
      if (collectionResult.absent) {
        if (strict)
          throw new JsonLogicError('MISSING_FACT', `Missing fact ${collectionResult.pointer}`);
        return unknown(undefined, collectionResult.reads);
      }
      if (collectionResult.value === UNKNOWN) return collectionResult;
      if (!Array.isArray(collectionResult.value))
        throw new JsonLogicError('INVALID_OPERAND', `ref collection ${collection} must be a list`);
      const keyResult = evaluate(keyValue, scope, argumentPointer(2));
      if (keyResult.value === UNKNOWN) return unknownFrom([collectionResult, keyResult]);
      if (
        (typeof keyResult.value !== 'string' && typeof keyResult.value !== 'number') ||
        (typeof keyResult.value === 'number' && !Number.isFinite(keyResult.value))
      )
        throw new JsonLogicError(
          'INVALID_OPERAND',
          'ref key value must be a string or finite number',
        );
      const matches: JsonValue[] = [];
      for (const [index, item] of collectionResult.value.entries()) {
        spend();
        if (item === null || typeof item !== 'object' || Array.isArray(item))
          throw new JsonLogicError(
            'INVALID_OPERAND',
            `ref element at index ${index} must be an object`,
          );
        if (Object.hasOwn(item, keyMember) && item[keyMember] === keyResult.value)
          matches.push(item);
      }
      if (matches.length > 1)
        throw new JsonLogicError(
          'AMBIGUOUS_REFERENCE',
          `ref ${collection} has ${matches.length} matching elements`,
        );
      if (matches.length === 0) return known(null, readsOf([collectionResult, keyResult]));
      return known(
        copyJson(matches[0]!, 'NON_JSON_RESULT', MAX_EXPRESSION_DEPTH, MAX_VALUE_NODES, spend),
        readsOf([collectionResult, keyResult]),
      );
    }
    if (op === 'and' || op === 'or') {
      const terms: Result[] = [];
      for (const [index, arg] of args.entries()) {
        const term = evaluate(arg, scope, argumentPointer(index));
        terms.push(term);
        if (truthOf(term) === (op === 'or')) {
          if (terms.every((r) => r.value !== UNKNOWN))
            return { ...term, reads: readsOf(terms), truthReads: truthReadsOf(term) };
          return {
            ...unknown(
              undefined,
              readsOf(terms),
              terms.some((result) => result.pending),
            ),
            truth: op === 'or',
            truthReads: truthReadsOf(term),
          };
        }
      }
      if (terms.some((r) => truthOf(r) === undefined)) return unknownFrom(terms);
      if (terms.some((r) => r.value === UNKNOWN))
        return {
          ...unknown(
            undefined,
            readsOf(terms),
            terms.some((result) => result.pending),
          ),
          truth: op === 'and',
          truthReads: [...new Set(terms.flatMap(truthReadsOf))].sort(),
        };
      return terms.length
        ? {
            ...terms[terms.length - 1]!,
            reads: readsOf(terms),
            truthReads: [...new Set(terms.flatMap(truthReadsOf))].sort(),
          }
        : known(op === 'and');
    }
    if (op === '!' || op === '!!') {
      const result = evaluate(args[0]!, scope, argumentPointer(0)),
        value = truthOf(result);
      return value === undefined
        ? unknownFrom([result])
        : known(op === '!' ? !value : value, truthReadsOf(result));
    }
    if (op === 'if' || op === '?:') {
      // Flat else-if chains add no expression depth. Keep their frames off the JS stack.
      const frames: { condition: Result; yes?: Result }[] = [];
      let selected = known(null);
      for (let index = 0; index < args.length; index += 2) {
        if (index === args.length - 1) {
          selected = evaluate(args[index]!, scope, argumentPointer(index));
          break;
        }
        const condition = evaluate(args[index]!, scope, argumentPointer(index));
        if (truthOf(condition) === true) {
          const branch = evaluate(args[index + 1]!, scope, argumentPointer(index + 1));
          selected = withEvidence(branch, truthReadsOf(condition));
          break;
        }
        frames.push(
          truthOf(condition) === undefined
            ? { condition, yes: evaluate(args[index + 1]!, scope, argumentPointer(index + 1)) }
            : { condition },
        );
      }
      for (let index = frames.length - 1; index >= 0; index--) {
        const { condition, yes } = frames[index]!;
        if (yes === undefined) {
          selected = withEvidence(selected, truthReadsOf(condition));
          continue;
        }
        const no = selected;
        if (yes.value !== UNKNOWN && no.value !== UNKNOWN && sameJson(yes.value, no.value, spend)) {
          selected = known(yes.value, readsOf([yes, no]));
          continue;
        }
        const a = intervalOf(yes),
          b = intervalOf(no);
        const alternatives = [condition, yes, no];
        selected =
          typeof a?.min === 'number' &&
          typeof a.max === 'number' &&
          typeof b?.min === 'number' &&
          typeof b.max === 'number'
            ? unknown(
                {
                  min: compare(a.min, b.min) <= 0 ? a.min : b.min,
                  max: compare(a.max, b.max) >= 0 ? a.max : b.max,
                },
                readsOf(alternatives),
                alternatives.some((result) => result.pending),
              )
            : unknownFrom(alternatives);
      }
      return selected;
    }
    if (['some', 'all', 'none', 'map', 'filter', 'reduce'].includes(op)) {
      const source = evaluate(args[0]!, scope, argumentPointer(0));
      if (source.value === UNKNOWN) return unknownFrom([source]);
      if (!Array.isArray(source.value))
        throw new JsonLogicError('INVALID_OPERAND', `${op} requires a list at ${operatorPointer}`);
      const sourcePath = operation(args[0]!);
      const sourceVariable = sourcePath?.op === 'var' ? varPath(sourcePath.args) : undefined;
      const sourceSegments = sourceVariable?.split('.') ?? [];
      const sourceTail =
        sourceVariable !== undefined &&
        scope.locals !== undefined &&
        Object.hasOwn(scope.locals, sourceSegments[0]!)
          ? sourceSegments.slice(1).join('.')
          : sourceVariable;
      const sourcePrefix =
        sourceTail !== undefined
          ? `${scope.pointer}${sourceTail === '' ? '' : pointerOf(sourceTail)}`
          : scope.pointer;
      if (op === 'reduce') {
        let accumulator =
          args.length > 2 ? evaluate(args[2]!, scope, argumentPointer(2)) : known(null);
        for (const [index, item] of source.value.entries())
          accumulator = evaluate(
            args[1]!,
            {
              data: null,
              root: false,
              pointer: `${sourcePrefix}/${index}`,
              rootData: scope.rootData,
              element: item,
              locals: { current: known(item), accumulator },
            },
            argumentPointer(1),
          );
        return withEvidence(accumulator, source.reads);
      }
      const items = source.value;
      const results: Result[] = [];
      const mapped: JsonValue[] = [];
      for (const [index, item] of items.entries()) {
        const result = evaluate(
          args[1]!,
          {
            data: item,
            root: false,
            pointer: `${sourcePrefix}/${index}`,
            rootData: scope.rootData,
            element: item,
          },
          argumentPointer(1),
        );
        results.push(result);
        if (op === 'map' && result.value !== UNKNOWN) mapped.push(result.value);
        if (op === 'filter' && truthOf(result) === true) mapped.push(item);
        if (
          truthOf(result) !== undefined &&
          (((op === 'some' || op === 'none') && truthOf(result) === true) ||
            (op === 'all' && truthOf(result) === false))
        )
          return known(op === 'some', readsOf([source, result]));
      }
      if (results.some((r) => (op === 'map' ? r.value === UNKNOWN : truthOf(r) === undefined)))
        return unknownFrom([source, ...results]);
      if (op === 'map' || op === 'filter') return known(mapped, readsOf([source, ...results]));
      return known(
        op === 'none' || (op === 'all' && items.length > 0),
        readsOf([source, ...results]),
      );
    }
    if (op === 'missing' || op === 'missing_some') {
      const arguments_ = args.map((arg, index) => evaluate(arg, scope, argumentPointer(index)));
      if (arguments_.some((r) => r.value === UNKNOWN)) return unknownFrom(arguments_);
      const values = arguments_.map((r) => r.value as JsonValue);
      let rawKeys: JsonValue[];
      let required = 0;
      if (op === 'missing') {
        if (values.length === 1 && Array.isArray(values[0])) rawKeys = values[0];
        else if (values.every((value) => typeof value === 'string')) rawKeys = values;
        else
          throw new JsonLogicError(
            'INVALID_OPERAND',
            `missing requires either one list of strings or string arguments at ${operatorPointer}`,
          );
      } else {
        const keys = values[1];
        if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string'))
          throw new JsonLogicError('INVALID_OPERAND', 'missing_some requires a list of strings');
        if (
          typeof values[0] !== 'number' ||
          !Number.isSafeInteger(values[0]) ||
          values[0] <= 0 ||
          values[0] > keys.length
        )
          throw new JsonLogicError(
            'INVALID_OPERAND',
            'missing_some count must be a positive integer no greater than the list length',
          );
        required = values[0];
        rawKeys = keys;
      }
      const missing: JsonValue[] = [];
      const inspected: Result[] = [];
      let present = 0,
        uncertain = 0;
      for (const key of rawKeys) {
        spend();
        if (typeof key !== 'string')
          throw new JsonLogicError('INVALID_OPERAND', `${op} requires string paths`);
        const path = key;
        if (path !== '') pointerOf(path);
        let result = resolve(path, scope);
        const dollarRoot = path.split('.')[0]?.startsWith('$') ?? false;
        if (result.absent && (scope.root || dollarRoot)) {
          const pending = boundsFor(path, context);
          if (pending.interval) result = pending;
        }
        if (
          (scope.root || dollarRoot) &&
          (path === '' || path === '$outputs') &&
          hasPendingOutput(context)
        )
          result = unknown(undefined, result.reads, true);
        inspected.push(result);
        if (result.absent || result.value === null || result.value === '') missing.push(key);
        else if (result.value === UNKNOWN) uncertain++;
        else present++;
      }
      const evidence = readsOf([...arguments_, ...inspected]);
      if (op === 'missing_some') {
        const need = known(required);
        if (native('>=', [known(present), need], spend, operatorPointer).value === true)
          return known([], evidence);
        if (
          native('>=', [known(present + uncertain), need], spend, operatorPointer).value === true &&
          uncertain
        )
          return unknownFrom(inspected);
      }
      if (!uncertain) return known(missing, evidence);
      return missing.length
        ? {
            ...unknown(
              undefined,
              evidence,
              inspected.some((result) => result.pending),
            ),
            truth: true,
          }
        : unknown(
            undefined,
            evidence,
            inspected.some((result) => result.pending),
          );
    }
    const results = args.map((arg, index) => evaluate(arg, scope, argumentPointer(index)));
    if (
      ['<', '<=', '>', '>=', 'between', '==', '!=', '===', '!=='].includes(op) &&
      results.some((r) => r.value === UNKNOWN)
    ) {
      const comparisons: Result[] = [];
      for (let i = 0; i < results.length - 1; i++) {
        const pair = [results[i]!, results[i + 1]!];
        comparisons.push(
          pair.every((r) => r.value !== UNKNOWN)
            ? native(op === 'between' ? '<=' : op, pair, spend, operatorPointer)
            : boundedComparison(op === 'between' ? '<=' : op, pair[0]!, pair[1]!),
        );
      }
      return conjunction(comparisons, true);
    }
    if (op === '+' && results.some((r) => r.value === UNKNOWN)) {
      const ranges = results.map(intervalOf);
      if (
        ranges.every(
          (r): r is { min: number; max: number } =>
            typeof r?.min === 'number' && typeof r.max === 'number',
        )
      ) {
        const min = ranges.reduce((sum, r) => sum + r.min, 0),
          max = ranges.reduce((sum, r) => sum + r.max, 0);
        if (!Number.isFinite(min) || !Number.isFinite(max))
          throw new JsonLogicError('NON_JSON_RESULT', 'Non-finite interval arithmetic');
        return unknown(
          { min, max },
          readsOf(results),
          results.some((result) => result.pending),
        );
      }
    }
    return native(op, results, spend, operatorPointer);
  };
  return evaluate(expression, root);
}
/** Internal mutation-test seam; the package entry point remains the prepared API. */
export function runForMutationTest(
  expression: JsonValue,
  context: JsonValue,
  strict = false,
): JsonValue | undefined {
  const result = run(expression, context, strict, false);
  return result.value === UNKNOWN ? undefined : result.value;
}
export function computeResult(expression: JsonValue, context: JsonValue): JsonValue {
  const result = run(expression, context, true);
  if (result.value === UNKNOWN && result.pending)
    throw new JsonLogicError('PENDING_OUTPUT', 'Computation depends on a pending output');
  if (result.value === UNKNOWN)
    throw new JsonLogicError('MISSING_FACT', 'Computation depends on a pending fact');
  return copyJson(result.value, 'NON_JSON_RESULT');
}
export function booleanResult(expression: JsonValue, context: JsonValue): boolean {
  const result = run(expression, context, false);
  if (result.value === UNKNOWN)
    throw new JsonLogicError('INVALID_RESULT', 'Evaluation did not produce a known boolean');
  if (Array.isArray(result.value) && result.value.length === 0) return false;
  if (typeof result.value !== 'boolean')
    throw new JsonLogicError('INVALID_RESULT', 'Evaluation result must be a boolean');
  return result.value;
}
export function truthResult(expression: JsonValue, context: JsonValue): TruthResult {
  const result = run(expression, context, false);
  const value = truthOf(result);
  if (value === undefined) return { value: 'unknown' };
  const evidence = truthReadsOf(result);
  return evidence.length
    ? { value, boundedReads: [...new Set(evidence)].sort(comparePointers) }
    : { value };
}

type ExplanationClause = { expression: JsonValue; value: TruthValue };

function clauseValue(expression: JsonValue, context: JsonValue): TruthValue {
  return truthResult(expression, context).value;
}

function decisiveClauses(expression: JsonValue, context: JsonValue): ExplanationClause[] {
  const entry = operation(expression);
  if (!entry || (entry.op !== 'and' && entry.op !== 'or'))
    return [{ expression, value: clauseValue(expression, context) }];
  const values = entry.args.map((arg) => clauseValue(arg, context));
  const whole = clauseValue(expression, context);
  let selected: JsonValue[];
  if (entry.op === 'and') {
    if (whole === false) {
      const firstFalse = values.findIndex((value) => value === false);
      selected = [entry.args[firstFalse]!];
    } else if (whole === true) selected = entry.args;
    else selected = entry.args.filter((_, index) => values[index] === 'unknown');
  } else if (whole === true) {
    const firstTrue = values.findIndex((value) => value === true);
    selected = [entry.args[firstTrue]!];
  } else if (whole === false) selected = entry.args;
  else selected = entry.args.filter((_, index) => values[index] === 'unknown');
  return selected.flatMap((child) => decisiveClauses(child, context));
}

function boundedClause(expression: JsonValue): string {
  const text = canonicalize(expression);
  if (text.length <= 512) return text;
  let end = 512;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}

export function explainResult(expression: JsonValue, context: JsonValue): string {
  const clauses = decisiveClauses(expression, context).map(
    ({ expression: clause, value }) => `${boundedClause(clause)} is ${value}`,
  );
  let result = clauses[0] ?? '';
  for (let index = 1; index < clauses.length; index++) {
    const addition = `; ${clauses[index]!}`;
    const remaining = clauses.length - index - 1;
    const suffixLength = remaining ? `; and ${remaining} more clauses`.length : 0;
    if (result.length + addition.length + suffixLength <= 2048) result += addition;
    else {
      result += `; and ${clauses.length - index} more clauses`;
      break;
    }
  }
  return result;
}
