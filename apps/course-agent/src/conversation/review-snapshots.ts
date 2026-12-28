/** Where the contents of a review of file changes are stored in R2. */
export const reviewSnapshotKey = (conversationId: string, reviewId: string) =>
  `reviews/${conversationId}/${reviewId}.json`;
