import { isScalar, parseDocument, visit } from "yaml";
import { SpecError } from "./types.js";

/** Longest spec text read. A spec is configuration, not data. */
export const MAX_SPEC_BYTES = 256 * 1024;

/** Most key-value pairs, at any depth, in one spec. */
export const MAX_SPEC_KEYS = 5000;

/**
 * Read a spec from YAML or JSON text (JSON is YAML). It uses YAML 1.2, so `yes`, `no` and `on`
 * are strings. It refuses duplicate keys, more than one document, merge keys, and an alias bomb,
 * and it names the line of a syntax error. It returns the plain value and checks nothing else.
 *
 * The library's own duplicate-key check compares every key with every other one, so it is
 * switched off (text of 256 KB of keys took seconds) and replaced by a linear check here.
 */
export function parseSpecText(text: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_SPEC_BYTES) {
    throw new SpecError([{ path: "", message: `The spec is too large: the limit is ${MAX_SPEC_BYTES / 1024} KB.` }]);
  }
  // A leading byte order mark is not content.
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const doc = parseDocument(source, {
    version: "1.2",
    schema: "core",
    merge: false,
    uniqueKeys: false,
    stringKeys: true,
    prettyErrors: true,
    strict: true,
    // "silent" would also drop the errors; "error" keeps them in `doc.errors` and logs no warnings.
    logLevel: "error",
  });
  if (doc.errors.length > 0) {
    throw new SpecError(
      doc.errors.map((e) => ({
        path: "",
        message: lineOf(e.linePos?.[0]?.line, e.message),
      })),
    );
  }
  const problems: string[] = [];
  let pairs = 0;
  visit(doc, {
    Map(_key, node) {
      const seen = new Set<string>();
      for (const pair of node.items) {
        pairs += 1;
        if (!isScalar(pair.key)) continue;
        const name = String(pair.key.value);
        if (seen.has(name)) {
          const offset = pair.key.range?.[0] ?? 0;
          const line = source.slice(0, offset).split("\n").length;
          problems.push(`Map keys must be unique: "${name}" is repeated (line ${line})`);
        }
        seen.add(name);
      }
      if (pairs > MAX_SPEC_KEYS) return visit.BREAK;
      return undefined;
    },
  });
  if (pairs > MAX_SPEC_KEYS) {
    throw new SpecError([{ path: "", message: `The spec has more than ${MAX_SPEC_KEYS} keys, which is too many for a spec.` }]);
  }
  if (problems.length > 0) throw new SpecError(problems.map((message) => ({ path: "", message })));
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 20 });
  } catch (err) {
    throw new SpecError([
      { path: "", message: `The spec could not be read: ${err instanceof Error ? err.message : String(err)}` },
    ]);
  }
  if (value === null || value === undefined) {
    throw new SpecError([{ path: "", message: "The spec is empty." }]);
  }
  return value;
}

function lineOf(line: number | undefined, message: string): string {
  // The library's own text already carries "at line N, column M"; add a plain prefix when it does not.
  const clean = message.split("\n")[0] ?? message;
  return line !== undefined && !/line \d+/.test(clean) ? `${clean} (line ${line})` : clean;
}
