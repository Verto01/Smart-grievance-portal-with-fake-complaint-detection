import path from 'node:path';
import type { Types } from 'mongoose';
import {
  Complaint,
  OutboxEvent,
  ReviewTask,
  runAnalysis,
  LocalDiskDriver,
  MockProvider,
  StubEmbedder,
  fallbackVlmResult,
  type OrchestratorConfig,
} from '@nagrik-setu/domain';
import { ComplaintStatus } from '@nagrik-setu/shared';
import type { Config } from '../config';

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
  await ReviewTask.updateOne(
    { complaintId: complaint._id },
    {
      $setOnInsert: {
        complaintId: complaint._id,
        reason: 'Recovered missing manual review task',
        evidence: {
          recovery: true,
          duplicateAnalysis: complaint.analysis?.dup,
          trustAnalysis: complaint.analysis?.trust,
        },
        status: 'pending',
      },
    },
    { upsert: true },
  );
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
export function buildWorkerConfig(
  config: Config,
): OrchestratorConfig {
  if (config.STORAGE_DRIVER !== 'local') {
    throw new Error('Worker currently supports local storage only');
  }

  if (config.AI_PROVIDER !== 'mock') {
    throw new Error('Configured AI provider is not implemented');
  }

  if (config.EMBEDDING_PROVIDER !== 'mock') {
    throw new Error('Configured embedding provider is not implemented');
  }

  const aiProvider = new MockProvider();

  // Never treat mock AI predictions as reliable evidence.
  aiProvider.setResponse(fallbackVlmResult());

  return {
    storage: new LocalDiskDriver(
      path.resolve(config.STORAGE_PATH || './uploads'),
    ),
    aiProvider,
    embedder: new StubEmbedder(),
    dupRadiusM: config.DUP_RADIUS_M,
    dupWindowDays: config.DUP_WINDOW_DAYS,
    dupHigh: config.DUP_HIGH,
    dupGrey: config.DUP_GREY,
  };
}

export async function repairMissingAnalysisEvents(): Promise<number> {
  const missing = await Complaint.aggregate<{
    _id: Types.ObjectId;
    publicId: string;
  }>([
    {
      $match: {
        status: {
          $in: [
            ComplaintStatus.SUBMITTED,
            ComplaintStatus.ANALYZING,
          ],
        },
      },
    },
    {
      $lookup: {
        from: OutboxEvent.collection.name,
        localField: '_id',
        foreignField: 'complaintId',
        pipeline: [
          { $match: { type: 'COMPLAINT_CREATED' } },
        ],
        as: 'analysisEvents',
      },
    },
    {
      $match: {
        'analysisEvents.0': { $exists: false },
      },
    },
    { $limit: 100 },
    { $project: { publicId: 1 } },
  ]);

  if (missing.length === 0) {
    return 0;
  }

  const result = await OutboxEvent.bulkWrite(
    missing.map((complaint) => ({
      updateOne: {
        filter: {
          type: 'COMPLAINT_CREATED',
          complaintId: complaint._id,
        },
        update: {
          $setOnInsert: {
            type: 'COMPLAINT_CREATED',
            complaintId: complaint._id,
            payload: {
              publicId: complaint.publicId,
            },
            status: 'pending',
            attempts: 0,
            createdAt: new Date(),
          },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  return result.upsertedCount;
}

export function startAnalysisWorker(
  config: OrchestratorConfig,
  pollMs = 1000,
) {
  let stopping = false;
  let nextRepairAt = 0;

  const done = (async () => {
    while (!stopping) {
      let processed = false;

      try {
        if (Date.now() >= nextRepairAt) {
          await repairMissingAnalysisEvents();
          nextRepairAt = Date.now() + 30_000;
        }

        if (stopping) {
          break;
        }

        processed = await processNextAnalysis(config);
      } catch (err) {
        console.error('Analysis worker error', err);
      }

      if (!processed && !stopping) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, pollMs);
        });
      }
    }
  })();

  return {
    async stop(): Promise<void> {
      stopping = true;
      await done;
    },
  };
}

/**
 * Operator-only recovery.
 * All analysis worker processes must be stopped first.
 */
export async function recoverAnalysisEvent(
  eventId: string,
): Promise<boolean> {
  if (!/^[a-fA-F0-9]{24}$/.test(eventId)) {
    throw new Error('Invalid analysis event ID');
  }

  const result = await OutboxEvent.updateOne(
    {
      _id: eventId,
      type: 'COMPLAINT_CREATED',
      status: { $in: ['processing', 'failed'] },
    },
    {
      $set: {
        status: 'pending',
        attempts: 0,
      },
      $unset: {
        claimedAt: 1,
        nextAttemptAt: 1,
        lastError: 1,
        dispatchedAt: 1,
      },
    },
  );

  return result.modifiedCount === 1;
}
