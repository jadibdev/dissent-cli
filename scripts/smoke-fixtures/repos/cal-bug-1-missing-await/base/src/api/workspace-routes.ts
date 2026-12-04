import { authorizeAndPurgeWorkspace, type PermissionStore } from "../auth/permission-check.js";

export interface PurgeRequest {
  userId: string;
  workspaceId: string;
}

export async function handlePurgeWorkspaceRoute(
  store: PermissionStore,
  req: PurgeRequest,
  purgeFn: (wsId: string) => Promise<void>,
): Promise<{ status: number; body: { purged: boolean } }> {
  const result = await authorizeAndPurgeWorkspace(store, req.userId, req.workspaceId, purgeFn);
  return { status: 200, body: result };
}
