import { randomUUID } from 'crypto';
import { formatDate as format, subMonthsDate as subMonths } from '../../utils/date';
import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { BoundedTtlCache } from '../../utils/memoryCache';
import { invalidateOrderReadCaches } from '../../utils/orderReadCache';

const CUSTOMERS_LIST_CACHE_TTL = 3 * 60 * 1000;
const customersListCache = new BoundedTtlCache<any[]>({
  maxEntries: 16,
  defaultTtlMs: CUSTOMERS_LIST_CACHE_TTL,
  maxBytes: 4 * 1024 * 1024,
});

export const invalidateCustomersCache = () => {
  customersListCache.clear();
  invalidateOrderReadCaches('all');
};
import { hashPassword } from '../../utils/password';
import { normalizeEntityNameKey } from '../../utils/normalizeEntityName';
import { ImportOrderService } from '../import-orders/import-orders.service';
import { ProductService } from '../products/products.service';
import { VehicleService } from '../vehicles/vehicles.service';
import { DeliveryService } from '../delivery/delivery.service';
import {
  applyCustomerBinding,
  isCustomerOrderEditable,
  resolveCustomerOrderPolicy,
} from './customer-order-policy';

export class CustomerService {
  private static normalizePhoneKey(value?: string | null) {
    return (value || '').replace(/\D/g, '');
  }

  private static addCustomerIdentity(
    identityMap: Map<string, Set<string>>,
    identity: string,
    customerId: string,
  ) {
    if (!identity) return;
    const customerIds = identityMap.get(identity) || new Set<string>();
    customerIds.add(customerId);
    identityMap.set(identity, customerIds);
  }

  private static async filterCustomersWithoutOrdersLastMonth(customers: any[]) {
    if (customers.length === 0) return customers;

    const cutoffDate = format(subMonths(new Date(), 1), 'yyyy-MM-dd');
    const recentOrders: any[] = [];
    const pageSize = 1000;

    for (let from = 0; ; from += pageSize) {
      const to = from + pageSize - 1;
      const { data, error } = await supabaseService
        .from('import_orders')
        .select('id, customer_id, receiver_name, receiver_phone, selected_alias, order_date')
        .gte('order_date', cutoffDate)
        .is('deleted_at', null)
        .order('order_date', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to);

      if (error) throw error;
      recentOrders.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }

    const customerIds = new Set(customers.map((customer) => customer.id));
    const customerIdsByPhone = new Map<string, Set<string>>();
    const customerIdsByName = new Map<string, Set<string>>();

    for (const customer of customers) {
      this.addCustomerIdentity(customerIdsByPhone, this.normalizePhoneKey(customer.phone), customer.id);
      this.addCustomerIdentity(customerIdsByName, normalizeEntityNameKey(customer.name), customer.id);
      for (const alias of customer.aliases || []) {
        this.addCustomerIdentity(customerIdsByName, normalizeEntityNameKey(alias), customer.id);
      }
    }

    const activeCustomerIds = new Set<string>();
    const markIdentityMatches = (matches?: Set<string>) => {
      matches?.forEach((customerId) => activeCustomerIds.add(customerId));
    };

    for (const order of recentOrders) {
      if (order.customer_id && customerIds.has(order.customer_id)) {
        activeCustomerIds.add(order.customer_id);
        continue;
      }

      const phoneKey = this.normalizePhoneKey(order.receiver_phone);
      if (phoneKey) {
        const phoneMatches = customerIdsByPhone.get(phoneKey);
        if (phoneMatches?.size) {
          markIdentityMatches(phoneMatches);
          continue;
        }
      }

      const receiverNameKey = normalizeEntityNameKey(order.receiver_name || '');
      const selectedAliasKey = normalizeEntityNameKey(order.selected_alias || '');
      markIdentityMatches(customerIdsByName.get(receiverNameKey));
      markIdentityMatches(customerIdsByName.get(selectedAliasKey));
    }

    return customers.filter((customer) => !activeCustomerIds.has(customer.id));
  }

