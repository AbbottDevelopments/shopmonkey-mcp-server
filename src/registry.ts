// All tool handlers by name, without the MCP SDK, so the estimate website can call
// them directly in-process (the same code the Claude connector uses).
import type { ToolHandlerMap } from './types/tools.js';
import * as orders from './tools/orders.js';
import * as customers from './tools/customers.js';
import * as vehicles from './tools/vehicles.js';
import * as inventory from './tools/inventory.js';
import * as services from './tools/services.js';
import * as estimates from './tools/estimates.js';
import * as onboarding from './tools/onboarding.js';
import * as history from './tools/history.js';
import * as labordata from './tools/labordata.js';
import * as library from './tools/library.js';
import * as knowledge from './tools/knowledge.js';
import * as vin from './tools/vin.js';

const modules = [orders, customers, vehicles, inventory, services, estimates, onboarding, history, labordata, library, knowledge, vin];
const handlers: ToolHandlerMap = {};
for (const m of modules) Object.assign(handlers, m.handlers);

/** Run a tool and return its parsed JSON result. Throws with the tool's message on error. */
export async function runTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const h = handlers[name];
  if (!h) throw new Error(`Unknown tool ${name}`);
  const r = (await h(args)) as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = r?.content?.find((c) => c.type === 'text')?.text ?? '';
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* plain text */ }
  if (r?.isError) {
    const msg = typeof data === 'object' && data && 'error' in data ? String((data as { error: unknown }).error) : text.replace(/^Error:\s*/, '');
    throw new Error(msg || `${name} failed`);
  }
  return data as T;
}
