import { envConfigs } from '@/config';
import { AIMediaType, AITaskStatus } from '@/extensions/ai';
import { getUuid } from '@/shared/lib/hash';
import { respData, respErr } from '@/shared/lib/resp';
import { createAITask, NewAITask } from '@/shared/models/ai_task';
import { getRemainingCredits } from '@/shared/models/credit';
import { getUserInfo } from '@/shared/models/user';
import { getAIService } from '@/shared/services/ai';
import { getModerationService } from '@/shared/services/moderation';

export async function POST(request: Request) {
  try {
    let { provider, mediaType, model, prompt, options, scene } =
      await request.json();

    if (!provider || !mediaType || !model) {
      throw new Error('invalid params');
    }

    if (!prompt && !options) {
      throw new Error('prompt or options is required');
    }

    const aiService = await getAIService();

    // check generate type
    if (!aiService.getMediaTypes().includes(mediaType)) {
      throw new Error('invalid mediaType');
    }

    // check ai provider
    const aiProvider = aiService.getProvider(provider);
    if (!aiProvider) {
      throw new Error('invalid provider');
    }

    // get current user
    const user = await getUserInfo();
    if (!user) {
      throw new Error('no auth, please sign in');
    }

    // todo: get cost credits from settings
    let costCredits = 2;

    if (mediaType === AIMediaType.IMAGE) {
      // generate image
      if (scene === 'image-to-image') {
        costCredits = 4;
      } else if (scene === 'text-to-image') {
        costCredits = 2;
      } else {
        throw new Error('invalid scene');
      }
    } else if (mediaType === AIMediaType.VIDEO) {
      // generate video
      if (scene === 'text-to-video') {
        costCredits = 6;
      } else if (scene === 'image-to-video') {
        costCredits = 8;
      } else if (scene === 'video-to-video') {
        costCredits = 10;
      } else {
        throw new Error('invalid scene');
      }

      // The flagship dance pipeline (reference video + character photos) is
      // priced per finished video, matching the credit packs on pricing page.
      if (model.includes('kling-video/o3')) {
        costCredits = 100;
      }
    } else if (mediaType === AIMediaType.MUSIC) {
      // generate music
      costCredits = 10;
      scene = 'text-to-music';
    } else {
      throw new Error('invalid mediaType');
    }

    // check credits
    const remainingCredits = await getRemainingCredits(user.id);
    if (remainingCredits < costCredits) {
      throw new Error('insufficient credits');
    }

    // moderate user inputs (prompt text + uploaded images) before generation,
    // blocked requests never reach the provider and are never billed
    const moderationService = await getModerationService();
    if (moderationService) {
      const inputResult = await moderationService.moderateGenerateInputs({
        prompt,
        options,
      });
      if (inputResult.status === 'flagged') {
        return respErr(
          'Your content failed the safety review. Please adjust your prompt or image and try again.'
        );
      }
      if (inputResult.status !== 'passed') {
        // fail-closed: never generate unreviewed content
        return respErr(
          'Safety review is temporarily unavailable, please try again in a moment.'
        );
      }
    }

    const callbackUrl = `${envConfigs.app_url}/api/ai/notify/${provider}`;

    const params: any = {
      mediaType,
      model,
      prompt,
      callbackUrl,
      options,
    };

    // generate content
    const result = await aiProvider.generate({ params });
    if (!result?.taskId) {
      throw new Error(
        `ai generate failed, mediaType: ${mediaType}, provider: ${provider}, model: ${model}`
      );
    }

    // providers that return finished content synchronously (e.g. gemini) skip
    // the query polling, so moderate their outputs before the task is created
    // and billed
    if (
      moderationService &&
      result.taskStatus === AITaskStatus.SUCCESS &&
      result.taskInfo
    ) {
      const outputResult = await moderationService.moderateTaskOutputs(
        result.taskInfo
      );
      if (outputResult.status === 'flagged') {
        return respErr(
          'The generated content failed the safety review. Please adjust and try again.'
        );
      }
      if (outputResult.status !== 'passed') {
        return respErr(
          'Safety review is temporarily unavailable, please try again in a moment.'
        );
      }
      // persist the verdict so query polls skip re-moderation
      result.taskInfo.moderation = { status: 'passed' };
    }

    // create ai task
    const newAITask: NewAITask = {
      id: getUuid(),
      userId: user.id,
      mediaType,
      provider,
      model,
      prompt,
      scene,
      options: options ? JSON.stringify(options) : null,
      status: result.taskStatus,
      costCredits,
      taskId: result.taskId,
      taskInfo: result.taskInfo ? JSON.stringify(result.taskInfo) : null,
      taskResult: result.taskResult ? JSON.stringify(result.taskResult) : null,
    };
    await createAITask(newAITask);

    return respData(newAITask);
  } catch (e: any) {
    console.log('generate failed', e);
    return respErr(e.message);
  }
}