  private static sanitizeCustomerOrderPayload(payload: Record<string, unknown>) {
    const items = Array.isArray(payload.items)
      ? payload.items.map((rawItem) => {
          const item = rawItem && typeof rawItem === 'object' ? rawItem as Record<string, unknown> : {};
          return {
            product_id: item.product_id,
            product_name: item.product_name,
            package_type: item.package_type || item.product_name,
            item_note: item.item_note,
            weight_kg: item.weight_kg,
            quantity: item.quantity,
            unit_price: item.unit_price,
            image_url: item.image_url,
            image_urls: item.image_urls,
            payment_status: 'unpaid',
          };
        })
      : undefined;

    return {
      order_date: payload.order_date,
      order_time: payload.order_time,
      sender_name: payload.sender_name,
      receiver_name: payload.receiver_name,
      receiver_phone: payload.receiver_phone,
      receiver_address: payload.receiver_address,
      total_amount: payload.total_amount,
      is_custom_amount: payload.is_custom_amount,
      notes: payload.notes,
      receipt_image_url: payload.receipt_image_url,
      receipt_image_urls: payload.receipt_image_urls,
      selected_alias: payload.selected_alias,
      order_category: payload.order_category,
      ...(items ? { items } : {}),
    };
  }

  private static assertCustomerOrderItems(payload: Record<string, unknown>) {
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new Error('Vui lòng thêm ít nhất 1 mặt hàng');
    }

    const hasInvalidItem = payload.items.some((rawItem) => {
      if (!rawItem || typeof rawItem !== 'object') return true;
      const item = rawItem as Record<string, unknown>;
      const quantity = Number(item.quantity);
      const productId = typeof item.product_id === 'string' ? item.product_id.trim() : '';
      const productName = typeof item.product_name === 'string' ? item.product_name.trim() : '';
      const packageType = typeof item.package_type === 'string' ? item.package_type.trim() : '';
      return (!productId && !productName && !packageType) || !Number.isFinite(quantity) || quantity <= 0;
    });

