import { AITaskInfo } from '@/extensions/ai/types';
import {
  ModerationResult,
  SeeapiClient,
} from '@/extensions/moderation/seeapi';
import { getUuid } from '@/shared/lib/hash';
import { Configs, getAllConfigs } from '@/shared/models/config';

/**
 * SeeAPI moderation service, guards the generate flow:
 * - inputs: prompt text + uploaded images, before the provider is called
 * - outputs: generated images/videos, before they are delivered to the user
 *
 * Not configured (no seeapi_api_key) means moderation is disabled.
 */
export class SeeapiModerationService {
  private client: SeeapiClient;

  constructor(client: SeeapiClient) {
    this.client = client;
  }

  // moderate user inputs (prompt text + uploaded images) before generation
  async moderateGenerateInputs({
    prompt,
    options,
  }: {
    prompt?: string;
    options?: any;
  }): Promise<ModerationResult> {
    const results: ModerationResult[] = [];

    // all text fields (prompt, music title/style/lyrics) in one moderation call
    const texts = [prompt, options?.title, options?.style, options?.lyrics]
      .map((text) => (typeof text === 'string' ? text.trim() : ''))
      .filter(Boolean);
    if (texts.length > 0) {
      results.push(await this.client.moderateText(texts.join('\n')));
    }

    // uploaded reference images
    const imageUrls: string[] = Array.isArray(options?.image_input)
      ? options.image_input.filter(
          (url: any): url is string => typeof url === 'string' && url !== ''
        )
      : [];
    if (imageUrls.length > 0) {
      const imageResults = await Promise.all(
        imageUrls.map((url) => this.client.moderateImage(url))
      );
      results.push(...imageResults);
    }

    return combineModerationResults(results);
  }

  // moderate generated outputs before they are delivered to the user.
  // idempotencyPrefix keeps the SeeAPI task stable across query polls so a
  // re-poll resumes the same moderation task instead of paying twice
  async moderateTaskOutputs(
    taskInfo: AITaskInfo,
    idempotencyPrefix?: string
  ): Promise<ModerationResult> {
    const results: ModerationResult[] = [];

    const imageUrls = (taskInfo.images || [])
      .map((image) => image?.imageUrl)
      .filter((url): url is string => !!url);
    const videoUrls = (taskInfo.videos || [])
      .map((video) => video?.videoUrl)
      .filter((url): url is string => !!url);

    if (imageUrls.length > 0) {
      const imageResults = await Promise.all(
        imageUrls.map((url, idx) =>
          this.client.moderateImage(
            url,
            idempotencyPrefix ? `${idempotencyPrefix}-img${idx}` : getUuid()
          )
        )
      );
      results.push(...imageResults);
    }

    if (videoUrls.length > 0) {
      const videoResults = await Promise.all(
        videoUrls.map((url, idx) =>
          this.client.moderateVideo(
            url,
            idempotencyPrefix ? `${idempotencyPrefix}-vid${idx}` : getUuid()
          )
        )
      );
      results.push(...videoResults);
    }

    return combineModerationResults(results);
  }
}

// any flagged content blocks the request; a moderation service error wins
// over pending (fail-closed: never deliver unreviewed content)
function combineModerationResults(results: ModerationResult[]): ModerationResult {
  const categories = results
    .filter((result) => result.status === 'flagged')
    .flatMap((result) => result.categories || []);
  if (categories.length > 0 || results.some((r) => r.status === 'flagged')) {
    return { status: 'flagged', categories };
  }
  if (results.some((result) => result.status === 'error')) {
    const failed = results.find((result) => result.status === 'error');
    return { status: 'error', message: failed?.message };
  }
  if (results.some((result) => result.status === 'pending')) {
    return { status: 'pending' };
  }
  return { status: 'passed' };
}

/**
 * get moderation service, returns null when seeapi_api_key is not configured
 */
export async function getModerationService(
  configs?: Configs
): Promise<SeeapiModerationService | null> {
  if (!configs) {
    configs = await getAllConfigs();
  }

  if (!configs.seeapi_api_key) {
    return null;
  }

  return new SeeapiModerationService(
    new SeeapiClient({ apiKey: configs.seeapi_api_key })
  );
}
