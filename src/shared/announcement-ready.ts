import type { PipelineTracer } from '../observability/telemetry.js';
import type { AnnouncementInput, SourceLinkRole, TranslationInput } from './types.js';

export type AnnouncementReadyPayload = Readonly<{
  announcement: AnnouncementInput;
  sources: ReadonlyArray<{ sourceMessageId: string; role: SourceLinkRole }>;
  translations: ReadonlyArray<Pick<
    TranslationInput,
    'id' | 'languageCode' | 'content' | 'validationStatus' | 'validationErrorsJson'
  >>;
  mediaLocalPath?: string | null;
  mediaMimeType?: string | null;
  tracer?: PipelineTracer;
}>;
