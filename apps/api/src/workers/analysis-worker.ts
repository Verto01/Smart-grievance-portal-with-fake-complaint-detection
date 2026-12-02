import {
  Complaint,
  OutboxEvent,
  ReviewTask,
  runAnalysis,
  type OrchestratorConfig,
} from '@nagrik-setu/domain';
import { ComplaintStatus } from '@nagrik-setu/shared';

const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 5000;

export async function processNextAnalysis(
  config: OrchestratorConfig,
  analyze: typeof runAnalysis = runAnalysis,
): Promise<boolean> {
  const now = new Date();

  // Atomically claim one eligible event.
  const job = await OutboxEvent.findOneAndUpdate(
    {
      type: 'COMPLAINT_CREATED',
      status: 'pending',
      attempts: { $lt: MAX_ATTEMPTS },
      $or: [
        { nextAttemptAt: { $exists: false } },
        { nextAttemptAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        claimedAt: now,
      },
      $inc: { attempts: 1 },
    },
    {
      new: true,
      sort: { createdAt: 1 },
    },
  );

  if (!job) {
    return false;
  }

  let analysisError: unknown;

  try {
    await analyze(job.complaintId.toString(), config);
  } catch (err) {
    analysisError = err;
  }

  try {
    // Confirm a durable outcome before completing the event.
    const complaint = await Complaint.findById(
      job.complaintId,
    );

    if (!complaint) {
      throw new Error('Complaint not found');
    }

    if (
      complaint.status === ComplaintStatus.SUBMITTED ||
      complaint.status === ComplaintStatus.ANALYZING
    ) {
      throw new Error(
        'Analysis did not reach a completed outcome',
      );
    }

    // Manual review must have an associated review task.
    if (
      complaint.status === ComplaintStatus.NEEDS_REVIEW
    ) {
      const reviewTask = await ReviewTask.exists({
        complaintId: complaint._id,
      });

      if (!reviewTask) {
        throw new Error('Manual review task is missing');
      }
    }

    await OutboxEvent.updateOne(
      {
        _id: job._id,
        status: 'processing',
      },
      {
        $set: {
          status: 'dispatched',
          dispatchedAt: new Date(),
        },
        $unset: {
          claimedAt: 1,
          nextAttemptAt: 1,
          lastError: 1,
        },
      },
    );
  } catch (err) {
    const exhausted = job.attempts >= MAX_ATTEMPTS;

    const retryDelay =
      BASE_RETRY_DELAY_MS *
      Math.pow(2, job.attempts - 1);

    const lastError =
      err instanceof Error
        ? err.message.slice(0, 500)
        : 'Analysis processing failed';

    await OutboxEvent.updateOne(
      {
        _id: job._id,
        status: 'processing',
      },
      {
        $set: {
          status: exhausted ? 'failed' : 'pending',
          lastError,
          nextAttemptAt: new Date(
            Date.now() + retryDelay,
          ),
        },
        $unset: {
          claimedAt: 1,
        },
      },
    );

    console.error(
      'Analysis event processing failed',
      {
        eventId: job._id.toString(),
        attempts: job.attempts,
        exhausted,
        analysisFailed: analysisError !== undefined,
      },
    );
  }

  return true;
}