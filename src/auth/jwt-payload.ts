export interface JwtPayload {
  sub: string;
  /**
   * The user's token version when the token was issued. Only tokens carrying
   * the user's current version are accepted.
   */
  ver: number;
  iat?: number;
  exp?: number;
  jti?: string;
}
