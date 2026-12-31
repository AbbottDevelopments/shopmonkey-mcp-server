import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, fetchAllRecordsPost, sanitizePathParam, getDefaultLocationId } from '../client.js';
import type { InventoryPart, InventoryTire } from '../types/shopmonkey.js';
import type { ToolHandlerMap } from '../types/tools.js';

export const definitions: Tool[] = [
  {
    name: 'list_inventory_parts',
    description: 'List parts from Shopmonkey inventory via POST /inventory_part/search. Supports pagination. The location filter is re-checked client-side because this API has been seen to accept filters and ignore them.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
    },
  },
  {
    name: 'get_inventory_part',
    description: 'Get detailed information about a single inventory part by its ID.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string', description: 'The inventory part ID' } }, required: ['id'] },
  },
  {
    name: 'list_inventory_tires',
    description: 'List tires from Shopmonkey inventory via POST /inventory_tire/search. Supports pagination. The location filter is re-checked client-side because this API has been seen to accept filters and ignore them.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        locationId: { type: 'string', description: 'Filter by location ID. Defaults to SHOPMONKEY_LOCATION_ID env var if set.' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
    },
  },
  {
    name: 'search_parts',
    description: 'Search inventory parts by name, part number, SKU or note. Shopmonkey documents no free-text filter for inventory, so this reads the inventory (up to 1000 records) and matches every word of the query client-side, case-insensitively. Check `truncated` in the result: if true, the match is over a partial inventory.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Search query for parts (name, part number, or description)' },
        limit: { type: 'number', description: 'Maximum number of results to return (default: 25)' },
        skip: { type: 'number', description: 'Number of records to skip for pagination (default: 0)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_inventory_part',
    description: 'Add a new part to Shopmonkey inventory (POST /inventory_part). Prices are given in DOLLARS and converted to cents. Only name is required. Check search_parts first so you do not create a duplicate.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Part name, e.g. "Oil filter"' },
        number: { type: 'string', description: 'Manufacturer / part number' },
        sku: { type: 'string', description: 'Shop SKU' },
        quantity: { type: 'number', description: 'Quantity on hand' },
        retailPriceDollars: { type: 'number', description: 'Price charged to the customer, in dollars (e.g. 12.99)' },
        wholesaleCostDollars: { type: 'number', description: 'What the shop pays, in dollars' },
        minCriticalQuantity: { type: 'number', description: 'Reorder point (low-stock alert level)' },
        maxCriticalQuantity: { type: 'number', description: 'Maximum stock level' },
        binLocation: { type: 'string', description: 'Shelf / bin location' },
        note: { type: 'string', description: 'Internal note' },
        vendorId: { type: 'string', description: 'Vendor ID' },
        categoryId: { type: 'string', description: 'Category ID' },
        brandId: { type: 'string', description: 'Brand ID' },
        taxable: { type: 'boolean', description: 'Whether the part is taxable (US)' },
        taxableGST: { type: 'boolean', description: 'Charge GST on this part (Canada)' },
        taxablePST: { type: 'boolean', description: 'Charge PST on this part (Canada)' },
        taxableHST: { type: 'boolean', description: 'Charge HST on this part (Canada)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'update_inventory_part',
    description: 'Change an existing inventory part (PUT /inventory_part/:id): name, numbers, prices (in DOLLARS), stock levels, bin, note. To add or remove stock relative to the current count, use adjust_inventory_quantity instead.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Inventory part ID' },
        name: { type: 'string' },
        number: { type: 'string', description: 'Manufacturer / part number' },
        sku: { type: 'string' },
        quantity: { type: 'number', description: 'Set the on-hand quantity to exactly this number' },
        retailPriceDollars: { type: 'number', description: 'Customer price in dollars' },
        wholesaleCostDollars: { type: 'number', description: 'Shop cost in dollars' },
        minCriticalQuantity: { type: 'number' },
        maxCriticalQuantity: { type: 'number' },
        binLocation: { type: 'string' },
        note: { type: 'string' },
        vendorId: { type: 'string' },
        categoryId: { type: 'string' },
        brandId: { type: 'string' },
        taxable: { type: 'boolean' },
        taxableGST: { type: 'boolean', description: 'Charge GST on this part (Canada)' },
        taxablePST: { type: 'boolean', description: 'Charge PST on this part (Canada)' },
        taxableHST: { type: 'boolean', description: 'Charge HST on this part (Canada)' },
        activityNote: { type: 'string', description: 'Reason for the change, recorded in the part history' },
      },
      required: ['id'],
    },
  },
  {
    name: 'adjust_inventory_quantity',
    description: 'Add to or subtract from a part\'s on-hand quantity (e.g. received 6, used 2). Reads the current count, applies the change and saves it. Shopmonkey has no dedicated adjustment endpoint, so this is a read-then-write.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Inventory part ID' },
        change: { type: 'number', description: 'Amount to add (positive) or remove (negative)' },
        reason: { type: 'string', description: 'Why, e.g. "Received PO 1042" — saved as the activity note' },
      },
      required: ['id', 'change'],
    },
  },
  {
    name: 'delete_inventory_part',
    description: 'Remove a part from inventory. This is a soft delete (PATCH /inventory_part/:id/delete) and can be undone in Shopmonkey. Always confirm with the user first.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Inventory part ID' },
        reason: { type: 'string', description: 'Reason for removal' },
      },
      required: ['id'],
    },
  },
];

