// TJ Shop: the shop's rules for orders, jobs, lines, payments, inspections and the time clock.
// Estimate -> RepairOrder (authorised) -> Invoice (locked). Paid or locked invoices never change;
// customers, vehicles and whole orders are never hard-deleted.

import { Store, type Row, type Kind } from './db.js';
import { DEFAULT_SETTINGS, orderTotals, serviceTotals, type Lines, type ShopSettings } from './totals.js';

export class ShopError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}
const bad = (m: string) => new ShopError(400, m, 'bad_request');
const missing = (what: string) => new ShopError(404, `${what} not found`, 'not_found');

export const LINE_KINDS = ['labor', 'part', 'tire', 'fee', 'subcontract'] as const;
export type LineKind = typeof LINE_KINDS[number];
const LIST_KEY: Record<LineKind, keyof Lines> = { labor: 'labors', part: 'parts', tire: 'tires', fee: 'fees', subcontract: 'subcontracts' };

const str = (v: unknown) => (v == null ? '' : String(v));
const now = () => new Date().toISOString();
const clean = (body: Row, drop: string[]) => { const o = { ...body }; for (const k of ['id', 'createdDate', 'updatedDate', ...drop]) delete o[k]; return o; };
const digits = (s: unknown) => str(s).replace(/\D/g, '');

export class Shop {
  constructor(public store: Store, public settings: ShopSettings = { ...DEFAULT_SETTINGS }) {
    const saved = store.get('counter', 'settings');
    if (saved) this.settings = { ...this.settings, ...(saved.value as Row) } as ShopSettings;
  }

  saveSettings(change: Partial<ShopSettings>): ShopSettings {
    this.settings = { ...this.settings, ...change };
    if (this.store.get('counter', 'settings')) this.store.update('counter', 'settings', { value: this.settings });
    else this.store.insert('counter', { id: 'settings', value: this.settings });
    return this.settings;
  }

  private log(action: string, kind: string, id: string, by?: string, detail?: Row): void {
    this.store.insert('audit', { action, kind, recordId: id, by: by ?? 'api', at: now(), ...(detail ? { detail } : {}) });
  }

  /* ---------------- Customers and vehicles ---------------- */

  createCustomer(body: Row, by?: string): Row {
    const c: Row = { customerType: 'Customer', state: 'BC', country: 'CA', emails: [], phoneNumbers: [], deleted: false, ...clean(body, []) };
    if (typeof c.email === 'string') { c.emails = [{ email: c.email, primary: true }]; delete c.email; }
    if (typeof c.phoneNumber === 'string') { c.phoneNumbers = [{ number: c.phoneNumber, primary: true }]; delete c.phoneNumber; }
    if (!str(c.firstName) && !str(c.lastName) && !str(c.companyName)) throw bad('A customer needs a first name, last name or company name');
    const row = this.store.insert('customer', c);
    this.log('create', 'customer', str(row.id), by);
    return row;
  }

  findCustomersByEmail(email: string): Row[] {
    const e = email.trim().toLowerCase();
    return this.store.list('customer', (c) => c.deleted !== true && (Array.isArray(c.emails) ? c.emails as Row[] : []).some((x) => str(x.email).toLowerCase() === e));
  }

  findCustomersByPhone(phone: string): Row[] {
    const d = digits(phone).slice(-10);
    if (d.length < 7) return [];
    return this.store.list('customer', (c) => c.deleted !== true && (Array.isArray(c.phoneNumbers) ? c.phoneNumbers as Row[] : []).some((x) => digits(x.number).endsWith(d)));
  }

  createVehicle(body: Row, by?: string): Row {
    const v: Row = { mileageUnit: 'Kilometers', customerIds: [], deleted: false, ...clean(body, []) };
    if (body.customerId) { v.customerIds = [str(body.customerId)]; delete v.customerId; }
    if (v.vin) {
      v.vin = str(v.vin).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const dup = this.store.list('vehicle', (x) => x.deleted !== true && x.vin === v.vin)[0];
      if (dup) throw new ShopError(409, `A vehicle with VIN ${str(v.vin)} already exists`, 'duplicate');
    }
    if (v.licensePlate) v.licensePlate = str(v.licensePlate).toUpperCase().replace(/\s+/g, '');
    const row = this.store.insert('vehicle', v);
    this.log('create', 'vehicle', str(row.id), by);
    return row;
  }

