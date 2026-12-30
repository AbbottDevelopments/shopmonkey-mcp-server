import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../../public/app.html', import.meta.url), 'utf8');

describe('estimator: Quick price layout', () => {
  it('shows the three sections, the Item | Qty/Rate | Price table and every total', () => {
    for (const t of ['Verify Before Quoting', 'Job Breakdown', '"Qty/Rate"', '"Shop Supplies"', '"EPA Fee"', '"GST"', '"PST"', '"Total with recommended"']) assert.ok(page.includes(t), t);
  });
  it('drops the internal basis and copies only parts, labour and the total', () => {
    assert.ok(!page.includes('Internal Basis & Rules'));
    assert.match(page, /`Parts: \$\{money\(partsCost\)\}`, `Labour: \$\{money\(labourCost\)\}`, `Total after taxes and fees: \$\{money\(T\.withTax\)\}`/);
  });
  it('uses the TJ colours and closes the phone CSS block so desktop gets the styles', () => {
    assert.match(page, /--tjred:#e0181f;--tjnavy:#10406f/);
    assert.match(page, /#f \.btns button\{min-height:44px\}\n\}\n\n\/\* Quick price/);
  });
});
