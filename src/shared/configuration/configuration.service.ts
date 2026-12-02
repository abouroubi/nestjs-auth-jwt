export interface JwtConfiguration {
  Key: string;
  /** Lifetime of access tokens, in seconds. */
  AccessTokenTtl: number;
  /** Lifetime of refresh tokens, in days. */
  RefreshTokenTtl: number;
}

const ONE_YEAR_IN_SECONDS = 365 * 24 * 60 * 60;
const TEN_YEARS_IN_DAYS = 10 * 365;

/**
 * Reads settings from the given environment. Throws if JWT_KEY is missing or
 * blank, or if a token lifetime is not a whole number within its bounds.
 */
export class ConfigurationService {
  readonly port: string | number;
  readonly isDevelopment: boolean;
  readonly mongoUri: string;
  readonly JWT: JwtConfiguration;

  constructor(env: NodeJS.ProcessEnv) {
    this.port = env.PORT || 3000;
    this.isDevelopment = (env.NODE_ENV || 'development') === 'development';
    this.mongoUri =
      env.MONGO_URI || 'mongodb://localhost:27017/nestjs-auth-jwt';
    this.JWT = {
      Key: requiredString(env, 'JWT_KEY'),
      AccessTokenTtl: boundedInteger(env, 'JWT_ACCESS_TOKEN_TTL', {
        fallback: 5 * 60,
        max: ONE_YEAR_IN_SECONDS,
      }),
      RefreshTokenTtl: boundedInteger(env, 'JWT_REFRESH_TOKEN_TTL', {
        fallback: 30,
        max: TEN_YEARS_IN_DAYS,
      }),
    };
  }
}

function requiredString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value?.trim()) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

function boundedInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  { fallback, max }: { fallback: number; max: number },
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || value > max) {
    throw new Error(
      `${name} must be a whole number between 1 and ${max}, got "${raw}"`,
    );
  }
  return value;
}
