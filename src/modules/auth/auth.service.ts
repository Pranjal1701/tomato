import bcrypt from 'bcryptjs';
import { ConflictError, NotFoundError, UnauthorizedError } from '../../common/errors';
import { AuthUser } from '../../common/types';
import { signToken } from '../../middleware/auth';
import { authRepository } from './auth.repository';
import { LoginInput, RegisterInput } from './auth.schema';

const BCRYPT_ROUNDS = 10;

export class AuthService {
  async register(input: RegisterInput) {
    const existing = await authRepository.findUserByEmail(input.email);
    if (existing) {
      throw new ConflictError('EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const { user, customer, restaurant, rider } = await authRepository.createUserWithProfile(
      input,
      passwordHash,
    );

    const authUser: AuthUser = {
      userId: user.id,
      role: user.role,
      email: user.email,
      customerId: customer?.id,
      restaurantId: restaurant?.id,
      riderId: rider?.id,
    };

    const token = signToken(authUser);

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        customerId: customer?.id ?? null,
        restaurantId: restaurant?.id ?? null,
        riderId: rider?.id ?? null,
      },
    };
  }

  async login(input: LoginInput) {
    const user = await authRepository.findUserByEmail(input.email);
    if (!user || !user.isActive) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const passwordMatches = await bcrypt.compare(input.password, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const authUser: AuthUser = {
      userId: user.id,
      role: user.role,
      email: user.email,
      customerId: user.customer?.id,
      restaurantId: user.restaurant?.id,
      riderId: user.rider?.id,
    };

    const token = signToken(authUser);

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        customerId: user.customer?.id ?? null,
        restaurantId: user.restaurant?.id ?? null,
        riderId: user.rider?.id ?? null,
      },
    };
  }

  async getMe(userId: string) {
    const user = await authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundError('User');
    }
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      phone: user.phone,
      customerId: user.customer?.id ?? null,
      restaurantId: user.restaurant?.id ?? null,
      riderId: user.rider?.id ?? null,
    };
  }
}

export const authService = new AuthService();
