import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { decode, sign } from 'jsonwebtoken';
import { Types } from 'mongoose';
import { ConfigurationService } from '../../shared/configuration/configuration.service';
import { InvalidGrantError } from '../../shared/errors/invalid-grant.error';
import { NotFoundError } from '../../shared/errors/not-found.error';
import { MapperService } from '../../shared/mapper/mapper.service';
import { UserService } from '../../user/user.service';
import { RefreshToken } from '../models/refresh-token.model';
import { TokenService } from './token.service';

const createRefreshTokenModelMock = () =>
  Object.assign(jest.fn(), {
    findOneAndDelete: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    create: jest.fn(),
    deleteMany: jest.fn(),
  });

const createUserServiceFake = () => {
  const versions = new Map<string, number>();
  const deletedUserIds = new Set<string>();
  return {
    deletedUserIds,
    reset: () => {
      versions.clear();
      deletedUserIds.clear();
    },
    tokenVersion: async (id: string) =>
      deletedUserIds.has(id) ? null : (versions.get(id) ?? 0),
    incrementTokenVersion: async (id: string) => {
      versions.set(id, (versions.get(id) ?? 0) + 1);
    },
  };
};

const newId = () => new Types.ObjectId().toHexString();

const execResolving = (value?: unknown) => ({
  exec: jest.fn().mockResolvedValue(value),
});

