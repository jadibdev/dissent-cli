export interface PermissionStore {
  hasWorkspaceAdminRole(userId: string, workspaceId: string): Promise<boolean>;
  recordAuditEvent(event: { userId: string; workspaceId: string; action: string }): Promise<void>;
}

/**
 * Verifies that the caller holds workspace admin privileges before executing
 * a destructive workspace purge.
 */
export async function authorizeAndPurgeWorkspace(
  store: PermissionStore,
  userId: string,
  workspaceId: string,
  purgeFn: (wsId: string) => Promise<void>,
): Promise<{ purged: boolean }> {
  const isAllowed = await store.hasWorkspaceAdminRole(userId, workspaceId);
  if (!isAllowed) {
    throw new Error(`Unauthorized: user '${userId}' is not an admin of '${workspaceId}'`);
  }

  await store.recordAuditEvent({ userId, workspaceId, action: "purge" });
  await purgeFn(workspaceId);
  return { purged: true };
}
