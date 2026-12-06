import { AITaskStatus } from '@/extensions/ai';
import { respData, respErr } from '@/shared/lib/resp';
import {
  findAITaskById,
  UpdateAITask,
  updateAITaskById,
} from '@/shared/models/ai_task';
import { getUserInfo } from '@/shared/models/user';
import { getAIService } from '@/shared/services/ai';
import { getModerationService } from '@/shared/services/moderation';

function parseJson(value: string | null | undefined): any {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  try {
    const { taskId } = await req.json();
    if (!taskId) {
      return respErr('invalid params');
    }

    const user = await getUserInfo();
    if (!user) {
      return respErr('no auth, please sign in');
    }

    const task = await findAITaskById(taskId);
    if (!task || !task.taskId) {
      return respErr('task not found');
    }

    if (task.userId !== user.id) {
      return respErr('no permission');
    }

    const aiService = await getAIService();
    const aiProvider = aiService.getProvider(task.provider);
    if (!aiProvider) {
      return respErr('invalid ai provider');
    }

    const result = await aiProvider?.query?.({
      taskId: task.taskId,
      mediaType: task.mediaType,
      model: task.model,
    });

    if (!result?.taskStatus) {
      return respErr('query ai task failed');
    }

    // output moderation: the delivery gate — generated content is checked
    // here before it is ever returned to the user
    const moderationService = await getModerationService();
    if (
      moderationService &&
      result.taskStatus === AITaskStatus.SUCCESS &&
      task.status !== AITaskStatus.SUCCESS // already delivered
    ) {
      // verdict previously persisted in task info (flagged/error): already
      // adjudicated, no re-moderation and no double refund
      const dbInfo = parseJson(task.taskInfo);
      if (
        dbInfo?.moderation?.status === 'flagged' ||
        dbInfo?.moderation?.status === 'error'
      ) {
        return respData(task);
      }

      // stable idempotency prefix so re-polls resume the same SeeAPI task
      const outputResult = await moderationService.moderateTaskOutputs(
        result.taskInfo || {},
        task.id
      );

      if (
        outputResult.status === 'flagged' ||
        outputResult.status === 'error'
      ) {
        // strip generated files from the user-facing task info, keep the raw
        // provider result for admin audit
        const moderationBlocked = outputResult.status === 'flagged';
        const moderatedInfo = {
          status: result.taskInfo?.status,
          errorCode: moderationBlocked
            ? 'moderation_blocked'
            : 'moderation_unavailable',
          errorMessage: moderationBlocked
            ? 'The generated content failed the safety review. Your credits have been refunded.'
            : 'Safety review is temporarily unavailable. Your credits have been refunded, please try again later.',
          moderation: {
            status: outputResult.status,
            categories: outputResult.categories,
          },
        };
        const updateAITask: UpdateAITask = {
          status: AITaskStatus.FAILED,
          taskInfo: JSON.stringify(moderatedInfo),
          taskResult: result.taskResult
            ? JSON.stringify(result.taskResult)
            : null,
          creditId: task.creditId, // marks the consumption record for refund
        };
        await updateAITaskById(task.id, updateAITask);

        task.status = updateAITask.status || '';
        task.taskInfo = updateAITask.taskInfo || null;
        task.taskResult = updateAITask.taskResult || null;
        return respData(task);
      }

      if (outputResult.status === 'pending') {
        // moderation still running: return the untouched task (still
        // processing, no result urls) so the client keeps polling, the
        // verdict resumes on the next poll via the same idempotency key
        return respData(task);
      }

      // passed: annotate the verdict so later polls skip re-moderation
      result.taskInfo = {
        ...(result.taskInfo || {}),
        moderation: { status: 'passed' },
      };
    }

    // update ai task
    const updateAITask: UpdateAITask = {
      status: result.taskStatus,
      taskInfo: result.taskInfo ? JSON.stringify(result.taskInfo) : null,
      taskResult: result.taskResult ? JSON.stringify(result.taskResult) : null,
      creditId: task.creditId, // credit consumption record id
    };
    if (updateAITask.taskInfo !== task.taskInfo) {
      await updateAITaskById(task.id, updateAITask);
    }

    task.status = updateAITask.status || '';
    task.taskInfo = updateAITask.taskInfo || null;
    task.taskResult = updateAITask.taskResult || null;

    return respData(task);
  } catch (e: any) {
    console.log('ai query failed', e);
    return respErr(e.message);
  }
}
