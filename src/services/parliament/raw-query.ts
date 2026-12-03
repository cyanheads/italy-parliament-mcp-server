/**
 * @fileoverview Validate and generate read-only SPARQL for the official chamber endpoints.
 * @module services/parliament/raw-query
 */

import { requestCancelled, validationError } from '@cyanheads/mcp-ts-core/errors';
import { Generator } from '@traqula/generator-sparql-1-1';
import { Parser } from '@traqula/parser-sparql-1-1';
import { applyLimit, type Notice } from './pagination.js';
import { referencePrefixes } from './reference-data.js';
import { ask, type Chamber, select, sourcesFor } from './sparql-client.js';

const prefixes = Object.fromEntries(
  referencePrefixes.map(({ prefix, namespace }) => [prefix, namespace]),
);

const cameraGraphs = new Set([
  'http://dati.camera.it/ocd/',
  'http://dati.camera.it/ocd/iter/',
  'http://dati.camera.it/ocd/votazioni/',
]);

const operators = new Set([
  '=',
  '!=',
  '<',
  '>',
  '<=',
  '>=',
  '||',
  '&&',
  '!',
  '+',
  '-',
  '*',
  '/',
  'uplus',
  'uminus',
  'in',
  'bound',
  'str',
  'lang',
  'langmatches',
  'datatype',
  'lcase',
  'ucase',
  'contains',
  'strstarts',
  'strends',
  'regex',
  'isiri',
  'isblank',
  'isliteral',
  'sameterm',
]);
const aggregates = new Set(['count', 'sum', 'min', 'max', 'avg']);
const cameraOperators = new Set([
  'notin',
  'coalesce',
  'if',
  'concat',
  'substr',
  'strlen',
  'year',
  'month',
]);
const sourceRowLimit = 10_000;
const maxAddedLimit = 1_000;
const defaultLimit = 100;
const autoLocation = { sourceLocationType: 'autoGenerate' } as const;
const parser = new Parser({ defaultContext: { rejectGroupedSelectAliasReuse: true } });
const generator = new Generator();

type Parsed = ReturnType<Parser['parse']>;
type ReadQuery = Extract<Parsed, { subType: 'select' | 'ask'; type: 'query' }>;
type Pattern = ReadQuery['where']['patterns'][number];
type Bind = Extract<Pattern, { subType: 'bind' }>;
type Expression = Bind['expression'];
type Triple = Extract<Extract<Pattern, { subType: 'bgp' }>['triples'][number], { type: 'triple' }>;
type Term = Extract<Triple['object'], { type: 'term' }>;
type NamedTerm = Extract<Term, { subType: 'namedNode' }>;
type RawInput = { chamber: Chamber; query: string; limit?: number | undefined };
type ValidationContext = { chamber: RawInput['chamber']; prefixes: ReadonlyMap<string, string> };

function queryError(
  context: Pick<ValidationContext, 'chamber'>,
  reason: 'unsupported_query' | 'query_syntax' | 'query_sort_window',
  message: string,
): never {
  throw validationError(message, { reason, chamber: context.chamber });
}

function unsupported(context: Pick<ValidationContext, 'chamber'>, message: string): never {
  queryError(context, 'unsupported_query', message);
}

function requireCamera(context: ValidationContext, construct: string, alternative: string): void {
  if (context.chamber !== 'camera')
    unsupported(context, `${construct} requires chamber camera. ${alternative}`);
}

/** Accept only reviewed fields and Traqula's generated location marker. */
function fields(context: ValidationContext, node: object, ...allowed: string[]): void {
  for (const key of Reflect.ownKeys(node)) {
    if (key === 'loc' && 'loc' in node) {
      const loc = node.loc;
      if (
        loc &&
        typeof loc === 'object' &&
        Reflect.ownKeys(loc).length === 1 &&
        'sourceLocationType' in loc &&
        loc.sourceLocationType === 'autoGenerate'
      ) {
        continue;
      }
    }
    if (typeof key !== 'string' || !allowed.includes(key)) {
      unsupported(context, 'The query contains unsupported SPARQL syntax.');
    }
  }
}

