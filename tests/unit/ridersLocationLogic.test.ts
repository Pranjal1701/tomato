import { isRiderOnline } from '../../src/modules/riders/riders.location.service';

describe('Rider 60-Second Offline Detection', () => {
  const now = 1_700_000_000_000;

  test('treats rider seen within 60 seconds as online', () => {
    expect(isRiderOnline(now, now, 60)).toBe(true);
    expect(isRiderOnline(now - 5_000, now, 60)).toBe(true);
    expect(isRiderOnline(now - 60_000, now, 60)).toBe(true);
  });

  test('treats rider silent for more than 60 seconds as offline', () => {
    expect(isRiderOnline(now - 60_001, now, 60)).toBe(false);
    expect(isRiderOnline(now - 120_000, now, 60)).toBe(false);
  });

  test('treats rider with null or invalid timestamp as offline', () => {
    expect(isRiderOnline(null, now, 60)).toBe(false);
    expect(isRiderOnline(Number.NaN, now, 60)).toBe(false);
  });
});
