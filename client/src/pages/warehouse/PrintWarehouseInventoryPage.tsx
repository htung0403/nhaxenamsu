import React, { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { format } from 'date-fns';
import { Printer, ArrowLeft, Store, User, Package, Truck } from 'lucide-react';
import { DateRangePicker } from '../../components/shared/DateRangePicker';
import { MultiSearchableSelect } from '../../components/ui/MultiSearchableSelect';
import { SearchInput } from '../../components/ui/SearchInput';
import LoadingSkeleton from '../../components/shared/LoadingSkeleton';
import EmptyState from '../../components/shared/EmptyState';
import ErrorState from '../../components/shared/ErrorState';
import { useDeliveryOrders } from '../../hooks/queries/useDelivery';
import { useVehicles } from '../../hooks/queries/useVehicles';
import { useAuth } from '../../context/AuthContext';
import { matchesSearch } from '../../lib/str-utils';
import { getDeliveryAnchorDateString } from '../../lib/deliveryDayAnchor';
import { isOldOrderForAgeRule, getDeliveryRemainingQty } from '../../lib/deliveryAgeRule';
import {
  getReceiverDisplayName,
  groupDeliveryOrdersForView,
} from '../../lib/deliveryGrouping';
import { isSoftDeletedSourceOrder } from '../../utils/softDeletedOrder';
import { deliveryOrderVisibleToUser, hasFullGoodsModuleAccess } from '../../utils/goodsModuleScope';
import type { DeliveryOrder, GroceryDirection, Vehicle } from '../../types';

const formatNumber = (val?: number | null) => {
  if (val == null) return '0';
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(val);
};

const formatOnlyDate = (yyyyMmDd: string) => {
  if (!yyyyMmDd || yyyyMmDd === 'N/A') return 'N/A';
  const [y, m, d] = yyyyMmDd.split('-');
  if (!y || !m || !d) return yyyyMmDd;
  return `${d}/${m}/${y}`;
};

const getTodayString = () => {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

const getOneWeekAgoString = () => {
  const d = new Date();
  d.setDate(d.getDate() - 6);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

const vehicleSupportsGoodsCategory = (vehicle: Vehicle, category: 'grocery' | 'vegetable') => {
  if (!vehicle.goods_categories || vehicle.goods_categories.length === 0) return true;
  return vehicle.goods_categories.includes(category);
};

const getOrderCreatedAt = (order: DeliveryOrder) => {
  const createdAt = new Date(order.created_at);
  return Number.isNaN(createdAt.getTime()) ? null : createdAt;
};

const getOrderCreatedDateKey = (order: DeliveryOrder) => {
  const createdAt = getOrderCreatedAt(order);
  return createdAt ? format(createdAt, 'yyyy-MM-dd') : 'N/A';
};

const compareOrderCreatedDesc = (a: DeliveryOrder, b: DeliveryOrder) => {
  const dateA = getOrderCreatedDateKey(a);
  const dateB = getOrderCreatedDateKey(b);
  if (dateA !== dateB) return dateB.localeCompare(dateA);

  const receiverCompare = getReceiverDisplayName(a).localeCompare(getReceiverDisplayName(b), 'vi');
  if (receiverCompare !== 0) return receiverCompare;

  const timeA = getOrderCreatedAt(a)?.getTime() ?? 0;
  const timeB = getOrderCreatedAt(b)?.getTime() ?? 0;
  return timeB - timeA;
};

const getDisplayProductName = (order: DeliveryOrder) =>
  order.product_name.includes(' - ')
    ? order.product_name.split(' - ').slice(1).join(' - ')
    : order.product_name;

const pickRelation = <T,>(relation: any): T | undefined => {
  if (Array.isArray(relation)) return relation[0];
  return relation || undefined;
};

const getImportReceivedByStaffName = (order: DeliveryOrder) => {
  const src = pickRelation<any>(order.import_orders) || pickRelation<any>(order.vegetable_orders);
  const name = src?.profiles?.full_name?.trim();
  return name || '—';
};

const formatAssignedVehiclesSummary = (order: DeliveryOrder, vehiclePlateMap: Map<string, string>) => {
  const assigned = (order.delivery_vehicles || []).filter((dv) => (dv.assigned_quantity || 0) > 0);
  if (assigned.length === 0) return '—';

  const byPlate = new Map<string, number[]>();
  assigned.forEach((dv) => {
    const plate =
      dv.vehicles?.license_plate?.trim() ||
      (dv.vehicle_id ? vehiclePlateMap.get(dv.vehicle_id) : undefined) ||
      '—';
    const list = byPlate.get(plate) || [];
    list.push(dv.assigned_quantity || 0);
    byPlate.set(plate, list);
  });

  return Array.from(byPlate.entries())
    .map(([plate, qtys]) => `${plate}: ${qtys.map((q) => formatNumber(q)).join(' + ')}`)
    .join(', ');
};

const PrintWarehouseInventoryPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();

  const direction: GroceryDirection =
    searchParams.get('direction') === 'duc_trong_to_sg' ? 'duc_trong_to_sg' : 'sg_to_duc_trong';

  const today = getTodayString();
  const oneWeekAgo = getOneWeekAgoString();

  const [startDate, setStartDate] = useState<string>(searchParams.get('dateFrom') || oneWeekAgo);
  const [endDate, setEndDate] = useState<string>(searchParams.get('dateTo') || today);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterCustomer, setFilterCustomer] = useState<string[]>([]);
  const [filterReceiver, setFilterReceiver] = useState<string[]>([]);
  const [filterProduct, setFilterProduct] = useState<string[]>([]);
  const [filterVehicleIds, setFilterVehicleIds] = useState<string[]>([]);
  const [remainingMode, setRemainingMode] = useState<'all' | 'remaining_only'>('all');

  const { data: ordersRaw, isLoading, isError, refetch } = useDeliveryOrders(
    startDate || undefined,
    endDate || undefined,
    'standard',
    direction
  );
  const { data: vehicles } = useVehicles();

  const eligibleVehicles = useMemo(
    () => (vehicles || []).filter((v) => vehicleSupportsGoodsCategory(v, 'grocery')),
    [vehicles]
  );

  const vehiclePlateMap = useMemo(() => {
    const map = new Map<string, string>();
    (vehicles || []).forEach((v) => {
      if (v.id && v.license_plate) map.set(v.id, v.license_plate.trim());
    });
    return map;
  }, [vehicles]);

  const baseOrders = useMemo(
    () => (ordersRaw || []).filter((o) => !isSoftDeletedSourceOrder(o)),
    [ordersRaw]
  );

  const orders = useMemo(() => {
    const grouped = groupDeliveryOrdersForView(baseOrders, { includeWarehouseConfirmation: true });

    if (!user || hasFullGoodsModuleAccess(user)) return grouped;

    const actor = { id: user.id, role: user.role, full_name: user.full_name };
    return grouped.filter(
      (groupOrder) =>
        Array.isArray(groupOrder.source_orders) &&
        groupOrder.source_orders.some((sourceOrder) =>
          deliveryOrderVisibleToUser(sourceOrder, actor, vehicles || [])
        )
    );
  }, [baseOrders, user, vehicles]);

  const anchorStr = getDeliveryAnchorDateString();

  const inventoryOrders = useMemo(() => {
    return orders.filter((o) => {
      if (o.warehouse_confirmed_at) return false;
      if (!isOldOrderForAgeRule(o, anchorStr)) return false;
      return true;
    });
  }, [orders, anchorStr]);

  const { customerOptions, receiverOptions, productOptions } = useMemo(() => {
    const cSet = new Set<string>();
    const rSet = new Set<string>();
    const pSet = new Set<string>();
    inventoryOrders.forEach((o) => {
      const cName = o.import_orders?.sender_name || o.import_orders?.customers?.name;
      if (cName) cSet.add(cName);
      const rName = getReceiverDisplayName(o);
      if (rName) rSet.add(rName);
      const pName = getDisplayProductName(o);
      if (pName) pSet.add(pName);
    });
    return {
      customerOptions: Array.from(cSet).map((c) => ({ label: c, value: c })),
      receiverOptions: Array.from(rSet).map((r) => ({ label: r, value: r })),
      productOptions: Array.from(pSet).map((p) => ({ label: p, value: p })),
    };
  }, [inventoryOrders]);

  const vehicleFilterOptions = useMemo(
    () =>
      [...eligibleVehicles]
        .map((v) => ({ label: v.license_plate?.trim() || '—', value: v.id }))
        .sort((a, b) => a.label.localeCompare(b.label, 'vi')),
    [eligibleVehicles]
  );

  const filteredOrders = useMemo(() => {
    return inventoryOrders
      .filter((o) => {
        const cName = o.import_orders?.sender_name || o.import_orders?.customers?.name;
        const rName = getReceiverDisplayName(o);
        const pName = getDisplayProductName(o);
        const staffRecv = getImportReceivedByStaffName(o);

        if (remainingMode === 'remaining_only' && getDeliveryRemainingQty(o) <= 0) {
          return false;
        }

        if (searchQuery) {
          if (
            !matchesSearch(cName || '', searchQuery) &&
            !matchesSearch(rName || '', searchQuery) &&
            !matchesSearch(pName || '', searchQuery) &&
            !matchesSearch(o.import_orders?.order_code || '', searchQuery) &&
            !matchesSearch(staffRecv === '—' ? '' : staffRecv, searchQuery)
          ) {
            return false;
          }
        }
        if (filterCustomer.length > 0 && (!cName || !filterCustomer.includes(cName))) return false;
        if (filterReceiver.length > 0 && (!rName || !filterReceiver.includes(rName))) return false;
        if (filterProduct.length > 0 && (!pName || !filterProduct.includes(pName))) return false;

        if (filterVehicleIds.length > 0) {
          const assignedToSelected = (o.delivery_vehicles || []).some(
            (dv) =>
              dv.vehicle_id &&
              filterVehicleIds.includes(dv.vehicle_id) &&
              (dv.assigned_quantity || 0) > 0
          );
          if (!assignedToSelected) return false;
        }

        return true;
      })
      .sort(compareOrderCreatedDesc);
  }, [
    inventoryOrders,
    remainingMode,
    searchQuery,
    filterCustomer,
    filterReceiver,
    filterProduct,
    filterVehicleIds,
  ]);

  const groupedOrders = useMemo(() => {
    return filteredOrders.reduce<Record<string, DeliveryOrder[]>>((acc, order) => {
      const date = getOrderCreatedDateKey(order);
      if (!acc[date]) acc[date] = [];
      acc[date].push(order);
      return acc;
    }, {});
  }, [filteredOrders]);

  const sortedDates = useMemo(
    () => Object.keys(groupedOrders).sort((a, b) => b.localeCompare(a)),
    [groupedOrders]
  );

  const totals = useMemo(() => {
    return filteredOrders.reduce(
      (acc, o) => {
        const rem = Math.max(0, getDeliveryRemainingQty(o));
        acc.totalQty += o.total_quantity || 0;
        acc.remainingQty += rem;
        return acc;
      },
      { totalQty: 0, remainingQty: 0 }
    );
  }, [filteredOrders]);

  const handlePrint = () => {
    window.print();
  };

  const printedAtStr = format(new Date(), 'dd/MM/yyyy HH:mm');

  return (
    <div className="flex flex-col w-full">
      <style>{`
        .inventory-print-table {
          width: 100%;
          border-collapse: collapse;
          font-family: "Times New Roman", Times, serif;
          font-size: 13px;
          color: #000;
        }
        .inventory-print-table th,
        .inventory-print-table td {
          border: 1px solid #000;
          padding: 5px 6px;
          vertical-align: middle;
        }
        .inventory-print-table th {
          background-color: #f3f4f6;
          font-weight: bold;
          text-align: center;
        }
        .inventory-print-table tr.date-group-row td {
          background-color: #e5e7eb;
          font-weight: bold;
          padding: 5px 8px;
        }
        .inventory-print-table tr.summary-row td {
          background-color: #f9fafb;
          font-weight: bold;
        }

        @page {
          size: A4 portrait;
          margin: 10mm 10mm 12mm 10mm;
        }

        @media print {
          html, body {
            background-color: white !important;
          }
          body * {
            visibility: hidden !important;
          }
          .print-area,
          .print-area * {
            visibility: visible !important;
          }
          .print-area {
            position: absolute;
            left: 0;
            top: 0;
            width: 100%;
            display: block !important;
          }
          .no-print {
            display: none !important;
          }
          .print-sheet {
            box-shadow: none !important;
            border: none !important;
            margin: 0 !important;
            padding: 0 !important;
            max-width: none !important;
            border-radius: 0 !important;
          }
          .inventory-print-table thead {
            display: table-header-group;
          }
          .inventory-print-table tr {
            page-break-inside: avoid;
            break-inside: avoid;
          }
          * {
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
        }

        @media screen {
          .print-sheet {
            max-width: 210mm;
            min-height: 297mm;
            margin: 0 auto 24px auto;
            padding: 12mm 12mm;
            background: white;
            color: #000;
            box-shadow: 0 2px 16px rgba(0, 0, 0, 0.08);
            border: 1px solid #e5e7eb;
            border-radius: 8px;
          }
        }
      `}</style>

      {/* Toolbar (hidden on print) */}
      <div className="no-print animate-in fade-in slide-in-from-bottom-4 duration-500 w-full flex flex-col mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate(-1)}
              className="p-2 rounded-xl border border-border hover:bg-muted transition-colors"
              title="Quay lại"
            >
              <ArrowLeft size={18} />
            </button>
            <div>
              <h1 className="text-[18px] font-black text-foreground">
                {direction === 'duc_trong_to_sg' ? 'In Hàng Tồn Kho Gửi SG' : 'In Hàng Tồn Kho'}
              </h1>
              <p className="text-[12px] text-muted-foreground">
                {direction === 'duc_trong_to_sg'
                  ? 'Đức Trọng → SG · Đơn hàng cũ chờ xác nhận tồn kho'
                  : 'SG → Đức Trọng · Đơn hàng cũ chờ xác nhận tồn kho'}
              </p>
            </div>
          </div>

          <button
            onClick={handlePrint}
            disabled={filteredOrders.length === 0}
            className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-[13px] font-bold hover:bg-primary/90 shadow-lg shadow-primary/20 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Printer size={16} />
            In tồn kho ({filteredOrders.length} dòng)
          </button>
        </div>

        {/* Filter bar */}
        <div className="bg-card rounded-2xl border border-border shadow-sm p-3 flex flex-wrap items-center gap-2">
          <div className="flex-1 min-w-48">
            <SearchInput
              placeholder="Tìm mã, vựa, hàng..."
              onSearch={(raw) => setSearchQuery(raw)}
              className="h-9.5"
            />
          </div>

          <div className="w-44">
            <MultiSearchableSelect
              options={customerOptions}
              value={filterCustomer}
              onValueChange={setFilterCustomer}
              placeholder="Tên vựa / chủ"
              className="bg-transparent"
              icon={<Store size={15} />}
            />
          </div>

          <div className="w-44">
            <MultiSearchableSelect
              options={receiverOptions}
              value={filterReceiver}
              onValueChange={setFilterReceiver}
              placeholder="Người nhận"
              className="bg-transparent"
              icon={<User size={15} />}
            />
          </div>

          <div className="w-44">
            <MultiSearchableSelect
              options={productOptions}
              value={filterProduct}
              onValueChange={setFilterProduct}
              placeholder="Tên hàng"
              className="bg-transparent"
              icon={<Package size={15} />}
            />
          </div>

          <div className="w-44">
            <MultiSearchableSelect
              options={vehicleFilterOptions}
              value={filterVehicleIds}
              onValueChange={setFilterVehicleIds}
              placeholder="Biển số xe"
              className="bg-transparent"
              icon={<Truck size={15} />}
            />
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <DateRangePicker
              initialDateFrom={startDate}
              initialDateTo={endDate}
              onUpdate={(values) => {
                if (values.range.from) setStartDate(format(values.range.from, 'yyyy-MM-dd'));
                else setStartDate('');
                if (values.range.to) setEndDate(format(values.range.to, 'yyyy-MM-dd'));
                else setEndDate('');
              }}
            />
            {(startDate !== oneWeekAgo || endDate !== today) && (
              <button
                onClick={() => {
                  setStartDate(oneWeekAgo);
                  setEndDate(today);
                }}
                className="h-9.5 px-2.5 shrink-0 border border-border/80 rounded-xl text-[11px] font-bold bg-primary/10 text-primary hover:bg-primary/20 transition-all whitespace-nowrap"
                title="Về một tuần qua"
              >
                1 tuần qua
              </button>
            )}
          </div>

          {/* Filter mode: all vs remaining > 0 */}
          <div className="flex items-center rounded-xl border border-border bg-muted/30 p-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setRemainingMode('all')}
              className={`px-2.5 py-1.5 rounded-lg text-[12px] font-bold transition-all ${
                remainingMode === 'all'
                  ? 'bg-card text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Tất cả
            </button>
            <button
              type="button"
              onClick={() => setRemainingMode('remaining_only')}
              className={`px-2.5 py-1.5 rounded-lg text-[12px] font-bold transition-all ${
                remainingMode === 'remaining_only'
                  ? 'bg-card text-orange-600 shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Còn tồn &gt; 0
            </button>
          </div>
        </div>
      </div>

      {/* Content */}
      {isLoading ? (
        <div className="no-print p-4">
          <LoadingSkeleton rows={10} columns={6} />
        </div>
      ) : isError ? (
        <div className="no-print">
          <ErrorState onRetry={() => refetch()} />
        </div>
      ) : filteredOrders.length === 0 ? (
        <div className="no-print">
          <EmptyState
            title="Không có đơn tồn kho"
            description="Không có đơn hàng tồn kho nào phù hợp với bộ lọc để in."
          />
        </div>
      ) : (
        <div className="print-area">
          <div className="print-sheet" style={{ fontFamily: '"Times New Roman", Times, serif' }}>
            {/* Sheet Header */}
            <div className="text-center mb-4">
              <h2 className="text-[20px] font-bold uppercase tracking-wide text-black">
                {direction === 'duc_trong_to_sg'
                  ? 'BẢNG KÊ HÀNG TỒN KHO (ĐỨC TRỌNG → SG)'
                  : 'BẢNG KÊ HÀNG TỒN KHO (SG → ĐỨC TRỌNG)'}
              </h2>
              <div className="text-[13px] text-black mt-1">
                Khoảng thời gian:{' '}
                <strong>
                  {startDate ? formatOnlyDate(startDate) : '...'} - {endDate ? formatOnlyDate(endDate) : '...'}
                </strong>
                {remainingMode === 'remaining_only' && ' (Chỉ đơn còn tồn > 0)'}
              </div>
              <div className="flex items-center justify-between text-[12px] text-black mt-2 pt-2 border-t border-black/20">
                <span>
                  Tổng số đơn: <strong>{filteredOrders.length}</strong> | Tổng SL:{' '}
                  <strong>{formatNumber(totals.totalQty)}</strong> | Tổng còn lại:{' '}
                  <strong style={{ color: '#c2410c' }}>{formatNumber(totals.remainingQty)}</strong>
                </span>
                <span>Ngày in: {printedAtStr}</span>
              </div>
            </div>

            {/* Table */}
            <table className="inventory-print-table">
              <thead>
                <tr>
                  <th style={{ width: '5%' }}>STT</th>
                  <th style={{ width: '21%' }} className="text-left">
                    Người nhận
                  </th>
                  <th style={{ width: '15%' }} className="text-left">
                    NV nhận hàng
                  </th>
                  <th style={{ width: '15%' }} className="text-left">
                    Tên hàng
                  </th>
                  <th style={{ width: '8%' }}>SL Tổng</th>
                  <th style={{ width: '8%' }}>Còn lại</th>
                  <th style={{ width: '28%' }} className="text-left">
                    Phân xe
                  </th>
                </tr>
              </thead>
              <tbody>
                {(() => {
                  let stt = 0;
                  return sortedDates.map((date) => {
                    const dayOrders = groupedOrders[date];
                    const dayTotalQty = dayOrders.reduce((s, o) => s + (o.total_quantity || 0), 0);
                    const dayRemainingQty = dayOrders.reduce(
                      (s, o) => s + Math.max(0, getDeliveryRemainingQty(o)),
                      0
                    );

                    return (
                      <React.Fragment key={date}>
                        <tr className="date-group-row">
                          <td colSpan={7}>
                            <div className="flex items-center justify-between">
                              <span>Ngày tạo đơn: {formatOnlyDate(date)} ({dayOrders.length} đơn)</span>
                              <span>
                                SL: {formatNumber(dayTotalQty)} | Còn lại: {formatNumber(dayRemainingQty)}
                              </span>
                            </div>
                          </td>
                        </tr>
                        {dayOrders.map((o) => {
                          stt += 1;
                          const remainingQty = Math.max(0, getDeliveryRemainingQty(o));
                          const vehiclesSummary = formatAssignedVehiclesSummary(o, vehiclePlateMap);
                          return (
                            <tr key={o.id}>
                              <td className="text-center tabular-nums">{stt}</td>
                              <td className="font-bold">{getReceiverDisplayName(o)}</td>
                              <td>{getImportReceivedByStaffName(o)}</td>
                              <td>{getDisplayProductName(o)}</td>
                              <td className="text-center font-bold tabular-nums">
                                {formatNumber(o.total_quantity)}
                              </td>
                              <td
                                className="text-center font-bold tabular-nums"
                                style={{ color: remainingQty > 0 ? '#c2410c' : '#000' }}
                              >
                                {formatNumber(remainingQty)}
                              </td>
                              <td className="text-[12px] leading-snug">{vehiclesSummary}</td>
                            </tr>
                          );
                        })}
                      </React.Fragment>
                    );
                  });
                })()}
                <tr className="summary-row">
                  <td colSpan={4} className="text-right uppercase">
                    Tổng cộng ({filteredOrders.length} đơn)
                  </td>
                  <td className="text-center tabular-nums">{formatNumber(totals.totalQty)}</td>
                  <td className="text-center tabular-nums" style={{ color: '#c2410c' }}>
                    {formatNumber(totals.remainingQty)}
                  </td>
                  <td></td>
                </tr>
              </tbody>
            </table>

            {/* Signature footer */}
            <div className="flex justify-end mt-8 text-center text-[13px] text-black">
              <div className="w-56">
                <div className="font-bold">Người lập phiếu</div>
                <div className="text-[11px] italic">(Ký, ghi rõ họ tên)</div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PrintWarehouseInventoryPage;
