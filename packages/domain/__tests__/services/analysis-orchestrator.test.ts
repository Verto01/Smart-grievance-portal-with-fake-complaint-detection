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
import { ComplaintStatus, AnalysisStage } from '@nagrik-setu/shared';
import {
  Complaint,
  ReviewTask,
  runAnalysis,
  LocalDiskDriver,
  MockProvider,
  StubEmbedder,
} from '../../src/index.js';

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
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Complaint.deleteMany({});
  await ReviewTask.deleteMany({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createTestComplaint() {
  return Complaint.create({
    publicId: 'NS-REVIEW-TEST',
    reporterId: new Types.ObjectId(),
    wardId: new Types.ObjectId(),
    title: 'Test road complaint',
    location: {
      type: 'Point',
      coordinates: [76.7794, 30.7333],
    },
    status: ComplaintStatus.ANALYZING,
    idempotencyKey: 'review-test-key',
    media: [],
  });
}

describe('Analysis review task creation', () => {
  it('creates a pending task when manual review is required', async () => {
    const complaint = await createTestComplaint();

    await runAnalysis(complaint._id.toString(), config);

    const task = await ReviewTask.findOne({
      complaintId: complaint._id,
    });

    expect(task).not.toBeNull();
    expect(task!.status).toBe('pending');

    const updated = await Complaint.findById(complaint._id);

    expect(updated!.status).toBe(ComplaintStatus.NEEDS_REVIEW);
  });

  it('creates a pending task when analysis fails', async () => {
    const complaint = await createTestComplaint();

    vi.spyOn(Complaint, 'updateOne').mockImplementationOnce(() => {
      throw new Error('Simulated analysis failure');
    });

    await expect(
      runAnalysis(complaint._id.toString(), config),
    ).rejects.toThrow('Simulated analysis failure');

    const task = await ReviewTask.findOne({
      complaintId: complaint._id,
    });

    expect(task).not.toBeNull();
    expect(task!.status).toBe('pending');

    const updated = await Complaint.findById(complaint._id);

    expect(updated!.analysis?.stage).toBe(AnalysisStage.FAILED);
    expect(updated!.status).toBe(ComplaintStatus.NEEDS_REVIEW);
  });
});
describe('Analysis recovery protection', () => {
  it('does not mark failed analysis as DONE on retry', async () => {
    const complaint = await createTestComplaint();
    const id = complaint._id.toString();

    vi.spyOn(Complaint, 'updateOne').mockImplementationOnce(() => {
      throw new Error('Simulated analysis failure');
    });

    await expect(
      runAnalysis(id, config),
    ).rejects.toThrow('Simulated analysis failure');

    await runAnalysis(id, config);

    const updated = await Complaint.findById(id);

    expect(updated!.analysis?.stage).toBe(AnalysisStage.FAILED);
    expect(updated!.status).toBe(ComplaintStatus.NEEDS_REVIEW);

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
        status: 'pending',
      }),
    ).toBe(1);
  });

  it('does not reprocess a completed analysis', async () => {
    const complaint = await createTestComplaint();
    const id = complaint._id.toString();

    await runAnalysis(id, config);

    const original = await Complaint.findById(id);

    expect(original!.analysis?.stage).toBe(AnalysisStage.DONE);

    const updateSpy = vi.spyOn(Complaint, 'updateOne');

    await runAnalysis(id, config);

    expect(updateSpy).not.toHaveBeenCalled();

    const updated = await Complaint.findById(id);

    expect(updated!.analysis?.stage).toBe(AnalysisStage.DONE);

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
      }),
    ).toBe(1);
  });

  it('sends interrupted analysis to manual review without duplicating tasks', async () => {
    const complaint = await createTestComplaint();
    const id = complaint._id.toString();

    await Complaint.updateOne(
      { _id: id },
      {
        $set: {
          'analysis.stage': AnalysisStage.FINGERPRINT,
        },
      },
    );

    const existingTask = await ReviewTask.create({
      complaintId: complaint._id,
      reason: 'Existing review task',
      status: 'pending',
    });

    await expect(
      runAnalysis(id, config),
    ).rejects.toThrow('Interrupted analysis');

    const updated = await Complaint.findById(id);

    expect(updated!.status).toBe(ComplaintStatus.NEEDS_REVIEW);
    expect(updated!.analysis?.stage).toBe(AnalysisStage.FAILED);

    const tasks = await ReviewTask.find({
      complaintId: complaint._id,
    });

    expect(tasks).toHaveLength(1);
    expect(tasks[0]!._id.toString()).toBe(
      existingTask._id.toString(),
    );
    expect(tasks[0]!.reason).toBe('Existing review task');
  });

  it('recovers a failed complaint still stuck in ANALYZING', async () => {
    const complaint = await createTestComplaint();
    const id = complaint._id.toString();

    await Complaint.updateOne(
      { _id: id },
      {
        $set: {
          'analysis.stage': AnalysisStage.FAILED,
        },
      },
    );

    await expect(
      runAnalysis(id, config),
    ).rejects.toThrow('Previous analysis failed');

    const updated = await Complaint.findById(id);

    expect(updated!.status).toBe(ComplaintStatus.NEEDS_REVIEW);
    expect(updated!.analysis?.stage).toBe(AnalysisStage.FAILED);

    expect(
      await ReviewTask.countDocuments({
        complaintId: complaint._id,
        status: 'pending',
      }),
    ).toBe(1);
  });
});

describe('Configurable duplicate thresholds', () => {
  it.each([
    {
      dupHigh: 0.90,
      dupGrey: 0.10,
      expected: 'GREY',
    },
    {
      dupHigh: 0.10,
      dupGrey: 0.05,
      expected: 'HIGH',
    },
  ])(
    'uses configured thresholds to produce $expected',
    async ({ dupHigh, dupGrey, expected }) => {
      const complaint = await createTestComplaint();

      const candidate = await Complaint.create({
        publicId: 'NS-DUP-CANDIDATE',
        reporterId: new Types.ObjectId(),
        title: 'Existing road complaint',
        location: {
          type: 'Point',
          coordinates: [76.7794, 30.7333],
        },
        status: ComplaintStatus.ROUTED,
        idempotencyKey: 'duplicate-candidate-key',
        media: [],
      });

      await runAnalysis(complaint._id.toString(), {
        ...config,
        dupHigh,
        dupGrey,
      });

      const updated = await Complaint.findById(
        complaint._id,
      );

      expect(updated!.analysis?.dup?.verdict).toBe(
        expected,
      );

      const updatedCandidate = await Complaint.findById(
        candidate._id,
      );

     expect(updated!.status).toBe(
  ComplaintStatus.NEEDS_REVIEW,
);

expect(updatedCandidate!.clusterSize).toBe(0);

const task = await ReviewTask.findOne({
  complaintId: complaint._id,
  status: 'pending',
});

expect(task).not.toBeNull();

expect(task!.reason).toContain(
  'Possible duplicate complaint',
);

expect(task!.evidence.duplicateAnalysis)
  .toBeDefined();
    },
  );
});
