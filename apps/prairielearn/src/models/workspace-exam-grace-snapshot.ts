import { z } from 'zod';

import { execute, loadSqlEquiv, queryOptionalRow, queryScalar } from '@prairielearn/postgres';

import { WorkspaceExamGraceSnapshotSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function insertWorkspaceExamGraceSnapshots({
  assessment_instance_id,
  user_id,
  reservation_id = null,
  deadline,
}: {
  assessment_instance_id: string;
  user_id: string;
  reservation_id?: string | null;
  deadline: Date;
}) {
  await execute(sql.insert_snapshots, {
    assessment_instance_id,
    user_id,
    reservation_id,
    deadline,
  });
}

export async function reconcileWorkspaceExamGraceSnapshots() {
  await execute(sql.reconcile_snapshots);
}

export async function hasWorkspaceExamGraceSource(workspace_id: string): Promise<boolean> {
  return await queryScalar(sql.has_source, { workspace_id }, z.boolean());
}

export async function selectOptionalWorkspaceExamGraceSnapshot({
  workspace_id,
  workspace_version,
  deadline,
}: {
  workspace_id: string;
  workspace_version: number;
  deadline: Date;
}) {
  return await queryOptionalRow(
    sql.select_snapshot,
    { workspace_id, workspace_version, deadline },
    WorkspaceExamGraceSnapshotSchema,
  );
}
