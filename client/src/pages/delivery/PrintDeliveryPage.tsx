import React, { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Printer, ArrowLeft } from 'lucide-react';
import { format } from 'date-fns';
import { DateRangePicker } from '../../components/shared/DateRangePicker';
import { useDeliveryOrders } from '../../hooks/queries/useDelivery';
import type { DeliveryOrder } from '../../types';
import LoadingSkeleton from '../../components/shared/LoadingSkeleton';
import EmptyState from '../../components/shared/EmptyState';
import ErrorState from '../../components/shared/ErrorState';
import { isSoftDeletedSourceOrder } from '../../utils/softDeletedOrder';
import {
  DELIVERY_PRINT_STYLES,
  PAGE_SLOTS,
  PRINT_TABLE_COL_COUNT,
  PRINT_VEHICLE_SLOTS,
  ROW_HEIGHT_PX,
  estimatePrintRowSlots,
  getPrintDisplayProductName,
  getPrintReceiverDisplayName,
  mergePrintOrders,
  paginatePrintOrders,
  printColClassForSlot,
  qtyForPrintSlot,
} from '../../lib/deliveryPrintLayout';

const PrintDeliveryPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const direction = searchParams.get('direction') === 'duc_trong_to_sg' ? 'duc_trong_to_sg' : 'sg_to_duc_trong';
  const initialDateFrom = searchParams.get('dateFrom') || format(new Date(), 'yyyy-MM-dd');
  const initialDateTo = searchParams.get('dateTo') || format(new Date(), 'yyyy-MM-dd');

  const [startDate, setStartDate] = useState<string>(initialDateFrom);
  const [endDate, setEndDate] = useState<string>(initialDateTo);

  const { data: ordersRaw, isLoading, isError, refetch } = useDeliveryOrders(startDate, endDate, 'standard', direction);

  const orders = React.useMemo(() => {
    return mergePrintOrders((ordersRaw || []).filter((o) => !isSoftDeletedSourceOrder(o)));
  }, [ordersRaw]);

  const filteredOrders = [...(orders || [])].sort((a, b) =>
    getPrintReceiverDisplayName(a).localeCompare(getPrintReceiverDisplayName(b), 'vi')
  );

  const groupedOrders = (filteredOrders || []).reduce<Record<string, DeliveryOrder[]>>((acc, order) => {
    const date = order.delivery_date || 'N/A';
    if (!acc[date]) acc[date] = [];
    acc[date].push(order);
    return acc;
  }, {});

  const sortedDates = Object.keys(groupedOrders).sort((a, b) => b.localeCompare(a)); // Newest first

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="flex flex-col w-full">
      <style>{DELIVERY_PRINT_STYLES}</style>

      <div className="no-print animate-in fade-in slide-in-from-bottom-4 duration-500 w-full flex flex-col mb-6">
        <div className="flex items-center gap-3 mb-4">
          <button
            onClick={() => navigate(-1)}
            className="p-2 rounded-xl border border-border hover:bg-muted transition-colors"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 className="text-[18px] font-black text-foreground">In Phiếu Giao Hàng</h1>
            <p className="text-[12px] text-muted-foreground">{direction === 'duc_trong_to_sg' ? 'Hàng tạp hóa · Đức Trọng → SG' : 'Hàng tạp hóa · SG → Đức Trọng'}</p>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-border shadow-sm p-4 mb-6 flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] font-bold text-muted-foreground uppercase tracking-wide">Thời gian giao</label>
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
          </div>

          <button
            onClick={handlePrint}
            disabled={filteredOrders.length === 0}
            className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-[13px] font-bold hover:bg-primary/90 shadow-lg shadow-primary/20 transition-all disabled:opacity-40 disabled:cursor-not-allowed ml-auto"
          >
            <Printer size={16} />
            In ({filteredOrders.length} dòng)
          </button>
        </div>
      </div>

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
            title="Không có dữ liệu"
            description="Không có đơn giao hàng tạp hóa trong khoảng thời gian này"
          />
        </div>
      ) : (
        <div className="print-area">
          {sortedDates.flatMap((date) => {
            const dateOrders = groupedOrders[date];
            const pages = paginatePrintOrders(dateOrders);
            return pages.map((pageOrders, pageIdx) => {
              const usedSlots = pageOrders.reduce(
                (sum, o) => sum + estimatePrintRowSlots(getPrintReceiverDisplayName(o), getPrintDisplayProductName(o)), 0
              );
              const emptyCount = Math.max(0, PAGE_SLOTS - usedSlots);
              return (
                <div key={`${date}-p${pageIdx}`} className="print-section print-sheet">
                  <table className="print-table">
                    <colgroup>
                      <col className="print-col-check" />
                      <col className="print-col-name" />
                      <col className="print-col-qty" />
                      <col className="print-col-product" />
                      {PRINT_VEHICLE_SLOTS.map((c) => (
                        <col key={c} className={printColClassForSlot(c)} />
                      ))}
                    </colgroup>
                    <thead>
                      <tr className="print-header-repeat">
                        <th colSpan={PRINT_TABLE_COL_COUNT} className="text-left !p-0">
                          <div className="print-header-bar flex justify-between items-end w-full">
                            <div className="print-header-date print-sheet-date text-[18px] font-bold text-left">
                              Ngày giao: {new Date(date).toLocaleDateString('vi-VN')}
                            </div>
                            <div className="print-sheet-date text-[18px] font-bold text-right" style={{ paddingRight: '20px' }}>
                              Tờ:
                            </div>
                          </div>
                        </th>
                      </tr>
                      <tr>
                        <th className="col-check border border-black align-middle text-center"></th>
                        <th className="col-name text-left border border-black align-middle">Tên Khách</th>
                        <th className="col-qty border border-black align-middle text-center">SL</th>
                        <th className="col-product text-left border border-black align-middle">Hàng</th>
                        {PRINT_VEHICLE_SLOTS.map((col) => {
                          const headCls = col === 'ba' ? 'col-slot-ba-head' : 'col-slot-num-head';
                          return (
                            <th key={col} className={`${headCls} text-center border border-black`}>
                              {col === 'ba' ? 'Tới Chành Lấy' : col}
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {pageOrders.map(o => {
                        const assignedTotal = (o.delivery_vehicles || []).reduce(
                          (sum, dv) => sum + (dv.assigned_quantity || 0), 0
                        );
                        const isFullyDelivered = assignedTotal > 0 && assignedTotal >= o.total_quantity;
                        return (
                          <tr key={o.id}>
                            <td className="col-check-cell text-center border border-black">
                              {isFullyDelivered ? '✓' : ''}
                            </td>
                            <td className="text-left font-medium border border-black">{getPrintReceiverDisplayName(o)}</td>
                            <td className="col-qty-cell text-center font-bold border border-black tabular-nums">{o.total_quantity || ''}</td>
                            <td className="text-left border border-black">{getPrintDisplayProductName(o)}</td>
                            {PRINT_VEHICLE_SLOTS.map((col) => {
                              const qty = qtyForPrintSlot(o, col);
                              const cellCls = col === 'ba' ? 'col-slot-ba' : 'col-slot-num';
                              return (
                                <td
                                  key={col}
                                  className={`${cellCls} text-center font-bold border border-black tabular-nums`}
                                  style={{ color: '#dc2626' }}
                                >
                                  {qty > 0 ? qty : ''}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                      {Array.from({ length: emptyCount }).map((_, i) => (
                        <tr key={`empty-${i}`} className="empty-fill-row">
                          {Array.from({ length: PRINT_TABLE_COL_COUNT }).map((_, j) => (
                            <td key={j} style={{ height: `${ROW_HEIGHT_PX}px`, lineHeight: `${ROW_HEIGHT_PX}px`, border: '1px solid #000', padding: 0 }}>&nbsp;</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            });
          })}
        </div>
      )}
    </div>
  );
};

export default PrintDeliveryPage;
