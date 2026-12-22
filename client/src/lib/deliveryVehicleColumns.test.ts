import { describe, expect, it } from 'vitest';
import { sortDeliveryVehicles } from './deliveryVehicleColumns';

describe('sortDeliveryVehicles', () => {
  it('orders vehicle columns to match the delivery page slot order', () => {
    const input = [
      { id: '1', license_plate: '49X5838' },
      { id: '2', license_plate: '49C-10680' },
      { id: '3', license_plate: 'TỚI CHÀNH LẤY' },
      { id: '4', license_plate: '49C-07744' },
      { id: '5', license_plate: 'CHUATIMTHAY' },
      { id: '6', license_plate: '49C-12918' },
      { id: '7', license_plate: '49C-06850' },
      { id: '8', license_plate: '49C-03889' },
      { id: '9', license_plate: '49C-09705' },
      { id: '10', license_plate: '49C-23763' },
      { id: '11', license_plate: '49C-08713' },
      { id: '12', license_plate: '49C-18197' },
    ];

    const sorted = sortDeliveryVehicles(input).map((v) => v.license_plate);

    expect(sorted).toEqual([
      '49C-06850',
      '49C-07744',
      '49C-09705',
      '49C-03889',
      '49C-08713',
      '49C-12918',
      '49C-10680',
      '49C-23763',
      '49C-18197',
      '49X5838',
      'CHUATIMTHAY',
      'TỚI CHÀNH LẤY',
    ]);
  });
});
