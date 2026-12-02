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