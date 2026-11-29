import { jsonParser, type Token } from "stream-json/core/parser.js";
import { none } from "stream-chain/core";
import { auditRedactor, type RedactedAuditText } from "./audit-text-redaction.js";

type Prefix = { text: string; truncated: boolean };
type Field = { path: string; metadata: Prefix } | { path: string; redactor: ReturnType<typeof auditRedactor> };
const marker = "eb.http.evidence/1";

export function appendAuditText(prefix: Prefix, value: string, limit: number): void {
  if (prefix.truncated || !value) return;
  const remaining = limit - Buffer.byteLength(prefix.text, "utf8");
  if (Buffer.byteLength(value, "utf8") <= remaining) {
    prefix.text += value;
    return;
  }
  let bytes = 0;
  let end = 0;
  for (const point of value) {
    bytes += Buffer.byteLength(point, "utf8");
    if (bytes > remaining) break;
    end += point.length;
  }
  prefix.text += value.slice(0, end);
  prefix.truncated = true;
}

/** Read only approved JSON fields, including capture metadata that follows a large string. */
export function auditTextCollector(limit: number, mediaType: string) {
  const contentType = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  const declaredJson = contentType === "application/json" || contentType.endsWith("+json");
  const raw = auditRedactor(limit);
  const metadata = new Map<string, Prefix>();
  const text = new Map<string, RedactedAuditText>();
  const selected = new Set([
    '["version"]', '["text"]', '["capture","state"]',
    '["request","text"]', '["request","capture","state"]',
    '["response","text"]', '["response","capture","state"]',
  ]);
  const selectedPrefixes = new Set([
    '["request"]', '["response"]', '["capture"]', '["request","capture"]', '["response","capture"]',
    ...selected,
  ]);
  const parser = jsonParser({ packValues: false, streamNumbers: false, maxDepth: 64 });
  const stack: Array<{ key: string | null; array: boolean; seen: Set<string> }> = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let key: Prefix | undefined;
  let field: Field | undefined;
  let kind: "undecided" | "json" | "text" | "invalid_json" | "limited_json" = declaredJson ? "json" : "undecided";
  let invalidUtf8 = false;
  let duplicateField = false;
  let structuredCandidate = false;
  let firstObjectKey: "start" | "bare_key" | "after_bare_key" | undefined;

  function token(value: Token): void {
    const frame = stack.at(-1);
    switch (value.name) {
      case "startObject":
      case "startArray":
        if (value.name === "startObject" && !declaredJson && !structuredCandidate) firstObjectKey = "start";
        stack.push({ key: null, array: value.name === "startArray", seen: new Set() });
        break;
      case "endObject":
      case "endArray":
        stack.pop();
        break;
      case "startKey":
        key = { text: "", truncated: false };
        break;
      case "endKey":
        if (frame && key) {
          frame.key = key.truncated ? null : key.text;
          const path = JSON.stringify(stack.map(item => item.key));
          if (!stack.some(item => item.array) && selectedPrefixes.has(path)) {
            if (frame.seen.has(path)) duplicateField = true;
            frame.seen.add(path);
          }
        }
        key = undefined;
        break;
      case "startString": {
        if (!stack.length || stack.some(item => item.array || item.key === null)) break;
        const path = JSON.stringify(stack.map(item => item.key));
        if (selected.has(path)) {
          field = path.endsWith('"text"]')
            ? { path, redactor: auditRedactor(limit) }
            : { path, metadata: { text: "", truncated: false } };
        }
        break;
      }
      case "stringChunk":
        if (key) appendAuditText(key, value.value, 64);
        if (field && "redactor" in field) field.redactor.write(value.value);
        if (field && "metadata" in field) appendAuditText(field.metadata, value.value, 64);
        break;
      case "endString":
        if (field && "redactor" in field) text.set(field.path, field.redactor.finish());
        if (field && "metadata" in field) metadata.set(field.path, field.metadata);
        field = undefined;
        break;
    }
  }

  function parse(value: string | typeof none): void {
    if (kind !== "json") return;
    try {
      const tokens = parser(value as string);
      if (tokens !== none) for (const item of tokens.values) token(item);
    } catch (error) {
      // The tokenizer uses RangeError for its depth and packed-value limits.
      kind = error instanceof RangeError ? "limited_json" : "invalid_json";
      if (!structuredCandidate && value === "{" && stack.at(-1)?.array &&
          error instanceof Error && error.message === "Parser cannot parse input: expected ','") {
        firstObjectKey = "start";
      }
    }
  }

  function inspectFirstObjectKey(value: string): void {
    if (firstObjectKey === "start") {
      value = value.trimStart();
      if (!value) return;
      if (/^["}]/u.test(value)) {
        structuredCandidate = true;
        firstObjectKey = undefined;
        return;
      }
      firstObjectKey = /^[\p{ID_Start}$_]/u.test(value) ? "bare_key" : undefined;
    }
    if (firstObjectKey === "bare_key") {
      value = value.replace(/^[\p{ID_Continue}$]+/u, "");
      if (!value) return;
      firstObjectKey = "after_bare_key";
    }
    if (firstObjectKey === "after_bare_key") {
      value = value.trimStart();
      if (!value) return;
      structuredCandidate = value.startsWith(":");
      firstObjectKey = undefined;
    }
  }

  function accept(value: string): void {
    if (!declaredJson && !structuredCandidate) raw.write(value);
    if (kind === "undecided") {
      value = value.trimStart();
      if (!value) return;
      kind = value[0] === "{" || value[0] === "[" ? "json" : "text";
    }
    let offset = 0;
    while (kind === "json" && !declaredJson && !structuredCandidate && firstObjectKey === undefined) {
      // Feed a potential object opener by itself. A syntax error in the same
      // call would otherwise discard the tokens describing its context.
      const opener = value.indexOf("{", offset);
      if (opener === -1) break;
      parse(value.slice(offset, opener));
      parse("{");
      offset = opener + 1;
    }
    value = value.slice(offset);
    // The first member distinguishes an object from a brace note. Its unquoted
    // form also counts, even if the tokenizer already rejected it.
    inspectFirstObjectKey(value);
    parse(value);
  }

  return {
    write(bytes: Buffer) {
      if (invalidUtf8) return;
      // Bound the parser's per-input token list even when the underlying artifact page is large.
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        let text: string;
        try { text = decoder.decode(bytes.subarray(offset, offset + 8192), { stream: true }); }
        catch { invalidUtf8 = true; return; }
        accept(text);
      }
    },
    finish() {
      try { accept(decoder.decode()); }
      catch { invalidUtf8 = true; }
      parse(none);
      if (kind === "json" && stack.length > 0) kind = "invalid_json";
      const getMetadata = (...path: string[]) => metadata.get(JSON.stringify(path));
      const getText = (...path: string[]) => text.get(JSON.stringify(path));
      if (invalidUtf8) return { raw: null, invalidUtf8: true };
      if (duplicateField || kind === "limited_json") return { raw: null };
      if (kind === "json" && getMetadata("version")?.text === marker) {
        return {
          raw: null, http: true,
          request: { state: getMetadata("request", "capture", "state")?.text, text: getText("request", "text") },
          response: { state: getMetadata("response", "capture", "state")?.text, text: getText("response", "text") },
        };
      }
      const state = getMetadata("capture", "state");
      if (kind === "json" && state) return { raw: null, captured: { state: state.text, text: getText("text") } };
      const ordinaryText = !declaredJson && !structuredCandidate && kind !== "json";
      return { raw: ordinaryText ? raw.finish() : null };
    },
  };
}
