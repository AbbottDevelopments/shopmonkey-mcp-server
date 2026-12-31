// Wiring diagrams for the tech tool. Shop rule: no guessing - a real diagram only ever comes from a licensed
// source (ALLDATA Connect, Mitchell 1, MOTOR, Identifix...). Until one is connected, the viewer shows a clearly
// labelled DEMO circuit so techs can learn the controls; it is never presented as the car's wiring.
import type { Row } from './shop.js';

/** A licensed wiring source plugs in here. None is connected yet. */
export interface WiringProvider { name: string; diagramsFor(input: { vin: string; vehicle: string; job: string }): Promise<Row[]> }
let provider: WiringProvider | undefined;
export function setWiringProvider(p: WiringProvider | undefined): void { provider = p; }

// Jobs where a tech is likely to want wiring: electrical faults, diagnosis, sensors, modules, lighting...
const WIRING_JOB = /wir(e|ing)|electric|short|open circuit|no[ -]?(start|crank)|parasitic|drain|battery|alternator|starter|charging|module|ecu|ecm|pcm|bcm|tcm|sensor|switch|relay|fuse|connector|harness|ground|lamp|light|bulb|horn|window regulator|lock actuator|blower|fan motor|abs|airbag|srs|can ?bus|network|communication|u0\d{3}|[pbcu]\d{4}|diag|check engine|cel|scan|electronic/i;
export const wantsWiring = (text: string): boolean => WIRING_JOB.test(text);

/** What the viewer gets for a job: licensed diagrams when a source is connected, otherwise the demo. */
export async function wiringFor(input: { vin: string; vehicle: string; job: string }): Promise<Row> {
  if (provider) {
    const diagrams = await provider.diagramsFor(input);
    return { licensed: true, source: provider.name, diagrams };
  }
  return { licensed: false, source: null, reason: 'No licensed wiring source is connected yet (ALLDATA, Mitchell 1, MOTOR or Identifix). This is a demo circuit to learn the viewer - it is NOT this vehicle\'s wiring.', diagrams: [DEMO] };
}

/* A made-up circuit, deliberately generic, to show the controls. Not any real vehicle. */
const DEMO: Row = {
  id: 'demo-fan', title: 'DEMO: radiator fan circuit (not real vehicle data)', demo: true,
  size: [1000, 640],
  components: [
    { id: 'bat', name: 'Battery', type: 'battery', x: 60, y: 60, w: 120, h: 70, location: 'Engine bay, front left (demo)', pins: [{ id: '+', label: '+', x: 120, y: 35 }] },
    { id: 'f12', name: 'Fuse F12 40A', type: 'fuse', x: 300, y: 70, w: 90, h: 50, location: 'Underhood fuse box (demo)', pins: [{ id: '1', label: '1', x: 0, y: 25 }, { id: '2', label: '2', x: 90, y: 25 }] },
    { id: 'f7', name: 'Fuse F7 10A', type: 'fuse', x: 300, y: 200, w: 90, h: 50, location: 'Underhood fuse box (demo)', pins: [{ id: '1', label: '1', x: 0, y: 25 }, { id: '2', label: '2', x: 90, y: 25 }] },
    { id: 'rly', name: 'Fan relay', type: 'relay', x: 520, y: 60, w: 140, h: 190, location: 'Underhood fuse box (demo)', pins: [{ id: '30', label: '30', x: 0, y: 35 }, { id: '87', label: '87', x: 140, y: 35 }, { id: '86', label: '86', x: 0, y: 165 }, { id: '85', label: '85', x: 140, y: 165 }] },
    { id: 'fan', name: 'Radiator fan motor', type: 'motor', x: 800, y: 50, w: 140, h: 110, location: 'Behind radiator (demo)', pins: [{ id: 'A', label: 'A', x: 0, y: 45 }, { id: 'B', label: 'B', x: 70, y: 110 }] },
    { id: 'ecm', name: 'Engine control module', type: 'module', x: 760, y: 330, w: 200, h: 180, location: 'Engine bay, right side (demo)', pins: [{ id: 'C2-14', label: 'C2-14', x: 0, y: 40 }, { id: 'C2-30', label: 'C2-30', x: 0, y: 110 }, { id: 'C1-5', label: 'C1-5', x: 100, y: 180 }] },
    { id: 'ect', name: 'Coolant temp sensor', type: 'sensor', x: 420, y: 420, w: 140, h: 80, location: 'Thermostat housing (demo)', pins: [{ id: '1', label: '1', x: 140, y: 25 }, { id: '2', label: '2', x: 140, y: 60 }] },
    { id: 's1', name: 'Splice S101', type: 'splice', x: 840, y: 590, w: 16, h: 16, pins: [{ id: 'a', x: 8, y: 8 }] },
    { id: 'g1', name: 'Ground G101', type: 'ground', x: 840, y: 610, w: 30, h: 24, location: 'Left frame rail (demo)', pins: [{ id: 'g', x: 15, y: 0 }] },
  ],
  wires: [
    { id: 'w1', from: ['bat', '+'], to: ['f12', '1'], color: 'RED', gauge: '6', circuit: '2', signal: 'Battery positive', points: [[180, 95], [240, 95], [240, 95], [300, 95]] },
    { id: 'w1b', from: ['bat', '+'], to: ['f7', '1'], color: 'RED', gauge: '6', circuit: '2', signal: 'Battery positive', points: [[180, 95], [240, 95], [240, 225], [300, 225]] },
    { id: 'w2', from: ['f12', '2'], to: ['rly', '30'], color: 'RED/WHT', gauge: '10', circuit: '42', signal: 'Fused B+ to fan relay', points: [[390, 95], [520, 95]] },
    { id: 'w3', from: ['rly', '87'], to: ['fan', 'A'], color: 'BLU', gauge: '10', circuit: '228', signal: 'Fan motor supply', points: [[660, 95], [800, 95]] },
    { id: 'w4', from: ['fan', 'B'], to: ['s1', 'a'], color: 'BLK', gauge: '10', circuit: '150', signal: 'Ground', points: [[870, 160], [870, 260], [980, 260], [980, 598], [848, 598]] },
    { id: 'w5', from: ['s1', 'a'], to: ['g1', 'g'], color: 'BLK', gauge: '10', circuit: '150', signal: 'Ground', points: [[848, 598], [855, 610]] },
    { id: 'w6', from: ['f7', '2'], to: ['rly', '86'], color: 'PNK', gauge: '20', circuit: '39', signal: 'Ignition-fed relay coil supply', points: [[390, 225], [460, 225], [460, 225], [520, 225]] },
    { id: 'w7', from: ['rly', '85'], to: ['ecm', 'C2-14'], color: 'GRN/YEL', gauge: '20', circuit: '473', signal: 'Fan relay control (ECM grounds to switch on)', points: [[660, 225], [720, 225], [720, 370], [760, 370]] },
    { id: 'w8', from: ['ect', '1'], to: ['ecm', 'C2-30'], color: 'YEL', gauge: '20', circuit: '410', signal: 'Coolant temp signal (5 V reference pulled down)', points: [[560, 445], [660, 445], [660, 440], [760, 440]] },
    { id: 'w9', from: ['ect', '2'], to: ['s1', 'a'], color: 'BLK/WHT', gauge: '20', circuit: '452', signal: 'Sensor ground', points: [[560, 480], [620, 480], [620, 598], [848, 598]] },
    { id: 'w10', from: ['ecm', 'C1-5'], to: ['s1', 'a'], color: 'BLK', gauge: '16', circuit: '150', signal: 'ECM ground', points: [[860, 510], [860, 590], [848, 598]] },
  ],
};