function resolveIri(node: NamedTerm, context: ValidationContext): string {
  fields(context, node, 'type', 'subType', 'value', 'prefix');
  let value = node.value;
  if ('prefix' in node) {
    const namespace = context.prefixes.get(node.prefix);
    if (namespace === undefined) unsupported(context, 'Declare every prefix used in the query.');
    value = namespace + node.value.replaceAll(/\\([_~.!$&'()*+,;=/?#@%-])/gu, '$1');
  }
  if (!/^[a-z][a-z\d+.-]*:/iu.test(value))
    unsupported(context, 'Use absolute RDF IRIs in the query.');
  return value;
}

function visitTerm(node: Term, context: ValidationContext): void {
  switch (node.subType) {
    case 'namedNode':
      resolveIri(node, context);
      return;
    case 'variable':
      fields(context, node, 'type', 'subType', 'value');
      return;
    case 'blankNode':
      fields(context, node, 'type', 'subType', 'label');
      return;
    case 'literal':
      fields(context, node, 'type', 'subType', 'value', 'langOrIri');
      if (typeof node.langOrIri === 'object') resolveIri(node.langOrIri, context);
      return;
    default:
      unsupported(context, 'The query contains an unsupported RDF term.');
  }
}

function visitExpression(node: Expression, context: ValidationContext): void {
  if (node.type === 'term') {
    visitTerm(node, context);
    return;
  }
  switch (node.subType) {
    case 'operation':
      fields(context, node, 'type', 'subType', 'operator', 'args');
      if (cameraOperators.has(node.operator)) {
        requireCamera(
          context,
          node.operator === 'notin' ? 'NOT IN' : node.operator.toUpperCase(),
          'Select the underlying values and apply the expression locally.',
        );
      } else if (!operators.has(node.operator)) {
        unsupported(
          context,
          `${node.operator.toUpperCase()} is unavailable. Select the underlying values and apply the expression locally.`,
        );
      }
      for (const arg of node.args) visitExpression(arg, context);
      return;
    case 'patternOperation': {
      fields(context, node, 'type', 'subType', 'operator', 'args');
      if (node.operator !== 'exists' && node.operator !== 'notexists')
        unsupported(context, 'Use EXISTS or NOT EXISTS to test a Camera graph pattern.');
      requireCamera(
        context,
        node.operator === 'exists' ? 'EXISTS' : 'NOT EXISTS',
        'Use OPTIONAL and test whether the matching variable is bound.',
      );
      visitPattern(node.args, context);
      return;
    }
    case 'aggregate':
      fields(
        context,
        node,
        'type',
        'subType',
        'distinct',
        'aggregation',
        'expression',
        ...(node.aggregation === 'group_concat' ? ['separator'] : []),
      );
      if (node.aggregation === 'sample' || node.aggregation === 'group_concat') {
        requireCamera(
          context,
          node.aggregation.toUpperCase(),
          'Select the individual values and aggregate them locally.',
        );
      } else if (!aggregates.has(node.aggregation)) {
        unsupported(
          context,
          `${node.aggregation.toUpperCase()} is unavailable. Select the individual values and aggregate them locally.`,
        );
      }
      for (const arg of node.expression) {
        if (arg.type === 'wildcard') fields(context, arg, 'type');
        else visitExpression(arg, context);
      }
      return;
    default:
      unsupported(
        context,
        'Extension function calls are unavailable. Use a built-in function from query_constraints.',
      );
  }
}

function visitBind(node: Bind, context: ValidationContext): void {
  fields(context, node, 'type', 'subType', 'variable', 'expression');
  visitTerm(node.variable, context);
  visitExpression(node.expression, context);
}

function visitTriple(
  node: Triple | Exclude<Triple['object'], Term>,
  context: ValidationContext,
): void {
  if (node.type === 'tripleCollection') {
    if (node.subType !== 'list' && node.subType !== 'blankNodeProperties') {
      unsupported(context, 'The query contains an unsupported triple collection.');
    }
    fields(context, node, 'type', 'subType', 'identifier', 'triples');
    visitTerm(node.identifier, context);
    for (const triple of node.triples) visitTriple(triple, context);
    return;
  }
  fields(context, node, 'type', 'subject', 'predicate', 'object');
  if (node.predicate.type !== 'term')
    unsupported(context, 'Use individual triples for property paths.');
  visitTerm(node.predicate, context);
  for (const term of [node.subject, node.object]) {
    if (term.type === 'term') visitTerm(term, context);
    else visitTriple(term, context);
  }
}

function visitPattern(node: Pattern, context: ValidationContext): void {
  if (node.type === 'query') {
    visitQuery(node, context, true);
    return;
  }
  switch (node.subType) {
    case 'group':
    case 'optional':
    case 'union':
    case 'minus':
      if (node.subType === 'minus')
        requireCamera(context, 'MINUS', 'Use OPTIONAL and filter on an unbound matching variable.');
      fields(context, node, 'type', 'subType', 'patterns');
      for (const pattern of node.patterns) visitPattern(pattern, context);
      return;
    case 'graph':
      fields(context, node, 'type', 'subType', 'name', 'patterns');
      if (
        context.chamber !== 'camera' ||
        node.name.subType !== 'namedNode' ||
        !cameraGraphs.has(resolveIri(node.name, context))
      ) {
        unsupported(context, 'GRAPH requires a published Camera graph IRI and chamber camera.');
      }
      for (const pattern of node.patterns) visitPattern(pattern, context);
      return;
    case 'bgp':
      fields(context, node, 'type', 'subType', 'triples');
      for (const triple of node.triples) visitTriple(triple, context);
      return;
    case 'filter':
      fields(context, node, 'type', 'subType', 'expression');
      visitExpression(node.expression, context);
      return;
    case 'bind':
      if (context.chamber !== 'camera') unsupported(context, 'BIND requires chamber camera.');
      visitBind(node, context);
      return;
    case 'values': {
      if (context.chamber !== 'camera') unsupported(context, 'VALUES requires chamber camera.');
      fields(context, node, 'type', 'subType', 'variables', 'values');
      const variables = new Set(
        node.variables.map((variable) => {
          visitTerm(variable, context);
          return variable.value;
        }),
      );
      for (const row of node.values) {
        if (Reflect.ownKeys(row).some((key) => typeof key !== 'string' || !variables.has(key))) {
          unsupported(context, 'VALUES contains an undeclared variable.');
        }
        for (const term of Object.values(row)) if (term !== undefined) visitTerm(term, context);
      }
      return;
    }
    default:
      unsupported(
        context,
        `${node.subType.toUpperCase()} is unavailable. Use a local graph pattern on the selected chamber.`,
      );
  }
}

function visitModifiers(query: ReadQuery, context: ValidationContext): void {
  const modifiers = query.solutionModifiers;
  fields(context, modifiers, 'group', 'having', 'order', 'limitOffset');
  const { group, having, order, limitOffset } = modifiers;
  if (
    (group && (group.type !== 'solutionModifier' || group.subType !== 'group')) ||
    (having && (having.type !== 'solutionModifier' || having.subType !== 'having')) ||
    (order && (order.type !== 'solutionModifier' || order.subType !== 'order')) ||
    (limitOffset &&
      (limitOffset.type !== 'solutionModifier' || limitOffset.subType !== 'limitOffset'))
  ) {
    unsupported(context, 'The query uses an unsupported solution modifier.');
  }
  if (group) {
    fields(context, group, 'type', 'subType', 'groupings');
    for (const item of group.groupings) {
      if ('variable' in item) {
        fields(context, item, 'variable', 'value');
        visitTerm(item.variable, context);
        visitExpression(item.value, context);
      } else visitExpression(item, context);
    }
  }
  if (having) {
    fields(context, having, 'type', 'subType', 'having');
    for (const expression of having.having) visitExpression(expression, context);
  }
  if (order) {
    fields(context, order, 'type', 'subType', 'orderDefs');
    for (const item of order.orderDefs) {
      fields(context, item, 'descending', 'expression');
      visitExpression(item.expression, context);
    }
  }
  if (limitOffset) {
    fields(context, limitOffset, 'type', 'subType', 'limit', 'offset');
    if (query.subType === 'ask') unsupported(context, 'ASK does not accept LIMIT or OFFSET.');
    const { limit, offset } = limitOffset;
    if (
      limit !== undefined &&
      (!Number.isSafeInteger(limit) || limit < 0 || limit > sourceRowLimit)
    ) {
      unsupported(context, 'An explicit LIMIT must be between 0 and 10,000.');
    }
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
      unsupported(context, 'OFFSET must be a nonnegative safe integer.');
    }
    if (order && limit !== undefined && offset !== undefined && offset + limit > sourceRowLimit) {
      queryError(
        context,
        'query_sort_window',
        'ORDER BY with LIMIT and OFFSET allows a window of at most 10,000 rows.',
      );
    }
  }
}

function visitQuery(query: ReadQuery, context: ValidationContext, nested = false): void {
  fields(
    context,
    query,
    'type',
    'subType',
    'context',
    'where',
    'datasets',
    'solutionModifiers',
    'values',
    ...(query.subType === 'select' ? ['variables', 'distinct'] : []),
  );
  fields(context, query.datasets, 'type', 'clauses');
  if (query.datasets.type !== 'datasetClauses' || query.datasets.clauses.length > 0)
    unsupported(context, 'Dataset clauses such as FROM are unavailable.');
  if (nested && (query.subType !== 'select' || query.context.length > 0)) {
    unsupported(context, 'Use local SELECT subqueries with the top-level prologue.');
  }
  if (query.subType === 'select') {
    for (const variable of query.variables) {
      if (variable.type === 'wildcard') fields(context, variable, 'type');
      else if (variable.type === 'term') visitTerm(variable, context);
      else visitBind(variable, context);
    }
  }
  visitPattern(query.where, context);
  visitModifiers(query, context);
  if (query.values) visitPattern(query.values, context);
}

function readQuery(text: string, chamber: RawInput['chamber'], implicit: Record<string, string>) {
  let query: Parsed;
  try {
    query = parser.parse(text, { prefixes: implicit });
  } catch {
    // Traqula's raw errors include source text.
    queryError(
      { chamber },
      'query_syntax',
      'Parse failed. Check the SPARQL syntax and prefix declarations.',
    );
  }
  if (query.type !== 'query' || (query.subType !== 'select' && query.subType !== 'ask')) {
    unsupported({ chamber }, 'Use a SELECT or ASK query.');
  }
  const context = { chamber, prefixes: new Map(Object.entries(implicit)) };
  const declared = new Set<string>();
  for (const declaration of query.context) {
    if (declaration.type !== 'contextDef' || declaration.subType !== 'prefix')
      unsupported(context, 'Use absolute IRIs and PREFIX declarations.');
    fields(context, declaration, 'type', 'subType', 'key', 'value');
    context.prefixes.set(declaration.key, resolveIri(declaration.value, context));
    declared.add(declaration.key);
  }
  visitQuery(query, context);
  return { query, declared, context };
}

/** Compile and verify the exact query sent to the chamber, without calling an endpoint. */
function prepareRawQuery({ chamber, query: input, limit }: RawInput) {
  const { query, declared, context } = readQuery(input, chamber, prefixes);
  const notices: Notice[] = [];
  let addedLimit: number | undefined;
  if (query.subType === 'ask' && limit !== undefined)
    unsupported(context, 'ASK does not accept the limit parameter.');
  if (query.subType === 'select') {
    const limitOffset = query.solutionModifiers.limitOffset;
    if (limitOffset?.limit !== undefined && limit !== undefined) {
      unsupported(context, 'Choose either a query LIMIT or the limit parameter.');
    }
    if (limitOffset?.limit === undefined) {
      const page = applyLimit(limit, maxAddedLimit, defaultLimit);
      addedLimit = page.limit_applied;
      notices.push(...page.notices);
      query.solutionModifiers.limitOffset = {
        type: 'solutionModifier',
        subType: 'limitOffset',
        limit: page.limit_applied,
        offset: limitOffset?.offset,
        loc: autoLocation,
      };
      visitModifiers(query, context);
    }
  }
  for (const [key, value] of Object.entries(prefixes)) {
    if (!declared.has(key)) {
      query.context.push({
        type: 'contextDef',
        subType: 'prefix',
        key,
        loc: autoLocation,
        value: { type: 'term', subType: 'namedNode', value, loc: autoLocation },
      });
    }
  }
  let text: string;
  try {
    text = generator.generate(query);
  } catch {
    queryError(context, 'query_syntax', 'The query could not be rendered as standard SPARQL.');
  }
  const canonical = readQuery(text, chamber, {}).query;
  const window = canonical.solutionModifiers.limitOffset;
  return { text, form: canonical.subType, notices, window, addedLimit };
}

/** Execute a validated query against one chamber and preserve its RDF bindings. */
export async function querySparql(
  input: RawInput,
  signal: AbortSignal,
  reportTotal: (count: number) => void,
) {
  const { chamber } = input;
  if (signal.aborted) throw requestCancelled('The SPARQL request was cancelled.', { chamber });
  const { text, form, notices, window, addedLimit } = prepareRawQuery(input);
  const metadata = { executed_query: text, notices, sources: sourcesFor([chamber]) };
  const started = performance.now();
  if (form === 'ask') {
    const result = await ask(chamber, text, signal, { raw: true });
    return { ...result, form, ...metadata, elapsed_ms: performance.now() - started };
  }
  const result = await select(chamber, text, signal, { raw: true });
  const rowCount = result.rows.length;
  if (rowCount === addedLimit)
    notices.push({
      code: 'server_limit_reached',
      message: `The result filled the server-added LIMIT ${addedLimit}, and more rows may exist. ${addedLimit < maxAddedLimit ? `Raise limit up to ${maxAddedLimit}, or continue` : 'Continue'} with a stable ORDER BY and an explicit LIMIT with OFFSET or a keyset FILTER.`,
      reference_topic: 'query_constraints',
    });
  if (
    window?.limit !== undefined &&
    !window.offset &&
    rowCount < Math.min(window.limit, sourceRowLimit)
  ) {
    reportTotal(rowCount);
  }
  return {
    ...result,
    form,
    row_count: rowCount,
    possibly_truncated: rowCount === sourceRowLimit,
    ...metadata,
    elapsed_ms: performance.now() - started,
  };
}
