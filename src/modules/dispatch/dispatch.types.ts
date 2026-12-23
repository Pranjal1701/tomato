export interface DispatchOrderResult {
  outcome:
    | 'OFFER_CREATED'
    | 'ALREADY_ASSIGNED'
    | 'ALREADY_OFFERED'
    | 'ORDER_NOT_DISPATCHABLE'
    | 'NO_RIDERS_AVAILABLE';
  orderId: string;
  offerId?: string;
  riderId?: string;
  distanceKm?: number;
  expiresAt?: string;
}

export interface ExpireOfferResult {
  outcome: 'EXPIRED' | 'SKIPPED_NOT_PENDING' | 'SKIPPED_NOT_YET_EXPIRED' | 'NOT_FOUND';
  orderId: string;
  offerId: string;
}

export interface AcceptOfferResult {
  assignmentId: string;
  offerId: string;
  orderId: string;
  riderId: string;
  status: 'ACTIVE';
  assignedAt: string;
}
