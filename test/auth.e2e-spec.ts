import { HttpStatus, INestApplication } from '@nestjs/common';
import { decode, sign } from 'jsonwebtoken';
import request from 'supertest';
import { ConfigurationService } from '../src/shared/configuration/configuration.service';
import { createTestApp } from './create-test-app';

// The app runs in this process: only Date moves, so database and HTTP timers keep working.
const moveClockForwardByDays = (days: number) =>
  jest
    .useFakeTimers({
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    })
    .setSystemTime(Date.now() + days * 24 * 60 * 60 * 1000);

describe('AuthController (e2e)', () => {
  let app: INestApplication;

  const credentials = {
    email: 'auth-user@example.com',
    password: 'Secret123!',
  };

  const otherUser = {
    email: 'other-auth-user@example.com',
    password: 'Secret123!',
  };

  const login = (body: { email: string; password: string } = credentials) =>
    request(app.getHttpServer()).post('/api/auth/login').send(body);

  const timed = async <T>(action: () => PromiseLike<T>) => {
    const start = performance.now();
    const result = await action();
    return { result, durationMs: performance.now() - start };
  };

  const requestRefresh = () =>
    request(app.getHttpServer()).get('/api/auth/access_token');

  const refresh = (refreshToken: string, accessToken: string) =>
    requestRefresh()
      .auth(accessToken, { type: 'bearer' })
      .query({ grant_type: 'refresh_token', refresh_token: refreshToken });

  const getProtectedRoot = (accessToken: string) =>
    request(app.getHttpServer())
      .get('/api')
      .auth(accessToken, { type: 'bearer' });

  const logoutDevice = (accessToken: string, refreshToken: string) =>
    request(app.getHttpServer())
      .post('/api/auth/logout')
      .auth(accessToken, { type: 'bearer' })
      .query({ refresh_token: refreshToken })
      .expect(HttpStatus.OK);

  const logoutFromAllDevices = (accessToken: string) =>
    request(app.getHttpServer())
      .post('/api/auth/logout')
      .auth(accessToken, { type: 'bearer' })
      .query({ from_all: true })
      .expect(HttpStatus.OK);

  beforeAll(async () => {
    app = await createTestApp();
    for (const user of [credentials, otherUser]) {
      await request(app.getHttpServer())
        .post('/api/user/register')
        .send({ ...user, gender: 'Other' })
        .expect(HttpStatus.CREATED);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('logs in with valid credentials', async () => {
    const response = await login().expect(HttpStatus.OK);

    expect(response.body).toMatchObject({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      expires_in: expect.any(Number),
    });
  });

  describe('rejecting invalid credentials', () => {
    const wrongPassword = { ...credentials, password: 'Wrong-password-1' };
    const unknownEmail = {
      email: 'nobody@example.com',
      password: 'Secret123!',
    };

    it('rejects a wrong password as unauthorized', () => {
      return login(wrongPassword).expect(HttpStatus.UNAUTHORIZED);
    });

    it('rejects an unknown email as unauthorized', () => {
      return login(unknownEmail).expect(HttpStatus.UNAUTHORIZED);
    });

    it('gives the same answer for a wrong password and an unknown email', async () => {
      const { body: wrongPasswordBody } = await login(wrongPassword);
      const { body: unknownEmailBody } = await login(unknownEmail);

      expect(unknownEmailBody.error.message).toEqual(
        wrongPasswordBody.error.message,
      );
      expect(unknownEmailBody.error.error).toEqual(
        wrongPasswordBody.error.error,
      );
    });

    it('takes about as long to reject an unknown email as a wrong password', async () => {
      const wrongPasswordAttempt = await timed(() => login(wrongPassword));
      const unknownEmailAttempt = await timed(() => login(unknownEmail));

      expect(unknownEmailAttempt.durationMs).toBeGreaterThan(
        wrongPasswordAttempt.durationMs / 2,
      );
    });
  });

  it('issues new tokens for a valid refresh token', async () => {
    const { body: session } = await login().expect(HttpStatus.OK);

    const response = await refresh(
      session.refresh_token,
      session.access_token,
    ).expect(HttpStatus.OK);

    expect(response.body.access_token).toEqual(expect.any(String));
    expect(response.body.refresh_token).not.toEqual(session.refresh_token);
  });

  it('rejects an unknown refresh token', async () => {
    const { body: session } = await login().expect(HttpStatus.OK);

    await refresh('not-a-refresh-token', session.access_token).expect(
      HttpStatus.BAD_REQUEST,
    );
  });

  describe('refreshing tokens', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it("rejects a refresh token presented with another user's access token", async () => {
      const { body: victim } = await login(otherUser).expect(HttpStatus.OK);
      const { body: attacker } = await login().expect(HttpStatus.OK);

      await refresh(attacker.refresh_token, victim.access_token).expect(
        HttpStatus.BAD_REQUEST,
      );
    });

    it('keeps a refresh token working after another user presents it', async () => {
      const { body: victim } = await login(otherUser).expect(HttpStatus.OK);
      const { body: attacker } = await login().expect(HttpStatus.OK);

      await refresh(victim.refresh_token, attacker.access_token).expect(
        HttpStatus.BAD_REQUEST,
      );

      await refresh(victim.refresh_token, victim.access_token).expect(
        HttpStatus.OK,
      );
    });

    it('rejects a refresh token that was already used', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);
      await refresh(session.refresh_token, session.access_token).expect(
        HttpStatus.OK,
      );

      await refresh(session.refresh_token, session.access_token).expect(
        HttpStatus.BAD_REQUEST,
      );
    });

    it('issues new tokens only once for concurrent uses of a refresh token', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          refresh(session.refresh_token, session.access_token),
        ),
      );

      const statuses = responses.map(({ status }) => status).sort();
      expect(statuses).toEqual([
        HttpStatus.OK,
        HttpStatus.BAD_REQUEST,
        HttpStatus.BAD_REQUEST,
        HttpStatus.BAD_REQUEST,
        HttpStatus.BAD_REQUEST,
      ]);
    });

    it('rejects an expired refresh token', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);
      const { RefreshTokenTtl } = app.get(ConfigurationService).JWT;
      moveClockForwardByDays(RefreshTokenTtl + 1);

      await refresh(session.refresh_token, session.access_token).expect(
        HttpStatus.BAD_REQUEST,
      );
    });

    it('rejects a request without a refresh token', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);

      await requestRefresh()
        .auth(session.access_token, { type: 'bearer' })
        .query({ grant_type: 'refresh_token' })
        .expect(HttpStatus.BAD_REQUEST);
    });

    it('rejects a request without an access token', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);

      await requestRefresh()
        .query({
          grant_type: 'refresh_token',
          refresh_token: session.refresh_token,
        })
        .expect(HttpStatus.BAD_REQUEST);
    });

    it('rejects an access token signed with another key', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);
      const { sub, ver } = decode(session.access_token, { json: true });
      const forged = sign({ sub, ver }, 'not-the-signing-key');

      await refresh(session.refresh_token, forged).expect(
        HttpStatus.BAD_REQUEST,
      );
    });
  });

  it('rejects logout without an access token', () => {
    return request(app.getHttpServer())
      .post('/api/auth/logout')
      .query({ from_all: true })
      .expect(HttpStatus.UNAUTHORIZED);
  });

  it("revokes the user's refresh tokens on logout from all devices", async () => {
    const { body: session } = await login().expect(HttpStatus.OK);

    await request(app.getHttpServer())
      .post('/api/auth/logout')
      .auth(session.access_token, { type: 'bearer' })
      .query({ from_all: true })
      .expect(HttpStatus.OK);

    await refresh(session.refresh_token, session.access_token).expect(
      HttpStatus.BAD_REQUEST,
    );
  });

  describe('revoking access tokens', () => {
    it('rejects access tokens issued just before logout from all devices', async () => {
      const { body: laptop } = await login().expect(HttpStatus.OK);
      const { body: phone } = await login().expect(HttpStatus.OK);

      await logoutFromAllDevices(laptop.access_token);

      await getProtectedRoot(laptop.access_token).expect(
        HttpStatus.UNAUTHORIZED,
      );
      await getProtectedRoot(phone.access_token).expect(
        HttpStatus.UNAUTHORIZED,
      );
    });

    it('accepts an access token from a login right after logout from all devices', async () => {
      const { body: before } = await login().expect(HttpStatus.OK);
      await logoutFromAllDevices(before.access_token);

      const { body: after } = await login().expect(HttpStatus.OK);

      await getProtectedRoot(after.access_token).expect(HttpStatus.OK);
    });

    it('keeps access tokens revoked after the server restarts', async () => {
      const { body: session } = await login().expect(HttpStatus.OK);
      await logoutFromAllDevices(session.access_token);

      // Restart by replacing the app rather than starting a second one:
      // Passport keeps strategies in a process-wide registry, so a second app
      // would take over the first app's 'jwt' strategy.
      await app.close();
      app = await createTestApp();

      await getProtectedRoot(session.access_token).expect(
        HttpStatus.UNAUTHORIZED,
      );
    });

    it('rejects a correctly signed access token that carries no version', () => {
      const unversionedToken = sign(
        { sub: '507f1f77bcf86cd799439011' },
        process.env.JWT_KEY,
        { expiresIn: 60 },
      );

      return getProtectedRoot(unversionedToken).expect(HttpStatus.UNAUTHORIZED);
    });
  });

  describe('logging out of one device', () => {
    it("revokes that device's refresh token and the user's access tokens", async () => {
      const { body: session } = await login().expect(HttpStatus.OK);

      await logoutDevice(session.access_token, session.refresh_token);

      await refresh(session.refresh_token, session.access_token).expect(
        HttpStatus.BAD_REQUEST,
      );
      await getProtectedRoot(session.access_token).expect(
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("revokes the user's access tokens even for an unknown refresh token", async () => {
      const { body: session } = await login().expect(HttpStatus.OK);

      await logoutDevice(session.access_token, 'not-a-refresh-token');

      await getProtectedRoot(session.access_token).expect(
        HttpStatus.UNAUTHORIZED,
      );
    });

    it('keeps the refresh tokens of other devices working', async () => {
      const { body: laptop } = await login().expect(HttpStatus.OK);
      const { body: phone } = await login().expect(HttpStatus.OK);

      await logoutDevice(laptop.access_token, laptop.refresh_token);

      await refresh(phone.refresh_token, phone.access_token).expect(
        HttpStatus.OK,
      );
    });

    it("cannot revoke another user's refresh token", async () => {
      const { body: victim } = await login(otherUser).expect(HttpStatus.OK);
      const { body: attacker } = await login().expect(HttpStatus.OK);

      await logoutDevice(attacker.access_token, victim.refresh_token);

      await refresh(victim.refresh_token, victim.access_token).expect(
        HttpStatus.OK,
      );
    });
  });
});
