import { createTestApp } from './create-test-app';

describe('Application configuration (e2e)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('refuses to start without a JWT signing key', async () => {
    delete process.env.JWT_KEY;

    await expect(createTestApp()).rejects.toThrow('JWT_KEY must be set');
  });
});
