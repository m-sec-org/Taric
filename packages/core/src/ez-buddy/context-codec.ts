import { ContractValidationError as DomainError } from "../validation.js";

export type ContextRevisionEncoding = "identity" | "gzip";

export interface ContextRevisionStorageRow {
  body?: string | null;
  body_compressed?: Uint8Array | Buffer | ArrayBuffer | null;
  storage_encoding?: string | null;
}

export interface EncodedContextRevisionBody {
  body: string;
  bodyCompressed: Uint8Array;
  storageEncoding: "gzip";
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function ensureBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

async function transformBytes(
  input: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(copy).then(
    () => writer.close(),
    async (error: unknown) => {
      try { await writer.abort(error); } catch {}
      throw error;
    },
  );
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const readPromise = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  })();
  const [readResult, writeResult] = await Promise.allSettled([readPromise, writePromise]);
  if (readResult.status === "rejected") throw readResult.reason;
  if (writeResult.status === "rejected") throw writeResult.reason;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseContextObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError("conflict", `${label} 损坏：JSON 解析失败`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError("conflict", `${label} 损坏：根值必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

/** 使用 Web 标准 CompressionStream("gzip") 无损压缩上下文修订对象，零外部依赖、零网络 I/O。 */
export async function encodeContextRevisionBody(
  payload: Record<string, unknown>,
): Promise<EncodedContextRevisionBody> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DomainError("invalid_input", "上下文修订载荷必须是 JSON 对象");
  }
  let raw: string | undefined;
  try {
    raw = JSON.stringify(payload);
  } catch {
    throw new DomainError("invalid_input", "上下文修订载荷无法序列化为 JSON");
  }
  if (typeof raw !== "string") {
    throw new DomainError("invalid_input", "上下文修订载荷无法序列化为 JSON");
  }
  const bodyCompressed = await transformBytes(textEncoder.encode(raw), new CompressionStream("gzip"));
  return {
    body: "",
    bodyCompressed,
    storageEncoding: "gzip",
  };
}

/** 按 storage_encoding 透明还原上下文修订对象；缺失、损坏或未知编码一律 fail-closed 抛中文 conflict 错误。 */
export async function decodeContextRevisionRow(
  row: ContextRevisionStorageRow,
): Promise<Record<string, unknown>> {
  const encoding = row.storage_encoding === undefined || row.storage_encoding === null ? "identity" : row.storage_encoding;
  if (encoding === "identity") {
    if (typeof row.body !== "string" || !row.body.length) {
      throw new DomainError("conflict", "上下文修订原文缺失或损坏");
    }
    return parseContextObject(row.body, "上下文修订原文");
  }
  if (encoding === "gzip") {
    const compressed = ensureBytes(row.body_compressed);
    if (!compressed || compressed.byteLength === 0) {
      throw new DomainError("conflict", "上下文修订 gzip 压缩载荷缺失或为空");
    }
    let decompressed: Uint8Array;
    try {
      decompressed = await transformBytes(compressed, new DecompressionStream("gzip"));
    } catch {
      throw new DomainError("conflict", "上下文修订 gzip 压缩载荷完整性校验失败：解压失败");
    }
    let text: string;
    try {
      text = textDecoder.decode(decompressed);
    } catch {
      throw new DomainError("conflict", "上下文修订 gzip 压缩载荷完整性校验失败：UTF-8 解码失败");
    }
    return parseContextObject(text, "上下文修订 gzip 压缩载荷");
  }
  throw new DomainError("conflict", `上下文修订存储编码不受支持：${String(encoding)}`);
}
