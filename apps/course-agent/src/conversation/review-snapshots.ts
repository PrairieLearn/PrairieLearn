/** Where the snapshot of a review of file changes is stored in R2. */
export const reviewSnapshotKey = (conversationId: string, reviewId: string) =>
  `reviews/${conversationId}/${reviewId}`;
