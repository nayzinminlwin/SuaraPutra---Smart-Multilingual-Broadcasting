import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { TranslationPromptType } from './prompts/translation.prompt.js';
import { TranslationResponseSchema, type TranslationResponse } from './schemas/translation.schema.js';

export const TRANSLATION_RESPONSE_JSON_SCHEMA = zodToJsonSchema(TranslationResponseSchema, {
  target: 'openApi3',
  $refStrategy: 'none'
});

export interface ModelTokenUsage {
  promptTokenCount: number | null;
  candidatesTokenCount: number | null;
  totalTokenCount: number | null;
}

export interface ModelGenerateResult {
  response: TranslationResponse;
  usage: ModelTokenUsage | null;
}

export interface ModelGenerateRequest {
  systemInstruction: string;
  prompt: string;
  id: string;
  type: TranslationPromptType;
  content: string;
  validationFeedback?: readonly string[];
}

export interface IModelProvider {
  generate(request: ModelGenerateRequest): Promise<ModelGenerateResult>;
}

export interface GeminiGenerateContentRequest {
  model: string;
  contents: string;
  config: {
    systemInstruction: string;
    responseMimeType: 'application/json';
    responseJsonSchema: unknown;
    temperature: number;
    thinkingConfig: { thinkingLevel: ThinkingLevel };
  };
}

export interface GeminiGenerateContentResponse {
  text?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export type GeminiGenerateContent = (
  request: GeminiGenerateContentRequest
) => Promise<GeminiGenerateContentResponse>;

export interface GeminiModelProviderOptions {
  apiKey: string;
  model?: string;
  generateContent?: GeminiGenerateContent;
}

export class InvalidModelOutputError extends Error {
  constructor(
    message: string,
    readonly usage: ModelTokenUsage | null,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'InvalidModelOutputError';
  }
}

export class GeminiModelProvider implements IModelProvider {
  private readonly generateContent: GeminiGenerateContent;
  private readonly model: string;

  constructor(options: GeminiModelProviderOptions) {
    this.model = options.model ?? 'gemini-3.8-flash';
    if (options.generateContent) {
      this.generateContent = options.generateContent;
    } else {
      const client = new GoogleGenAI({ apiKey: options.apiKey });
      this.generateContent = request => client.models.generateContent(request);
    }
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    const result = await this.generateContent({
      model: this.model,
      contents: request.prompt,
      config: {
        systemInstruction: request.systemInstruction,
        responseMimeType: 'application/json',
        responseJsonSchema: TRANSLATION_RESPONSE_JSON_SCHEMA,
        temperature: 0.1,
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.LOW
        }
      }
    });
    const usage = normalizeUsage(result.usageMetadata);
    if (!result.text) {
      throw new InvalidModelOutputError('Gemini returned an empty response', usage);
    }

    let response: unknown;
    try {
      response = JSON.parse(result.text) as unknown;
    } catch (error) {
      throw new InvalidModelOutputError('Gemini returned malformed JSON', usage, { cause: error });
    }

    const parsed = TranslationResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new InvalidModelOutputError(
        `Gemini response failed schema validation: ${parsed.error.message}`,
        usage
      );
    }
    return { response: parsed.data, usage };
  }
}

export type MockModelResponse = unknown | ((request: ModelGenerateRequest) => unknown | Promise<unknown>);
export type MockModelFailure = Error & { status?: number; code?: string };

export class MockModelProvider implements IModelProvider {
  readonly requests: ModelGenerateRequest[] = [];
  private responseIndex = 0;

  constructor(
    private readonly responses: readonly MockModelResponse[],
    private readonly failures: readonly MockModelFailure[] = []
  ) {}

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    this.requests.push(request);
    const failure = this.failures[this.requests.length - 1];
    if (failure) throw failure;
    const response = this.responses[Math.min(this.responseIndex++, this.responses.length - 1)];
    if (response === undefined) throw new Error('Mock model has no configured response');
    const value: unknown = typeof response === 'function' ? await response(request) : response;
    const parsed = TranslationResponseSchema.safeParse(value);
    if (!parsed.success) {
      throw new InvalidModelOutputError(`Invalid AI response: ${parsed.error.message}`, null);
    }
    return { response: parsed.data, usage: null };
  }

  static response(value: unknown): MockModelResponse {
    const parsed = TranslationResponseSchema.safeParse(value);
    if (!parsed.success) throw new Error(`Invalid mock response: ${parsed.error.message}`);
    return parsed.data;
  }
}

function normalizeUsage(
  usage: GeminiGenerateContentResponse['usageMetadata']
): ModelTokenUsage {
  return {
    promptTokenCount: normalizeTokenCount(usage?.promptTokenCount),
    candidatesTokenCount: normalizeTokenCount(usage?.candidatesTokenCount),
    totalTokenCount: normalizeTokenCount(usage?.totalTokenCount)
  };
}

function normalizeTokenCount(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function transientStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  if (candidate.code === 'ETIMEDOUT' || candidate.code === 'ECONNRESET') return 408;
  return undefined;
}

export function isTransientModelError(error: unknown): boolean {
  const status = transientStatus(error);
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}
