import { UserRole } from '@prisma/client';

export interface AuthUser {
  userId: string;
  role: UserRole;
  email: string;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      rawBody?: Buffer;
    }
  }
}

export {};
