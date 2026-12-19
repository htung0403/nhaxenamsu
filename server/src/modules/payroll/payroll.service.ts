import { supabaseService } from '../../config/supabase';
import { PriceSettingsService } from '../settings/settings.service';
import { addDaysYmd } from '../../utils/date';

export class PayrollService {
  static async generateWeekly(weekStart: string, createdBy: string) {
    const weekEnd = addDaysYmd(weekStart, 6);

    // 5 bulk parallel reads instead of 2 + 4*E per-employee queries (e.g. 202 queries -> 6 queries for 50 staff)
    const [employeesRes, roleSalaries, attendanceRes, advancesRes, existingRes] = await Promise.all([
      supabaseService.from('profiles').select('id, role').in('role', ['staff', 'driver', 'manager', 'admin']),
      PriceSettingsService.getRoleSalaries(),
      supabaseService
        .from('attendance')
        .select('employee_id')
        .eq('is_present', true)
        .gte('work_date', weekStart)
        .lte('work_date', weekEnd),
      supabaseService
        .from('salary_advances')
        .select('employee_id, amount')
        .eq('status', 'approved')
        .eq('week_start', weekStart),
      supabaseService
        .from('payroll')
        .select('id, employee_id, status')
        .eq('week_start', weekStart),
    ]);

    if (employeesRes.error) throw employeesRes.error;
    if (attendanceRes.error) throw attendanceRes.error;
    if (advancesRes.error) throw advancesRes.error;
    if (existingRes.error) throw existingRes.error;

    const employees = employeesRes.data || [];
    if (employees.length === 0) return [];

    const wageByRole = new Map<string, number>();
    for (const rs of roleSalaries || []) {
      wageByRole.set(rs.role_key, Number(rs.daily_wage) || 0);
    }

    const daysByEmp = new Map<string, number>();
    for (const row of attendanceRes.data || []) {
      if (row.employee_id) {
        daysByEmp.set(row.employee_id, (daysByEmp.get(row.employee_id) || 0) + 1);
      }
    }

    const advancesByEmp = new Map<string, number>();
    for (const row of advancesRes.data || []) {
      if (row.employee_id) {
        advancesByEmp.set(row.employee_id, (advancesByEmp.get(row.employee_id) || 0) + (Number(row.amount) || 0));
      }
    }

    const existingByEmp = new Map<string, { id: string; status: string }>();
    for (const row of existingRes.data || []) {
      if (row.employee_id) {
        existingByEmp.set(row.employee_id, { id: row.id, status: row.status });
      }
    }

    const now = new Date();
    const upsertRows = employees.map((emp) => {
      const existing = existingByEmp.get(emp.id);
      return {
        ...(existing ? { id: existing.id } : {}),
        employee_id: emp.id,
        week_start: weekStart,
        week_end: weekEnd,
        days_worked: daysByEmp.get(emp.id) || 0,
        daily_wage: wageByRole.get(emp.role) || 0,
        total_advances: advancesByEmp.get(emp.id) || 0,
        created_by: createdBy,
        status: existing?.status === 'paid' ? 'paid' : 'confirmed',
        approved_by: createdBy,
        approved_at: now,
      };
    });

    const { data, error } = await supabaseService
      .from('payroll')
      .upsert(upsertRows, { onConflict: 'employee_id,week_start' })
      .select();

    if (error) {
      console.error('Payroll generate batch error:', error);
      throw error;
    }

    return data || [];
  }

  static async getAll() {
    const { data, error } = await supabaseService
      .from('payroll')
      .select('*, profiles!payroll_employee_id_fkey(full_name)')
      .order('week_start', { ascending: false })
      .limit(500);
    if (error) throw error;
    return data;
  }

  static async getById(id: string) {
    const { data, error } = await supabaseService.from('payroll').select('*, profiles!payroll_employee_id_fkey(full_name)').eq('id', id).single();
    if (error) throw error;
    return data;
  }

  static async confirm(id: string, approvedBy: string) {
    const { data, error } = await supabaseService
      .from('payroll')
      .update({
        status: 'confirmed',
        approved_by: approvedBy,
        approved_at: new Date()
      })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  static async updateStatuses(updates: { id: string, status: string }[], updatedBy: string) {
    // Group by target status -> at most 3 parallel batch updates instead of N individual queries
    const idsByStatus = new Map<string, string[]>();
    for (const update of updates) {
      if (!update?.id || !update?.status) continue;
      const list = idsByStatus.get(update.status) || [];
      list.push(update.id);
      idsByStatus.set(update.status, list);
    }

    const now = new Date();
    const batches = await Promise.all(
      Array.from(idsByStatus.entries()).map(async ([status, ids]) => {
        const { data, error } = await supabaseService
          .from('payroll')
          .update({
            status,
            ...(status === 'confirmed' || status === 'paid' ? { approved_by: updatedBy, approved_at: now } : {})
          })
          .in('id', ids)
          .select();

        if (error) {
          console.error('Payroll status batch update error:', error);
          return [];
        }
        return data || [];
      })
    );

    return batches.flat();
  }
}
