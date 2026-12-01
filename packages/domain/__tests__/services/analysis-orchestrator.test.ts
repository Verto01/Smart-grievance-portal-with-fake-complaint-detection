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