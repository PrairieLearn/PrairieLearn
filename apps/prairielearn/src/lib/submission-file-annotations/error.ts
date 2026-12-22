export class SubmissionFileAnnotationError extends Error {
  constructor(
    public code:
      | 'NOT_FOUND'
      | 'BAD_REQUEST'
      | 'CONFLICT'
      | 'SERVICE_UNAVAILABLE'
      | 'PAYLOAD_TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'SubmissionFileAnnotationError';
  }
}
