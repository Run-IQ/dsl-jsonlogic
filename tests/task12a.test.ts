import { describe, expect, it } from 'vitest';
import jsonLogic from 'json-logic-js';
import { canonicalize } from '@run-iq/spec/canonical';
import { JsonLogicEvaluator } from '../src/index.js';
import { MAX_EVALUATION_STEPS } from '../src/expression.js';
import { runForMutationTest } from '../src/truth.js';

const evaluator = new JsonLogicEvaluator();
const error = (code: string) => expect.objectContaining({ name: 'JsonLogicError', code });

describe('Task 12A engine variables', () => {
  it.each([
    ['/$item/age', { var: '$item.age' }],
    ['/$index', { var: '$index' }],
    ['/$dates/facture', { var: '$dates.facture' }],
    ['/$dimensions/pays', { var: '$dimensions.pays' }],
    ['/$segment/days', { var: '$segment.days' }],
    ['/$group/count', { var: '$group.count' }],
    ['/$parent/$item/revenu', { var: '$parent.$item.revenu' }],
    ['/$prev/$outputs/restant', { var: '$prev.$outputs.restant' }],
    ['/$children', { var: '$children' }],
    ['/$selected/impot', { var: '$selected.impot' }],
    ['/$bounds/criteres/min', { var: '$bounds.criteres.min' }],
  ])('E1 lists %s', (pointer, expression) => {
    expect(evaluator.listVariables(expression)).toEqual([pointer]);
  });

  it('E2 resolves root dollar reads and leaves element reads local', () => {
    const expression = {
      some: [{ var: 'enfants' }, { '>': [{ var: 'age' }, { var: '$dates.seuil' }] }],
    };
    expect(evaluator.listVariables(expression)).toEqual(['/$dates/seuil', '/enfants']);
    expect(
      evaluator.evaluateTruth(expression, { enfants: [{ age: 3 }], $dates: { seuil: 2 } }),
    ).toEqual({
      value: true,
    });
  });

  it('E3 refuses an ambiguous dollar member without exposing its value', () => {
    expect(() =>
      evaluator.evaluateTruth(
        { some: [{ var: 'enfants' }, { '>': [{ var: 'age' }, { var: '$dates.seuil' }] }] },
        { enfants: [{ $dates: 1, age: 3 }], $dates: { seuil: 2 } },
      ),
    ).toThrowError(
      expect.objectContaining({ code: 'INVALID_PATH', message: expect.stringContaining('$dates') }),
    );
    expect(() =>
      evaluator.evaluateTruth(
        { some: [{ var: 'enfants' }, { '>': [{ var: 'age' }, { var: '$dates.seuil' }] }] },
        { enfants: [{ $dates: 1, age: 3 }], $dates: { seuil: 2 } },
      ),
    ).toThrowError(expect.not.objectContaining({ message: expect.stringContaining('1') }));
  });
});

