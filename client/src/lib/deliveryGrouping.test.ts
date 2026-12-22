import { describe, expect, it } from 'vitest';

import { createDeliveryGroupSourceIdsMap, groupDeliveryOrdersForView } from './deliveryGrouping';
import type { DeliveryOrder } from '../types';

const makeOrder = (overrides: Partial<DeliveryOrder>): DeliveryOrder => ({
  id: 'order-1',
  product_name: 'Kiện A',
  total_quantity: 1,
  delivered_quantity: 0,
  remaining_quantity: 1,
  order_category: 'standard',
  status: 'can_giao',
  delivery_date: '2026-08-04',
  created_at: '2026-08-04T00:00:00.000Z',
  updated_at: '2026-08-04T00:00:00.000Z',
  import_orders: {
    order_code: 'IO-1',
    sender_name: 'Người gửi',
    receiver_name: 'Người nhận',
    total_amount: 100000,
    payment_status: 'unpaid',
  },
  ...overrides,
});

describe('groupDeliveryOrdersForView', () => {
  it.each(['unpaid', 'partial', undefined] as const)(
    'keeps paid SG freight separate from %s freight regardless of input order',
    (paymentStatus) => {
      const unpaidOrder = makeOrder({ id: 'unpaid-order', total_quantity: 2 });
      unpaidOrder.import_orders!.payment_status = paymentStatus;
      const paidOrder = makeOrder({ id: 'paid-order', total_quantity: 3 });
      paidOrder.import_orders!.payment_status = 'paid';

      for (const orders of [[unpaidOrder, paidOrder], [paidOrder, unpaidOrder]]) {
        const grouped = groupDeliveryOrdersForView(orders);

        expect(grouped).toHaveLength(2);
        expect(grouped.find((order) => order.id === 'paid-order')).toMatchObject({
          total_quantity: 3,
          source_order_ids: ['paid-order'],
        });
        expect(grouped.find((order) => order.id === 'unpaid-order')).toMatchObject({
          total_quantity: 2,
          source_order_ids: ['unpaid-order'],
        });
        expect(createDeliveryGroupSourceIdsMap(grouped).get('paid-order')).toEqual(['paid-order']);
      }
    }
  );

  it('groups matching freight statuses independently in a mixed list', () => {
    const orders = (['unpaid', 'paid', 'unpaid', 'paid'] as const).map((paymentStatus, index) => {
      const order = makeOrder({ id: `order-${index}`, total_quantity: index + 1 });
      order.import_orders!.payment_status = paymentStatus;
      return order;
    });

    const grouped = groupDeliveryOrdersForView(orders);

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ total_quantity: 4, source_order_ids: ['order-0', 'order-2'] });
    expect(grouped[1]).toMatchObject({ total_quantity: 6, source_order_ids: ['order-1', 'order-3'] });
  });

  it('merges same receiver and package orders when SG freight is unpaid', () => {
    const grouped = groupDeliveryOrdersForView([
      makeOrder({ id: 'order-1', created_at: '2026-08-04T01:00:00.000Z' }),
      makeOrder({ id: 'order-2', total_quantity: 2, created_at: '2026-08-04T02:00:00.000Z' }),
    ]);

    expect(grouped).toHaveLength(1);
    expect(grouped[0].total_quantity).toBe(3);
    expect(grouped[0].source_order_ids).toEqual(['order-1', 'order-2']);
  });

  it('keeps SG warehouse orders separate', () => {
    const grouped = groupDeliveryOrdersForView([
      makeOrder({ id: 'order-1', status: 'hang_o_sg', created_at: '2026-08-04T01:00:00.000Z' }),
      makeOrder({ id: 'order-2', status: 'hang_o_sg', created_at: '2026-08-04T02:00:00.000Z' }),
    ]);

    expect(grouped).toHaveLength(2);
    expect(grouped.map((order) => order.source_order_ids)).toEqual([['order-1'], ['order-2']]);
  });

  it('keeps reverse orders pending separately until they are confirmed', () => {
    const orders = ['pending-1', 'pending-2', 'confirmed'].map((id) => makeOrder({
      id,
      status: id === 'confirmed' ? 'can_giao' : 'hang_o_sg',
      import_orders: {
        order_code: id,
        sender_name: 'Sender',
        receiver_name: 'Receiver SG',
        is_return_to_sg: true,
        payment_status: 'unpaid',
      },
    }));

    const grouped = groupDeliveryOrdersForView(orders);

    expect(grouped).toHaveLength(3);
    expect(grouped.map((order) => order.status)).toEqual(['hang_o_sg', 'hang_o_sg', 'can_giao']);
    expect(grouped.map((order) => order.source_order_ids)).toEqual([['pending-1'], ['pending-2'], ['confirmed']]);

    const confirmed = groupDeliveryOrdersForView(orders.map((order) => ({ ...order, status: 'can_giao' })));
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0].source_order_ids).toEqual(['pending-1', 'pending-2', 'confirmed']);
  });

  it('still merges same receiver and package orders when SG freight is paid', () => {
    const grouped = groupDeliveryOrdersForView([
      makeOrder({
        id: 'order-1',
        total_quantity: 2,
        import_orders: {
          order_code: 'IO-1',
          sender_name: 'Người gửi',
          receiver_name: 'Người nhận',
          total_amount: 100000,
          payment_status: 'paid',
        },
      }),
      makeOrder({
        id: 'order-2',
        total_quantity: 3,
        created_at: '2026-08-04T02:00:00.000Z',
        import_orders: {
          order_code: 'IO-2',
          sender_name: 'Người gửi',
          receiver_name: 'Người nhận',
          total_amount: 100000,
          payment_status: 'paid',
        },
      }),
    ]);

    expect(grouped).toHaveLength(1);
    expect(grouped[0].total_quantity).toBe(5);
    expect(grouped[0].source_order_ids).toEqual(['order-1', 'order-2']);
  });
});
