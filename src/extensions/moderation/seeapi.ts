import { getUuid } from '@/shared/lib/hash';

/**
 * SeeAPI NSFW moderation client
 * @docs https://www.seeapi.com/docs/text-nsfw-filter/text-moderation
 * @docs https://www.seeapi.com/docs/nsfw-filter-2/image-moderation
 * @docs https://www.seeapi.com/docs/video-nsfw-filter/video-moderation
 */

export type ModerationStatus = 'passed' | 'flagged' | 'error' | 'pending';

export interface ModerationResult {
  status: ModerationStatus;
  // labels reported by the moderation model when flagged
  categories?: string[];
  // raw error detail for server logs, never shown to users
  message?: string;
}

export interface SeeapiConfigs {
  apiKey: string;
}

// POST /v1/inferences request body, model/endpoint/provider are fixed values
interface SeeapiInferenceRequest {
  model: string;
  endpoint: string;
  provider: string;
  input: Record<string, unknown>;
}

// polling budget inside one request; text/image tasks usually finish in
// seconds, video download + sampling can take longer and the caller keeps
// polling across requests via a stable Idempotency-Key
const REQUEST_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 2000;
const DEFAULT_POLL_BUDGET_MS = 30000;
const VIDEO_POLL_BUDGET_MS = 60000;
// SeeAPI task statuses that still need polling (docs: queued/processing)
const PENDING_STATUSES = ['queued', 'processing'];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SeeapiClient {
  private apiKey: string;

  private baseUrl = 'https://api.seeapi.com';

  constructor(configs: SeeapiConfigs) {
    this.apiKey = configs.apiKey;
  }

  // text moderation, checks all categories with the default threshold
  async moderateText(
    text: string,
    idempotencyKey?: string
  ): Promise<ModerationResult> {
    const trimmed = (text || '').trim().slice(0, 20000);
    if (!trimmed) {
      return { status: 'passed' };
    }

    return this.runInference(
      {
        model: 'text-nsfw-filter',
        endpoint: 'text-moderation',
        provider: 'seeapi',
        input: { text: trimmed },
      },
      idempotencyKey
    );
  }

  // image moderation V2 (nsfw-filter-2), supports public urls and data urls
  async moderateImage(
    imageUrl: string,
    idempotencyKey?: string
  ): Promise<ModerationResult> {
    if (!imageUrl) {
      return { status: 'passed' };
    }

    return this.runInference(
      {
        model: 'nsfw-filter-2',
        endpoint: 'image-moderation',
        provider: 'seeapi',
        input: { image_url: imageUrl },
      },
      idempotencyKey
    );
  }

  // video moderation, samples 8 frames by default
  async moderateVideo(
    videoUrl: string,
    idempotencyKey?: string
  ): Promise<ModerationResult> {
    if (!videoUrl) {
      return { status: 'passed' };
    }

    return this.runInference(
      {
        model: 'video-nsfw-filter',
        endpoint: 'video-moderation',
        provider: 'seeapi',
        input: {
          video_url: videoUrl,
          num_frames: 8,
          return_frames: 'none',
        },
      },
      idempotencyKey,
      VIDEO_POLL_BUDGET_MS
    );
  }

  // create an inference task and wait for the verdict within the poll budget
  private async runInference(
    body: SeeapiInferenceRequest,
    idempotencyKey?: string,
    pollBudgetMs = DEFAULT_POLL_BUDGET_MS
  ): Promise<ModerationResult> {
    try {
      const resp = await fetch(`${this.baseUrl}/v1/inferences`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'Idempotency-Key': idempotencyKey || getUuid(),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      console.log('seeapi moderation', body.model, resp.status);

      if (!resp.ok) {
        return {
          status: 'error',
          message: `request failed with status: ${resp.status}`,
        };
      }

      let task: any = await resp.json();

      const deadline = Date.now() + pollBudgetMs;
      while (PENDING_STATUSES.includes(task?.status)) {
        if (Date.now() >= deadline) {
          return { status: 'pending' };
        }
        await sleep(POLL_INTERVAL_MS);

        const queryResp = await fetch(
          `${this.baseUrl}/v1/inferences/${task.id}`,
          {
            headers: { Authorization: `Bearer ${this.apiKey}` },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          }
        );
        if (!queryResp.ok) {
          return {
            status: 'error',
            message: `query failed with status: ${queryResp.status}`,
          };
        }
        task = await queryResp.json();
      }

      if (task?.error) {
        return {
          status: 'error',
          message: `${task.error.code}: ${task.error.message}`,
        };
      }

      if (task?.status !== 'succeeded') {
        // terminal but not succeeded (canceled/expired/refunded)
        return {
          status: 'error',
          message: `moderation task ended with status: ${task?.status}`,
        };
      }

      const data = task?.result?.data;
      if (!data || typeof data.flagged !== 'boolean') {
        // succeeded without a verdict — never treat as passed
        return { status: 'error', message: 'moderation returned no verdict' };
      }

      if (!data.flagged) {
        return { status: 'passed' };
      }

      return { status: 'flagged', categories: extractFlaggedCategories(data) };
    } catch (e: any) {
      console.log('seeapi moderation failed:', e?.message || e);
      return { status: 'error', message: e?.message };
    }
  }
}

// image/video results carry label arrays ({nsfw: [...], special_care: [...]}),
// text results carry per-category objects ({hate: {score, flagged}, ...})
function extractFlaggedCategories(data: any): string[] {
  const categories: string[] = [];
  const cats = data?.categories;
  if (Array.isArray(cats)) {
    for (const group of cats) {
      if (Array.isArray(group)) {
        categories.push(...group.filter((label: any) => typeof label === 'string'));
      }
    }
  } else if (cats && typeof cats === 'object') {
    for (const [name, detail] of Object.entries(cats)) {
      if ((detail as any)?.flagged) {
        categories.push(name);
      }
    }
  }
  return categories;
}
