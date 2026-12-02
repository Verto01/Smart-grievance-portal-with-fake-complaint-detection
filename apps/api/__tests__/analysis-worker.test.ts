import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import {
  Complaint,
  OutboxEvent,
  ReviewTask,
  LocalDiskDriver,
  MockProvider,
  StubEmbedder,
} from '@nagrik-setu/domain';
import {
  ComplaintStatus,
  AnalysisStage,
} from '@nagrik-setu/shared';
import {
  processNextAnalysis,
  repairMissingAnalysisEvents,
  recoverAnalysisEvent,
  buildWorkerConfig,
} from '../src/workers/analysis-worker';
import { loadConfig } from '../src/config';

let mongod: MongoMemoryServer;

const config = {
  storage: new LocalDiskDriver('unused-test-storage'),
  aiProvider: new MockProvider(),
  embedder: new StubEmbedder(),
  dupRadiusM: 150,
  dupWindowDays: 30,
  dupHigh: 0.82,
  dupGrey: 0.65,
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();

  await mongoose.connect(mongod.getUri());
  await Complaint.init();
  await OutboxEvent.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Complaint.deleteMany({});
  await OutboxEvent.deleteMany({});
  await ReviewTask.deleteMany({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createJob() {
  const complaint = await Complaint.create({
    publicId: 'NS-WORKER-TEST',
    reporterId: new Types.ObjectId(),
    wardId: new Types.ObjectId(),
    title: 'Broken road complaint',
    location: {
      type: 'Point',
      coordinates: [76.7794, 30.7333],
    },
    status: ComplaintStatus.SUBMITTED,
    idempotencyKey: 'worker-test-key',
    media: [],
  });

  const event = await OutboxEvent.create({
    type: 'COMPLAINT_CREATED',
    complaintId: complaint._id,
    status: 'pending',
  });

  return { complaint, event };
}

describe('Analysis background worker', () => {
  it('returns false when no eligible job exists', async () => {
    expect(
      await processNextAnalysis(config),
    ).toBe(false);
  });

  it('processes a complaint and completes its outbox event', async () => {
    const { complaint, event } = await createJob();

    expect(
      await processNextAnalysis(config),
    ).toBe(true);

    const updatedComplaint = await Complaint.findById(
      complaint._id,
    );

    const updatedEvent = await OutboxEvent.findById(
      event._id,
    );

    expect(updatedComplaint!.analysis?.stage)
      .toBe(AnalysisStage.DONE);

    expect(updatedComplaint!.status)
      .toBe(ComplaintStatus.NEEDS_REVIEW);

    expect(updatedEvent!.status).toBe('dispatched');
    expect(updatedEvent!.attempts).toBe(1);
    expect(updatedEvent!.dispatchedAt).toBeDefined();

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
      }),
    ).toBe(1);
  });

  it('prevents two workers from claiming the same event', async () => {
    const { complaint, event } = await createJob();

    const results = await Promise.all([
      processNextAnalysis(config),
      processNextAnalysis(config),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);

    const updatedEvent = await OutboxEvent.findById(
      event._id,
    );

    expect(updatedEvent!.attempts).toBe(1);
    expect(updatedEvent!.status).toBe('dispatched');

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
      }),
    ).toBe(1);
  });

  it('retries failures with delay and stops after three attempts', async () => {
    const { event } = await createJob();

    const failingAnalysis = vi.fn(async () => {
      throw new Error('Simulated temporary failure');
    });

    await processNextAnalysis(
      config,
      failingAnalysis,
    );

    let updated = await OutboxEvent.findById(
      event._id,
    );

    expect(updated!.status).toBe('pending');
    expect(updated!.attempts).toBe(1);

    expect(
      updated!.nextAttemptAt!.getTime(),
    ).toBeGreaterThan(Date.now());

    // Retry delay has not elapsed.
    expect(
      await processNextAnalysis(
        config,
        failingAnalysis,
      ),
    ).toBe(false);

    for (let i = 0; i < 2; i++) {
      // Simulate the retry delay having elapsed.
      await OutboxEvent.updateOne(
        { _id: event._id },
        {
          $set: {
            nextAttemptAt: new Date(0),
          },
        },
      );

      await processNextAnalysis(
        config,
        failingAnalysis,
      );
    }

    updated = await OutboxEvent.findById(
      event._id,
    );

    expect(updated!.status).toBe('failed');
    expect(updated!.attempts).toBe(3);
    expect(updated!.lastError).toBeDefined();

    expect(failingAnalysis).toHaveBeenCalledTimes(3);

    expect(
      await processNextAnalysis(config),
    ).toBe(false);
  });

  it('completes failed analysis handed safely to manual review', async () => {
    const { complaint, event } = await createJob();

    vi.spyOn(
      Complaint,
      'updateOne',
    ).mockImplementationOnce(() => {
      throw new Error('Simulated analysis failure');
    });

    await processNextAnalysis(config);

    const updatedComplaint = await Complaint.findById(
      complaint._id,
    );

    const updatedEvent = await OutboxEvent.findById(
      event._id,
    );

    expect(updatedComplaint!.analysis?.stage)
      .toBe(AnalysisStage.FAILED);

    expect(updatedComplaint!.status)
      .toBe(ComplaintStatus.NEEDS_REVIEW);

    expect(updatedEvent!.status).toBe('dispatched');

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
        status: 'pending',
      }),
    ).toBe(1);
  });

  it('does not create duplicate analysis events', async () => {
    const { complaint } = await createJob();

    await expect(
      OutboxEvent.create({
        type: 'COMPLAINT_CREATED',
        complaintId: complaint._id,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('does not automatically reclaim a processing event', async () => {
    const { event } = await createJob();

    await OutboxEvent.updateOne(
      { _id: event._id },
      {
        $set: {
          status: 'processing',
          claimedAt: new Date(0),
        },
      },
    );

    expect(
      await processNextAnalysis(config),
    ).toBe(false);
  });
});
describe('Worker integration and recovery', () => {
  it('repairs missing analysis events without creating duplicates', async () => {
    const { complaint, event } = await createJob();

    await OutboxEvent.deleteOne({ _id: event._id });

    expect(await repairMissingAnalysisEvents()).toBe(1);
    expect(await repairMissingAnalysisEvents()).toBe(0);

    expect(
      await OutboxEvent.countDocuments({
        type: 'COMPLAINT_CREATED',
        complaintId: complaint._id,
      }),
    ).toBe(1);

    await processNextAnalysis(config);

    const updated = await Complaint.findById(
      complaint._id,
    );

    expect(updated!.analysis?.stage)
      .toBe(AnalysisStage.DONE);
  });

  it('allows controlled recovery of an abandoned event', async () => {
    const { complaint, event } = await createJob();

    await OutboxEvent.updateOne(
      { _id: event._id },
      {
        $set: {
          status: 'processing',
          attempts: 2,
          claimedAt: new Date(0),
        },
      },
    );

    await Complaint.updateOne(
      { _id: complaint._id },
      {
        $set: {
          status: ComplaintStatus.ANALYZING,
          'analysis.stage': AnalysisStage.FINGERPRINT,
        },
      },
    );

    expect(
      await recoverAnalysisEvent(event._id.toString()),
    ).toBe(true);

    await processNextAnalysis(config);

    const updated = await OutboxEvent.findById(
      event._id,
    );

    const updatedComplaint = await Complaint.findById(
      complaint._id,
    );

    expect(updated!.status).toBe('dispatched');

    expect(updatedComplaint!.analysis?.stage)
      .toBe(AnalysisStage.FAILED);

    expect(updatedComplaint!.status)
      .toBe(ComplaintStatus.NEEDS_REVIEW);

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
        status: 'pending',
      }),
    ).toBe(1);
  });

  it('repairs a missing manual review task', async () => {
    const { complaint, event } = await createJob();

    await Complaint.updateOne(
      { _id: complaint._id },
      {
        $set: {
          status: ComplaintStatus.NEEDS_REVIEW,
          'analysis.stage': AnalysisStage.FAILED,
        },
      },
    );

    await processNextAnalysis(config);

    const updated = await OutboxEvent.findById(
      event._id,
    );

    expect(updated!.status).toBe('dispatched');

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
        status: 'pending',
      }),
    ).toBe(1);
  });

  it('passes validated environment settings to the worker', () => {
    const env = loadConfig({
      MONGO_URI: 'mongodb://localhost:27017/test',
      JWT_ACCESS_SECRET: 'test-access-secret-12345678',
      JWT_REFRESH_SECRET: 'test-refresh-secret-12345678',
      SESSION_VERIFY_SECRET: 'test-session-secret-12345678',
      SSE_TICKET_SECRET: 'test-sse-ticket-secret-12345678',
      DUP_HIGH: '0.90',
      DUP_GREY: '0.70',
      DUP_RADIUS_M: '250',
      DUP_WINDOW_DAYS: '45',
    });

    const workerConfig = buildWorkerConfig(env);

    expect(workerConfig.dupHigh).toBe(0.90);
    expect(workerConfig.dupGrey).toBe(0.70);
    expect(workerConfig.dupRadiusM).toBe(250);
    expect(workerConfig.dupWindowDays).toBe(45);

    expect(() =>
      buildWorkerConfig({
        ...env,
        AI_PROVIDER: 'gemini',
      }),
    ).toThrow('not implemented');
  });
});