  vehiclesFor(customerId: string): Row[] {
    return this.store.list('vehicle', (v) => v.deleted !== true && Array.isArray(v.customerIds) && (v.customerIds as string[]).includes(customerId));
  }

  setOwner(vehicleId: string, customerId: string): Row {
    const v = this.store.get('vehicle', vehicleId); if (!v) throw missing('Vehicle');
    if (!this.store.get('customer', customerId)) throw missing('Customer');
    const ids = [customerId, ...((v.customerIds as string[]) ?? []).filter((x) => x !== customerId)];
    return this.store.update('vehicle', vehicleId, { customerIds: ids })!;
  }

  vehicleName(v?: Row): string { return v ? [v.year, v.make, v.model, v.submodel].filter(Boolean).join(' ') : ''; }
  customerName(c?: Row): string { return c ? (str(c.companyName) || [c.firstName, c.lastName].filter(Boolean).join(' ')) : ''; }

  /* ---------------- Orders ---------------- */

  /** Why an order can't be changed, or undefined when it can. Same rule the estimator uses. */
  editBlock(o: Row): string | undefined {
    if (o.deleted === true) return 'This order was deleted.';
    if (o.status === 'Invoice') {
      if (o.paid === true || Number(o.paidCostCents ?? 0) > 0) return `Invoice #${str(o.number)} has payments on it, so it can't be changed.`;
      if (str(o.invoiceLockState) !== 'Unlocked') return `Invoice #${str(o.number)} is locked. Unlock it first.`;
    }
    return undefined;
  }

  private editable(orderId: string): Row {
    const o = this.store.get('order', orderId); if (!o) throw missing('Order');
    const why = this.editBlock(o); if (why) throw new ShopError(409, why, 'locked');
    return o;
  }

