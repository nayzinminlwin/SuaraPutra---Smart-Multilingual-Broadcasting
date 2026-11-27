import type { MessageKind, TranslationInput } from '../shared/types.js';

type DeliveryTranslation = Pick<
  TranslationInput,
  'languageCode' | 'content' | 'validationStatus'
>;

export function validateDeliveryTranslations(
  translations: ReadonlyArray<DeliveryTranslation>,
  payloadType: MessageKind
): void {
  if (payloadType === 'IMAGE_ONLY') {
    if (translations.length !== 0) {
      throw new Error('IMAGE_ONLY announcements must not include translations');
    }
    return;
  }

  const expected = new Set(['ms', 'en', 'zh-CN', 'ta']);
  const seen = new Set<string>();
  for (const translation of translations) {
    if (seen.has(translation.languageCode)) {
      throw new Error(`Duplicate translation for ${translation.languageCode}`);
    }
    seen.add(translation.languageCode);
    if (translation.validationStatus !== 'passed') {
      throw new Error(`Translation ${translation.languageCode} did not pass validation`);
    }
    if (typeof translation.content !== 'string' || translation.content.length > 4096) {
      throw new Error(`Translation ${translation.languageCode} has invalid content length`);
    }
    if (translation.content.trim().length === 0) {
      throw new Error(`Translation ${translation.languageCode} has invalid content length`);
    }
  }
  if (seen.size !== expected.size || [...expected].some(language => !seen.has(language))) {
    throw new Error('Exactly one validated translation is required for each destination language');
  }
}