    if (hasInvalidItem) {
      throw new Error('Mỗi dòng hàng cần có mặt hàng và số lượng lớn hơn 0');
    }
  }

  private static async getCustomerByUserIdOrThrow(userId: string) {
    const customer = await this.getByUserId(userId);
    if (!customer?.id) {
      throw new Error('Không tìm thấy khách hàng gắn với tài khoản hiện tại');
    }

    const policy = resolveCustomerOrderPolicy(customer.customer_type);
    if (!policy) {
      throw new Error('Loại khách hàng hiện tại chưa được phép tự tạo đơn');
    }

    return { customer, policy };
  }

  private static async findOwnedOrderById(orderId: string, customerId: string) {
    const loadOrder = async (tableName: 'import_orders' | 'vegetable_orders', orderCategory: 'standard' | 'vegetable') => {
      const { data, error } = await supabaseService
        .from(tableName)
        .select('id, status, admin_confirmed_at, customer_id, sender_id, deleted_at')
        .eq('id', orderId)
        .is('deleted_at', null)
        .or(`customer_id.eq.${customerId},sender_id.eq.${customerId}`)
        .maybeSingle();

      if (error && error.code !== 'PGRST116') throw error;
      if (!data) return null;

      return { ...data, order_category: orderCategory };
    };

    const importOrder = await loadOrder('import_orders', 'standard');
    if (importOrder) return importOrder;
    return loadOrder('vegetable_orders', 'vegetable');
  }

  private static buildCustomerListQuery(type?: string, isLoyal?: boolean) {
    let query = supabaseService.from('customers').select('*').is('deleted_at', null);
    if (type) {
      query = query.eq('customer_type', type);
    }
    if (isLoyal !== undefined) {
      query = query.eq('is_loyal', isLoyal);
    }
    return query.order('id', { ascending: true });
  }

  static async getAll(type?: string, isLoyal?: boolean, limit?: number, noOrdersLastMonth = false) {
    const cacheKey = `${type || 'all'}|${isLoyal === undefined ? 'any' : String(isLoyal)}|${limit || 'all'}|${noOrdersLastMonth ? '1' : '0'}`;
    return customersListCache.getOrSet(cacheKey, () =>
      withPgFallback(
        async () => {
          const clauses = ['c.deleted_at IS NULL'];
          const params: any[] = [];
          if (type) {
            params.push(type);
            clauses.push(`c.customer_type = ${params.length}`);
          }
          if (isLoyal !== undefined) {
            params.push(isLoyal);
            clauses.push(`c.is_loyal = ${params.length}`);
          }
          let sql = `SELECT c.* FROM public.customers c WHERE ${clauses.join(' AND ')} ORDER BY c.id ASC`;
          if (limit && limit > 0) {
            params.push(limit);
            sql += ` LIMIT ${params.length}`;
          }
          const { rows } = await pgQuery(sql, params);
          return noOrdersLastMonth
            ? this.filterCustomersWithoutOrdersLastMonth(rows)
            : rows;
        },
        async () => {
          if (!limit) {
            const { data, error } = await this.buildCustomerListQuery(type, isLoyal);
            if (error) throw error;
            return noOrdersLastMonth
              ? this.filterCustomersWithoutOrdersLastMonth(data || [])
              : data || [];
          }

          const customers: any[] = [];
          const pageSize = 1000;

          for (let from = 0; from < limit; from += pageSize) {
            const to = Math.min(from + pageSize, limit) - 1;
            const { data, error } = await this.buildCustomerListQuery(type, isLoyal).range(from, to);
            if (error) throw error;
            customers.push(...(data || []));
            if (!data || data.length < to - from + 1) break;
          }

          return noOrdersLastMonth
            ? this.filterCustomersWithoutOrdersLastMonth(customers)
            : customers;
        },
        'customers.getAll'
      )
    );
  }

  static async getVegetableReceiverCustomersBySender(senderId: string) {
    const { data, error } = await supabaseService
      .from('vegetable_orders')
      .select('id, customer_id, receiver_name, receiver_phone, receiver_address, total_amount, payment_status, created_at, customers:customers!vegetable_orders_customer_id_fkey(id, user_id, name, phone, address, customer_type, created_at, aliases)')
      .eq('sender_id', senderId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const customerMap = new Map<string, any>();

    for (const order of data || []) {
      const linkedCustomer = Array.isArray((order as any).customers) ? (order as any).customers[0] : (order as any).customers;
      const fallbackName = ((order as any).receiver_name || '').trim();
      const fallbackPhone = ((order as any).receiver_phone || '').trim();
      const fallbackAddress = ((order as any).receiver_address || '').trim();
      const key = linkedCustomer?.id || fallbackPhone || fallbackName;
      if (!key) continue;

      const current = customerMap.get(key) || {
        id: linkedCustomer?.id || key,
        user_id: linkedCustomer?.user_id || null,
        name: linkedCustomer?.name || fallbackName || 'Chưa có tên',
        phone: linkedCustomer?.phone || fallbackPhone || null,
        address: linkedCustomer?.address || fallbackAddress || null,
        customer_type: linkedCustomer?.customer_type || 'vegetable_receiver',
        aliases: linkedCustomer?.aliases || [],
        created_at: linkedCustomer?.created_at || (order as any).created_at,
        total_orders: 0,
        total_revenue: 0,
        debt: 0,
      };

      const amount = Number((order as any).total_amount || 0);
      current.total_orders += 1;
      current.total_revenue += amount;
      if ((order as any).payment_status !== 'paid') {
        current.debt += amount;
      }

      customerMap.set(key, current);
    }

    return Array.from(customerMap.values()).sort((a, b) => b.total_orders - a.total_orders || a.name.localeCompare(b.name, 'vi'));
  }
  static async getVegetableOrdersBySenderAndReceiver(senderId: string, receiverKey: string) {
    const decodedReceiverKey = decodeURIComponent(receiverKey).trim();
    let query = supabaseService
      .from('vegetable_orders')
      .select('*, customers:customers!vegetable_orders_customer_id_fkey(id, name, phone, address, aliases), sender_customers:customers!vegetable_orders_sender_id_fkey(id, name, phone), vegetable_order_items(*, products(*))')
      .eq('sender_id', senderId)
      .is('deleted_at', null)
      .order('order_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decodedReceiverKey)) {
      query = query.eq('customer_id', decodedReceiverKey);
    } else {
      query = query.or(`receiver_phone.eq.${decodedReceiverKey},receiver_name.eq.${decodedReceiverKey}`);
    }

    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map((order: any) => ({ ...order, order_category: 'vegetable' }));
  }
  static async bulkSetLoyal(customerIds: string[], isLoyal: boolean) {
    if (!customerIds || customerIds.length === 0) return [];
    
    const { data, error } = await supabaseService
      .from('customers')
      .update({ is_loyal: isLoyal })
      .in('id', customerIds)
      .select();
      
    if (error) throw error;
    invalidateCustomersCache();
    return data;
  }

  static async getDeliveryOrders(id: string) {
    const { data, error } = await supabaseService
      .from('delivery_orders')
      .select('*, import_orders!inner(id, deleted_at), delivery_vehicles(*, profiles:driver_id(full_name))')
      .eq('order_category', 'standard')
      .eq('import_orders.customer_id', id)
      .is('import_orders.deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(500);

    if (error) throw error;
    return data || [];
  }

  static async getMyDeliveryOrders(userId: string) {
    const { customer, policy } = await this.getCustomerByUserIdOrThrow(userId);
    const customerId = customer.id;
    const orderCategory = policy.orderCategory;
    const binding = policy.binding;
    const sourceTable = orderCategory === 'vegetable' ? 'vegetable_orders' : 'import_orders';
    const ownerColumn = binding === 'sender' ? 'sender_id' : 'customer_id';

    const d = new Date();
    d.setDate(d.getDate() - 7);
    const sinceDate = d.toISOString().split('T')[0];

    const sourceSelect =
      orderCategory === 'vegetable'
        ? 'vegetable_orders!inner(order_code, order_date, order_time, created_at, sender_name, sender_id, receiver_name, receiver_phone, customer_id, selected_alias, license_plate, driver_name, received_by, customers:customers!vegetable_orders_customer_id_fkey(name, phone), sender_customers:customers!vegetable_orders_sender_id_fkey(name, phone), total_amount, payment_status, profiles:profiles!received_by(full_name), receipt_image_url, receipt_image_urls, vegetable_order_items(id, image_url, image_urls, products(name)), deleted_at)'
        : 'import_orders!inner(order_code, order_date, order_time, created_at, sender_name, sender_id, receiver_name, receiver_phone, customer_id, selected_alias, is_return_to_sg, license_plate, driver_name, received_by, admin_confirmed_at, customers:customers!import_orders_customer_id_fkey(name, phone), sender_customers:customers!import_orders_sender_id_fkey(name, phone), total_amount, payment_status, profiles:profiles!received_by(full_name, role), receipt_image_url, receipt_image_urls, import_order_items(id, image_url, image_urls, products(name)), deleted_at)';

    const { data, error } = await supabaseService
      .from('delivery_orders')
      .select(`*, ${sourceSelect}, delivery_vehicles(*, profiles:profiles!delivery_vehicles_driver_id_fkey(full_name, phone), vehicles(license_plate, in_charge_id)), payment_collections(id, status, vehicle_id, delivery_vehicle_id, expected_amount, collected_amount, image_url)`)
      .eq('order_category', orderCategory)
      .eq(`${sourceTable}.${ownerColumn}`, customerId)
      .is(`${sourceTable}.deleted_at`, null)
      .or(`confirmed_at.gte.${sinceDate}T00:00:00,and(confirmed_at.is.null,created_at.gte.${sinceDate}T00:00:00)`)
      .order('created_at', { ascending: false })
      .limit(500);

    if (error) throw error;
    return data || [];
  }

  static async getMyDeliveryVehicles(userId: string) {
    const [{ policy }, vehicles] = await Promise.all([
      this.getCustomerByUserIdOrThrow(userId),
      VehicleService.getAll(),
    ]);
    const goodsCategory = policy.orderCategory === 'vegetable' ? 'vegetable' : 'grocery';

    return (vehicles || [])
      .filter((vehicle: any) => {
        if (!Array.isArray(vehicle.goods_categories) || vehicle.goods_categories.length === 0) return true;
        return vehicle.goods_categories.includes(goodsCategory);
      })
      .map((vehicle: any) => ({
        id: vehicle.id,
        license_plate: vehicle.license_plate,
        goods_categories: vehicle.goods_categories,
      }))
      .sort((a: any, b: any) => String(a.license_plate || '').localeCompare(String(b.license_plate || '')));
  }

  static async updateDeliveryOrderPrices(_customerId: string, updates: { deliveryOrderId: string, unitPrice: number }[]) {
    if (!updates || updates.length === 0) return [];
    invalidateOrderReadCaches('delivery');
    return withPgFallback(
      async () => {
        const ids = updates.map((u) => u.deliveryOrderId);
        const prices = updates.map((u) => u.unitPrice);
        const { rows } = await pgQuery(
          `UPDATE public.delivery_orders d
           SET unit_price = v.unit_price, price_confirmed = true
           FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::numeric[]) AS unit_price) v
           WHERE d.id = v.id
           RETURNING d.*`,
          [ids, prices]
        );
        return rows;
      },
      async () => {
        const results: any[] = [];
        for (let i = 0; i < updates.length; i += 6) {
          const chunk = updates.slice(i, i + 6);
          const batch = await Promise.all(
            chunk.map(async (update) => {
              const { data, error } = await supabaseService
                .from('delivery_orders')
                .update({ unit_price: update.unitPrice, price_confirmed: true })
                .eq('id', update.deliveryOrderId)
                .select();
              if (error) throw error;
              return data && data.length > 0 ? data[0] : null;
            })
          );
          for (const row of batch) if (row) results.push(row);
        }
        return results;
      },
      'customers.updateDeliveryOrderPrices'
    );
  }

  static async getById(id: string) {
    const { data, error } = await supabaseService
      .from('customers')
      .select('*')
      .eq('id', id)
      .is('deleted_at', null)
      .single();
    if (error) throw error;
    return data;
  }

  static async getByUserId(userId: string) {
    const { data, error } = await supabaseService
      .from('customers')
      .select('*')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .single();
    if (error && error.code !== 'PGRST116') throw error; // PGRST116 is no rows returned, which is fine
    return data;
  }

  static async getOrders(id: string) {
    const [stdRes, vegRes] = await Promise.all([
      supabaseService
        .from('import_orders')
        .select('*')
        .eq('customer_id', id)
        .is('deleted_at', null)
        .order('order_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseService
        .from('vegetable_orders')
        .select('*')
        .eq('customer_id', id)
        .is('deleted_at', null)
        .order('order_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(500),
    ]);
    if (stdRes.error) throw stdRes.error;
    if (vegRes.error) throw vegRes.error;

    const allData = [
      ...(stdRes.data || []).map((o) => ({ ...o, order_category: 'standard' })),
      ...(vegRes.data || []).map((o) => ({ ...o, order_category: 'vegetable' })),
    ];

    allData.sort((a, b) => new Date(b.order_date).getTime() - new Date(a.order_date).getTime() || new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return allData;
  }

  static async getMyOrders(userId: string) {
    const { customer } = await this.getCustomerByUserIdOrThrow(userId);
    const customerId = customer.id;

    const [stdRes, vegRes] = await Promise.all([
      supabaseService
        .from('import_orders')
        .select('*, import_order_items(*, products(*))')
        .is('deleted_at', null)
        .or(`customer_id.eq.${customerId},sender_id.eq.${customerId}`)
        .order('order_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseService
        .from('vegetable_orders')
        .select('*, vegetable_order_items(*, products(*))')
        .is('deleted_at', null)
        .or(`customer_id.eq.${customerId},sender_id.eq.${customerId}`)
        .order('order_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(500),
    ]);
    if (stdRes.error) throw stdRes.error;
    if (vegRes.error) throw vegRes.error;

    const allData = [
      ...(stdRes.data || []).map((order) => ({ ...order, order_category: 'standard' as const })),
      ...(vegRes.data || []).map((order) => {
        const mapped = { ...order, order_category: 'vegetable' as const };
        if (mapped.vegetable_order_items) {
          mapped.import_order_items = mapped.vegetable_order_items;
          delete mapped.vegetable_order_items;
        }
        return mapped;
      }),
    ];

    allData.sort(
      (a, b) =>
        new Date(b.order_date).getTime() - new Date(a.order_date).getTime() ||
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );

    return allData;
  }

  static async getMyOrderProducts(userId: string) {
    const { policy } = await this.getCustomerByUserIdOrThrow(userId);
    const products = await ProductService.getAll();
    return (products || []).filter((product: any) => {
      if (policy.orderCategory === 'vegetable') return product.category === 'vegetable';
      return product.category !== 'vegetable';
    });
  }

  static async createMyOrder(userId: string, payload: Record<string, unknown>) {
    const { customer, policy } = await this.getCustomerByUserIdOrThrow(userId);
    const sanitizedPayload = this.sanitizeCustomerOrderPayload(payload);
    this.assertCustomerOrderItems(sanitizedPayload);
    const requestedCategory = typeof sanitizedPayload.order_category === 'string' ? sanitizedPayload.order_category : undefined;

    if (requestedCategory && requestedCategory !== policy.orderCategory) {
      throw new Error('Bạn không thể tạo loại đơn hàng này');
    }

    const normalizedPayload = applyCustomerBinding(
      { ...sanitizedPayload, is_return_to_sg: policy.customerType === 'grocery_receiver' },
      customer,
      policy,
    );
    const createdOrder = await ImportOrderService.create(normalizedPayload, userId);
    return { ...createdOrder, order_category: policy.orderCategory };
  }

  static async updateMyOrder(userId: string, orderId: string, payload: Record<string, unknown>) {
    const { customer, policy } = await this.getCustomerByUserIdOrThrow(userId);

    const ownedOrder = await this.findOwnedOrderById(orderId, customer.id);
    if (!ownedOrder) {
      throw new Error('Không tìm thấy đơn hàng của bạn');
    }

    if (!isCustomerOrderEditable(ownedOrder)) {
      throw new Error('Chỉ được sửa đơn trước khi admin xác nhận');
    }

    const sanitizedPayload = this.sanitizeCustomerOrderPayload(payload);
    this.assertCustomerOrderItems(sanitizedPayload);

    const requestedCategory = typeof sanitizedPayload.order_category === 'string' ? sanitizedPayload.order_category : undefined;
    if (requestedCategory && requestedCategory !== ownedOrder.order_category) {
      throw new Error('Không thể thay đổi loại đơn hàng');
    }

    const normalizedPayload = applyCustomerBinding(
      {
        ...sanitizedPayload,
        order_category: ownedOrder.order_category,
        is_return_to_sg: policy.customerType === 'grocery_receiver',
      },
      customer,
      policy,
    );

    return ImportOrderService.update(orderId, normalizedPayload);
  }

  static async getExportOrders(id: string) {
    const { data, error } = await supabaseService
      .from('export_orders')
      .select('*')
      .eq('customer_id', id)
      .order('export_date', { ascending: false });
    if (error) throw error;
    return data;
  }

  static async getReceipts(id: string) {
    const { data, error } = await supabaseService
      .from('receipts')
      .select('*, profiles(full_name)')
      .eq('customer_id', id)
      .order('payment_date', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  }

  static async create(customerData: any) {
    const customerType = customerData.customer_type || 'retail';
    const nameKey = normalizeEntityNameKey(customerData.name);
    if (nameKey) {
      const { data: candidates, error: findErr } = await supabaseService
        .from('customers')
        .select('*')
        .eq('customer_type', customerType)
        .is('deleted_at', null);
      if (findErr) throw findErr;
      const existing = (candidates || []).find(
        (c: any) => normalizeEntityNameKey(c.name) === nameKey,
      );
      if (existing) return existing;
    }

    const { data, error } = await supabaseService.from('customers').insert(customerData).select().single();
    if (error) throw error;
    invalidateCustomersCache();
    return data;
  }

  static async update(
    id: string,
    payload: {
      name?: string;
      phone?: string | null;
      address?: string | null;
      latitude?: number | null;
      longitude?: number | null;
      customer_type?: 'retail' | 'wholesale' | 'grocery' | 'vegetable' | 'grocery_sender' | 'grocery_receiver' | 'vegetable_sender' | 'vegetable_receiver';
      aliases?: string[];
    }
  ) {
    const { data, error } = await supabaseService
      .from('customers')
      .update(payload)
      .eq('id', id)
      .is('deleted_at', null)
      .select('*')
      .single();

    if (error) throw error;
    invalidateCustomersCache();
    return data;
  }

  static async softDelete(id: string) {
    const { error } = await supabaseService
      .from('customers')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .is('deleted_at', null);

    if (error) throw error;
    invalidateCustomersCache();
  }

  static async softDeleteMany(ids: string[]) {
    const uniqueIds = Array.from(new Set(ids));
    const deletedAt = new Date().toISOString();
    const chunkSize = 100;

    for (let index = 0; index < uniqueIds.length; index += chunkSize) {
      const chunk = uniqueIds.slice(index, index + chunkSize);
      const { error } = await supabaseService
        .from('customers')
        .update({ deleted_at: deletedAt })
        .in('id', chunk)
        .is('deleted_at', null);

      if (error) throw error;
    }

    invalidateCustomersCache();
    return { deleted: uniqueIds.length };
  }

  static async updateDebtPayment(id: string, payload: { amount: number, payment_date?: string, payment_time?: string, collector_id?: string, notes?: string }, userId?: string) {
    const paymentDateStr = payload.payment_date || new Date().toISOString().split('T')[0];
    const createdBy = payload.collector_id || userId;
    
    // Combine datetime to TIMESTAMPTZ (assuming +07:00 or system timezone)
    let paymentTimestampStr = paymentDateStr;
    if (payload.payment_time) {
      paymentTimestampStr = `${paymentDateStr}T${payload.payment_time}:00+07:00`;
    }
    
    // Call the atomic RPC function that handles receipt creation, ledger, and FIFO distribution
    const { data, error } = await supabaseService.rpc('handle_customer_payment_fifo_atomic', {
      p_customer_id: id,
      p_amount: payload.amount,
      p_payment_date: paymentTimestampStr,
      p_notes: payload.notes || '',
      p_created_by: createdBy
    });

    if (error) throw error;
    invalidateCustomersCache();
    return { success: true, data };
  }

  static async createCustomerAccount(
    customerId: string,
    payload: { email?: string; phone?: string; password?: string; fullName?: string },
  ) {
    const { data: customer, error: customerError } = await supabaseService
      .from('customers')
      .select('id, name, phone, user_id, deleted_at')
      .eq('id', customerId)
      .is('deleted_at', null)
      .single();

    if (customerError) throw customerError;
    if (!customer) throw new Error('Không tìm thấy khách hàng');
    if (customer.user_id) throw new Error('Khách hàng này đã có tài khoản');

    const phone = (payload.phone || customer.phone || '').trim();
    if (!phone) throw new Error('Vui lòng nhập số điện thoại đăng nhập');

    const id = randomUUID();
    const emailLower = payload.email?.trim().toLowerCase() || null;
    const password_hash = await hashPassword(payload.password || 'ResetPassword123');

    const { error: profileError } = await supabaseService.from('profiles').insert({
      id,
      full_name: payload.fullName?.trim() || customer.name,
      role: 'customer',
      phone,
      email: emailLower,
      personal_email: emailLower,
      password_hash,
    });

    if (profileError) throw profileError;

    const { error: linkError } = await supabaseService.from('customers').update({ user_id: id }).eq('id', customerId);

    if (linkError) throw linkError;

    const { data: customerRole } = await supabaseService
      .from('app_roles')
      .select('id')
      .eq('role_key', 'customer')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    if (customerRole?.id) {
      const { error: roleError } = await supabaseService
        .from('app_user_roles')
        .insert({ user_id: id, role_id: customerRole.id });
      if (roleError) throw roleError;
    }

    invalidateCustomersCache();
    return { id };
  }

  static async merge(sourceId: string, targetId: string, mergedBy: string) {
    const { data, error } = await supabaseService.rpc('merge_customers_atomic', {
      p_source_id: sourceId,
      p_target_id: targetId,
      p_merged_by: mergedBy,
    });

    if (error) throw error;
    invalidateCustomersCache();
    return data;
  }

  static async undoMerge(mergeId: string, undoneBy: string) {
    const { data, error } = await supabaseService.rpc('undo_customer_merge', {
      p_merge_id: mergeId,
      p_undone_by: undoneBy,
    });

    if (error) throw error;
    invalidateCustomersCache();
    return data;
  }
}
