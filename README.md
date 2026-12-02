# @run-iq/dsl-jsonlogic

Lets [Run-IQ](https://github.com/Run-IQ/core) rules use [JSONLogic](https://jsonlogic.com) expressions as conditions. A rule only applies when its condition is true for the input data.

[`@run-iq/core`](https://github.com/Run-IQ/core) does not evaluate conditions itself. It hands each `condition` to the evaluator registered for its `dsl` name, and this package is the evaluator for `'jsonlogic'`.

## Install

```bash
npm install @run-iq/dsl-jsonlogic@next @run-iq/core@next
```

`@run-iq/core` is a peer dependency. Install the whole `@run-iq` set from the `next` tag, the line built on [`@run-iq/spec`](https://github.com/Run-IQ/spec). Requires Node.js 20 or later.

## Example

```ts
import { PPEEngine, computeRuleChecksum } from '@run-iq/core';
import { JsonLogicEvaluator } from '@run-iq/dsl-jsonlogic';

const fixed = {
  name: 'FIXED',
  version: '1.0.0',
  validateParams: (p) => ({ valid: typeof p?.amount === 'number' }),
  calculate: (_input, _rule, p) => p.amount,
};

const engine = new PPEEngine({
  plugins: [{ name: 'demo', version: '1.0.0', onInit: (ctx) => ctx.modelRegistry.register(fixed) }],
  dsls: [new JsonLogicEvaluator()],
});

const draft = {
  id: 'gold-bonus',
  version: 1,
  model: 'FIXED',
  params: { amount: 5 },
  condition: {
    dsl: 'jsonlogic',
    value: {
      and: [{ '>=': [{ var: 'orderTotal' }, 100] }, { '==': [{ var: 'customer.tier' }, 'gold'] }],
    },
  },
  priority: 1,
  effectiveFrom: new Date('2025-01-01'),
  effectiveUntil: null,
  tags: [],
};
const rule = { ...draft, checksum: computeRuleChecksum(draft) };

const meta = { tenantId: 'acme', effectiveDate: new Date('2025-06-01') };

const gold = await engine.evaluate([rule], {
  requestId: 'a',
  data: { orderTotal: 120, customer: { tier: 'gold' } },
  meta,
});
gold.value; // 5

const basic = await engine.evaluate([rule], {
  requestId: 'b',
  data: { orderTotal: 120, customer: { tier: 'basic' } },
  meta,
});
basic.value; // 0
basic.skippedRules[0].reason; // 'CONDITION_FALSE'
```

`var` reads from the evaluation's `data`, with dot notation for nested fields. The supported operators are validated before evaluation; `log` is disabled. Operators use the fail-closed operand domains documented below and never apply JSONLogic's coercions.

## Behaviour

- `evaluate(expression, data)` returns a boolean. Unknown or non-boolean results are refused with `INVALID_RESULT`.
- Expressions nested more than 50 levels deep are rejected.
- If an expression throws, the engine skips the rule with reason `DSL_ERROR`.
- `describeSyntax()` returns the supported operators and examples, used by tooling and LLM prompts.

The evaluator can also be used on its own:

```ts
new JsonLogicEvaluator().evaluate({ in: [{ var: 'country' }, ['FR', 'BE']] }, { country: 'FR' }); // true
```

## API

```ts
const evaluator = new JsonLogicEvaluator();
evaluator.listVariables({ '>=': [{ var: 'revenue.total' }, 100] }); // ['/revenue/total']
evaluator.compute({ cat: ['Hello ', { var: 'name' }] }, { name: 'Ada' }); // 'Hello Ada'
evaluator.evaluateTruth({ and: [true, { var: 'missing' }] }, {}); // { value: 'unknown' }
```

`listVariables` returns unique RFC 6901 context pointers, ordered by spec's
`comparePointers` on decoded segments. Dot-separated paths escape `~` and `/`.
A `-` segment or lone surrogate is refused. A defaulted or empty `var` is not
required, but a default expression's own reads remain. Reads inside `some`, `all`,
`none`, `map`, `filter` and `reduce` bodies belong to the current element or
accumulator and are omitted. Collections and reduce initial values contribute
outer reads, including in nested iterators.

Inside a scoped body, a path whose first segment starts with `$` always reads
the root engine context. It is listed like any other root read. If the current
element also owns that `$`-named member, the read is refused with
`INVALID_PATH`; the evaluator never guesses which value was intended.

`ref` selects one object from a root collection:

```ts
evaluator.compute(
  { ref: ['/personnes', 'id', { var: 'personId' }] },
  { personId: 'p2', personnes: [{ id: 'p1' }, { id: 'p2', nom: 'B' }] },
); // { id: 'p2', nom: 'B' }
```

Its collection is a literal, non-empty RFC 6901 pointer, its key is one
non-empty member name, and the key value is any expression. Matching uses
strict equality with no coercion. No match returns `null`; multiple matches
refuse with `AMBIGUOUS_REFERENCE`. A missing collection is `MISSING_FACT` for
`compute` and unknown for `evaluateTruth`; a pending output is
`PENDING_OUTPUT` for `compute` and unknown for `evaluateTruth`; an absent key
value is also unknown in `evaluateTruth`.

`compute` returns detached JSON. A read without a default of an absent own data
property throws `MISSING_FACT`, naming the pointer or iterator index. Inherited
properties are absent. Explicit `null` remains a known value. Defaults apply to
absent facts, never to pending outputs or present unresolved values.

`evaluateTruth` returns `{ value: true | false | 'unknown', boundedReads?: string[] }`.
An absent fact without a default is unknown. `and`, `or` and `!` use Kleene logic;
known logical operands retain their values inside enclosing expressions. A known
`if` evaluates only its chosen branch. An unknown condition yields a known value
only for identical JSON branches; numeric alternatives may contribute conservative
intervals. Unknown collections and predicates remain unknown unless a known
predicate decides the quantifier. `missing` and `missing_some` distinguish absence
from pending values. Empty `and` and `or` are refused by every evaluation method.

All three methods use the same comparisons. Ordering (`<`, `<=`, `>`, `>=`,
`between`) accepts only numbers and canonical decimal strings; other pairs throw
`INCOMPARABLE`. `between` takes `[minimum, value, maximum]` with inclusive endpoints.
Two numeric values compare with spec's `compareOutputValues`; numbers use their
shortest decimal spelling, expanded out of exponent notation when mixed with a
decimal string, matching spec's decimal conversion. No decimal string is converted
to a binary number for comparison. Equality (`==`, `!=`, `===`, `!==`) compares two
numbers/decimals by exact decimal value. Other JSON values use structural equality
through spec's canonical JSON, without coercion or reference identity.

Arithmetic (`+`, `-`, `*`, `/`, `%`, `min`, `max`) accepts finite JavaScript
numbers only. Canonical decimal strings are refused with `NOT_YET_SUPPORTED`
until spec exports decimal arithmetic. Non-finite results are refused and `-0`
is returned as `0`. `cat` accepts strings and finite numbers, formatting numbers
with their shortest canonical decimal spelling, including exponent expansion.
`substr` requires a string and integer indexes. `in` performs substring search
for two strings or list membership using the same structural equality as `==`.
Iterators require a list. Every domain error is named and no value is coerced.

An output without a value and with an entry in `$bounds` is pending. Its default
is not used, and `missing` is unknown. Reading `$outputs` or the root as a whole
is also pending while any bounded output lacks a value; `compute` reports
`PENDING_OUTPUT`. `$bounds.x` holds `{ min, max }`, with at
least one endpoint: finite numbers or canonical decimal strings. A comparison
is decided only when every admissible value gives the same answer. `$bounds` and
`$outputs` must be objects; every bound is checked up front, including unused
entries, and a present output outside its bounds is refused. Bounds apply only
to the named root output, never to iterator reads or a nested field.

```ts
evaluator.evaluateTruth(
  { '>=': [{ var: '$outputs.criteria' }, 2] },
  { $bounds: { criteria: { min: 2, max: 3 } } },
); // { value: true, boundedReads: ['/$outputs/criteria'] }
```

`boundedReads` lists only bounds that contributed to the returned boolean, sorted
by spec pointer order without duplicates. Unknown results omit it. `evaluate`
accepts only known boolean results; an empty list follows JSONLogic truth semantics
and is false. Invalid input, unknown truth and every other non-boolean result are
refused rather than converted.

`explain(expression, context)` returns the decisive clauses as canonical JSON,
for example `{"==":[{"var":"country"},"TG"]} is false`. `and` and `or`
are decomposed according to their three-valued result; every other operator is
a leaf clause. Each clause is limited to 512 UTF-16 code units and the complete
text to 2048 code units; each clause is followed by ` is <true|false|unknown>`,
and overflow is written as `; and <n> more clauses`. The explanation contains
only text from the expression itself, never values read from the context.

Every call validates and snapshots the complete expression before execution.
Contexts must be JSON objects. Cycles, holes, accessors, symbols, non-enumerable
properties and non-plain objects are refused; getters are never run. Shared
objects are snapshotted once and charged at every expanded reference. A one-key
object is an operator; zero-key or multi-key literal objects remain data. Unknown
operators, malformed arguments and invalid read paths are refused even in an
unchosen branch. Array paths accept only canonical in-range indexes. Strings are
leaves; their `length` and characters are not facts. Results cannot contain
`undefined`, `NaN`, infinity or lone UTF-16 surrogates. Context strings and keys
obey the same I-JSON rule.

Frozen `capabilities` has exactly `exactDecimals: true`, `threeValued: true` and a
frozen `limits` object. The limits default to `maxNodes: 100000`, `maxDepth: 50`
and `maxSteps: 100000`; every value is a positive safe integer. Nodes include every
JSON value in the expanded expression, context or intermediate/result tree,
including repeated shared subtrees. A step is an expression visit, property
traversal, missing-key inspection, branch-value comparison, or a value visited
during intermediate validation (plus each text code unit). Exceeding a node/work
budget throws `LIMIT_EXCEEDED`; depth overflow throws the appropriate input/result
error. There is no truncation.

Here `exactDecimals: true` means exact comparison between numbers and canonical
decimal strings. Decimal-string arithmetic is not yet supported.

Errors are `JsonLogicError` with a named `code`: `INVALID_EXPRESSION`,
`INVALID_CONTEXT`, `INVALID_BOUNDS`, `INVALID_OPERAND`, `INVALID_PATH`,
`INVALID_RESULT`, `NOT_YET_SUPPORTED`, `PENDING_OUTPUT`, `NON_JSON_RESULT`,
`EVALUATION_FAILED`, `MISSING_FACT`, `INCOMPARABLE`, `AMBIGUOUS_REFERENCE` or
`LIMIT_EXCEEDED`. The JSON
and truth types are exported with the evaluator.

## Development

The direct dependency `@run-iq/spec` `^1.0.0-next.1` is not published yet. Local
checks need a built `refonte/phase-2` spec linked in place of the locked `next.0`,
which remains solely for the unchanged core peer's transitive installation.
There is no fallback to that old API. Follow the install/build/link procedure in
[CLAUDE.md](CLAUDE.md), then run `npm run ci:local` with Node 20.

## License

MIT
