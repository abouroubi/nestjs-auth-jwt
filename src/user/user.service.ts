import { Logger, Injectable, OnModuleInit } from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { randomBytes } from 'crypto';
import { ReturnModelType } from '@typegoose/typegoose';
import { DocumentType } from '@typegoose/typegoose';
import { BaseService } from '../shared/base.service';
import { InjectModel } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { User } from './models/user.model';
import { LoginVm } from '../auth/view-models/login-vm.model';

// TODO: rehash on successful login when a stored hash's cost differs from
// BCRYPT_ROUNDS; until then, raising it lets login timing reveal which emails
// are registered, because the throwaway hash uses the new cost.
const BCRYPT_ROUNDS = 12;

@Injectable()
export class UserService extends BaseService<User> implements OnModuleInit {
  private readonly logger = new Logger('UserSerivce');

  private unusedPasswordHash: string;

  constructor(
    @InjectModel(User.modelName)
    private readonly userModel: ReturnModelType<typeof User>,
  ) {
    super();
    this._model = userModel;
  }

  async onModuleInit(): Promise<void> {
    this.unusedPasswordHash = await hash(
      randomBytes(32).toString('hex'),
      BCRYPT_ROUNDS,
    );
  }

  /** Returns the user matching both email and password, or null. */
  async login({
    email,
    password,
  }: LoginVm): Promise<DocumentType<User> | null> {
    const user = await this.findOne({ email });

    // Compare against a throwaway hash when the email is unknown, so the
    // response time does not reveal whether the email is registered.
    const passwordHash = user?.password ?? this.unusedPasswordHash;
    const passwordMatches = await compare(password, passwordHash);

    return user && passwordMatches ? user : null;
  }

  /** Returns the user's current token version, or null if the user is gone. */
  async tokenVersion(userId: string): Promise<number | null> {
    const user = await this.userModel
      .findById(new Types.ObjectId(userId))
      .select('tokenVersion')
      .exec();
    return user ? user.tokenVersion : null;
  }

  async incrementTokenVersion(userId: string): Promise<void> {
    await this.userModel
      .updateOne(
        { _id: new Types.ObjectId(userId) },
        { $inc: { tokenVersion: 1 } },
      )
      .exec();
  }

  async register(user: User): Promise<User> {
    const { email, password, firstName, lastName } = user;

    const newUser = new this._model(); // InstanceType<User>
    newUser.email = email;
    newUser.password = await this.hashPassword(password);
    newUser.firstName = firstName;
    newUser.lastName = lastName;
    newUser.gender = user.gender;
    newUser.birthDate = user.birthDate;
    newUser.deviceId = user.deviceId;

    // TODO: map duplicate-key errors (concurrent registration of the same
    // email) to a typed error the controller can turn into a 400.
    const result = await this.create(newUser);
    return result.toJSON();
  }

  protected async hashPassword(password: string): Promise<string> {
    return hash(password, BCRYPT_ROUNDS);
  }

  async exists(id: string): Promise<User> {
    try {
      return this.findById(id);
    } catch (error) {
      Logger.error(error);
      return null;
    }
  }
}