describe('TokenService', () => {
  let module: TestingModule;
  let service: TokenService;
  let refreshTokenModel: ReturnType<typeof createRefreshTokenModelMock>;
  let users: ReturnType<typeof createUserServiceFake>;

  const userId = '507f1f77bcf86cd799439011';
  const clientId = 'clientId';
  const ipAddress = '192.168.1.1';
  const signingKey = 'test-signing-key';
  const refreshToken = 'testRefreshToken';

  const persistedRefreshToken = () => refreshTokenModel.create.mock.calls[0][0];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        TokenService,
        {
          provide: getModelToken(RefreshToken.modelName),
          useFactory: createRefreshTokenModelMock,
        },
        MapperService,
        { provide: UserService, useFactory: createUserServiceFake },
        {
          provide: ConfigurationService,
          useValue: new ConfigurationService({ JWT_KEY: signingKey }),
        },
      ],
    }).compile();
    service = module.get<TokenService>(TokenService);
    refreshTokenModel = module.get(getModelToken(RefreshToken.modelName));
    users = module.get(UserService);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    users.reset();
    refreshTokenModel.deleteMany.mockReturnValue(execResolving());
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Get access token with refresh token', () => {
    const refreshWith = (accessToken: string) =>
      service.getAccessTokenFromRefreshToken(
        refreshToken,
        accessToken,
        clientId,
        ipAddress,
      );

    const signAccessToken = (payload: object, expiresIn = 60) =>
      sign(payload, signingKey, { expiresIn });

    const givenStoredRefreshToken = () =>
      refreshTokenModel.findOneAndDelete.mockReturnValue(
        execResolving({ value: refreshToken }),
      );

    const expectInvalidGrantWithoutNewTokens = async (
      result: Promise<unknown>,
    ) => {
      await expect(result).rejects.toBeInstanceOf(InvalidGrantError);
      expect(refreshTokenModel.create).not.toHaveBeenCalled();
    };

    it('should reject with InvalidGrantError when no usable refresh token matches', async () => {
      refreshTokenModel.findOneAndDelete.mockReturnValue(execResolving(null));

      await expectInvalidGrantWithoutNewTokens(
        refreshWith(signAccessToken({ sub: userId, ver: 0 })),
      );
    });

    it('should issue new tokens for the user of the access token', async () => {
      givenStoredRefreshToken();

      const result = await refreshWith(
        signAccessToken({ sub: userId, ver: 0 }),
      );

      expect(decode(result.accessToken, { json: true }).sub).toEqual(userId);
      expect(result.refreshToken).toHaveLength(128);
      expect(persistedRefreshToken()).toMatchObject({
        value: result.refreshToken,
        userId: new Types.ObjectId(userId),
      });
    });

    it('should accept an expired access token', async () => {
      givenStoredRefreshToken();

      const result = await refreshWith(
        signAccessToken({ sub: userId, ver: 0 }, -60),
      );

      expect(result.accessToken).toEqual(expect.any(String));
    });

    it('should accept a revoked access token and embed the current version', async () => {
      givenStoredRefreshToken();
      await users.incrementTokenVersion(userId);

      const result = await refreshWith(
        signAccessToken({ sub: userId, ver: 0 }),
      );

      expect(decode(result.accessToken, { json: true }).ver).toEqual(1);
    });

    it('should reject an access token signed with another key without consuming the refresh token', async () => {
      givenStoredRefreshToken();
      const forged = sign({ sub: userId, ver: 0 }, 'not-the-signing-key');

      await expectInvalidGrantWithoutNewTokens(refreshWith(forged));
      expect(refreshTokenModel.findOneAndDelete).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing', undefined],
      ['a malformed', 'not-a-jwt'],
    ])(
      'should reject %s access token without consuming the refresh token',
      async (_, accessToken) => {
        givenStoredRefreshToken();

        await expectInvalidGrantWithoutNewTokens(refreshWith(accessToken));
        expect(refreshTokenModel.findOneAndDelete).not.toHaveBeenCalled();
      },
    );

    it('should reject an access token without a subject', async () => {
      givenStoredRefreshToken();

      await expectInvalidGrantWithoutNewTokens(
        refreshWith(signAccessToken({ ver: 0 })),
      );
    });
  });

  describe('Get refresh token', () => {
    it('should persist and return a 128-character refresh token', async () => {
      const result = await service.createRefreshToken({
        userId,
        clientId,
        ipAddress,
      });

      expect(result).toHaveLength(128);
      expect(persistedRefreshToken()).toMatchObject({
        value: result,
        userId: new Types.ObjectId(userId),
        clientId,
        ipAddress,
      });
      expect(persistedRefreshToken().expiresAt.getTime()).toBeGreaterThan(
        Date.now(),
      );
    });
  });

  describe('Delete refresh token', () => {
    const expectAccessTokensRevoked = async (revokedUserId: string) => {
      const issuedBeforeRevocation = { sub: revokedUserId, ver: 0 };
      expect(await service.validatePayload(issuedBeforeRevocation)).toBeNull();
    };

    it('should delete refresh tokens by userId and revoke their access tokens', async () => {
      const revokedUserId = newId();

      await service.deleteRefreshTokenForUser(revokedUserId);

      expect(refreshTokenModel.deleteMany).toHaveBeenCalledWith({
        userId: new Types.ObjectId(revokedUserId),
      });
      await expectAccessTokensRevoked(revokedUserId);
    });

    it('should delete refresh token by value and revoke the access tokens of its user', async () => {
      const revokedUserId = newId();
      const tokenValue = 'mockTokenValue';

      await service.deleteRefreshToken(revokedUserId, tokenValue);

      expect(refreshTokenModel.deleteMany).toHaveBeenCalledWith({
        value: tokenValue,
        userId: new Types.ObjectId(revokedUserId),
      });
      await expectAccessTokensRevoked(revokedUserId);
    });
  });

  describe('Create access token', () => {
    const versionOf = (accessToken: string) =>
      decode(accessToken, { json: true }).ver;

    it('should embed the current version of the user', async () => {
      const revokedUserId = newId();
      await service.deleteRefreshTokenForUser(revokedUserId);

      const { accessToken } = await service.createAccessToken({
        sub: revokedUserId,
      });

      expect(versionOf(accessToken)).toBe(1);
    });

    it('should refuse to issue a token for a deleted user', async () => {
      const deletedUserId = newId();
      users.deletedUserIds.add(deletedUserId);

      await expect(
        service.createAccessToken({ sub: deletedUserId }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('Validate access token payload', () => {
    it('should accept a token issued at the current version of its user', async () => {
      const activeUserId = newId();

      expect(
        await service.validatePayload({ sub: activeUserId, ver: 0 }),
      ).toEqual({ id: activeUserId });
    });

    it('should reject tokens issued before a revocation and accept those issued after it', async () => {
      const revokedUserId = newId();

      await service.deleteRefreshTokenForUser(revokedUserId);

      expect(
        await service.validatePayload({ sub: revokedUserId, ver: 0 }),
      ).toBeNull();
      expect(
        await service.validatePayload({ sub: revokedUserId, ver: 1 }),
      ).toEqual({ id: revokedUserId });
    });

    it('should only revoke the tokens of the revoked user', async () => {
      const revokedUserId = newId();
      const otherUserId = newId();

      await service.deleteRefreshTokenForUser(revokedUserId);

      expect(
        await service.validatePayload({ sub: otherUserId, ver: 0 }),
      ).toEqual({ id: otherUserId });
    });

    it('should reject a version newer than the current one', async () => {
      const activeUserId = newId();

      expect(
        await service.validatePayload({ sub: activeUserId, ver: 1 }),
      ).toBeNull();
    });

    it.each([undefined, null, '0', 1.5, NaN, -1])(
      'should reject a token whose version is %p',
      async (ver) => {
        const activeUserId = newId();

        expect(
          await service.validatePayload({ sub: activeUserId, ver }),
        ).toBeNull();
      },
    );

    it.each([0, null, undefined])(
      'should reject a token of a deleted user whose version is %p',
      async (ver) => {
        const deletedUserId = newId();
        users.deletedUserIds.add(deletedUserId);

        expect(
          await service.validatePayload({ sub: deletedUserId, ver }),
        ).toBeNull();
      },
    );
  });
});