describe('Task 12A ref', () => {
  const valid = { ref: ['/personnes', 'id', { var: '$item.conjoint' }] };
  const invalidShapes = [
    { ref: [{ var: 'collection' }, 'id', 1] },
    { ref: ['/personnes', 'id'] },
    { ref: ['/personnes', 'id', 1, 2] },
    { ref: ['/personnes', '', 1] },
    { ref: ['personnes', 'id', 1] },
    { ref: ['', 'id', 1] },
    { ref: ['/personnes/-', 'id', 1] },
  ];

  it.each(invalidShapes)(
    'F1 refuses invalid shape %j through every preparation entry point',
    (expression) => {
      for (const method of ['listVariables', 'compute', 'evaluateTruth', 'evaluate'] as const) {
        expect(() => evaluator[method](expression, {})).toThrowError(error('INVALID_EXPRESSION'));
      }
    },
  );

  it('F2 stays out of json-logic-js global operation state', () => {
    expect(() => jsonLogic.apply({ ref: ['/a', 'id', 1] }, {})).toThrow(
      'Unrecognized operation ref',
    );
  });

  it('F3 resolves strictly, returns null for no match, refuses ambiguity, and detaches the result', () => {
    const context = { personnes: [{ id: 'p1' }, { id: 'p2', nom: 'B' }] };
    expect(evaluator.compute(valid, { ...context, $item: { conjoint: 'p2' } })).toEqual({
      id: 'p2',
      nom: 'B',
    });
    expect(evaluator.compute(valid, { ...context, $item: { conjoint: 'p9' } })).toBeNull();
    expect(evaluator.compute({ ref: ['/personnes', 'id', 1] }, context)).toBeNull();
    expect(
      evaluator.compute({ ref: ['/personnes', 'id', '1'] }, { personnes: [{ id: 1 }] }),
    ).toBeNull();
    expect(() =>
      evaluator.compute({ ref: ['/personnes', 'id', true] }, { personnes: [{ id: 1 }] }),
    ).toThrowError(error('INVALID_OPERAND'));
    expect(() =>
      evaluator.compute({ ref: ['/personnes', 'id', 1] }, { personnes: [{ id: 1 }, { id: 1 }] }),
    ).toThrowError(
      expect.objectContaining({
        code: 'AMBIGUOUS_REFERENCE',
        message: expect.stringContaining('/personnes'),
      }),
    );
    expect(() =>
      evaluator.compute({ ref: ['/personnes', 'id', 1] }, { personnes: [{ id: 1, extra: 1 }] }),
    ).not.toThrow();
    expect(() =>
      evaluator.compute({ ref: ['/personnes', 'id', 1] }, { personnes: [1] }),
    ).toThrowError(
      expect.objectContaining({ code: 'INVALID_OPERAND', message: expect.stringContaining('0') }),
    );
    (Object.prototype as Record<string, unknown>).id = 'p1';
    try {
      expect(
        evaluator.compute({ ref: ['/personnes', 'id', 'p1'] }, { personnes: [{}] }),
      ).toBeNull();
    } finally {
      delete (Object.prototype as Record<string, unknown>).id;
    }
    const inherited = Object.create({ id: 'p1' }) as { [key: string]: string };
    expect(
      runForMutationTest({ ref: ['/personnes', 'id', 'p1'] }, { personnes: [inherited] } as never),
    ).toBeNull();
    const rawContext = { personnes: [{ id: 'p1', nested: { value: 1 } }] };
    const detached = runForMutationTest(
      { ref: ['/personnes', 'id', 'p1'] },
      rawContext as never,
    ) as { nested: { value: number } };
    detached.nested.value = 2;
    expect(rawContext.personnes[0]!.nested.value).toBe(1);
    const result = evaluator.compute({ ref: ['/personnes', 'id', 'p2'] }, context) as {
      nom: string;
    };
    result.nom = 'changed';
    expect(evaluator.compute({ ref: ['/personnes', 'id', 'p2'] }, context)).toEqual({
      id: 'p2',
      nom: 'B',
    });
  });

  it('F4 distinguishes missing and pending in two-valued and three-valued modes', () => {
    expect(() => evaluator.compute({ ref: ['/personnes', 'id', 1] }, {})).toThrowError(
      expect.objectContaining({
        code: 'MISSING_FACT',
        message: expect.stringContaining('/personnes'),
      }),
    );
    expect(evaluator.evaluateTruth({ ref: ['/personnes', 'id', 1] }, {})).toEqual({
      value: 'unknown',
    });
    const pending = { $bounds: { personnes: { min: 0 } } };
    expect(() =>
      evaluator.compute({ ref: ['/$outputs/personnes', 'id', 1] }, pending),
    ).toThrowError(error('PENDING_OUTPUT'));
    expect(evaluator.evaluateTruth({ ref: ['/$outputs/personnes', 'id', 1] }, pending)).toEqual({
      value: 'unknown',
    });
    expect(() =>
      evaluator.compute({ ref: ['/personnes', 'id', { var: 'key' }] }, { personnes: [] }),
    ).toThrowError(
      expect.objectContaining({ code: 'MISSING_FACT', message: expect.stringContaining('/key') }),
    );
    expect(
      evaluator.evaluateTruth({ ref: ['/personnes', 'id', { var: 'key' }] }, { personnes: [] }),
    ).toEqual({
      value: 'unknown',
    });
  });

  it('F5 lists the root collection and the key expression reads', () => {
    expect(evaluator.listVariables(valid)).toEqual(['/$item/conjoint', '/personnes']);
  });

  it('F6 spends one step per examined element', () => {
    const personnes = Array.from({ length: MAX_EVALUATION_STEPS + 1 }, () => ({}));
    expect(() => runForMutationTest({ ref: ['/personnes', 'id', -1] }, { personnes })).toThrowError(
      error('LIMIT_EXCEEDED'),
    );
  });
});

