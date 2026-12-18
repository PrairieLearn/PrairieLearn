import { z } from 'zod';

export const AnnotationIdSchema = z.string().regex(/^[\w-]{1,128}$/);
export const AnnotationColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);
