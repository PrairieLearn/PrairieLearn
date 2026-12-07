import { execute, loadSqlEquiv, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

const sql = loadSqlEquiv(import.meta.url);

export function selectVariantIdForWorkspace(workspace_id: string): Promise<string> {
  return queryScalar(sql.select_variant_id_for_workspace, { workspace_id }, IdSchema);
}

export async function incrementWorkspaceVersion(workspace_id: string): Promise<void> {
  await execute(sql.increment_workspace_version, { workspace_id });
}
