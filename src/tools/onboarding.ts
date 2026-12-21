// New-customer intake: duplicate check, then customer + vehicle in one call.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest } from '../client.js';
import type { Customer } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { buildCustomerBody, findByEmail, findByPhone, normalizePhone } from './customers.js';
import { createVehicleForCustomer } from './vehicles.js';

type Row = Record<string, unknown>;

export const definitions: Tool[] = [
  {
    name: 'add_new_customer',
    description:
      'Intake for a new customer: checks Shopmonkey for an existing customer with the same phone or email, and only if none is found creates the customer (with phone and email) and, if vehicle details are given, their vehicle linked to them. ' +
      'If possible matches are found, nothing is created and the matches are returned: show them to the user and ask whether it is one of them. Call again with allowDuplicate: true only if the user confirms it is a different person. ' +
      'For the vehicle, collect the licence plate (and province), year, make and model. Do not ask for a VIN: the shop looks it up from the plate later and adds it in Shopmonkey. Include a VIN only if the user offers one.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        firstName: { type: 'string' },
        lastName: { type: 'string' },
        phone: { type: 'string', description: 'Phone, any format' },
        email: { type: 'string' },
        companyName: { type: 'string', description: 'For business / fleet customers' },
        note: { type: 'string', description: 'Internal note on the customer' },
        vehicle: {
          type: 'object',
          description: 'Optional vehicle to add for this customer: plate + province + year/make/model. VIN optional.',
          properties: {
            year: { type: 'number' },
            make: { type: 'string' },
            model: { type: 'string' },
            submodel: { type: 'string' },
            vin: { type: 'string' },
            licensePlate: { type: 'string' },
            licensePlateState: { type: 'string', description: 'Province of the plate, e.g. BC' },
            color: { type: 'string' },
            mileage: { type: 'number' },
            mileageUnit: { type: 'string', enum: ['Kilometer', 'Mile'] },
          },
        },
        allowDuplicate: { type: 'boolean', description: 'Create even though a customer with this phone/email exists. Only after the user confirms it is a different person.' },
      },
      required: ['firstName', 'lastName'],
    },
  },
];

function brief(c: Customer): Row {
  const r = c as unknown as Row;
  const phones = Array.isArray(r.phoneNumbers) ? (r.phoneNumbers as Row[]).map((p) => p.number) : undefined;
  const emails = Array.isArray(r.emails) ? (r.emails as Row[]).map((e) => e.email) : undefined;
  return { id: r.id, firstName: r.firstName, lastName: r.lastName, companyName: r.companyName, phones, emails };
}

function err(text: string) {
  return { content: [{ type: 'text', text: `Error: ${text}` }], isError: true };
}

export const handlers: ToolHandlerMap = {
  async add_new_customer(args) {
    if (!args.firstName || !args.lastName) return err('firstName and lastName are required');
    if (args.phone !== undefined && !normalizePhone(args.phone)) return err(`"${String(args.phone)}" is not a phone number`);
    const email = typeof args.email === 'string' ? args.email.trim().toLowerCase() : '';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err(`"${String(args.email)}" is not a valid email`);

    const vehicle = args.vehicle && typeof args.vehicle === 'object' ? (args.vehicle as Row) : undefined;
    if (vehicle && !vehicle.vin && !(vehicle.make && vehicle.model)) {
      return err('vehicle needs at least a make and model (plus year and plate). A plate alone is not enough because Shopmonkey cannot decode a licence plate.');
    }

    // 1) Duplicate check by phone and email.
    if (args.allowDuplicate !== true) {
      const matches = new Map<string, Customer>();
      if (args.phone) for (const c of await findByPhone(args.phone)) matches.set(String(c.id), c);
      if (email) for (const c of await findByEmail(email)) matches.set(String(c.id), c);
      if (matches.size > 0) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              created: false,
              reason: 'A customer with this phone number or email already exists.',
              possibleMatches: [...matches.values()].map(brief),
              next: 'Ask the user if it is one of these. If yes, use that customer (add a vehicle with create_vehicle if needed). If it is a different person, call add_new_customer again with allowDuplicate: true.',
            }, null, 2),
          }],
        };
      }
    }

    // 2) Customer.
    const body = buildCustomerBody({ ...args, email: email || undefined }, true);
    const customer = await shopmonkeyRequest<Customer>('POST', '/customer', body);
    const customerId = String((customer as unknown as Row)?.id ?? '');
    if (!customerId) {
      return { content: [{ type: 'text', text: JSON.stringify({ created: false, error: 'Shopmonkey did not return a customer id', response: customer }, null, 2) }], isError: true };
    }

    // 3) Vehicle (optional). A vehicle failure keeps the customer and says so.
    let vehicleResult: Row | undefined;
    if (vehicle) {
      try {
        vehicleResult = (await createVehicleForCustomer({ ...vehicle, customerId })) as unknown as Row;
      } catch (e) {
        vehicleResult = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    const vehicleFailed = vehicleResult !== undefined && ('error' in vehicleResult || vehicleResult.ownerLinked === false);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          created: true,
          customer: brief(customer),
          vehicle: vehicleResult,
          warning: vehicleFailed ? 'The customer was created, but the vehicle step had a problem (see vehicle). Fix it with create_vehicle — do not create the customer again.' : undefined,
        }, null, 2),
      }],
      ...(vehicleFailed ? { isError: true } : {}),
    };
  },
};
