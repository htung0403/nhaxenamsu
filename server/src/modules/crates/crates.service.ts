import { env } from '../../config/env';
import { supabaseService } from '../../config/supabase';
import { zaloService } from '../notifications/zalo.service';
import { logger } from '../../utils/logger';
import { DeliveryNoteGenerator, type CrateReceiptNoteData } from '../../utils/deliveryNoteGenerator';
import type { UserPayload } from '../../types';

export type CrateRole = 'sender' | 'receiver';
export type CrateReceiptType = 'intake' | 'allocation' | 'delivery';

type CrateHistoryFilters = {
  startDate?: string;
  endDate?: string;
};

type NotifyTarget = {
  customerId: string;
  name?: string | null;
  phone?: string | null;
};

type NotifyOptions = {
  type: CrateReceiptType;
  transactionId: string;
  target: NotifyTarget;
  caption: string;
  triggeredBy?: string | null;
  receiptImage?: CrateReceiptNoteData;
};

type NotificationAttachment = {
  data: Buffer;
  filename: `${string}.${string}`;
  metadata: { totalSize: number; width?: number; height?: number };
};

type CrateDeliveryVehicle = {
  id: string;
  license_plate: string;
  driver_id?: string | null;
  in_charge_id?: string | null;
  profiles?: { full_name?: string | null } | null;
  responsible_profile?: { full_name?: string | null } | null;
};

const receiptTokenDate = 'receipt';
const defaultCrateDeliveryLicensePlate = 'Tới Chành Lấy';

export class CratesService {
  private static buildPublicLink(type: CrateReceiptType, transactionId: string) {
    const token = zaloService.generatePublicToken(`crate-${type}`, transactionId, receiptTokenDate);
    return `${env.CLIENT_URL.replace(/\/+$/, '')}/public/crates/${type}/${transactionId}/${token}`;
  }

  static verifyReceiptToken(type: string, transactionId: string, token: string) {
    return zaloService.verifyPublicToken(`crate-${type}`, transactionId, receiptTokenDate, token);
  }

  private static async getCustomer(customerId: string) {
    const { data, error } = await supabaseService
      .from('customers')
      .select('id, name, phone, address')
      .eq('id', customerId)
      .single();
    if (error) throw error;
    return data;
  }

