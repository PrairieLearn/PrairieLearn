import { deleteExpiredQuestionBootstrapTokens } from '../models/question-bootstrap-token.js';

export async function run() {
  await deleteExpiredQuestionBootstrapTokens();
}
