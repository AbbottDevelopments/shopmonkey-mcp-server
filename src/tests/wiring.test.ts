import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { wantsWiring, wiringFor, setWiringProvider } from '../tech/wiring.js';

describe('wiring diagrams', () => {
  afterEach(() => setWiringProvider(undefined));
  it('offers wiring on electrical and diagnosis jobs, not on mechanical ones', () => {
    for (const j of ['Diagnose no-crank', 'Check engine light - P0420', 'Parasitic drain test', 'Replace window regulator', 'Headlight bulb', 'Wiring repair at harness', 'Coolant temp sensor']) assert.equal(wantsWiring(j), true, j);
    for (const j of ['Front brake pads and rotors', '0W20 synthetic oil change', 'Tire changeover', 'Wheel alignment']) assert.equal(wantsWiring(j), false, j);
  });
  it('never passes the demo off as the car: it is labelled, and a licensed source replaces it', async () => {
    const d = await wiringFor({ vin: '', vehicle: '2015 Honda Civic', job: 'Diagnose fan' });
    assert.equal(d.licensed, false); assert.match(String(d.reason), /NOT this vehicle/);
    const first = (d.diagrams as Array<{ demo: boolean; title: string }>)[0];
    assert.equal(first.demo, true); assert.match(first.title, /DEMO/);
    setWiringProvider({ name: 'Licensed source', diagramsFor: async () => [{ id: 'real', title: 'Fan circuit', components: [], wires: [] }] });
    const r = await wiringFor({ vin: 'X', vehicle: 'V', job: 'J' });
    assert.equal(r.licensed, true); assert.equal(r.source, 'Licensed source'); assert.equal((r.diagrams as Array<{ id: string }>)[0].id, 'real');
  });
});
