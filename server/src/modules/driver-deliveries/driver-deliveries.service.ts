import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { BoundedTtlCache } from '../../utils/memoryCache';
import { invalidateOrderReadCaches } from '../../utils/orderReadCache';
import { invalidateDriverTrackingContextCache } from '../driver-tracking/driver-tracking.service';
import { invalidateVehiclesCache } from '../vehicles/vehicles.service';

const DRIVER_ASSIGNMENTS_CACHE_TTL = 60_000;
const driverAssignmentsCache = new BoundedTtlCache<any[]>({
  maxEntries: 200,
  defaultTtlMs: DRIVER_ASSIGNMENTS_CACHE_TTL,
  maxBytes: 4 * 1024 * 1024,
});

export const invalidateDriverDeliveriesCache = (driverId?: string) => {
  if (driverId) {
    driverAssignmentsCache.delete(driverId);
  } else {
    driverAssignmentsCache.clear();
  }
};

const DELIVERY_ASSIGNMENT_SELECT = `
  id,
  delivery_order_id,
  vehicle_id,
  driver_id,
  loader_name,
  assigned_quantity,
  expected_amount,
  image_urls,
  status,
  assigned_at,
  vehicles(id, license_plate),
  delivery_orders(
    id,
    product_name,
    total_quantity,
    delivered_quantity,
    status,
    delivery_date,
    delivery_time,
    order_category,
    driver_delivered_at,
    import_orders(
      order_code,
      receiver_name,
      receiver_phone,
      receiver_address,
      customers:customers!import_orders_customer_id_fkey(name, phone, address, latitude, longitude)
    ),
    vegetable_orders(
      order_code,
      receiver_name,
      receiver_phone,
      receiver_address,
      customers:customers!vegetable_orders_customer_id_fkey(name, phone, address, latitude, longitude)
    )
  )
`;

const pickRelation = (value: any) => (Array.isArray(value) ? value[0] : value || null);

const normalizeAssignment = (row: any) => {
  const order = pickRelation(row.delivery_orders);
  const source = pickRelation(order?.import_orders) || pickRelation(order?.vegetable_orders);
  const customer = pickRelation(source?.customers);

  return {
    id: row.id,
    deliveryOrderId: row.delivery_order_id,
    vehicleId: row.vehicle_id,
    vehicleLicensePlate: row.vehicles?.license_plate || null,
    driverId: row.driver_id,
    loaderName: row.loader_name,
    assignedQuantity: row.assigned_quantity || 0,
    expectedAmount: Number(row.expected_amount || 0),
    imageUrls: row.image_urls || [],
    status: row.status,
    assignedAt: row.assigned_at,
    order: {
      id: order?.id,
      orderCode: source?.order_code || order?.id?.slice(0, 8)?.toUpperCase() || '',
      productName: order?.product_name || '',
      totalQuantity: order?.total_quantity || 0,
      deliveredQuantity: order?.delivered_quantity || 0,
      status: order?.status,
      deliveryDate: order?.delivery_date,
      deliveryTime: order?.delivery_time,
      orderCategory: order?.order_category,
      receiverName: customer?.name || source?.receiver_name || null,
      receiverPhone: customer?.phone || source?.receiver_phone || null,
      receiverAddress: customer?.address || source?.receiver_address || null,
      latitude: customer?.latitude === null || customer?.latitude === undefined ? null : Number(customer.latitude),
      longitude: customer?.longitude === null || customer?.longitude === undefined ? null : Number(customer.longitude),
    },
  };
};

const normalizePgAssignment = (row: any) => ({
  id: row.id,
  deliveryOrderId: row.delivery_order_id,
  vehicleId: row.vehicle_id,
  vehicleLicensePlate: row.vehicle_license_plate || null,
  driverId: row.driver_id,
  loaderName: row.loader_name,
  assignedQuantity: row.assigned_quantity || 0,
  expectedAmount: Number(row.expected_amount || 0),
  imageUrls: row.image_urls || [],
  status: row.status,
  assignedAt: row.assigned_at,
  order: {
    id: row.order_id,
    orderCode: row.order_code || row.order_id?.slice(0, 8)?.toUpperCase() || '',
    productName: row.product_name || '',
    totalQuantity: row.total_quantity || 0,
    deliveredQuantity: row.delivered_quantity || 0,
    status: row.order_status,
    deliveryDate: row.delivery_date,
    deliveryTime: row.delivery_time,
    orderCategory: row.order_category,
    receiverName: row.customer_name || row.receiver_name || null,
    receiverPhone: row.customer_phone || row.receiver_phone || null,
    receiverAddress: row.customer_address || row.receiver_address || null,
    latitude: row.customer_latitude === null || row.customer_latitude === undefined ? null : Number(row.customer_latitude),
    longitude: row.customer_longitude === null || row.customer_longitude === undefined ? null : Number(row.customer_longitude),
  },
});

