import { describe, it, expect, vi } from "vitest";
import { authorizeAndPurgeWorkspace, type PermissionStore } from "./permission-check.js";

describe("authorizeAndPurgeWorkspace", () => {
  it("purges the workspace when the user is an admin", async () => {
    const store: PermissionStore = {
      hasWorkspaceAdminRole: vi.fn().mockResolvedValue(true),
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    };
    const purgeFn = vi.fn().mockResolvedValue(undefined);

    const result = await authorizeAndPurgeWorkspace(store, "user-1", "ws-1", purgeFn);
    expect(result).toEqual({ purged: true });
    expect(purgeFn).toHaveBeenCalledWith("ws-1");
  });

  it("records a purge audit event for the workspace", async () => {
    const store: PermissionStore = {
      hasWorkspaceAdminRole: vi.fn().mockResolvedValue(true),
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    };
    const purgeFn = vi.fn().mockResolvedValue(undefined);

    await authorizeAndPurgeWorkspace(store, "user-2", "ws-9", purgeFn);
    expect(store.recordAuditEvent).toHaveBeenCalledWith({
      userId: "user-2",
      workspaceId: "ws-9",
      action: "purge",
    });
  });
});
