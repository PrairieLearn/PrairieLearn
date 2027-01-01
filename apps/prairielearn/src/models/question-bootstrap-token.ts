import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

import { type QuestionBootstrapToken, QuestionBootstrapTokenSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function insertQuestionBootstrapToken(
  token: Omit<QuestionBootstrapToken, 'id' | 'expires_at'>,
) {
  await execute(sql.insert_question_bootstrap_token, token);
}

export async function consumeQuestionBootstrapToken({
  token_hash,
  variant_id,
}: Pick<QuestionBootstrapToken, 'token_hash' | 'variant_id'>) {
  // DELETE ... RETURNING makes redemption single-use even across concurrent server requests.
  return await queryOptionalRow(
    sql.consume_question_bootstrap_token,
    { token_hash, variant_id },
    QuestionBootstrapTokenSchema,
  );
}

export async function deleteExpiredQuestionBootstrapTokens() {
  await execute(sql.delete_expired_question_bootstrap_tokens);
}
