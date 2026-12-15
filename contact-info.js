(function (root) {
  const LABELS = {
    email: 'email',
    emails: 'email',
    phone: 'phone',
    phones: 'phone',
    website: 'website',
    websites: 'website',
    address: 'address',
    birthday: 'birthday',
    connected: 'connected',
    im: 'im',
    profile: 'profile',
    'your profile': 'profile',
  };
  const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const PHONE_RE = /(\+?\(?\d[\d\s().-]{5,}\d)\s*(?:\(\s*([A-Za-z]+)\s*\)|\b(mobile|home|work)\b)?/gi;
  const MODAL_SELECTOR = 'dialog, [role="dialog"], [aria-modal="true"], .artdeco-modal';

  function norm(value) {
    return String(value || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function hasLayout(doc) {
    const body = doc && doc.body;
    if (!body || typeof body.getBoundingClientRect !== 'function') return false;
    const rect = body.getBoundingClientRect();
    return Boolean(rect && (rect.width > 0 || rect.height > 0));
  }

  function rawText(el) {
    if (!el) return '';
    // innerText only reflects real line breaks when the page has layout.
    const text = hasLayout(el.ownerDocument) ? el.innerText : el.textContent;
    return String(text || el.textContent || '').replace(/\u00a0/g, ' ');
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (!hasLayout(el.ownerDocument)) return true;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility();
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function unique(values) {
    return Array.from(new Set(values.map((v) => String(v).trim()).filter(Boolean)));
  }

  function findContactControl(doc) {
    const matches = Array.from(
      doc.querySelectorAll('a, button, [role="button"], [role="link"]')
    ).filter((el) => {
      if (el.closest(MODAL_SELECTOR)) return false;
      const href = el.getAttribute('href') || '';
      return (
        el.id === 'top-card-text-details-contact-info' ||
        href.includes('/overlay/contact-info') ||
        norm(rawText(el)) === 'contact info' ||
        norm(el.getAttribute('aria-label')) === 'contact info'
      );
    });
    const visible = matches.filter(isVisible);
    const pool = visible.length ? visible : matches;
    return pool.find((el) => el.closest('main')) || pool[0] || null;
  }

  function parseContactText(text) {
    const lines = String(text || '')
      .split('\n')
      .map((line) => line.replace(/\u00a0/g, ' ').trim())
      .filter(Boolean);

    const phones = [];
    const mobiles = [];
    let section = null;
    let labelCount = 0;

    for (const line of lines) {
      const label = LABELS[norm(line)];
      if (label) {
        section = label;
        labelCount += 1;
        continue;
      }
      if (section !== 'phone') continue;

      const typeOnly = line.match(/^\(?\s*([A-Za-z]+)\s*\)?$/);
      if (typeOnly) {
        if (norm(typeOnly[1]) === 'mobile' && phones.length) mobiles.push(phones.pop());
        continue;
      }

      for (const match of line.matchAll(PHONE_RE)) {
        const number = match[1].trim();
        const digits = number.replace(/\D/g, '');
        if (digits.length < 7 || digits.length > 15) continue;
        const type = norm(match[2] || match[3]);
        if (type === 'mobile') mobiles.push(number);
        else phones.push(number);
      }
    }

    return {
      emails: unique(String(text || '').match(EMAIL_RE) || []),
      phones: unique(phones),
      mobiles: unique(mobiles),
      labelCount,
    };
  }

  function onContactRoute(doc) {
    const view = doc && doc.defaultView;
    const path = view && view.location ? String(view.location.pathname || '') : '';
    return path.includes('/overlay/contact-info');
  }

  function findContactModal(doc) {
    const anyModalCounts = onContactRoute(doc);
    const shown = Array.from(doc.querySelectorAll(MODAL_SELECTOR)).filter(
      (el) => isVisible(el) && (anyModalCounts || norm(rawText(el)).includes('contact info'))
    );
    if (!shown.length) return null;
    return shown
      .map((el) => ({ el, labels: parseContactText(rawText(el)).labelCount }))
      .sort((a, b) => b.labels - a.labels || rawText(a.el).length - rawText(b.el).length)[0].el;
  }

  function readContactModal(doc) {
    const modal = findContactModal(doc);
    if (!modal) return null;

    const modalText = rawText(modal);
    const parsed = parseContactText(modalText);
    // An empty modal shell shows only the "Contact info" heading.
    if (!parsed.labelCount && !/linkedin\.com\/in\//i.test(modalText)) return null;

    const mailto = Array.from(modal.querySelectorAll('a[href^="mailto:"]')).map((a) =>
      (a.getAttribute('href') || '').replace(/^mailto:/i, '').split('?')[0]
    );
    const tel = Array.from(modal.querySelectorAll('a[href^="tel:"]')).map((a) =>
      (a.getAttribute('href') || '').replace(/^tel:/i, '')
    );
    const mobiles = parsed.mobiles;
    const phones = unique([...parsed.phones, ...tel]).filter(
      (phone) => !mobiles.some((mobile) => mobile.replace(/\D/g, '') === phone.replace(/\D/g, ''))
    );

    return {
      emails: unique([...mailto, ...parsed.emails]),
      phones,
      mobiles,
      modalText,
    };
  }

  function readProfileStats(doc) {
    const main = doc.querySelector('main') || doc.body;
    const text = main ? rawText(main) : '';
    // The count must sit directly before the word, so "123 other mutual connections" is skipped.
    const connections = text.match(/(\d[\d,.]*\+?)\s+connections?\b/i);
    const followers = text.match(/(\d[\d,.]*\s?[KkMm]?\+?)\s+followers?\b/i);
    return {
      connections: connections ? connections[1].trim() : null,
      followers: followers ? followers[1].trim() : null,
    };
  }

  const pageApi = {
    profileStats() {
      return readProfileStats(document);
    },
    pageState() {
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
      };
    },
    clickContactInfo() {
      if (/\/(checkpoint|authwall|login|uas\/login)/.test(location.pathname)) return { blocked: true };
      const link = findContactControl(document);
      if (!link || !isVisible(link)) return { clicked: false };
      link.scrollIntoView({ block: 'center', behavior: 'instant' });

      const rect = link.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const atPoint = document.elementFromPoint(x, y);
      const target = atPoint && link.contains(atPoint) ? atPoint : link;
      const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0 };

      // LinkedIn's handlers listen for the full pointer sequence, not only "click".
      target.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerType: 'mouse' }));
      target.dispatchEvent(new MouseEvent('mouseover', base));
      target.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', buttons: 1 }));
      target.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
      if (typeof link.focus === 'function') link.focus();
      target.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerType: 'mouse' }));
      target.dispatchEvent(new MouseEvent('mouseup', base));
      target.dispatchEvent(new MouseEvent('click', base));
      return { clicked: true, stats: readProfileStats(document) };
    },
    modalOpen() {
      return Boolean(findContactModal(document));
    },
    readModal() {
      return readContactModal(document);
    },
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { findContactControl, parseContactText, readContactModal, readProfileStats };
  }
  root.liContactInfo = pageApi;
})(typeof globalThis !== 'undefined' ? globalThis : this);
