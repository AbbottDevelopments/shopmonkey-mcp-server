import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../../public/tech.html', import.meta.url), 'utf8');

describe('tech tool: Add pics button', () => {
  it('sits next to Talk through it on the inspection screen', () => {
    assert.match(page, /addPics\(i\) \}, "📷 Add pics"\), h\("a\.btn\.main", \{ href: `#\/talk\//);
  });
  it('asks which item, then lets the tech pick several photos (and videos when turned on)', () => {
    assert.match(page, /Which item are the pictures for\?/);
    assert.match(page, /accept: j\.videos \? "image\/\*,video\/\*" : "image\/\*", multiple: true/);
    assert.match(page, /queue\("photo:" \+ id, "photo"/);
  });
});
