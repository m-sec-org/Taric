const sensitiveKey = /(?:authorization|password|passwd|secret|token|cookie|credentials?|api[_-]?key|private[_-]?key|connection[_-]?string)$/;
const sensitiveHeader = /^(?:(?:proxy-)?authorization|(?:set-)?cookie|(?:x-)?api-key|x-(?:auth|access)-token|x-client-secret)$/;
const longestKey = "proxy-authorization".length;
const lineStartBoundary = /[\r\n\u2028\u2029]/u;
const replacement = '"[已脱敏]"';

type State = "text" | "key" | "value" | "header" | "bare" | "quoted";
export type RedactedAuditText = { text: string; truncated: boolean; redacted: boolean };

/** Buffer approved text only. A matched sensitive value can span any number of input chunks. */
export function auditRedactor(limit: number, startByte = 0) {
  const output: RedactedAuditText = { text: "", truncated: false, redacted: false };
  let size = 0;
  let state: State = "text";
  let tail = "";
  let lineIndent = true;
  let firstWordBytes = 0;
  let headerKey = false;
  let keyQuote = false;
  let quote = "";
  let escaped = false;

  function emit(point: string): void {
    if (output.truncated) return;
    const bytes = Buffer.byteLength(point, "utf8");
    if (size >= startByte) {
      if (size + bytes - startByte > limit) {
        output.truncated = true;
        return;
      }
      output.text += point;
    }
    size += bytes;
  }

  function mask(): void {
    output.redacted = true;
    for (const point of replacement) emit(point);
  }

  function ordinary(point: string): void {
    const keyCharacter = /^[a-z_-]$/i.test(point);
    if (keyCharacter && (lineIndent || firstWordBytes > 0)) {
      firstWordBytes = Math.min(firstWordBytes + 1, longestKey + 1);
    } else {
      firstWordBytes = 0;
    }
    if (lineStartBoundary.test(point)) lineIndent = true;
    else if (point !== " " && point !== "\t") lineIndent = false;

    emit(point);
    if (!keyCharacter) {
      tail = "";
      return;
    }
    tail = (tail + point.toLowerCase()).slice(-longestKey);
    if (sensitiveKey.test(tail)) {
      // The first word of a line can be a full HTTP header.
      headerKey = firstWordBytes === tail.length && sensitiveHeader.test(tail);
      keyQuote = false;
      state = "key";
    }
  }

  function accept(point: string): void {
    switch (state) {
      case "text":
        ordinary(point);
        return;
      case "key":
        if (point === '"' || point === "'") {
          if (keyQuote) break;
          keyQuote = true;
          headerKey = false;
          firstWordBytes = 0;
          emit(point);
          return;
        }
        if (/\s/u.test(point)) {
          if (point !== " " && point !== "\t") headerKey = false;
          keyQuote = true;
          tail = "";
          firstWordBytes = 0;
          if (lineStartBoundary.test(point)) lineIndent = true;
          emit(point);
          return;
        }
        if (point === ":" || point === "=") {
          emit(point);
          headerKey = headerKey && point === ":";
          lineIndent = false;
          tail = "";
          firstWordBytes = 0;
          state = "value";
          return;
        }
        break;
      case "value":
        if (headerKey) {
          if (point === " " || point === "\t") {
            emit(point);
            return;
          }
          mask();
          if (point === "\r" || point === "\n") break;
          state = "header";
          return;
        }
        if (/\s/u.test(point)) {
          emit(point);
          return;
        }
        if (/[,;&<>]/u.test(point)) break;
        mask();
        if (point === '"' || point === "'") {
          quote = point;
          escaped = false;
          state = "quoted";
        } else {
          state = "bare";
        }
        return;
      case "header":
        if (point !== "\r" && point !== "\n") return;
        break;
      case "bare":
        if (!/[\s,;&<>]/u.test(point)) return;
        break;
      case "quoted":
        if (escaped) escaped = false;
        else if (point === "\\") escaped = true;
        else if (point === quote) state = "text";
        return;
    }
    state = "text";
    ordinary(point);
  }

  return {
    write(text: string): void {
      for (const point of text) accept(point);
    },
    finish(): RedactedAuditText {
      if (state === "value" && headerKey) mask();
      return output;
    },
  };
}