const SEARCH_CAP = 1000;

const PART_FIELDS = ['name', 'number', 'sku', 'quantity', 'minCriticalQuantity', 'maxCriticalQuantity', 'binLocation', 'note', 'vendorId', 'categoryId', 'brandId', 'taxable', 'taxableGST', 'taxablePST', 'taxableHST'];

/** Dollars (as the user speaks) to the integer cents Shopmonkey stores. */
export function toCents(dollars: unknown): number | undefined {
  if (dollars === undefined || dollars === null || dollars === '') return undefined;
  const n = Number(dollars);
  if (!Number.isFinite(n)) throw new Error(`Not a valid dollar amount: ${String(dollars)}`);
  return Math.round(n * 100);
}

function partBody(args: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of PART_FIELDS) if (args[key] !== undefined) body[key] = args[key];
  const retail = toCents(args.retailPriceDollars);
  const wholesale = toCents(args.wholesaleCostDollars);
  if (retail !== undefined) body.retailCostCents = retail;
  if (wholesale !== undefined) body.wholesaleCostCents = wholesale;
  return body;
}

function resolveLocation(args: Record<string, unknown>): string | undefined {
  return args.locationId !== undefined ? String(args.locationId) : getDefaultLocationId();
}

function pagedBody(args: Record<string, unknown>, locationId: string | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args.limit !== undefined) body.limit = Number(args.limit);
  if (args.skip !== undefined) body.skip = Number(args.skip);
  if (locationId) body.where = { locationId };
  return body;
}

/** Drops records that name a different location than the one asked for. */
function onlyLocation<T>(rows: T[], locationId: string | undefined): T[] {
  if (!locationId || !Array.isArray(rows)) return rows;
  return rows.filter((r) => {
    const loc = (r as Record<string, unknown>).locationId;
    return loc === undefined || loc === locationId;
  });
}

