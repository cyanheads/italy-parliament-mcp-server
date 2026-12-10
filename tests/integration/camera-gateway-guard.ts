/**
 * @fileoverview The SPARQL forms the F5 `volt-adc` gateway in front of `https://dati.camera.it/sparql`
 * answers with a `Request Rejected` page, as measured against the live endpoint, and that page.
 * The gateway scores the whole request, so some forms pass in a query without PREFIX declarations;
 * the guard flags each form wherever it appears. `camera-gateway-probes.json` holds the probes.
 * @module tests/integration/camera-gateway-guard
 */

/** Forms matched on the raw query text, which is what the gateway inspects. */
const refusedText: readonly (readonly [form: string, pattern: RegExp])[] = [
  // FROM is refused beside any `;` or `#` IRI; curated queries select the graph with GRAPH.
  ['FROM', /\bFROM\s*</iu],
  ['COALESCE', /\bCOALESCE\s*\(/iu],
  // Also GROUP_CONCAT.
  ['CONCAT', /CONCAT\s*\(/iu],
  ['COUNT', /\bCOUNT\s*\(/iu],
  ['SUBSTR', /\bSUBSTR\s*\(/iu],
  // `IF(!BOUND(…), …)` and `IF(?x = …, …)` pass; `IF(BOUND(…)`, `IF(STR(…)`, `IF(isIRI(…)` do not.
  ['function-led IF', /\bIF\s*\(\s*(?:[A-Za-z_][\w-]*(?::[\w.-]*)?|<[^<>\s]*>)\s*\(/iu],
];

/** Calls whose results the gateway refuses as operands of an `&&`/`||` chain; casts also count. */
const chainedResults = new Set(['STR', 'REGEX']);
const namePattern = /[?$]?[A-Za-z_][\w-]*(?::[\w.-]*)?/uy;

/** One open parenthesis or brace, tracking its current comma-separated segment. */
type Frame = { brace: boolean; chain: boolean; result: boolean; contains: boolean };

/** End of the string literal opened at `start`, or the end of the text when it is unclosed. */
function literalEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

/** End of the IRI reference opened at `start`, or -1 when the `<` is a comparison operator. */
function iriEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const char = text[i] ?? '';
    if (char === '>') return i + 1;
    if (char <= ' ' || '<"{}|^`\\'.includes(char)) return -1;
  }
  return -1;
}

/**
 * Whether an `&&`/`||` chain has an operand holding a STR, REGEX, or cast result at any depth, in
 * one linear pass that skips string literals and IRIs.
 */
function chainOverFunctionResult(text: string): boolean {
  const frames: Frame[] = [{ brace: true, chain: false, result: false, contains: false }];
  const top = () => frames.at(-1) as Frame;
  const refused = (frame: Frame) => frame.chain && frame.result;
  const markResult = () => Object.assign(top(), { result: true, contains: true });
  // Whether the last token names a call whose result counts: STR, REGEX, an IRI, or a prefixed name.
  let resultCall = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? '';
    if (char === '"' || char === "'") {
      i = literalEnd(text, i);
      resultCall = false;
      continue;
    }
    const iri = char === '<' ? iriEnd(text, i) : -1;
    if (iri > 0) {
      i = iri;
      resultCall = true;
      continue;
    }
    namePattern.lastIndex = i;
    const name = namePattern.exec(text)?.[0];
    if (name) {
      i += name.length;
      resultCall =
        !/^[?$]/u.test(name) && (name.includes(':') || chainedResults.has(name.toUpperCase()));
      continue;
    }
    if (char <= ' ') {
      i += 1;
      continue;
    }
    if ((char === '&' || char === '|') && text[i + 1] === char) {
      top().chain = true;
      i += 2;
      resultCall = false;
      continue;
    }
    if (char === '(' || char === '{') {
      if (char === '(' && resultCall) markResult();
      frames.push({ brace: char === '{', chain: false, result: false, contains: false });
    } else if (char === ',') {
      if (refused(top())) return true;
      Object.assign(top(), { chain: false, result: false });
    } else if (char === '}' || (char === ')' && !top().brace)) {
      // A brace also closes any parenthesis left open inside it.
      for (;;) {
        const frame = top();
        if (refused(frame)) return true;
        if (frames.length === 1) break;
        frames.pop();
        if (char === ')') {
          if (frame.contains) markResult();
          break;
        }
        if (frame.brace) break;
      }
    }
    i += 1;
    resultCall = false;
  }
  return frames.some(refused);
}

/** Every refused form in a Camera query; empty when the gateway passes it. */
export function cameraGatewayRefusals(query: string): string[] {
  const forms = refusedText.filter(([, pattern]) => pattern.test(query)).map(([form]) => form);
  if (chainOverFunctionResult(query)) forms.push('&&/|| chain over a STR, REGEX, or cast result');
  return forms;
}

/** The gateway's refusal: HTTP 200 `text/plain` carrying an HTML `Request Rejected` page. */
export function cameraBlockPage() {
  return new Response(
    "<html><head><title>Request Rejected</title></head>\n<body>The requested URL was rejected. Please consult with your administrator.<br/><br/>\nYour support ID is 00000000-0000-0000-0000-000000000000<br/><br/><a href='javascript:history.back();'>[Go Back]</a></body></html>",
    { status: 200, headers: { 'content-type': 'text/plain', server: 'volt-adc' } },
  );
}
