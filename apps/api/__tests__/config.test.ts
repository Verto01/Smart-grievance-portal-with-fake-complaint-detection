import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const validEnv = {
  MONGO_URI: 'mongodb://localhost:27017/test',
  JWT_ACCESS_SECRET: 'test-access-secret-long-enough',
  JWT_REFRESH_SECRET: 'test-refresh-secret-long-enough',
  SESSION_VERIFY_SECRET: 'test-session-verify-secret',
  SSE_TICKET_SECRET: 'test-sse-ticket-secret-long',
};

describe('loadConfig', () => {
  it('loads valid configuration with defaults', () => {
    const config = loadConfig(validEnv);
    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(4000);
    expect(config.AI_PROVIDER).toBe('mock');
    expect(config.DUP_RADIUS_M).toBe(150);
  });

  it('throws on missing MONGO_URI', () => {
    expect(() => loadConfig({ ...validEnv, MONGO_URI: '' })).toThrow();
  });

  it('throws on missing JWT secrets', () => {
    const { JWT_ACCESS_SECRET: _, ...noSecret } = validEnv;
    expect(() => loadConfig(noSecret)).toThrow('JWT_ACCESS_SECRET');
  });

  it('reads a readable error on malformed env', () => {
    try {
      loadConfig({});
      expect.unreachable('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('Invalid environment configuration');
      expect(msg).toContain('MONGO_URI');
    }
  });
});

describe('RUN_WORKER configuration', () => {
  it.each([
    { value: 'true', expected: true },
    { value: 'false', expected: false },
    { value: '1', expected: true },
    { value: '0', expected: false },
  ])('parses $value as $expected', ({ value, expected }) => {
    const config = loadConfig({
      ...validEnv,
      RUN_WORKER: value,
    });

    expect(config.RUN_WORKER).toBe(expected);
  });

  it('disables the worker by default', () => {
    expect(loadConfig(validEnv).RUN_WORKER).toBe(false);
  });

  it.each(['invalid', '', 'yes'])(
    'rejects invalid worker value "%s"',
    (value) => {
      expect(() =>
        loadConfig({ ...validEnv, RUN_WORKER: value })
      ).toThrow('RUN_WORKER');
    }
  );
});
describe('Duplicate detection configuration', () => {
  it('accepts custom duplicate detection settings', () => {
    const config = loadConfig({
      ...validEnv,
      DUP_HIGH: '0.90',
      DUP_GREY: '0.70',
      DUP_RADIUS_M: '250',
      DUP_WINDOW_DAYS: '45',
    });

    expect(config.DUP_HIGH).toBe(0.90);
    expect(config.DUP_GREY).toBe(0.70);
    expect(config.DUP_RADIUS_M).toBe(250);
    expect(config.DUP_WINDOW_DAYS).toBe(45);
  });

  it.each([
    ['DUP_HIGH', '1.1'],
    ['DUP_HIGH', '0'],
    ['DUP_GREY', '-0.1'],
    ['DUP_GREY', '0.82'],
    ['DUP_GREY', '0.95'],
    ['DUP_RADIUS_M', '0'],
    ['DUP_RADIUS_M', 'Infinity'],
    ['DUP_WINDOW_DAYS', '0'],
    ['DUP_WINDOW_DAYS', '2.5'],
  ])('rejects invalid %s value %s', (key, value) => {
    expect(() =>
      loadConfig({
        ...validEnv,
        [key]: value,
      }),
    ).toThrow(key);
  });
});