import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { AiProcessor } from '../../src/ai/ai-processor.js';
import { MockModelProvider } from '../../src/ai/model-provider.js';
import { TranslationValidator } from '../../src/validation/translation-validator.js';
import { normalizeWhatsAppText } from '../../src/ai/whatsapp-format.js';

function response(
  id: string,
  score: number,
  values: { English: string | null; Malay: string | null; Tamil: string | null; Mandarin: string | null }
) {
  return { id, score, ...values };
}

const translated = (id: string, text: string) => response(id, 8, {
  English: text, Malay: text, Tamil: text, Mandarin: text
});

describe('Phase 4 AI processor and validation', () => {
  it('normalizes escaped line breaks and removes an unmatched bold marker', () => {
    expect(normalizeWhatsAppText('Title\\n\\n*Heading*\\nText')).toBe('Title\n\n*Heading*\nText');
    expect(normalizeWhatsAppText('Title\\r\\nText')).toBe('Title\nText');
    expect(normalizeWhatsAppText('*Heading* (first-served*)')).toBe('*Heading* (first-served)');
    expect(normalizeWhatsAppText(
      '*1. Heading One*\\n\\nText (first-served*)\\n\\n*2. Heading Two*'
    )).toBe('*1. Heading One*\n\nText (first-served)\n\n*2. Heading Two*');
  });

  it('does not alter ordinary or incomplete asterisk text', () => {
    expect(normalizeWhatsAppText('5 * 3 = 15')).toBe('5 * 3 = 15');
    expect(normalizeWhatsAppText('Use * as a wildcard')).toBe('Use * as a wildcard');
    expect(normalizeWhatsAppText('*unfinished')).toBe('*unfinished');
    expect(normalizeWhatsAppText('literal \\* marker')).toBe('literal \\* marker');
    expect(normalizeWhatsAppText('*bold* and _italic_ ~strike~')).toBe('*bold* and _italic_ ~strike~');
  });

  it('normalizes WhatsApp formatting in model translations before delivery', async () => {
    const id = 'formatting-output';
    const formatted = 'PROGRAM RULES\\n\\n*1. Distribution of Essential Items*\\n\\nDetails';
    const result = await new AiProcessor({
      provider: new MockModelProvider([translated(id, formatted)]),
      sleep: async () => undefined
    }).process({
      id, type: 'TEXT-MESSAGE', content: 'Program rules'
    });

    expect(result.response.English).toBe('PROGRAM RULES\n\n*1. Distribution of Essential Items*\n\nDetails');
  });

  it('returns low-scoring casual chat as ignored with null translations', async () => {
    const id = 'fixture-08';
    const processor = new AiProcessor({
      provider: new MockModelProvider([response(id, 2.5, {
        English: null, Malay: null, Tamil: null, Mandarin: null
      })]),
      sleep: async () => undefined
    });

    const result = await processor.process({
      id, type: 'TEXT-MESSAGE', content: 'Thanks! Can someone share the slides?'
    });

    expect(result.status).toBe('ignored');
    expect(result.response.English).toBeNull();
  });

  it('translates image captions without worthiness evaluation', async () => {
    const id = 'fixture-04';
    const provider = new MockModelProvider([response(id, 10, {
      English: 'Registration opens 11.3.2026',
      Malay: 'Pendaftaran dibuka 11.3.2026',
      Tamil: 'பதிவு 11.3.2026 அன்று தொடங்கும்',
      Mandarin: '报名于 11.3.2026 开始'
    })]);
    const result = await new AiProcessor({ provider, sleep: async () => undefined }).process({
      id, type: 'TEXT CAPTION FROM IMAGE', content: 'Registration opens 11.3.2026'
    });

    expect(result.status).toBe('translated');
    expect(result.response.score).toBe(10);
    expect(provider.requests[0]?.prompt).toContain('TEXT CAPTION FROM IMAGE');
  });

  it('keeps the protected source URL in every language', async () => {
    const id = 'fixture-02';
    const url = 'https://upm.edu.my/register';
    const result = await new AiProcessor({
      provider: new MockModelProvider([translated(id, `Hari ini we open registration ${url}`)]),
      sleep: async () => undefined
    }).process({
      id, type: 'TEXT-MESSAGE', content: `Hari ini, we will open registration ${url}`
    });

    expect(result.validation?.valid).toBe(true);
    expect(result.response.Malay).toContain(url);
  });

  it('preserves separated language versions supplied by the model', async () => {
    const id = 'fixture-03';
    const english = 'English version: Registration is open now.';
    const malay = 'Versi Melayu: Pendaftaran kini dibuka.';
    const result = await new AiProcessor({
      provider: new MockModelProvider([response(id, 8, {
        English: english, Malay: malay, Tamil: 'பதிவு இப்போது திறக்கப்பட்டுள்ளது.', Mandarin: '报名现已开放。'
      })]),
      sleep: async () => undefined
    }).process({
      id, type: 'TEXT-MESSAGE',
      content: `${english}\n---\n${malay}`
    });

    expect(result.response.English).toBe(english);
    expect(result.response.Malay).toBe(malay);
  });

  it('passes a standalone date and URL through every output', () => {
    const validator = new TranslationValidator();
    const id = 'fixture-09';
    const text = '11.3.2026 - https://upm.edu.my';
    const result = validator.validate(text, response(id, 10, {
      English: text, Malay: text, Tamil: text, Mandarin: text
    }));

    expect(result.valid).toBe(true);
    expect(result.durationUs).toBeGreaterThanOrEqual(0);
  });

  it('retries transient 503 failures twice and recovers', async () => {
    const id = 'retry-success';
    const provider = new MockModelProvider(
      [translated(id, 'Announcement https://upm.edu.my')],
      [Object.assign(new Error('Service Unavailable'), { status: 503 }), Object.assign(new Error('Service Unavailable'), { status: 503 })]
    );
    const logger = pino({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const result = await new AiProcessor({ provider, logger, sleep: async () => undefined }).process({
      id, type: 'TEXT-MESSAGE', content: 'Announcement https://upm.edu.my'
    });

    expect(result.status).toBe('translated');
    expect(result.attempts).toBe(3);
    expect(warn.mock.calls.filter(([, message]) => message === 'AI provider request will retry')).toHaveLength(2);
    warn.mockRestore();
  });

  it('performs the configured validation regenerations and holds repeated invalid output', async () => {
    const id = 'validation-failure';
    const invalid = translated(id, 'Announcement without the source link');
    const provider = new MockModelProvider([invalid, invalid]);
    const logger = pino({ level: 'silent' });
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const result = await new AiProcessor({ provider, logger, sleep: async () => undefined }).process({
      id, type: 'TEXT-MESSAGE', content: 'Announcement https://upm.edu.my'
    });

    expect(result.status).toBe('held_validation_failed');
    expect(result.validationAttempts).toBe(3);
    expect(provider.requests).toHaveLength(3);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCount: expect.any(Number) }),
      'AI translation validation failed'
    );
    error.mockRestore();
  });

  it('holds a regeneration that violates the original score contract', async () => {
    const id = 'validation-contract-failure';
    const provider = new MockModelProvider([
      translated(id, 'Announcement without the source link'),
      response(id, 2, { English: null, Malay: null, Tamil: null, Mandarin: null })
    ]);
    const result = await new AiProcessor({ provider, sleep: async () => undefined }).process({
      id, type: 'TEXT-MESSAGE', content: 'Announcement https://upm.edu.my'
    });

    expect(result.status).toBe('held_validation_failed');
    expect(result.validation?.valid).toBe(false);
  });

  it('holds malformed model output instead of accepting or silently dropping it', async () => {
    const id = 'malformed-response';
    const provider = new MockModelProvider([{ id, score: 8, English: 'only one field' }]);
    const logger = pino({ level: 'silent' });
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(new AiProcessor({ provider, logger, sleep: async () => undefined }).process({
      id, type: 'TEXT-MESSAGE', content: 'Announcement'
    })).rejects.toThrow('Invalid AI response');

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'InvalidModelOutputError' }),
      'AI provider request failed'
    );
    error.mockRestore();
  });
});
