import { ForbiddenError, NotFoundError } from '../../common/errors';
import { AuthUser } from '../../common/types';
import { catalogRepository } from './catalog.repository';

export class CatalogService {
  async listRestaurants() {
    const restaurants = await catalogRepository.listRestaurants();
    return restaurants.map((r) => ({
      ...r,
      menuItems: r.menuItems.map((m) => ({
        ...m,
        price: Number(m.price),
      })),
    }));
  }

  async getRestaurant(id: string) {
    const restaurant = await catalogRepository.findRestaurantById(id);
    if (!restaurant) {
      throw new NotFoundError('Restaurant');
    }
    return {
      ...restaurant,
      menuItems: restaurant.menuItems.map((m) => ({
        ...m,
        price: Number(m.price),
      })),
    };
  }

  async updateRestaurant(
    id: string,
    actor: AuthUser,
    data: {
      name?: string;
      address?: string;
      lat?: number;
      lng?: number;
      isOpen?: boolean;
      avgPrepMinutes?: number;
    },
  ) {
    const restaurant = await catalogRepository.findRestaurantById(id);
    if (!restaurant) {
      throw new NotFoundError('Restaurant');
    }
    if (actor.role !== 'ADMIN' && actor.restaurantId !== id) {
      throw new ForbiddenError('You can only update your own restaurant');
    }
    return catalogRepository.updateRestaurant(id, data);
  }

  async addMenuItem(
    restaurantId: string,
    actor: AuthUser,
    data: { name: string; description?: string; price: number; isAvailable?: boolean },
  ) {
    const restaurant = await catalogRepository.findRestaurantById(restaurantId);
    if (!restaurant) {
      throw new NotFoundError('Restaurant');
    }
    if (actor.role !== 'ADMIN' && actor.restaurantId !== restaurantId) {
      throw new ForbiddenError('You can only add menu items to your own restaurant');
    }
    const item = await catalogRepository.createMenuItem(restaurantId, data);
    return {
      ...item,
      price: Number(item.price),
    };
  }

  async getCustomer(id: string, actor: AuthUser) {
    if (actor.role !== 'ADMIN' && actor.customerId !== id) {
      throw new ForbiddenError('You can only access your own customer profile');
    }
    const customer = await catalogRepository.findCustomerById(id);
    if (!customer) {
      throw new NotFoundError('Customer');
    }
    return customer;
  }
}

export const catalogService = new CatalogService();