export class DriverDeliveriesService {
  static async getMyAssignments(driverId: string) {
    return driverAssignmentsCache.getOrSet(driverId, () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(
            `SELECT
               dv.id,
               dv.delivery_order_id,
               dv.vehicle_id,
               dv.driver_id,
               dv.loader_name,
               dv.assigned_quantity,
               dv.expected_amount,
               dv.image_urls,
               dv.status,
               dv.assigned_at,
               v.license_plate AS vehicle_license_plate,
               d.id AS order_id,
               d.product_name,
               d.total_quantity,
               d.delivered_quantity,
               d.status AS order_status,
               d.delivery_date,
               d.delivery_time,
               d.order_category,
               COALESCE(io.order_code, vo.order_code) AS order_code,
               COALESCE(io.receiver_name, vo.receiver_name) AS receiver_name,
               COALESCE(io.receiver_phone, vo.receiver_phone) AS receiver_phone,
               COALESCE(io.receiver_address, vo.receiver_address) AS receiver_address,
               COALESCE(ic.name, vc.name) AS customer_name,
               COALESCE(ic.phone, vc.phone) AS customer_phone,
               COALESCE(ic.address, vc.address) AS customer_address,
               COALESCE(ic.latitude, vc.latitude) AS customer_latitude,
               COALESCE(ic.longitude, vc.longitude) AS customer_longitude
             FROM public.delivery_vehicles dv
             LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
             LEFT JOIN public.delivery_orders d ON d.id = dv.delivery_order_id
             LEFT JOIN public.import_orders io ON io.id = d.import_order_id
             LEFT JOIN public.customers ic ON ic.id = io.customer_id
             LEFT JOIN public.vegetable_orders vo ON vo.id = d.vegetable_order_id
             LEFT JOIN public.customers vc ON vc.id = vo.customer_id
             WHERE dv.driver_id = $1
               AND dv.status IN ('assigned', 'in_transit')
             ORDER BY dv.assigned_at DESC
             LIMIT 200`,
            [driverId]
          );
          return rows.map(normalizePgAssignment);
        },
        async () => {
          const { data, error } = await supabaseService
            .from('delivery_vehicles')
            .select(DELIVERY_ASSIGNMENT_SELECT)
            .eq('driver_id', driverId)
            .in('status', ['assigned', 'in_transit'])
            .order('assigned_at', { ascending: false })
            .limit(200);

          if (error) throw error;
          return (data || []).map(normalizeAssignment);
        },
        'driverDeliveries.getMyAssignments'
      )
    );
  }

  static async startTrip(driverId: string, deliveryVehicleIds: string[]) {
    const uniqueIds = Array.from(new Set(deliveryVehicleIds));
    if (uniqueIds.length === 0) throw new Error('Vui lòng chọn ít nhất một đơn để bắt đầu giao');

    const { data: assignments, error: fetchError } = await supabaseService
      .from('delivery_vehicles')
      .select('id, driver_id, vehicle_id, delivery_order_id, status')
      .in('id', uniqueIds);

    if (fetchError) throw fetchError;
    if (!assignments || assignments.length !== uniqueIds.length) throw new Error('Không tìm thấy đủ đơn giao đã chọn');

    const invalid = assignments.find((item: any) => item.driver_id !== driverId || item.status !== 'assigned');
    if (invalid) throw new Error('Chỉ có thể bắt đầu các đơn đang chờ giao của chính tài xế');

    const startedAt = new Date().toISOString();
    const vehicleIds = Array.from(new Set(assignments.map((item: any) => item.vehicle_id).filter(Boolean)));
    const firstAssignment = assignments[0];

    // Parallelize independent updates (cuts 6 sequential round-trips down to 3)
    const tasks: PromiseLike<any>[] = [
      supabaseService.from('delivery_vehicles').update({ status: 'in_transit' }).in('id', uniqueIds),
      supabaseService
        .from('driver_locations_latest')
        .update({
          status: 'dang_giao',
          vehicle_id: firstAssignment.vehicle_id || null,
          current_delivery_vehicle_id: firstAssignment.id,
          updated_at: startedAt,
        })
        .eq('driver_id', driverId)
        .not('latitude', 'is', null)
        .not('longitude', 'is', null),
    ];

    if (vehicleIds.length > 0) {
      tasks.push(supabaseService.from('vehicles').update({ status: 'in_transit' }).in('id', vehicleIds));
    }

    const [updateRes] = await Promise.all(tasks);
    if (updateRes?.error) throw updateRes.error;
    if (vehicleIds.length > 0) invalidateVehiclesCache();

    invalidateDriverTrackingContextCache(driverId);
    invalidateDriverDeliveriesCache(driverId);
    invalidateOrderReadCaches('delivery');
    return this.getMyAssignments(driverId);
  }

  static async completeAssignment(driverId: string, deliveryVehicleId: string, imageUrls: string[]) {
    if (!imageUrls.length) throw new Error('Vui lòng tải ít nhất một ảnh xác nhận giao hàng');

    const { data: assignment, error: fetchError } = await supabaseService
      .from('delivery_vehicles')
      .select('id, driver_id, vehicle_id, delivery_order_id, status, image_urls')
      .eq('id', deliveryVehicleId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!assignment) throw new Error('Không tìm thấy đơn giao');
    if (assignment.driver_id !== driverId) throw new Error('Bạn không có quyền xác nhận đơn giao này');
    if (assignment.status !== 'in_transit') throw new Error('Chỉ có thể xác nhận đơn đang giao');

    const completedAt = new Date().toISOString();
    const mergedImages = Array.from(new Set([...(assignment.image_urls || []), ...imageUrls]));

    const { error: updateAssignmentError } = await supabaseService
      .from('delivery_vehicles')
      .update({ status: 'completed', image_urls: mergedImages })
      .eq('id', deliveryVehicleId);

    if (updateAssignmentError) throw updateAssignmentError;

    // Fetch siblings & remaining active assignments concurrently
    const [siblingsRes, activeRes] = await Promise.all([
      supabaseService
        .from('delivery_vehicles')
        .select('id, status')
        .eq('delivery_order_id', assignment.delivery_order_id),
      supabaseService
        .from('delivery_vehicles')
        .select('id, vehicle_id')
        .eq('driver_id', driverId)
        .eq('status', 'in_transit'),
    ]);

    if (siblingsRes.error) throw siblingsRes.error;
    if (activeRes.error) throw activeRes.error;

    const allCompleted = (siblingsRes.data || []).every((item: any) =>
      item.id === deliveryVehicleId ? true : item.status === 'completed'
    );
    const activeAssignments = activeRes.data || [];

    const followUpTasks: PromiseLike<any>[] = [];

    if (allCompleted) {
      followUpTasks.push(
        supabaseService
          .from('delivery_orders')
          .update({ status: 'da_giao', driver_delivered_at: completedAt })
          .eq('id', assignment.delivery_order_id)
      );
    }

    if (!activeAssignments.length) {
      followUpTasks.push(
        supabaseService
          .from('driver_locations_latest')
          .update({
            status: 'online',
            current_delivery_vehicle_id: null,
            updated_at: completedAt,
          })
          .eq('driver_id', driverId)
      );

      if (assignment.vehicle_id) {
        followUpTasks.push(
          supabaseService.from('vehicles').update({ status: 'available' }).eq('id', assignment.vehicle_id)
        );
      }
    } else if (activeAssignments[0]?.id) {
      followUpTasks.push(
        supabaseService
          .from('driver_locations_latest')
          .update({
            status: 'dang_giao',
            vehicle_id: activeAssignments[0].vehicle_id || null,
            current_delivery_vehicle_id: activeAssignments[0].id,
            updated_at: completedAt,
          })
          .eq('driver_id', driverId)
      );
    }

    if (followUpTasks.length > 0) {
      await Promise.all(followUpTasks);
    }
    if (!activeAssignments.length && assignment.vehicle_id) {
      invalidateVehiclesCache();
    }

    invalidateDriverTrackingContextCache(driverId);
    invalidateDriverDeliveriesCache(driverId);
    invalidateOrderReadCaches('delivery');
    return this.getMyAssignments(driverId);
  }
}