  createOrder(body: Row, by?: string): Row {
    const customerId = str(body.customerId), vehicleId = str(body.vehicleId);
    if (customerId && !this.store.get('customer', customerId)) throw missing('Customer');
    if (vehicleId && !this.store.get('vehicle', vehicleId)) throw missing('Vehicle');
    return this.store.tx(() => {
      const number = this.store.next('orderNumber', this.settings.firstOrderNumber);
      const first = this.store.list('workflow_status').sort((a, b) => Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0))[0];
      const o = this.store.insert('order', {
        status: 'Estimate', authorized: false, invoiced: false, paid: false, archived: false, deleted: false,
        invoiceLockState: 'Unlocked', workflowStatusId: first?.id ?? null, labelIds: [], assignedTechnicianIds: [],
        ...clean(body, ['number', 'status', 'paid', 'paidCostCents', 'totalCostCents', 'profitability', 'invoiced', 'invoicedDate']),
        number, orderCreatedDate: now(),
      });
      if (customerId && vehicleId) { const v = this.store.get('vehicle', vehicleId)!; if (!((v.customerIds as string[]) ?? []).includes(customerId)) this.setOwner(vehicleId, customerId); }
      this.log('create', 'order', str(o.id), by);
      return this.refresh(str(o.id));
    });
  }

  /** Change an order. Status moves: Estimate -> RepairOrder -> Invoice, and back while nothing is paid. */
  updateOrder(id: string, body: Row, by?: string): Row {
    const o = this.store.get('order', id); if (!o) throw missing('Order');
    const change = clean(body, ['number', 'paid', 'paidCostCents', 'totalCostCents', 'profitability', 'deleted']);
    const why = this.editBlock(o);
    if (why) {
      // A locked invoice can only be unlocked (if unpaid), archived, or moved on the board.
      const allowed = new Set(['workflowStatusId', 'archived', 'labelIds', 'invoiceLockState']);
      const unpaid = !(o.paid === true || Number(o.paidCostCents ?? 0) > 0);
      if (Object.keys(change).some((k) => !allowed.has(k)) || (change.invoiceLockState === 'Unlocked' && !unpaid)) throw new ShopError(409, why, 'locked');
    }
    const status = change.status !== undefined ? str(change.status) : change.authorized === true && o.status === 'Estimate' ? 'RepairOrder' : undefined;
    delete change.status;
    if (status) Object.assign(change, this.move(o, status));
    if (change.authorized === true && !o.authorizedDate) change.authorizedDate = now();
    const row = this.store.update('order', id, change)!;
    this.log('update', 'order', id, by, { fields: Object.keys(change) });
    return status || 'discountPercent' in change || 'discountCents' in change ? this.refresh(id) : row;
  }

  private move(o: Row, to: string): Row {
    if (!['Estimate', 'RepairOrder', 'Invoice'].includes(to)) throw bad('status must be Estimate, RepairOrder or Invoice');
    if (to === o.status) return {};
    if (o.status === 'Invoice' && (o.paid === true || Number(o.paidCostCents ?? 0) > 0)) throw new ShopError(409, `Invoice #${str(o.number)} has payments on it.`, 'locked');
    if (to === 'Invoice') return { status: to, invoiced: true, invoicedDate: now(), invoiceLockState: 'Locked', authorized: true, authorizedDate: o.authorizedDate ?? now() };
    if (to === 'RepairOrder') return { status: to, authorized: true, authorizedDate: o.authorizedDate ?? now(), invoiced: false, invoicedDate: null, invoiceLockState: 'Unlocked' };
    return { status: to, authorized: false, invoiced: false, invoicedDate: null, invoiceLockState: 'Unlocked' };
  }

  /** Orders are never hard-deleted. This marks one deleted (an estimate only, with no payments). */
  deleteOrder(id: string, by?: string): Row {
    const o = this.store.get('order', id); if (!o) throw missing('Order');
    if (o.status !== 'Estimate' || Number(o.paidCostCents ?? 0) > 0) throw new ShopError(409, 'Only an unpaid estimate can be removed. Archive work orders and invoices instead.', 'locked');
    this.log('delete', 'order', id, by);
    return this.store.update('order', id, { deleted: true, deletedDate: now() })!;
  }

  lines(serviceId: string): Lines {
    const l: Lines = { labors: [], parts: [], tires: [], fees: [], subcontracts: [] };
    for (const k of LINE_KINDS) l[LIST_KEY[k]] = this.store.children(k as Kind, 'serviceId', serviceId);
    return l;
  }

  services(orderId: string): Row[] {
    return this.store.children('service', 'orderId', orderId).filter((s) => s.deleted !== true).map((s) => ({ ...s, ...this.lines(str(s.id)) }));
  }

  /** Work every total out again and store it on the order and its jobs. */
  refresh(orderId: string): Row {
    const o = this.store.get('order', orderId); if (!o) throw missing('Order');
    const svcs = this.store.children('service', 'orderId', orderId).filter((s) => s.deleted !== true);
    const jobs = svcs.map((service) => ({ service, lines: this.lines(str(service.id)) }));
    for (const j of jobs) {
      const t = serviceTotals(j.lines, this.settings);
      this.store.update('service', str(j.service.id), {
        calculatedLaborCents: t.calculatedLaborCents, calculatedPartsCents: t.calculatedPartsCents, calculatedTiresCents: t.calculatedTiresCents,
        calculatedFeeCents: t.calculatedFeeCents, calculatedSubcontractsCents: t.calculatedSubcontractsCents, totalCents: t.totalCents, laborHours: t.laborHours,
      });
    }
    const customer = o.customerId ? this.store.get('customer', str(o.customerId)) : undefined;
    const vehicle = o.vehicleId ? this.store.get('vehicle', str(o.vehicleId)) : undefined;
    const pays = this.store.list('payment', (p) => p.orderId === orderId);
    const t = orderTotals(o, jobs, this.settings, customer, pays);
    const techs = [...new Set(jobs.flatMap((j) => j.lines.labors.map((l) => str(l.technicianId)).filter(Boolean)))];
    const ins = this.store.list('inspection', (i) => i.orderId === orderId && i.deleted !== true);
    const paid = t.totalCostCents > 0 && t.paidCostCents >= t.totalCostCents;
    return this.store.update('order', orderId, {
      ...t, paid, fullyPaidDate: paid ? (o.fullyPaidDate ?? now()) : null,
      generatedCustomerName: this.customerName(customer), generatedVehicleName: this.vehicleName(vehicle),
      assignedTechnicianIds: techs, inspectionCount: ins.length,
      inspectionStatus: !ins.length ? 'None' : ins.every((i) => i.completed === true) ? 'Completed' : 'InProgress',
    })!;
  }

  /* ---------------- Jobs (services) and their lines ---------------- */

  addService(orderId: string, body: Row, by?: string): Row {
    this.editable(orderId);
    return this.store.tx(() => {
      const ordinal = this.store.children('service', 'orderId', orderId).length;
      let svc: Row;
      const cannedId = str(body.fromCannedServiceId ?? body.cannedServiceId);
      if (cannedId) {
        const cs = this.store.get('canned_service', cannedId); if (!cs || cs.deleted === true) throw missing('Canned service');
        svc = this.store.insert('service', { orderId, name: cs.name, note: cs.note ?? '', cannedServiceId: cannedId, recommended: false, hidden: false, authorizationStatus: 'Pending', ordinal, ...clean(body, ['fromCannedServiceId', 'orderId']) });
        for (const k of LINE_KINDS) for (const l of this.store.children(`canned_${k}` as Kind, 'cannedServiceId', cannedId)) {
          this.store.insert(k as Kind, { ...clean(l, ['cannedServiceId']), orderId, serviceId: svc.id, ...(k === 'labor' ? { completed: false } : {}) });
        }
      } else {
        if (!str(body.name)) throw bad('A job needs a name');
        svc = this.store.insert('service', { recommended: false, hidden: false, authorizationStatus: 'Pending', ordinal, ...clean(body, ['orderId']), orderId });
      }
      this.log('create', 'service', str(svc.id), by, { orderId });
      this.refresh(orderId);
      return this.service(orderId, str(svc.id));
    });
  }

  service(orderId: string, serviceId: string): Row {
    const s = this.store.get('service', serviceId);
    if (!s || s.orderId !== orderId || s.deleted === true) throw missing('Service');
    return { ...s, ...this.lines(serviceId) };
  }

  updateService(orderId: string, serviceId: string, body: Row, by?: string): Row {
    this.editable(orderId); this.service(orderId, serviceId);
    const change = clean(body, ['orderId', 'labors', 'parts', 'tires', 'fees', 'subcontracts']);
    if (change.authorizationStatus && !['Pending', 'Authorized', 'Declined'].includes(str(change.authorizationStatus))) throw bad('authorizationStatus must be Pending, Authorized or Declined');
    if (change.authorizationStatus === 'Authorized') change.authorizedDate = now();
    if (change.authorizationStatus === 'Declined') change.declinedDate = now();
    this.store.update('service', serviceId, change);
    this.log('update', 'service', serviceId, by, { orderId, fields: Object.keys(change) });
    this.refresh(orderId);
    return this.service(orderId, serviceId);
  }

  removeService(orderId: string, serviceId: string, by?: string): void {
    this.editable(orderId); this.service(orderId, serviceId);
    this.store.tx(() => {
      for (const k of LINE_KINDS) for (const l of this.store.children(k as Kind, 'serviceId', serviceId)) this.store.remove(k as Kind, str(l.id));
      this.store.update('service', serviceId, { deleted: true });
      this.log('delete', 'service', serviceId, by, { orderId });
      this.refresh(orderId);
    });
  }

  private lineDefaults(kind: LineKind, body: Row): Row {
    if (kind === 'labor') return { name: 'Labour', hours: 0, rateCents: this.settings.laborRateCents, completed: false, technicianId: null, ...body };
    if (kind === 'part' || kind === 'tire') {
      const b: Row = { quantity: 1, ...body };
      if (b.retailCostCents == null && b.wholesaleCostCents != null) b.retailCostCents = Math.round(Number(b.wholesaleCostCents) / this.settings.partsDivisor);
      return b;
    }
    return body;
  }

  addLine(kind: LineKind, orderId: string, serviceId: string, body: Row, by?: string): Row {
    this.editable(orderId); this.service(orderId, serviceId);
    if ((kind === 'part' || kind === 'tire') && !str(body.name) && !str(body.partNumber) && !str(body.model)) throw bad(`A ${kind} needs a name`);
    const row = this.store.insert(kind as Kind, { ...this.lineDefaults(kind, clean(body, ['orderId', 'serviceId'])), orderId, serviceId,
      ordinal: this.store.children(kind as Kind, 'serviceId', serviceId).length });
    if (kind === 'part' && body.inventoryPartId) this.adjustStock('inventory_part', str(body.inventoryPartId), -Number(body.quantity ?? 1));
    this.log('create', kind, str(row.id), by, { orderId, serviceId });
    this.refresh(orderId);
    return this.store.get(kind as Kind, str(row.id))!;
  }

  updateLine(kind: LineKind, orderId: string, serviceId: string, id: string, body: Row, by?: string): Row {
    const o = this.store.get('order', orderId); if (!o) throw missing('Order');
    const l = this.store.get(kind as Kind, id); if (!l || l.serviceId !== serviceId) throw missing(kind);
    const change = clean(body, ['orderId', 'serviceId']);
    // A tech marking labour done (or assigning a tech) is allowed on any open order; everything else needs it editable.
    const techOnly = kind === 'labor' && Object.keys(change).every((k) => ['completed', 'technicianId'].includes(k));
    if (!(techOnly && o.status !== 'Invoice')) this.editable(orderId);
    if (kind === 'labor' && change.completed === true && l.completed !== true) change.completedDate = now();
    if (kind === 'labor' && change.completed === false) change.completedDate = null;
    const row = this.store.update(kind as Kind, id, change)!;
    this.log('update', kind, id, by, { orderId, fields: Object.keys(change) });
    this.refresh(orderId);
    return row;
  }

  removeLine(kind: LineKind, orderId: string, serviceId: string, id: string, by?: string): void {
    this.editable(orderId);
    const l = this.store.get(kind as Kind, id); if (!l || l.serviceId !== serviceId) throw missing(kind);
    this.store.remove(kind as Kind, id);
    if (kind === 'part' && l.inventoryPartId) this.adjustStock('inventory_part', str(l.inventoryPartId), Number(l.quantity ?? 1));
    this.log('delete', kind, id, by, { orderId, serviceId });
    this.refresh(orderId);
  }

  private adjustStock(kind: 'inventory_part' | 'inventory_tire', id: string, by: number): void {
    const p = this.store.get(kind, id); if (!p) return;
    this.store.update(kind, id, { quantity: Number(p.quantity ?? 0) + by });
  }

  /* ---------------- Canned services ---------------- */

  cannedService(id: string): Row {
    const cs = this.store.get('canned_service', id); if (!cs || cs.deleted === true) throw missing('Canned service');
    const l = (k: LineKind) => this.store.children(`canned_${k}` as Kind, 'cannedServiceId', id);
    const out: Row = { ...cs, labors: l('labor'), parts: l('part'), tires: l('tire'), fees: l('fee'), subcontracts: l('subcontract') };
    const t = serviceTotals(out as unknown as Lines, this.settings);
    return { ...out, calculatedLaborCents: t.calculatedLaborCents, calculatedPartsCents: t.calculatedPartsCents, calculatedTiresCents: t.calculatedTiresCents, calculatedFeeCents: t.calculatedFeeCents, totalCents: t.totalCents };
  }

  createCanned(body: Row): Row {
    if (!str(body.name)) throw bad('A canned service needs a name');
    const cs = this.store.insert('canned_service', { deleted: false, ...clean(body, ['labors', 'parts', 'tires', 'fees', 'subcontracts']) });
    for (const k of LINE_KINDS) for (const l of (Array.isArray(body[LIST_KEY[k]]) ? body[LIST_KEY[k]] as Row[] : [])) this.addCannedLine(k, str(cs.id), l);
    return this.cannedService(str(cs.id));
  }

  addCannedLine(kind: LineKind, id: string, body: Row): Row {
    this.cannedService(id);
    return this.store.insert(`canned_${kind}` as Kind, { ...this.lineDefaults(kind, clean(body, ['cannedServiceId'])), cannedServiceId: id });
  }

  updateCannedLine(kind: LineKind, id: string, lineId: string, body: Row): Row {
    const l = this.store.get(`canned_${kind}` as Kind, lineId); if (!l || l.cannedServiceId !== id) throw missing(kind);
    return this.store.update(`canned_${kind}` as Kind, lineId, clean(body, ['cannedServiceId']))!;
  }

  removeCannedLine(kind: LineKind, id: string, lineId: string): void {
    const l = this.store.get(`canned_${kind}` as Kind, lineId); if (!l || l.cannedServiceId !== id) throw missing(kind);
    this.store.remove(`canned_${kind}` as Kind, lineId);
  }

  /* ---------------- Payments ---------------- */

  addPayment(body: Row, by?: string): Row {
    const orderId = str(body.orderId);
    const o = this.store.get('order', orderId); if (!o || o.deleted === true) throw missing('Order');
    const amount = Math.round(Number(body.amountCents));
    if (!Number.isFinite(amount) || amount <= 0) throw bad('amountCents must be more than 0');
    const refund = body.transactionType === 'Refund';
    if (!refund && amount > Number(o.remainingCostCents ?? o.totalCostCents ?? 0)) throw bad(`That's more than the $${(Number(o.remainingCostCents ?? 0) / 100).toFixed(2)} still owing`);
    const p = this.store.insert('payment', {
      method: 'Cash', transactionType: 'Payment', status: 'Succeeded', recordedDate: now(), customerId: o.customerId ?? null,
      ...clean(body, ['status']), amountCents: amount,
    });
    this.log('create', 'payment', str(p.id), by, { orderId, amount });
    this.refresh(orderId);
    return p;
  }

  /* ---------------- Inspections ---------------- */

  inspection(id: string): Row {
    const i = this.store.get('inspection', id); if (!i || i.deleted === true) throw missing('Inspection');
    return { ...i, items: this.store.children('inspection_item', 'inspectionId', id) };
  }

  createInspection(body: Row, by?: string): Row {
    const orderId = str(body.orderId);
    if (!this.store.get('order', orderId)) throw missing('Order');
    let items: Row[] = Array.isArray(body.items) ? body.items as Row[] : [];
    let name = str(body.name) || 'Vehicle inspection';
    if (body.fromInspectionTemplateId) {
      const t = this.store.get('inspection_template', str(body.fromInspectionTemplateId)); if (!t) throw missing('Inspection template');
      items = (t.items as Row[]) ?? []; name = str(body.name) || str(t.name);
    }
    const i = this.store.insert('inspection', { orderId, name, completed: false, deleted: false, ...clean(body, ['items', 'orderId', 'name', 'fromInspectionTemplateId']) });
    items.forEach((it, ordinal) => this.store.insert('inspection_item', { status: null, message: '', ordinal, ...clean(it, ['inspectionId']), inspectionId: i.id }));
    this.log('create', 'inspection', str(i.id), by, { orderId });
    this.refresh(orderId);
    return this.inspection(str(i.id));
  }

  addInspectionItem(id: string, body: Row): Row {
    const i = this.inspection(id);
    const row = this.store.insert('inspection_item', { status: null, message: '', ordinal: (i.items as Row[]).length, ...clean(body, ['inspectionId']), inspectionId: id });
    this.checkDone(id);
    return row;
  }

  updateInspectionItem(id: string, itemId: string, body: Row): Row {
    const it = this.store.get('inspection_item', itemId); if (!it || it.inspectionId !== id) throw missing('Inspection item');
    if (body.status != null && !['Green', 'Yellow', 'Red'].includes(str(body.status))) throw bad('status must be Green, Yellow or Red');
    const row = this.store.update('inspection_item', itemId, clean(body, ['inspectionId']))!;
    this.checkDone(id);
    return row;
  }

  private checkDone(id: string): void {
    const i = this.inspection(id);
    const done = (i.items as Row[]).length > 0 && (i.items as Row[]).every((x) => x.status != null);
    if (done !== (i.completed === true)) this.store.update('inspection', id, { completed: done, completedDate: done ? now() : null });
    this.refresh(str(i.orderId));
  }

  /* ---------------- Time clock ---------------- */

  clockIn(body: Row): Row {
    const technicianId = str(body.technicianId ?? body.userId);
    if (!this.store.get('user', technicianId)) throw missing('User');
    const open = this.store.list('timesheet', (t) => t.technicianId === technicianId && t.inProgress === true)[0];
    if (open) throw new ShopError(409, 'Already clocked in', 'conflict');
    return this.store.insert('timesheet', { technicianId, userId: technicianId, orderId: body.orderId ?? null, laborId: body.laborId ?? null, clockIn: now(), clockOut: null, inProgress: true });
  }

  clockOut(id: string): Row {
    const t = this.store.get('timesheet', id); if (!t) throw missing('Timesheet');
    if (t.inProgress !== true) return t;
    const out = now();
    return this.store.update('timesheet', id, { clockOut: out, inProgress: false, durationMinutes: Math.round((Date.parse(out) - Date.parse(str(t.clockIn))) / 60000) })!;
  }

  /* ---------------- Labels ---------------- */

  assignLabel(labelId: string, entity: string, entityId: string): Row {
    if (!this.store.get('label', labelId)) throw missing('Label');
    const kind = entity.toLowerCase() as Kind;
    if (!['order', 'customer', 'vehicle'].includes(kind)) throw bad('entity must be order, customer or vehicle');
    const r = this.store.get(kind, entityId); if (!r) throw missing(entity);
    const ids = new Set((r.labelIds as string[]) ?? []); ids.add(labelId);
    this.store.update(kind, entityId, { labelIds: [...ids] });
    return { id: labelId, entity, entityId };
  }
}
