import { HttpStatus, INestApplication } from '@nestjs/common';
import { sign } from 'jsonwebtoken';
import request from 'supertest';
import { createTestApp } from './create-test-app';

describe('AuthController (e2e)', () => {
  let app: INestApplication;

  const credentials = {
    email: 'auth-user@example.com',
    password: 'Secret123!',
  };

  const login = (body: { email: string; password: string } = credentials) =>
    request(app.getHttpServer()).post('/api/auth/login').send(body);

  const timed = async <T>(action: () => PromiseLike<T>) => {
    const start = performance.now();
    const result = await action();
    return { result, durationMs: performance.now() - start };
  };

  const refresh = (refreshToken: string, accessToken: string) =>
    request(app.getHttpServer())
      .get('/api/auth/access_token')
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
    await request(app.getHttpServer())
      .post('/api/user/register')
      .send({ ...credentials, gender: 'Other' })
      .expect(HttpStatus.CREATED);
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
      const otherUser = {
        email: 'other-auth-user@example.com',
        password: 'Secret123!',
      };
      await request(app.getHttpServer())
        .post('/api/user/register')
        .send({ ...otherUser, gender: 'Other' })
        .expect(HttpStatus.CREATED);
      const { body: victim } = await login(otherUser).expect(HttpStatus.OK);
      const { body: attacker } = await login().expect(HttpStatus.OK);

      await logoutDevice(attacker.access_token, victim.refresh_token);

      await refresh(victim.refresh_token, victim.access_token).expect(
        HttpStatus.OK,
      );
    });
  });
});