  private static async getProfileName(userId?: string | null) {
    if (!userId) return null;
    const { data, error } = await supabaseService
      .from('profiles')
      .select('full_name')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      logger.warn('[CratesService] Failed to load profile name:', error);
      return null;
    }
    return data?.full_name || null;
  }

  private static async hydrateDeliveryProfiles<T extends Record<string, any>>(deliveries: T[]) {
    const profileIds = Array.from(new Set(deliveries
      .flatMap((delivery) => [delivery.driver_id, delivery.confirmed_by])
      .filter(Boolean)));
    if (profileIds.length === 0) return deliveries;

    const { data, error } = await supabaseService
      .from('profiles')
      .select('id, full_name')
      .in('id', profileIds);
    if (error) throw error;

    const profilesById = new Map((data || []).map((profile: any) => [profile.id, profile]));
    return deliveries.map((delivery) => ({
      ...delivery,
      driver: delivery.driver_id ? profilesById.get(delivery.driver_id) || null : null,
      confirmer: delivery.confirmed_by ? profilesById.get(delivery.confirmed_by) || null : null,
    }));
  }

  private static async hydrateDeliveryProfile<T extends Record<string, any>>(delivery: T | null) {
    if (!delivery) return delivery;
    const [hydrated] = await this.hydrateDeliveryProfiles([delivery]);
    return hydrated;
  }

  private static async getDeliveryVehicle(vehicleId: string): Promise<CrateDeliveryVehicle> {
    const { data, error } = await supabaseService
      .from('vehicles')
      .select('id, license_plate, driver_id, in_charge_id, profiles:profiles!vehicles_driver_id_fkey(full_name), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name)')
      .eq('id', vehicleId)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('Không tìm thấy xe giao két');
    return data as CrateDeliveryVehicle;
  }

  private static async getOrCreateDefaultDeliveryVehicle(): Promise<CrateDeliveryVehicle> {
    const { data: existing, error: existingError } = await supabaseService
      .from('vehicles')
      .select('id, license_plate, driver_id, in_charge_id, profiles:profiles!vehicles_driver_id_fkey(full_name), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name)')
      .eq('license_plate', defaultCrateDeliveryLicensePlate)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) return existing as CrateDeliveryVehicle;

    const { data: created, error: createError } = await supabaseService
      .from('vehicles')
      .insert({
        license_plate: defaultCrateDeliveryLicensePlate,
        vehicle_type: 'pickup_point',
        goods_categories: ['vegetable'],
        status: 'available',
      })
      .select('id, license_plate, driver_id, in_charge_id, profiles:profiles!vehicles_driver_id_fkey(full_name), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name)')
      .single();

    if (createError) {
      const { data: fallback, error: fallbackError } = await supabaseService
        .from('vehicles')
        .select('id, license_plate, driver_id, in_charge_id, profiles:profiles!vehicles_driver_id_fkey(full_name), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name)')
        .eq('license_plate', defaultCrateDeliveryLicensePlate)
        .maybeSingle();
      if (fallbackError) throw fallbackError;
      if (fallback) return fallback as CrateDeliveryVehicle;
      throw createError;
    }

    return created as CrateDeliveryVehicle;
  }

  private static isDriverOrLoaderRole(role?: string | null) {
    const normalizedRole = (role || '').toLowerCase();
    return normalizedRole === 'driver' ||
      normalizedRole.includes('driver') ||
      normalizedRole.includes('tai_xe') ||
      normalizedRole.includes('tài xế') ||
      normalizedRole.includes('lo_xe') ||
      normalizedRole.includes('lơ xe');
  }

  private static userCanDeliverWithVehicle(user: UserPayload | undefined, vehicle: CrateDeliveryVehicle) {
    if (!user || !this.isDriverOrLoaderRole(user.role)) return true;
    return vehicle.driver_id === user.id ||
      vehicle.in_charge_id === user.id ||
      vehicle.profiles?.full_name === user.full_name ||
      vehicle.responsible_profile?.full_name === user.full_name;
  }

  private static isAdminRole(role?: string | null) {
    return role === 'admin' || role === 'manager';
  }

  private static formatNoteDateTime(value?: string | null) {
    const date = value ? new Date(value) : new Date();
    return date.toLocaleString('vi-VN', { timeZone: 'Asia/Bangkok', hour12: false });
  }

  private static formatNoteTime(value?: string | null) {
    const date = value ? new Date(value) : new Date();
    return date.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Bangkok', hour12: false });
  }

  private static formatSenderBalance(value?: number | null) {
    const balance = Number(value || 0);
    return balance < 0 ? 'Nợ ' + Math.abs(balance) + ' két' : balance + ' két';
  }

  private static formatSenderAvailableBalance(value?: number | null) {
    return Math.max(Number(value || 0), 0) + ' két';
  }

  private static formatSenderDebt(value?: number | null) {
    return Math.max(-Number(value || 0), 0) + ' két';
  }

  private static buildIntakeReceiptImage(record: any): CrateReceiptNoteData {
    const createdAt = record.created_at;
    return {
      title: 'Phiếu nhập két',
      customerName: record.sender?.name || '-',
      date: this.formatNoteDateTime(createdAt),
      staffName: record.creator?.full_name || 'Quản trị viên',
      receiptType: 'Nhập két',
      rows: [{
        time: this.formatNoteTime(createdAt),
        quantity: record.quantity,
        content: record.notes || '-',
        partner: record.sender?.name || '-',
        balance: this.formatSenderAvailableBalance(record.sender_balance_after),
        debt: this.formatSenderDebt(record.sender_balance_after),
        note: record.notes || '-',
      }],
    };
  }

  private static buildAllocationReceiptImage(record: any, target: 'sender' | 'receiver'): CrateReceiptNoteData {
    const createdAt = record.created_at;
    const isReceiver = target === 'receiver';
    return {
      title: isReceiver ? 'Phiếu nhận két' : 'Phiếu chia két',
      customerName: (isReceiver ? record.receiver?.name : record.sender?.name) || '-',
      date: this.formatNoteDateTime(createdAt),
      staffName: record.creator?.full_name || 'Quản trị viên',
      receiptType: isReceiver ? 'Nhận két' : 'Chia két',
      rows: [{
        time: this.formatNoteTime(createdAt),
        quantity: record.quantity,
        content: record.notes || '-',
        partner: isReceiver ? record.sender?.name || '-' : record.receiver?.name || '-',
        balance: isReceiver
          ? `${record.receiver_pending_after} két`
          : this.formatSenderAvailableBalance(record.sender_balance_after),
        debt: isReceiver ? `${Number(record.receiver_debt_after || 0) + Number(record.debt_applied || 0)} két` : this.formatSenderDebt(record.sender_balance_after),
        note: isReceiver ? `Tăng chờ ${record.pending_added} két` : `Bù nợ ${record.debt_applied} két`,
      }],
    };
  }

  private static buildDeliveryReceiptImage(record: any): CrateReceiptNoteData {
    const deliveredAt = record.delivered_at || record.created_at;
    return {
      title: 'Phiếu giao két',
      customerName: record.receiver?.name || '-',
      date: this.formatNoteDateTime(deliveredAt),
      staffName: record.driver?.full_name || 'Tài xế',
      receiptType: `Xe: ${record.vehicle?.license_plate || '-'}`,
      rows: [{
        time: this.formatNoteTime(deliveredAt),
        quantity: record.quantity,
        content: 'Giao két',
        partner: record.receiver?.name || '-',
        balance: `${record.receiver_pending_after} két`,
        debt: `${record.receiver_debt_after} két`,
        note: record.notes || (record.debt_created > 0 ? `Nợ phát sinh ${record.debt_created} két` : '-'),
      }],
    };
  }

  private static async buildReceiptAttachment(type: CrateReceiptType, transactionId: string, receiptImage?: CrateReceiptNoteData): Promise<NotificationAttachment[]> {
    if (!receiptImage) return [];
    try {
      const pngBuffer = await DeliveryNoteGenerator.generateCrateReceiptPng(receiptImage);
      return [{
        data: pngBuffer,
        filename: `phieu-ket-${type}-${transactionId}.png`,
        metadata: { totalSize: pngBuffer.length },
      }];
    } catch (error) {
      logger.warn('[CratesService] Failed to generate crate receipt image:', error);
      return [];
    }
  }

  private static async logAndSendNotification(options: NotifyOptions) {
    const publicLink = this.buildPublicLink(options.type, options.transactionId);
    const phone = options.target.phone || null;
    let status: 'sent' | 'failed' | 'skipped' = 'skipped';
    let errorMessage: string | null = null;
    let messageId: string | null = null;

    if (!phone) {
      errorMessage = 'Khách hàng chưa có số điện thoại';
    } else {
      try {
        const attachments = await this.buildReceiptAttachment(options.type, options.transactionId, options.receiptImage);
        const result = await zaloService.sendImageMessage({
          recipientPhone: phone,
          imageUrls: [],
          attachments,
          caption: `${options.caption}\n\nXem phiếu: ${publicLink}`,
        });
        status = result.success ? 'sent' : 'failed';
        errorMessage = result.error || null;
        messageId = result.messageId || null;
      } catch (error: any) {
        status = 'failed';
        errorMessage = error?.message || String(error);
        logger.error('[CratesService] Zalo send failed:', error);
      }
    }

    const { data, error } = await supabaseService
      .from('crate_notification_logs')
      .insert({
        transaction_type: options.type,
        transaction_id: options.transactionId,
        target_customer_id: options.target.customerId,
        target_name: options.target.name || null,
        target_phone: phone,
        public_link: publicLink,
        status,
        error_message: errorMessage,
        message_id: messageId,
        triggered_by: options.triggeredBy || null,
      })
      .select('*')
      .single();

    if (error) {
      logger.error('[CratesService] Failed to log notification:', error);
      return { status, error_message: errorMessage, message_id: messageId, public_link: publicLink };
    }

    return data;
  }

  static async listAccounts(role?: CrateRole) {
    let query = supabaseService
      .from('crate_accounts')
      .select('*, customer:customers!crate_accounts_customer_id_fkey(id, name, phone, address, customer_type)')
      .order('updated_at', { ascending: false });

    if (role === 'sender') query = query.eq('is_sender', true);
    if (role === 'receiver') query = query.eq('is_receiver', true);

    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    return rows;
  }

  static async setRoles(customerIds: string[], role: CrateRole, enabled: boolean) {
    const uniqueIds = Array.from(new Set(customerIds));
    const rows = uniqueIds.map((customerId) => ({
      customer_id: customerId,
      is_sender: role === 'sender' ? enabled : false,
      is_receiver: role === 'receiver' ? enabled : false,
      updated_at: new Date().toISOString(),
    }));

    const nowIso = new Date().toISOString();
    const { data: existingAccounts, error: existingErr } = await supabaseService
      .from('crate_accounts')
      .select('customer_id, is_sender, is_receiver')
      .in('customer_id', uniqueIds);
    if (existingErr) throw existingErr;

    const existingMap = new Map<string, { is_sender: boolean; is_receiver: boolean }>();
    for (const acc of existingAccounts || []) {
      existingMap.set(acc.customer_id, { is_sender: Boolean(acc.is_sender), is_receiver: Boolean(acc.is_receiver) });
    }

    const upsertPayloads = uniqueIds.map((customerId) => {
      const prev = existingMap.get(customerId);
      return {
        customer_id: customerId,
        is_sender: role === 'sender' ? enabled : (prev?.is_sender ?? false),
        is_receiver: role === 'receiver' ? enabled : (prev?.is_receiver ?? false),
        updated_at: nowIso,
      };
    });

    const { error } = await supabaseService
      .from('crate_accounts')
      .upsert(upsertPayloads, { onConflict: 'customer_id' });
    if (error) throw error;

    return { updated: uniqueIds.length, role, enabled, rows };
  }

  static async createIntake(payload: { sender_customer_id: string; quantity: number; notes?: string | null }, userId?: string) {
    const { data, error } = await supabaseService.rpc('crate_record_intake', {
      p_sender_customer_id: payload.sender_customer_id,
      p_quantity: payload.quantity,
      p_notes: payload.notes || null,
      p_created_by: userId || null,
    });
    if (error) throw error;

    const [sender, staffName] = await Promise.all([
      this.getCustomer(payload.sender_customer_id),
      this.getProfileName(userId),
    ]);
    const createdAt = data.intake?.created_at;
    const notification = await this.logAndSendNotification({
      type: 'intake',
      transactionId: data.intake.id,
      target: { customerId: sender.id, name: sender.name, phone: sender.phone },
      caption: `Phiếu nhập két: ${sender.name} gửi ${payload.quantity} két. Số dư két: ${this.formatSenderBalance(data.account.sender_balance)}.`,
      triggeredBy: userId,
      receiptImage: {
        title: 'Phiếu nhập két',
        customerName: sender.name,
        date: this.formatNoteDateTime(createdAt),
        staffName: staffName || 'Quản trị viên',
        receiptType: 'Nhập két',
        rows: [{
          time: this.formatNoteTime(createdAt),
          quantity: payload.quantity,
          content: payload.notes || '-',
          partner: sender.name,
          balance: this.formatSenderAvailableBalance(data.account.sender_balance),
          debt: this.formatSenderDebt(data.account.sender_balance),
          note: payload.notes || '-',
        }],
      },
    });

    return { ...data, notification };
  }

  static async createAllocation(payload: { sender_customer_id: string; receiver_customer_id: string; quantity: number; notes?: string | null }, userId?: string) {
    const { data, error } = await supabaseService.rpc('crate_record_allocation', {
      p_sender_customer_id: payload.sender_customer_id,
      p_receiver_customer_id: payload.receiver_customer_id,
      p_quantity: payload.quantity,
      p_notes: payload.notes || null,
      p_created_by: userId || null,
    });
    if (error) throw error;

    const [sender, receiver, staffName] = await Promise.all([
      this.getCustomer(payload.sender_customer_id),
      this.getCustomer(payload.receiver_customer_id),
      this.getProfileName(userId),
    ]);
    const createdAt = data.allocation?.created_at;
    const [senderNotification, receiverNotification] = await Promise.all([
      this.logAndSendNotification({
      type: 'allocation',
      transactionId: data.allocation.id,
      target: { customerId: sender.id, name: sender.name, phone: sender.phone },
      caption: `Phiếu chia két: đã chia ${payload.quantity} két từ ${sender.name} cho ${receiver.name}. Số dư két: ${this.formatSenderBalance(data.sender_account.sender_balance)}.`,
      triggeredBy: userId,
      receiptImage: {
        title: 'Phiếu chia két',
        customerName: sender.name,
        date: this.formatNoteDateTime(createdAt),
        staffName: staffName || 'Quản trị viên',
        receiptType: 'Chia két',
        rows: [{
          time: this.formatNoteTime(createdAt),
          quantity: payload.quantity,
          content: payload.notes || '-',
          partner: receiver.name,
          balance: this.formatSenderBalance(data.sender_account.sender_balance),
          note: `Bù nợ ${data.allocation.debt_applied} két`,
        }],
      },
    }),
      this.logAndSendNotification({
      type: 'allocation',
      transactionId: data.allocation.id,
      target: { customerId: receiver.id, name: receiver.name, phone: receiver.phone },
      caption: `Phiếu nhận két: ${receiver.name} được chia ${payload.quantity} két từ ${sender.name}. Chờ giao: ${data.receiver_account.receiver_pending}, nợ két: ${data.receiver_account.receiver_debt}.`,
      triggeredBy: userId,
      receiptImage: {
        title: 'Phiếu nhận két',
        customerName: receiver.name,
        date: this.formatNoteDateTime(createdAt),
        staffName: staffName || 'Quản trị viên',
        receiptType: 'Nhận két',
        rows: [{
          time: this.formatNoteTime(createdAt),
          quantity: payload.quantity,
          content: payload.notes || '-',
          partner: sender.name,
          balance: `${data.receiver_account.receiver_pending} két`,
          note: `Tăng chờ ${data.allocation.pending_added} két`,
        }],
      },
    }),
    ]);

    return { ...data, notifications: [senderNotification, receiverNotification] };
  }

  static async listDeliveries(filters: { status?: 'pending' | 'confirmed' } = {}) {
    let query = supabaseService
      .from('crate_deliveries')
      .select('*, receiver:customers!crate_deliveries_receiver_customer_id_fkey(id, name, phone, address), vehicle:vehicles!crate_deliveries_vehicle_id_fkey(id, license_plate)')
      .order('created_at', { ascending: false })
      .limit(200);

    if (filters.status) query = query.eq('status', filters.status);

    const { data, error } = await query;
    if (error) throw error;
    return this.hydrateDeliveryProfiles(data || []);
  }

  static async createDelivery(payload: { receiver_customer_id: string; quantity: number; notes?: string | null; image_urls?: string[]; vehicle_id?: string | null; delivered_at?: string }, user?: UserPayload) {
    const vehicle = payload.vehicle_id
      ? await this.getDeliveryVehicle(payload.vehicle_id)
      : await this.getOrCreateDefaultDeliveryVehicle();
    if (payload.vehicle_id && !this.userCanDeliverWithVehicle(user, vehicle)) {
      throw new Error('Bạn chỉ được giao két bằng xe mình phụ trách');
    }
    const deliveryDriverId = vehicle.driver_id || vehicle.in_charge_id || null;

    const { data: account, error: accountError } = await supabaseService
      .from('crate_accounts')
      .select('receiver_pending, receiver_debt')
      .eq('customer_id', payload.receiver_customer_id)
      .maybeSingle();
    if (accountError) throw accountError;

    const pendingBefore = Number(account?.receiver_pending || 0);
    const receiverDebt = Number(account?.receiver_debt || 0);

    const { data: delivery, error } = await supabaseService
      .from('crate_deliveries')
      .insert({
        receiver_customer_id: payload.receiver_customer_id,
        quantity: payload.quantity,
        pending_before: pendingBefore,
        debt_created: 0,
        receiver_pending_after: pendingBefore,
        receiver_debt_after: receiverDebt,
        notes: payload.notes || null,
        image_urls: payload.image_urls || [],
        driver_id: deliveryDriverId,
        vehicle_id: vehicle.id,
        delivered_at: payload.delivered_at || new Date().toISOString(),
        status: 'pending',
      })
      .select('*, receiver:customers!crate_deliveries_receiver_customer_id_fkey(id, name, phone, address), vehicle:vehicles!crate_deliveries_vehicle_id_fkey(id, license_plate)')
      .single();
    if (error) throw error;

    return { delivery: await this.hydrateDeliveryProfile(delivery), pending_admin_confirmation: true };
  }

  static async confirmDelivery(deliveryId: string, user?: UserPayload) {
    if (!this.isAdminRole(user?.role)) throw new Error('Chỉ quản trị viên được xác nhận phiếu giao két');

    const { data, error } = await supabaseService.rpc('crate_confirm_delivery', {
      p_delivery_id: deliveryId,
      p_admin_id: user?.id || null,
    });
    if (error) throw error;

    const delivery = data.delivery;
    const [receiver, vehicle, driverName] = await Promise.all([
      this.getCustomer(delivery.receiver_customer_id),
      this.getDeliveryVehicle(delivery.vehicle_id),
      this.getProfileName(delivery.driver_id),
    ]);
    const deliveredAt = delivery.delivered_at || delivery.created_at;
    const notification = await this.logAndSendNotification({
      type: 'delivery',
      transactionId: delivery.id,
      target: { customerId: receiver.id, name: receiver.name, phone: receiver.phone },
      caption: `Phiếu giao két: đã giao ${delivery.quantity} két cho ${receiver.name}. Chờ giao còn: ${data.receiver_account.receiver_pending}, nợ két: ${data.receiver_account.receiver_debt}.`,
      triggeredBy: user?.id,
      receiptImage: {
        title: 'Phiếu giao két',
        customerName: receiver.name,
        date: this.formatNoteDateTime(deliveredAt),
        staffName: driverName || vehicle.profiles?.full_name || vehicle.responsible_profile?.full_name || 'Tài xế',
        receiptType: `Xe: ${vehicle.license_plate || '-'}`,
        rows: [{
          time: this.formatNoteTime(deliveredAt),
          quantity: delivery.quantity,
          content: 'Giao két',
          partner: receiver.name,
          balance: `${data.receiver_account.receiver_pending} két`,
          debt: `${data.receiver_account.receiver_debt} két`,
          note: delivery.notes || (delivery.debt_created > 0 ? `Nợ phát sinh ${delivery.debt_created} két` : '-'),
        }],
      },
    });

    return { ...data, notification };
  }

  static async revertDeliveries(deliveryIds: string[], user?: UserPayload) {
    if (!this.isAdminRole(user?.role)) throw new Error('Chỉ quản trị viên được hoàn tác giao két');
    const uniqueIds = Array.from(new Set(deliveryIds.filter(Boolean)));
    if (uniqueIds.length === 0) throw new Error('Vui lòng chọn phiếu giao két cần hoàn tác');

    const { data: deliveries, error: deliveryError } = await supabaseService
      .from('crate_deliveries')
      .select('id, receiver_customer_id, quantity, debt_created, status')
      .in('id', uniqueIds);
    if (deliveryError) throw deliveryError;
    if (!deliveries || deliveries.length === 0) throw new Error('Không tìm thấy phiếu giao két cần hoàn tác');
    if (deliveries.some((delivery: any) => delivery.status && delivery.status !== 'confirmed')) throw new Error('Chỉ được hoàn tác phiếu giao két đã xác nhận');

    const totalsByReceiver = deliveries.reduce<Record<string, { pending: number; debt: number }>>((acc, delivery: any) => {
      const debtCreated = Number(delivery.debt_created || 0);
      const quantity = Number(delivery.quantity || 0);
      const key = delivery.receiver_customer_id;
      if (!acc[key]) acc[key] = { pending: 0, debt: 0 };
      acc[key].pending += Math.max(quantity - debtCreated, 0);
      acc[key].debt += debtCreated;
      return acc;
    }, {});

    for (const [customerId, totals] of Object.entries(totalsByReceiver)) {
      const { data: account, error: accountError } = await supabaseService
        .from('crate_accounts')
        .select('receiver_pending, receiver_debt')
        .eq('customer_id', customerId)
        .maybeSingle();
      if (accountError) throw accountError;
      if (!account) throw new Error('Không tìm thấy tài khoản két của khách nhận');

      const { error: updateError } = await supabaseService
        .from('crate_accounts')
        .update({
          receiver_pending: Number(account.receiver_pending || 0) + totals.pending,
          receiver_debt: Math.max(Number(account.receiver_debt || 0) - totals.debt, 0),
          updated_at: new Date().toISOString(),
        })
        .eq('customer_id', customerId);
      if (updateError) throw updateError;
    }

    const { error: deleteError } = await supabaseService
      .from('crate_deliveries')
      .delete()
      .in('id', deliveries.map((delivery: any) => delivery.id));
    if (deleteError) throw deleteError;

    return { reverted_count: deliveries.length };
  }

  static async getHistory(customerId?: string, filters: CrateHistoryFilters = {}) {
    const defaultStartDate = new Date();
    defaultStartDate.setDate(defaultStartDate.getDate() - 6);
    defaultStartDate.setHours(0, 0, 0, 0);

    const fromDate = filters.startDate ? this.getDateBoundary(filters.startDate, 'start') : defaultStartDate;
    const toDate = filters.endDate ? this.getDateBoundary(filters.endDate, 'end') : new Date();

    if (fromDate > toDate) throw new Error('Ngày bắt đầu không được lớn hơn ngày kết thúc');

    const intakesQuery = supabaseService
      .from('crate_intakes')
      .select('*, sender:customers!crate_intakes_sender_customer_id_fkey(id, name, phone), creator:profiles!crate_intakes_created_by_fkey(id, full_name)')
      .gte('created_at', fromDate.toISOString())
      .lte('created_at', toDate.toISOString())
      .order('created_at', { ascending: false })
      .limit(100);
    const allocationsQuery = supabaseService
      .from('crate_allocations')
      .select('*, sender:customers!crate_allocations_sender_customer_id_fkey(id, name, phone), receiver:customers!crate_allocations_receiver_customer_id_fkey(id, name, phone), creator:profiles!crate_allocations_created_by_fkey(id, full_name)')
      .gte('created_at', fromDate.toISOString())
      .lte('created_at', toDate.toISOString())
      .order('created_at', { ascending: false })
      .limit(100);
    const deliveriesQuery = supabaseService
      .from('crate_deliveries')
      .select('*, receiver:customers!crate_deliveries_receiver_customer_id_fkey(id, name, phone), vehicle:vehicles!crate_deliveries_vehicle_id_fkey(id, license_plate)')
      .gte('created_at', fromDate.toISOString())
      .lte('created_at', toDate.toISOString())
      .eq('status', 'confirmed')
      .order('created_at', { ascending: false })
      .limit(100);

    const [intakes, allocations, deliveries] = await Promise.all([
      customerId ? intakesQuery.eq('sender_customer_id', customerId) : intakesQuery,
      customerId ? allocationsQuery.or(`sender_customer_id.eq.${customerId},receiver_customer_id.eq.${customerId}`) : allocationsQuery,
      customerId ? deliveriesQuery.eq('receiver_customer_id', customerId) : deliveriesQuery,
    ]);

    if (intakes.error) throw intakes.error;
    if (allocations.error) throw allocations.error;
    if (deliveries.error) throw deliveries.error;

    return { intakes: intakes.data || [], allocations: allocations.data || [], deliveries: await this.hydrateDeliveryProfiles(deliveries.data || []) };
  }

  private static getDateBoundary(value: string, boundary: 'start' | 'end') {
    const [year, month, day] = value.split('-').map(Number);
    return boundary === 'start'
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day, 23, 59, 59, 999);
  }

  static async getReceipt(type: CrateReceiptType, transactionId: string) {
    if (type === 'intake') {
      const { data, error } = await supabaseService
        .from('crate_intakes')
        .select('*, sender:customers!crate_intakes_sender_customer_id_fkey(id, name, phone, address), creator:profiles!crate_intakes_created_by_fkey(id, full_name)')
        .eq('id', transactionId)
        .single();
      if (error) throw error;
      return { type, record: data };
    }

    if (type === 'allocation') {
      const { data, error } = await supabaseService
        .from('crate_allocations')
        .select('*, sender:customers!crate_allocations_sender_customer_id_fkey(id, name, phone, address), receiver:customers!crate_allocations_receiver_customer_id_fkey(id, name, phone, address), creator:profiles!crate_allocations_created_by_fkey(id, full_name)')
        .eq('id', transactionId)
        .single();
      if (error) throw error;
      return { type, record: data };
    }

    const { data, error } = await supabaseService
      .from('crate_deliveries')
      .select('*, receiver:customers!crate_deliveries_receiver_customer_id_fkey(id, name, phone, address), vehicle:vehicles!crate_deliveries_vehicle_id_fkey(id, license_plate)')
      .eq('id', transactionId)
      .single();
    if (error) throw error;
    return { type, record: await this.hydrateDeliveryProfile(data) };
  }

  static async resendNotification(type: CrateReceiptType, transactionId: string, targetCustomerId?: string, userId?: string) {
    const receipt = await this.getReceipt(type, transactionId);
    const record: any = receipt.record;
    let target: NotifyTarget;
    let caption: string;

    if (type === 'intake') {
      target = { customerId: record.sender.id, name: record.sender.name, phone: record.sender.phone };
      caption = `Phiếu nhập két: ${record.sender.name} gửi ${record.quantity} két.`;
    } else if (type === 'allocation') {
      if (!targetCustomerId) {
        const senderNotification = await this.logAndSendNotification({
          type,
          transactionId,
          target: { customerId: record.sender.id, name: record.sender.name, phone: record.sender.phone },
          caption: `Phiếu chia két: đã chia ${record.quantity} két từ ${record.sender.name} cho ${record.receiver.name}.`,
          triggeredBy: userId,
          receiptImage: this.buildAllocationReceiptImage(record, 'sender'),
        });
        const receiverNotification = await this.logAndSendNotification({
          type,
          transactionId,
          target: { customerId: record.receiver.id, name: record.receiver.name, phone: record.receiver.phone },
          caption: `Phiếu nhận két: ${record.receiver.name} được chia ${record.quantity} két từ ${record.sender.name}.`,
          triggeredBy: userId,
          receiptImage: this.buildAllocationReceiptImage(record, 'receiver'),
        });
        return [senderNotification, receiverNotification];
      }

      const isReceiver = targetCustomerId === record.receiver.id;
      const customer = isReceiver ? record.receiver : record.sender;
      target = { customerId: customer.id, name: customer.name, phone: customer.phone };
      caption = isReceiver
        ? `Phiếu nhận két: ${record.receiver.name} được chia ${record.quantity} két từ ${record.sender.name}.`
        : `Phiếu chia két: đã chia ${record.quantity} két từ ${record.sender.name} cho ${record.receiver.name}.`;
    } else {
      target = { customerId: record.receiver.id, name: record.receiver.name, phone: record.receiver.phone };
      caption = `Phiếu giao két: đã giao ${record.quantity} két cho ${record.receiver.name}.`;
    }

    const receiptImage = type === 'intake'
      ? this.buildIntakeReceiptImage(record)
      : type === 'allocation'
        ? this.buildAllocationReceiptImage(record, targetCustomerId === record.receiver.id ? 'receiver' : 'sender')
        : this.buildDeliveryReceiptImage(record);

    return this.logAndSendNotification({ type, transactionId, target, caption, triggeredBy: userId, receiptImage });
  }
}




