import type { Principal, PrincipalRole } from "../../src/types/identity.js";

export function principal(role: PrincipalRole, id: string, engagementId: string): Principal {
  return { role, id, engagementId };
}
