import { z } from 'zod';

export const SubmissionAnnotationKindSchema = z.enum(['pdf', 'docx', 'image', 'html', 'code']);