export const handlers: ToolHandlerMap = {
  // Routes: Shopmonkey documents inventory under `inventory_part` / `inventory_tire`
  // (underscore). The `/inventory/part` paths shipped before v1.2.0 appear in no
  // documentation. Confirmed independently by CJVlady's live testing.
  // UNVERIFIED: whether `where: { locationId }` is honoured on these search
  // endpoints — the docs type `where` only as "any". Hence the client-side recheck.
  async list_inventory_parts(args) {
    const locationId = resolveLocation(args);
    const data = await shopmonkeyRequest<InventoryPart[]>('POST', '/inventory_part/search', pagedBody(args, locationId));
    return { content: [{ type: 'text', text: JSON.stringify(onlyLocation(data, locationId), null, 2) }] };
  },

  async get_inventory_part(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const data = await shopmonkeyRequest<InventoryPart>('GET', `/inventory_part/${sanitizePathParam(String(args.id))}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },

  async list_inventory_tires(args) {
    const locationId = resolveLocation(args);
    const data = await shopmonkeyRequest<InventoryTire[]>('POST', '/inventory_tire/search', pagedBody(args, locationId));
    return { content: [{ type: 'text', text: JSON.stringify(onlyLocation(data, locationId), null, 2) }] };
  },

  async search_parts(args) {
    if (!args.query) return { content: [{ type: 'text', text: 'Error: query is required' }], isError: true };
    const tokens = String(args.query).toLowerCase().match(/[a-z0-9.+-]{2,}/g) ?? [];
    if (tokens.length === 0) {
      return { content: [{ type: 'text', text: 'Error: query must contain at least one word of two or more characters' }], isError: true };
    }
    const limit = typeof args.limit === 'number' ? args.limit : 25;
    const skip = typeof args.skip === 'number' ? args.skip : 0;
    const locationId = resolveLocation(args);

    const { records, truncated } = await fetchAllRecordsPost<InventoryPart>(
      '/inventory_part/search',
      locationId ? { where: { locationId } } : undefined,
      { maxRecords: SEARCH_CAP }
    );
    const matches = onlyLocation(records, locationId).filter((part) => {
      const r = part as unknown as Record<string, unknown>;
      const haystack = [r.name, r.number, r.partNumber, r.sku, r.note, r.description]
        .filter((v): v is string => typeof v === 'string')
        .join(' ')
        .toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          query: String(args.query),
          filtering: 'client-side',
          scanned: records.length,
          truncated,
          matched: matches.length,
          results: matches.slice(skip, skip + limit),
        }, null, 2),
      }],
    };
  },

  async create_inventory_part(args) {
    if (!args.name) return { content: [{ type: 'text', text: 'Error: name is required' }], isError: true };
    const body = partBody(args);
    const data = await shopmonkeyRequest<InventoryPart>('POST', '/inventory_part', body);
    return { content: [{ type: 'text', text: JSON.stringify({ created: true, part: data }, null, 2) }] };
  },

  async update_inventory_part(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const body = partBody(args);
    if (args.activityNote !== undefined) body.activityNote = String(args.activityNote);
    if (Object.keys(body).length === 0) {
      return { content: [{ type: 'text', text: 'Error: nothing to update — pass at least one field' }], isError: true };
    }
    const data = await shopmonkeyRequest<InventoryPart>('PUT', `/inventory_part/${sanitizePathParam(String(args.id))}`, body);
    return { content: [{ type: 'text', text: JSON.stringify({ updated: true, sent: body, part: data }, null, 2) }] };
  },

  async adjust_inventory_quantity(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const change = Number(args.change);
    if (!Number.isFinite(change) || change === 0) {
      return { content: [{ type: 'text', text: 'Error: change must be a non-zero number' }], isError: true };
    }
    const path = `/inventory_part/${sanitizePathParam(String(args.id))}`;
    const current = await shopmonkeyRequest<InventoryPart>('GET', path);
    const before = Number((current as unknown as Record<string, unknown>).quantity ?? 0) || 0;
    const after = before + change;
    if (after < 0) {
      return { content: [{ type: 'text', text: `Error: on hand is ${before}; removing ${-change} would go below zero. Nothing was changed.` }], isError: true };
    }
    const body: Record<string, unknown> = { quantity: after };
    if (args.reason !== undefined) body.activityNote = String(args.reason);
    const data = await shopmonkeyRequest<InventoryPart>('PUT', path, body);
    return { content: [{ type: 'text', text: JSON.stringify({ id: args.id, before, change, after, part: data }, null, 2) }] };
  },

  async delete_inventory_part(args) {
    if (!args.id) return { content: [{ type: 'text', text: 'Error: id is required' }], isError: true };
    const body: Record<string, unknown> = {};
    if (args.reason !== undefined) body.reason = String(args.reason);
    const data = await shopmonkeyRequest<unknown>('PATCH', `/inventory_part/${sanitizePathParam(String(args.id))}/delete`, body);
    return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, softDelete: true, id: args.id, result: data }, null, 2) }] };
  },
};
