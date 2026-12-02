import { ConfigurationService } from './configuration.service';

describe('ConfigurationService', () => {
  const requiredEnv = { JWT_KEY: 'test-signing-key' };

  const configure = (env: NodeJS.ProcessEnv) =>
    new ConfigurationService({ ...requiredEnv, ...env });

  describe('JWT signing key', () => {
    it('uses JWT_KEY', () => {
      expect(configure({ JWT_KEY: 'my-key' }).JWT.Key).toBe('my-key');
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['blank', '   '],
    ])('refuses to start when JWT_KEY is %s', (_, key) => {
      expect(() => new ConfigurationService({ JWT_KEY: key })).toThrow(
        'JWT_KEY',
      );
    });
  });

  describe('token lifetimes', () => {
    it('reads the access and refresh token lifetimes from their own variables', () => {
      const { JWT } = configure({
        JWT_ACCESS_TOKEN_TTL: '900',
        JWT_REFRESH_TOKEN_TTL: '7',
      });

      expect(JWT.AccessTokenTtl).toBe(900);
      expect(JWT.RefreshTokenTtl).toBe(7);
    });

    it('defaults to 5 minutes for access tokens and 30 days for refresh tokens', () => {
      const { JWT } = configure({});

      expect(JWT.AccessTokenTtl).toBe(300);
      expect(JWT.RefreshTokenTtl).toBe(30);
    });

    it('treats an empty lifetime as unset', () => {
      const { JWT } = configure({
        JWT_ACCESS_TOKEN_TTL: '',
        JWT_REFRESH_TOKEN_TTL: '',
      });

      expect(JWT.AccessTokenTtl).toBe(300);
      expect(JWT.RefreshTokenTtl).toBe(30);
    });

    const lifetimes = [
      {
        name: 'JWT_ACCESS_TOKEN_TTL',
        setting: 'AccessTokenTtl',
        max: 31536000,
        description: 'one year in seconds',
      },
      {
        name: 'JWT_REFRESH_TOKEN_TTL',
        setting: 'RefreshTokenTtl',
        max: 3650,
        description: 'ten years in days',
      },
    ] as const;
    const malformedLifetimes = [
      '15m',
      'abc',
      '0',
      '-5',
      '1.5',
      ' ',
      ' 5',
      '1e3',
      '99999999999999999999',
    ];

    it.each(
      lifetimes.flatMap(({ name, max }) =>
        [...malformedLifetimes, String(max + 1)].map((value) => [name, value]),
      ),
    )('refuses to start when %s is "%s"', (name, value) => {
      expect(() => configure({ [name]: value })).toThrow(name);
    });

    it.each(lifetimes)(
      'accepts $name up to $description',
      ({ name, setting, max }) => {
        expect(configure({ [name]: String(max) }).JWT[setting]).toBe(max);
      },
    );
  });

  describe('server', () => {
    it('defaults to port 3000', () => {
      expect(configure({}).port).toBe(3000);
    });

    it('uses PORT when set', () => {
      expect(configure({ PORT: '8080' }).port).toBe('8080');
    });

    it('runs in development mode unless NODE_ENV says otherwise', () => {
      expect(configure({}).isDevelopment).toBe(true);
      expect(configure({ NODE_ENV: 'production' }).isDevelopment).toBe(false);
    });
  });

  describe('MongoDB', () => {
    it('defaults to a local database', () => {
      expect(configure({}).mongoUri).toBe(
        'mongodb://localhost:27017/nestjs-auth-jwt',
      );
    });

    it('uses MONGO_URI when set', () => {
      expect(configure({ MONGO_URI: 'mongodb://db:27017/app' }).mongoUri).toBe(
        'mongodb://db:27017/app',
      );
    });
  });
});
