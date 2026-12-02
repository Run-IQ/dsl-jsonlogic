import { describe, expect, it } from 'vitest';
import { JsonLogicEvaluator } from '../src/index.js';

const evaluator = new JsonLogicEvaluator();
const error = (code: string) => expect.objectContaining({ name: 'JsonLogicError', code });

describe('audit round 2 regressions', () => {
  it.each(['+', '-', '*', '/', '%', 'min', 'max'])('%s accepts finite numbers only', (operator) => {
    const expression = { [operator]: operator === '-' ? [true, 1] : [null, 1] };
    expect(() => evaluator.compute(expression, {})).toThrow(error('INVALID_OPERAND'));
    expect(() => evaluator.compute({ [operator]: ['0.1', '0.2'] }, {})).toThrow(
      error('NOT_YET_SUPPORTED'),
    );
  });

  it('refuses non-finite arithmetic and normalizes negative zero', () => {
    expect(() => evaluator.compute({ '/': [1, 0] }, {})).toThrow(error('INVALID_OPERAND'));
    expect(Object.is(evaluator.compute({ '*': [-1, 0] }, {}), -0)).toBe(false);
    expect(evaluator.compute({ '*': [-1, 0] }, {})).toBe(0);
    expect(Object.is(evaluator.compute({ var: 'x' }, { x: -0 }), -0)).toBe(false);
  });

  it('enforces cat, substr and in operand domains', () => {
    expect(evaluator.compute({ cat: ['a', 'b'] }, {})).toBe('ab');
    expect(evaluator.compute({ cat: ['a', 0.1, 1e21, 1e-7] }, {})).toBe(
      'a0.11' + '0'.repeat(21) + '0.0000001',
    );
    expect(() => evaluator.compute({ cat: ['a', null] }, {})).toThrow(error('INVALID_OPERAND'));
    expect(evaluator.compute({ substr: ['abcd', 1, 2] }, {})).toBe('bc');
    expect(() => evaluator.compute({ substr: [12345, 1, 2] }, {})).toThrow(
      error('INVALID_OPERAND'),
    );
    expect(evaluator.compute({ in: ['bc', 'abcd'] }, {})).toBe(true);
    expect(
      evaluator.compute(
        { in: [{ var: 'needle' }, { var: 'haystack' }] },
        { needle: { k: 1 }, haystack: [{ k: 1 }] },
      ),
    ).toBe(true);
    expect(() => evaluator.compute({ in: [null, 'null'] }, {})).toThrow(error('INVALID_OPERAND'));
    expect(evaluator.compute({ in: [1, ['1']] }, {})).toBe(
      evaluator.compute({ '==': [1, '1'] }, {}),
    );
    expect(evaluator.compute({ substr: ['abcd', -2, -1] }, {})).toBe('c');
  });

  it('compares lists and objects structurally', () => {
    expect(
      evaluator.compute({ '==': [{ var: 'x' }, { var: 'y' }] }, { x: { k: 1 }, y: { k: 1 } }),
    ).toBe(true);
    expect(evaluator.compute({ '===': [[1], [1]] }, {})).toBe(true);
    expect(
      evaluator.compute({ '!=': [{ var: 'x' }, { var: 'y' }] }, { x: { k: 1 }, y: { k: 2 } }),
    ).toBe(true);
  });

  it.each(['some', 'all', 'none', 'map', 'filter', 'reduce'])(
    '%s refuses a present non-list source',
    (operator) => {
      const args =
        operator === 'reduce' ? [{ var: 'a' }, { var: 'current' }, 0] : [{ var: 'a' }, true];
      expect(() => evaluator.compute({ [operator]: args }, { a: 5 })).toThrow(
        error('INVALID_OPERAND'),
      );
    },
  );

  it('traverses only JSON object fields and canonical list indexes', () => {
    expect(evaluator.compute({ var: 'object.length' }, { object: { length: 2 } })).toBe(2);
    expect(() => evaluator.compute({ var: 'list.01' }, { list: ['x', 'y'] })).toThrow(
      error('INVALID_PATH'),
    );
    for (const path of ['list.length', 'list.01', 'text.length', 'text.0']) {
      expect(() => evaluator.compute({ var: path }, { list: ['x'], text: 'x' })).toThrow(
        error('INVALID_PATH'),
      );
    }
    expect(evaluator.listVariables({ var: 'object.length' })).toEqual(['/object/length']);
  });

  it('treats list indexes past the end as absent', () => {
    expect(evaluator.compute({ var: ['l.5', 9] }, { l: [1] })).toBe(9);
    expect(() => evaluator.compute({ var: 'l.5' }, { l: [1] })).toThrow(error('MISSING_FACT'));
    expect(evaluator.compute({ missing: ['l.5'] }, { l: [1] })).toEqual(['l.5']);
    for (const path of ['l.-1', 'l.01', 'l.name']) {
      expect(() => evaluator.compute({ var: path }, { l: [1] })).toThrow(error('INVALID_PATH'));
    }
  });

  it('keeps parent and root reads pending while a bounded output is absent', () => {
    const context = { $outputs: { y: 1 }, $bounds: { x: { min: 2, max: 3 } } };
    expect(
      evaluator.evaluateTruth({ '==': [{ var: ['$outputs', 'none'] }, 'none'] }, context),
    ).toEqual({
      value: 'unknown',
    });
    expect(
      evaluator.evaluateTruth({ if: [{ missing: ['$outputs'] }, true, false] }, context),
    ).toEqual({
      value: 'unknown',
    });
    expect(() => evaluator.compute({ var: '$outputs' }, context)).toThrow(error('PENDING_OUTPUT'));
    expect(() => evaluator.compute({ var: '' }, context)).toThrow(error('PENDING_OUTPUT'));
    expect(() =>
      evaluator.compute(
        { '+': [{ var: '$outputs.x' }, 1] },
        { $bounds: { x: { min: 2, max: 3 } } },
      ),
    ).toThrow(error('PENDING_OUTPUT'));
    expect(() => evaluator.compute({ missing: ['$outputs'] }, context)).toThrow(
      error('PENDING_OUTPUT'),
    );
    const absentParent = { $bounds: { x: { min: 2, max: 3 } } };
    expect(
      evaluator.evaluateTruth({ '==': [{ var: ['$outputs', 'none'] }, 'none'] }, absentParent),
    ).toEqual({ value: 'unknown' });
    expect(() => evaluator.compute({ var: '$outputs' }, absentParent)).toThrow(
      error('PENDING_OUTPUT'),
    );
    expect(() => evaluator.compute({ if: [{ var: '$outputs' }, 1, 2] }, context)).toThrow(
      error('PENDING_OUTPUT'),
    );
    expect(evaluator.compute({ var: ['$outputs.z', 0] }, absentParent)).toBe(0);
    expect(
      evaluator.compute(
        { var: ['$outputs.y.a', 0] },
        { $outputs: { y: {} }, $bounds: { x: { min: 2, max: 3 } } },
      ),
    ).toBe(0);
    for (const expression of [
      { '+': [{ if: [{ var: '$outputs' }, 1, 2] }, 0] },
      { reduce: [[1], { var: '' }, { var: '$outputs' }] },
      { reduce: [[1], { var: 'accumulator.x' }, { var: '$outputs' }] },
    ]) {
      expect(() => evaluator.compute(expression, absentParent)).toThrow(error('PENDING_OUTPUT'));
    }
    expect(
      evaluator.compute(
        { var: ['$outputs.y.a', 0] },
        {
          $outputs: { y: 2 },
          $bounds: { y: { min: 2, max: 2 }, x: { min: 1, max: 2 } },
        },
      ),
    ).toBe(0);
  });

  it('makes evaluate the boolean restriction of evaluateTruth', () => {
    for (const expression of [undefined, Number.NaN]) {
      expect(() => evaluator.evaluate(expression, {})).toThrow(error('INVALID_EXPRESSION'));
    }
    expect(evaluator.evaluate([], {})).toBe(false);
    expect(() => evaluator.evaluate({ var: 'missing' }, {})).toThrow(error('INVALID_RESULT'));
    expect(() => evaluator.evaluate(1, {})).toThrow(error('INVALID_RESULT'));
  });

  it('validates missing and missing_some arguments without coercion', () => {
    expect(evaluator.compute({ missing: ['a', 'b'] }, { a: 1 })).toEqual(['b']);
    expect(evaluator.compute({ missing: [['a', 'b']] }, { a: 1 })).toEqual(['b']);
    for (const expression of [
      { missing: [['a'], 'b'] },
      { missing: [1] },
      { missing_some: [0, ['a']] },
      { missing_some: [0.5, ['a', 'b']] },
      { missing_some: [1.5, ['a']] },
      { missing_some: [2, ['a']] },
    ]) {
      expect(() => evaluator.compute(expression, {})).toThrow(error('INVALID_OPERAND'));
    }
  });

  it('uses absolute source pointers in nested iterators and reduce', () => {
    const nested = {
      map: [{ var: 'o' }, { map: [{ var: 'items' }, { var: 'p' }] }],
    };
    expect(() => evaluator.compute(nested, { o: [{ items: [{ p: 1 }, {}] }] })).toThrow(
      expect.objectContaining({
        code: 'MISSING_FACT',
        message: expect.stringContaining('/o/0/items/1/p'),
      }),
    );
    expect(() =>
      evaluator.compute(
        { reduce: [{ var: 'o' }, { '+': [{ var: 'accumulator' }, { var: 'current.p' }] }, 0] },
        { o: [{ p: 1 }, {}] },
      ),
    ).toThrow(
      expect.objectContaining({ code: 'MISSING_FACT', message: expect.stringContaining('/o/1/p') }),
    );
    expect(() =>
      evaluator.compute(
        {
          reduce: [{ var: 'o' }, { map: [{ var: 'current.items' }, { var: 'p' }] }, []],
        },
        { o: [{ items: [{}] }] },
      ),
    ).toThrow(
      expect.objectContaining({
        code: 'MISSING_FACT',
        message: expect.stringContaining('/o/0/items/0/p'),
      }),
    );
  });

  it('uses INVALID_BOUNDS for invalid bound names', () => {
    expect(() => evaluator.compute(true, { $bounds: { '-': { min: 1 } } })).toThrow(
      error('INVALID_BOUNDS'),
    );
  });

  it('refuses lone surrogates in inputs and results', () => {
    expect(() => evaluator.compute({ var: 'x' }, { x: '\ud800' })).toThrow(
      error('INVALID_CONTEXT'),
    );
    expect(() => evaluator.compute({ var: 'x' }, { x: { '\ud800': 1 } })).toThrow(
      error('INVALID_CONTEXT'),
    );
    expect(() => evaluator.compute({ substr: ['😀', 0, 1] }, {})).toThrow(error('NON_JSON_RESULT'));
  });

  it('R13b pins the exact expanded node boundary', () => {
    expect(evaluator.listVariables(Array(99_999).fill(1))).toEqual([]);
    expect(() => evaluator.listVariables(Array(100_000).fill(1))).toThrow(error('LIMIT_EXCEEDED'));
  });

  it('R12d pins the exact evaluation step boundary', () => {
    expect(evaluator.compute({ var: 'a' }, { a: 'x'.repeat(99_997) })).toHaveLength(99_997);
    expect(() => evaluator.compute({ var: 'a' }, { a: 'x'.repeat(99_998) })).toThrow(
      error('LIMIT_EXCEEDED'),
    );
  });

  it('R30 retains JSONLogic missing semantics for null', () => {
    expect(evaluator.compute({ missing: ['x'] }, { x: null })).toEqual(['x']);
  });

  it('R35 refuses a dotted bounds key', () => {
    expect(() => evaluator.compute(true, { $bounds: { 'x.y': { min: 1 } } })).toThrow(
      error('INVALID_BOUNDS'),
    );
  });

  it('R36 refuses a nonnumeric present output with numeric bounds', () => {
    expect(() =>
      evaluator.compute(true, { $outputs: { x: 'text' }, $bounds: { x: { min: 1 } } }),
    ).toThrow(error('INVALID_BOUNDS'));
  });

  it('D1 and D2 retain exponent conversion in exact comparisons', () => {
    expect(evaluator.compute({ '==': [1e21, '1000000000000000000000'] }, {})).toBe(true);
    expect(evaluator.compute({ '==': [1e-7, '0.0000001'] }, {})).toBe(true);
  });

  it('T4 keeps all over the empty list false', () => {
    expect(evaluator.compute({ all: [[], true] }, {})).toBe(false);
  });

  it('T14 keeps a pending key undecided in missing', () => {
    expect(
      evaluator.evaluateTruth({ missing: ['$outputs.x'] }, { $bounds: { x: { min: 1, max: 2 } } }),
    ).toEqual({ value: 'unknown' });
  });

  it('keeps the pending output collection undecided in scoped missing checks', () => {
    const context = { k: [1], $bounds: { x: { min: 0, max: 1 } } };
    const expected = { value: 'unknown' };

    expect(evaluator.evaluateTruth({ missing: ['$outputs'] }, context)).toEqual(expected);
    expect(
      evaluator.evaluateTruth({ some: [{ var: 'k' }, { missing: ['$outputs'] }] }, context),
    ).toEqual(expected);
    expect(evaluator.evaluateTruth({ missing_some: [1, ['$outputs']] }, context)).toEqual(expected);
    expect(
      evaluator.evaluateTruth(
        { some: [{ var: 'k' }, { missing_some: [1, ['$outputs']] }] },
        context,
      ),
    ).toEqual(expected);
  });

  it.each([-1, 1.5])('T15 refuses numeric var path %s', (path) => {
    expect(() => evaluator.listVariables({ var: path })).toThrow(error('INVALID_EXPRESSION'));
  });

  it('rejects a known invalid arithmetic operand beside a pending value', () => {
    expect(() =>
      evaluator.evaluateTruth(
        { '>': [{ '+': [{ var: '$outputs.x' }, '1abc'] }, 2] },
        { $bounds: { x: { min: 1, max: 2 } } },
      ),
    ).toThrow(error('INVALID_OPERAND'));
    for (const expression of [
      { cat: [null, { var: '$outputs.x' }] },
      { substr: [null, { var: '$outputs.x' }] },
      { in: [{ var: '$outputs.x' }, null] },
    ]) {
      expect(() =>
        evaluator.evaluateTruth(expression, { $bounds: { x: { min: 1, max: 2 } } }),
      ).toThrow(error('INVALID_OPERAND'));
    }
  });

  it('charges shared text subtrees by expanded work', () => {
    const shared = { s: 'x'.repeat(1000) };
    const context = { a: Array(100).fill(shared) };
    for (const input of [context, JSON.parse(JSON.stringify(context))]) {
      expect(() => evaluator.compute({ var: 'a' }, input)).toThrow(error('LIMIT_EXCEEDED'));
    }
  });

  it('names a nested operator pointer in operand errors', () => {
    expect(() => evaluator.compute({ and: [true, { '+': [null, 1] }] }, {})).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPERAND',
        message: expect.stringContaining('/and/1/+'),
      }),
    );
  });
});
