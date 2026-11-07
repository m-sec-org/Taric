import type { JsonObject } from "./json.js";

export class DomainError extends Error {
  constructor(readonly code: string, message: string, readonly details: JsonObject = {}) {
    super(message);
    this.name = "DomainError";
  }
}
