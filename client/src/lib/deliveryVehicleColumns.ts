import type { Vehicle } from '../types';

const VEHICLE_PLATE_TO_SLOT: Record<string, string> = {
  '06850': '1',
  '07744': '2',
  '09705': '3',
  '03889': '4',
  '08713': '5',
  '12918': '6',
  '10680': '7',
  '23763': '8',
  'ba1234': 'ba',
};

export const getDeliveryVehicleSlotIndex = (licensePlate: string): number => {
  const normalized = (licensePlate || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const [key, slot] of Object.entries(VEHICLE_PLATE_TO_SLOT)) {
    if (normalized.endsWith(key) || normalized.includes(key)) {
      return parseInt(slot, 10) || (slot === 'ba' ? 9 : 99);
    }
  }

  if (normalized.includes('ba')) return 9;
  return 99;
};

export const sortDeliveryVehicles = <T extends Pick<Vehicle, 'license_plate'>>(vehicles: readonly T[]): T[] =>
  [...vehicles].sort((a, b) => {
    const indexA = getDeliveryVehicleSlotIndex(a.license_plate || '');
    const indexB = getDeliveryVehicleSlotIndex(b.license_plate || '');
    if (indexA !== indexB) return indexA - indexB;
    return (a.license_plate || '').localeCompare(b.license_plate || '', 'vi');
  });
