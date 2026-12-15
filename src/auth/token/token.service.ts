import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import {
  JwtPayload as SignedJwtPayload,
  sign,
  SignOptions,
  verify,
} from 'jsonwebtoken';
import moment from 'moment';
import { Types } from 'mongoose';
import { ReturnModelType } from '@typegoose/typegoose';
import { BaseService } from '../../shared/base.service';
import { ConfigurationService } from '../../shared/configuration/configuration.service';
import { InvalidGrantError } from '../../shared/errors/invalid-grant.error';
import { NotFoundError } from '../../shared/errors/not-found.error';
import { MapperService } from '../../shared/mapper/mapper.service';
import { UserService } from '../../user/user.service';
import { JwtPayload } from '../jwt-payload';
import { LoginResponse } from '../models/login-response';
import { RefreshToken } from '../models/refresh-token.model';
import { LoginResponseVm } from '../view-models/login-response-vm.model';
import { v4 as uuid } from 'uuid';

@Injectable()
export class TokenService extends BaseService<RefreshToken> {
  private readonly jwtOptions: SignOptions & { expiresIn?: string | number };
  private readonly jwtKey: string;
  private refreshTokenTtl: number;
  private expiresInDefault: string | number;

  constructor(
    @InjectModel(RefreshToken.modelName)
    tokenModel: ReturnModelType<typeof RefreshToken>,
    private readonly configurationService: ConfigurationService,
    private readonly mapperService: MapperService,
    private readonly userService: UserService,
  ) {
    super();
    this._model = tokenModel;
    this.expiresInDefault = this.configurationService.JWT.AccessTokenTtl;
    this.jwtOptions = { expiresIn: this.expiresInDefault };
    this.jwtKey = this.configurationService.JWT.Key;
    this.refreshTokenTtl = this.configurationService.JWT.RefreshTokenTtl;

    this.mapperService.createMap(LoginResponse.name, LoginResponseVm.name);
  }

  /**
   * Exchanges a refresh token for a new access token and a new refresh token.
   * The refresh token can be used once, and only together with an access token
   * of its owner, which may have expired or been revoked. Ending a user's
   * sessions therefore requires deleting their refresh tokens.
   */
  async getAccessTokenFromRefreshToken(
    refreshToken: string,
    oldAccessToken: string,
    clientId: string,
    ipAddress: string,
  ): Promise<LoginResponseVm> {
    const sub = this.subjectOf(oldAccessToken);
    const token = await this._model
      .findOneAndDelete({
        value: refreshToken,
        userId: new Types.ObjectId(sub),
        expiresAt: { $gt: new Date() },
      })
      .exec();
    if (!token) {
      throw new InvalidGrantError('Refresh token not found');
    }

    const accessToken = await this.createAccessToken({ sub });
    accessToken.refreshToken = await this.createRefreshToken({
      userId: sub,
      clientId,
      ipAddress,
    });

    return this.mapperService.map<LoginResponseVm>(
      accessToken,
      LoginResponseVm.name,
      LoginResponse.name,
    );
  }

  async createAccessToken(
    { sub }: Pick<JwtPayload, 'sub'>,
    expires = this.expiresInDefault,
  ): Promise<LoginResponseVm> {
    // If expires is negative it means that token should not expire
    // Create a new options object to avoid modifying the original
    const options: SignOptions = { ...this.jwtOptions };

    if (typeof expires === 'number' && expires > 0) {
      options.expiresIn = expires;
    } else if (typeof expires === 'string' && expires) {
      // For string values like '1h', '7d', etc.
      // Using type assertion to handle the string type
      options.expiresIn = expires as any;
    } else {
      delete options.expiresIn;
    }
    // Generate unique id for this token
    options.jwtid = uuid();
    const ver = await this.userService.tokenVersion(sub);
    if (ver === null) {
      throw new NotFoundError('User not found');
    }
    const payload: Pick<JwtPayload, 'sub' | 'ver'> = { sub, ver };
    const signedPayload = sign(payload, this.jwtKey, options);
    const token: LoginResponse = {
      accessToken: signedPayload,
      expiresIn: expires,
    };

    return this.mapperService.map<LoginResponseVm>(
      token,
      LoginResponseVm.name,
      LoginResponse.name,
    );
  }

  async createRefreshToken(tokenContent: {
    userId: string;
    clientId: string;
    ipAddress: string;
  }): Promise<string> {
    const { userId, clientId, ipAddress } = tokenContent;

    const token = new this._model();

    const refreshToken = randomBytes(64).toString('hex');

    token.userId = new Types.ObjectId(userId);
    token.value = refreshToken;
    token.clientId = clientId;
    token.ipAddress = ipAddress;
    token.expiresAt = moment().add(this.refreshTokenTtl, 'd').toDate();

    await this.create(token);

    return refreshToken;
  }

  /**
   * Removes all the refresh tokens of a user and invalidates all their access
   * tokens.
   * @param userId id of the user
   */
  async deleteRefreshTokenForUser(userId: string) {
    await this.delete({ userId: new Types.ObjectId(userId) });
    await this.userService.incrementTokenVersion(userId);
  }

  /**
   * Removes one of the user's refresh tokens and invalidates all access
   * tokens for the user, even when no matching refresh token exists.
   * @param userId id of the user
   * @param value the value of the token to remove
   */
  async deleteRefreshToken(userId: string, value: string) {
    await this.delete({ value, userId: new Types.ObjectId(userId) });
    await this.userService.incrementTokenVersion(userId);
  }

  async validatePayload({
    sub,
    ver,
  }: {
    sub: string;
    ver?: unknown;
  }): Promise<{ id: string } | null> {
    const currentVersion = await this.userService.tokenVersion(sub);
    const isCurrent = currentVersion !== null && ver === currentVersion;

    return isCurrent ? { id: sub } : null;
  }

  private subjectOf(accessToken: string): string {
    let payload: string | SignedJwtPayload;
    try {
      payload = verify(accessToken, this.jwtKey, { ignoreExpiration: true });
    } catch {
      throw new InvalidGrantError('Invalid access token');
    }
    if (typeof payload === 'string' || typeof payload.sub !== 'string') {
      throw new InvalidGrantError('Invalid access token');
    }
    return payload.sub;
  }
}
