const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const {
  findContactControl,
  parseContactText,
  readContactModal,
  readProfileStats,
} = require('./contact-info');

const PROFILE_HTML = `<!DOCTYPE html>
<html>
  <body>
    <section id="messaging">
      <h1>Messaging</h1>
    </section>
    <main>
      <section id="profile">
        <h1>Sajid Ijaz</h1>
        <a id="top-card-text-details-contact-info" href="/in/sajid-ijaz-8a9028b9/overlay/contact-info/">Contact info</a>
      </section>
    </main>
    <dialog open aria-labelledby="dialog-header">
<h2 id="dialog-header">Contact info</h2>
<section>
<h3>Sajid Ijaz's Profile</h3>
<a href="https://www.linkedin.com/in/sajid-ijaz-8a9028b9/">linkedin.com/in/sajid-ijaz-8a9028b9</a>
</section>
<section>
<h3>Phone</h3>
<span>+49 40 1234567</span> <span>(Home)</span>
<span>+4915772100194</span> <span>(Mobile)</span>
</section>
<section>
<h3>Email</h3>
<a href="mailto:sajid.ijaz92@gmail.com">sajid.ijaz92@gmail.com</a>
</section>
<section>
<h3>Connected</h3>
<span>Mar 3, 2020</span>
</section>
    </dialog>
  </body>
</html>`;

test('finds the Contact info link in the profile section, not the messaging header', () => {
  const { document } = parseHTML(PROFILE_HTML);
  const link = findContactControl(document);
  assert.equal(link?.id, 'top-card-text-details-contact-info');
});

test('copies phone, mobile and email from the open Contact info modal', () => {
  const { document } = parseHTML(PROFILE_HTML);
  const data = readContactModal(document);
  assert.ok(data);
  assert.deepEqual(data.emails, ['sajid.ijaz92@gmail.com']);
  assert.deepEqual(data.phones, ['+49 40 1234567']);
  assert.deepEqual(data.mobiles, ['+4915772100194']);
});

test('reads connections and followers from the profile card, not mutual connections', () => {
  const { document } = parseHTML(`<!DOCTYPE html><body>
    <main>
<h1>Sajid Ijaz</h1>
<p>Hamburg, Germany · Contact info</p>
<p>Mashood, Ahmed and 123 other mutual connections</p>
<p>2,345 followers</p>
<p>500+ connections</p>
    </main>
  </body>`);
  assert.deepEqual(readProfileStats(document), { connections: '500+', followers: '2,345' });
});

test('leaves followers empty when the profile does not show them', () => {
  const { document } = parseHTML(`<!DOCTYPE html><body><main>
<h1>Ali</h1>
<p>87 connections</p>
  </main></body>`);
  assert.deepEqual(readProfileStats(document), { connections: '87', followers: null });
});

test('reads a mobile label that sits on its own line', () => {
  const parsed = parseContactText('Contact info\nPhone\n+92 300 1234567\nMobile\nEmail\nali@example.com');
  assert.deepEqual(parsed.mobiles, ['+92 300 1234567']);
  assert.deepEqual(parsed.phones, []);
  assert.deepEqual(parsed.emails, ['ali@example.com']);
});

test('reads two numbers that the browser renders on one line', () => {
  const parsed = parseContactText('Phone\n+49 40 1234567 (Home) +4915772100194 (Mobile)\nEmail\na@b.co');
  assert.deepEqual(parsed.phones, ['+49 40 1234567']);
  assert.deepEqual(parsed.mobiles, ['+4915772100194']);
});

test('waits while the modal is closed or still an empty shell', () => {
  const closed = parseHTML(`<!DOCTYPE html><body>
    <dialog><h2>Contact info</h2><section><h3>Email</h3><a href="mailto:a@b.co">a@b.co</a></section></dialog>
  </body>`);
  assert.equal(readContactModal(closed.document), null);

  const shell = parseHTML(`<!DOCTYPE html><body><dialog open><h2>Contact info</h2></dialog></body>`);
  assert.equal(readContactModal(shell.document), null);
});

test('reads a modal that has no phone or email, so the profile is not retried forever', () => {
  const { document } = parseHTML(`<!DOCTYPE html><body>
    <div role="dialog">
<h2>Contact info</h2>
<h3>Your profile</h3>
<a href="https://www.linkedin.com/in/someone/">linkedin.com/in/someone</a>
    </div>
  </body>`);
  const data = readContactModal(document);
  assert.ok(data);
  assert.deepEqual(data.emails, []);
  assert.deepEqual(data.phones, []);
  assert.deepEqual(data.mobiles, []);
});