describe('Task 12A explain', () => {
  it('X1 prepares expression and context with the same named failures', () => {
    expect(() => evaluator.explain({ typo: [] }, {})).toThrowError(error('INVALID_EXPRESSION'));
    expect(() => evaluator.explain(true, [] as unknown as Record<string, unknown>)).toThrowError(
      error('INVALID_CONTEXT'),
    );
  });

  it('X2 reports decisive clauses for and, or, nested logic, true and unknown cases', () => {
    const plan = {
      and: [{ '>=': [{ var: 'revenue' }, 1000000] }, { '==': [{ var: 'pays' }, 'TG'] }],
    };
    expect(evaluator.explain(plan, { revenue: 5, pays: 'TG' })).toBe(
      '{">=":[{"var":"revenue"},1000000]} is false',
    );
    expect(
      evaluator.explain(
        { or: [{ '==': [{ var: 'a' }, 1] }, { '==': [{ var: 'b' }, 2] }] },
        { a: 0, b: 0 },
      ),
    ).toBe('{"==":[{"var":"a"},1]} is false; {"==":[{"var":"b"},2]} is false');
    expect(evaluator.explain({ or: [{ and: [true, { var: 'missing' }] }, false] }, {})).toBe(
      '{"var":"missing"} is unknown',
    );
    expect(evaluator.explain({ and: [true, true] }, {})).toBe('true is true; true is true');
    expect(evaluator.explain({ or: [{ var: 'missing' }, true] }, {})).toBe('true is true');
  });

  it('X3 never emits context values', () => {
    const expressions = [
      { and: [{ '>=': [{ var: 'revenue' }, 987654321] }, { '==': [{ var: 'pays' }, 'TG'] }] },
      { or: [{ '==': [{ var: 'a' }, 1] }, { '==': [{ var: 'b' }, 2] }] },
      { '!': [{ var: 'secret' }] },
    ];
    for (const expression of expressions) {
      expect(
        evaluator.explain(expression, {
          revenue: 987654322,
          pays: 'ZZ_SECRET_42',
          a: 'ZZ_SECRET_42',
          b: 'ZZ_SECRET_42',
          secret: 'ZZ_SECRET_42',
        }),
      ).not.toContain('ZZ_SECRET_42');
    }
  });

  it('X4 bounds clauses and the complete explanation without splitting UTF-16 pairs', () => {
    const long = { '==': [{ var: 'x' }, 'a'.repeat(600)] };
    const one = evaluator.explain(long, { x: 0 });
    expect(one).toContain('... is false');
    expect(one.length).toBeGreaterThan(512);
    const many = {
      or: Array.from({ length: 100 }, () => ({ '==': [{ var: 'x' }, 'a'.repeat(100)] })),
    };
    const whole = evaluator.explain(many, { x: 0 });
    expect(whole.length).toBeLessThanOrEqual(2048);
    expect(whole).toMatch(/; and \d+ more clauses$/);
    const surrogate = evaluator.explain(
      { '==': [{ var: 'x' }, 'a'.repeat(489) + '😀'.repeat(20)] },
      { x: 'ZZ_SECRET_42' },
    );
    for (let i = 0; i < surrogate.length; i++) {
      const code = surrogate.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff)
        expect(surrogate.charCodeAt(i + 1)).toBeGreaterThanOrEqual(0xdc00);
      if (code >= 0xdc00 && code <= 0xdfff)
        expect(surrogate.charCodeAt(i - 1)).toBeGreaterThanOrEqual(0xd800);
    }
  });

  it('X5 uses canonical expression text independent of key order', () => {
    const expressionA = {
      '==': [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
    };
    const expressionB = {
      '==': [
        { b: 2, a: 1 },
        { a: 1, b: 2 },
      ],
    };
    expect(evaluator.explain(expressionA, { z: 1, a: 2 })).toBe(
      evaluator.explain(expressionB, { a: 2, z: 1 }),
    );
    expect(canonicalize({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });
});

describe('Task 12A syntax documentation', () => {
  it('DOC2 describes ref and scoped dollar resolution', () => {
    const syntax = evaluator.describeSyntax();
    expect(syntax.operators).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'ref' }),
        expect.objectContaining({ name: 'scoped-$' }),
      ]),
    );
  });
});
