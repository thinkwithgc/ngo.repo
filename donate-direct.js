/*
 * donate.html: give straight to the trust (bank transfer, and UPI once its ID is live).
 *
 * This file holds NO secrets: only the public API address. The bank details
 * shown in the page are the same ones printed on the trust's letterhead; the
 * page's own copy is the fallback if the API cannot be reached.
 *
 * The form posts to Raktify's fund-donations API, never to Formspree, because
 * it carries a PAN and an address.
 *   bank transfer: POST /fund-donations/bank-transfer  (donor has already paid; sends the UTR)
 *   UPI:           POST /fund-donations/upi-intent     (returns a QR), then POST /fund-donations/utr
 *
 * Plain ES5-ish JS, no framework, no build.
 */
(function () {
  'use strict';

  var host = window.location.hostname;
  var LOCAL = host === 'localhost' || host === '127.0.0.1';
  var API = LOCAL ? 'http://localhost:3000' : 'https://raktify-api.azurewebsites.net';

  var form = document.getElementById('direct-form');
  if (!form) return;

  function $(id) {
    return document.getElementById(id);
  }
  function show(el, on) {
    if (el) el.hidden = !on;
  }

  var PAN_RE = /^[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]$/;
  var MOBILE_RE = /^(?:\+?91|0)?[6-9][0-9]{9}$/;
  var PIN_RE = /^[1-9][0-9]{5}$/;
  var UTR_RE = /^[0-9A-Z]{6,35}$/;

  var mode = 'bank';
  var upiState = null; // { reference, intent_token } once a UPI intent exists
  var config = null;

  // A sentence for every answer the API can give; never a raw code.
  var MESSAGES = {
    bank_not_configured: 'Bank-transfer details are not open on this page yet. Please try again in a few minutes.',
    upi_not_configured: 'UPI payments are not open yet. Please use the bank transfer above.',
    rate_limit_fund_donation: 'Too many attempts from this number today. Please try again tomorrow.',
    rate_limit_global: 'Too many requests. Please wait a minute and try again.',
    invalid_input: 'Please check the highlighted fields.',
    invalid_utr: 'That UTR does not look right. Copy it from your bank app: 6 to 35 letters and numbers.',
    invalid_paid_on: 'The date must be a real date from the last 60 days, and not in the future.',
    utr_already_used: 'This UTR is already recorded against another donation. Check it in your bank app, or email contact@choudhari.ngo.',
    utr_already_claimed: 'This UTR was already sent in. If that was you, no need to send it again. Otherwise email contact@choudhari.ngo.',
    already_confirmed: 'This donation is already confirmed, so the UTR cannot be changed.',
    not_found: 'We could not match this payment. Please refresh the page and start again.',
  };
  var FALLBACK =
    'We could not save this just now. Please try again in a few minutes. Nothing has been charged by this form.';

  function setFieldError(name, msg) {
    var input = form.querySelector('[name="' + name + '"]');
    var err = document.querySelector('[data-err="' + name + '"]');
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    if (err) {
      err.textContent = msg || '';
      err.hidden = !msg;
    }
  }

  function formatInr(n) {
    var s = String(Math.floor(Number(n)));
    if (s.length <= 3) return s;
    return s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + s.slice(-3);
  }

  function isoToday() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function isoDaysAgo(n) {
    var d = new Date(Date.now() - n * 86400000);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  function post(path, body) {
    return fetch(API + '/fund-donations' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().then(
        function (b) {
          return { ok: r.ok, status: r.status, body: b || {} };
        },
        function () {
          return { ok: false, status: r.status, body: {} };
        },
      );
    });
  }

  function sentence(out) {
    var code = out.body && out.body.error;
    return (code && MESSAGES[code]) || FALLBACK;
  }

  // ---- Copy buttons --------------------------------------------------------

  function copy(text, button, doneText) {
    var old = button.textContent;
    function done() {
      button.textContent = doneText || 'Copied';
      setTimeout(function () {
        button.textContent = old;
      }, 1800);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {});
    } else {
      var t = document.createElement('textarea');
      t.value = text;
      document.body.appendChild(t);
      t.select();
      try {
        document.execCommand('copy');
        done();
      } catch (e) {
        /* the text is on screen to copy by hand */
      }
      document.body.removeChild(t);
    }
  }

  function bankValue(key) {
    var el = document.querySelector('[data-bank="' + key + '"]');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  Array.prototype.forEach.call(document.querySelectorAll('.row-copy[data-copy]'), function (b) {
    b.addEventListener('click', function () {
      copy(bankValue(b.getAttribute('data-copy')), b);
    });
  });
  $('copy-all').addEventListener('click', function () {
    copy(
      'Account name: ' + bankValue('account_name') + '\n' +
        'Account number: ' + bankValue('account_no') + '\n' +
        'IFSC: ' + bankValue('ifsc') + '\n' +
        'Bank: ' + bankValue('bank_branch') + '\n' +
        'Account type: ' + bankValue('account_type'),
      this,
      '✅ Copied!',
    );
  });

  // ---- Config from the API -------------------------------------------------

  function applyConfig(cfg) {
    config = cfg;
    if (cfg.bank_enabled && cfg.bank) {
      var b = cfg.bank;
      var map = {
        account_name: b.account_name,
        account_no: b.account_no,
        ifsc: b.ifsc,
        bank_branch: [b.bank_name, b.branch].filter(Boolean).join(', '),
        account_type: b.account_type,
      };
      Object.keys(map).forEach(function (k) {
        var el = document.querySelector('[data-bank="' + k + '"]');
        if (el && map[k]) el.textContent = map[k];
      });
    }
    if (cfg.upi_enabled) {
      // The UPI ID is not printed here. It appears, with the QR, only after
      // the donor chooses to pay by UPI and continues.
      $('upi-soon').textContent = 'Pay with any UPI app. Your UPI ID and QR code appear after you tell us who is giving.';
      show($('upi-choose'), true);
      show($('mode-field'), true);
    }
    var note = $('direct-config-note');
    if (!cfg.bank_enabled && !cfg.upi_enabled) {
      note.textContent = 'This form is not open yet. Please check back in a few minutes.';
      show(note, true);
    }
  }

  function setMode(m) {
    mode = m;
    show($('paid-fields'), m === 'bank');
    show($('utr-hint'), m === 'bank');
    $('direct-submit').textContent = m === 'bank' ? 'Submit and get my receipt' : 'Continue to pay by UPI';
  }
  Array.prototype.forEach.call(form.querySelectorAll('input[name="mode"]'), function (r) {
    r.addEventListener('change', function () {
      if (r.checked) setMode(r.value);
    });
  });

  $('upi-choose').addEventListener('click', function () {
    var r = form.querySelector('input[name="mode"][value="upi"]');
    r.checked = true;
    setMode('upi');
    $('direct-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  var paid = form.paid_on;
  paid.max = isoToday();
  paid.min = isoDaysAgo(60);

  // Upper-case the PAN and UTR as they are typed.
  ['pan', 'utr'].forEach(function (n) {
    var el = form[n];
    el.addEventListener('input', function () {
      var p = el.selectionStart;
      el.value = el.value.toUpperCase();
      try {
        el.setSelectionRange(p, p);
      } catch (e) {
        /* some inputs refuse */
      }
    });
  });

  // ---- The donor form ------------------------------------------------------

  function read() {
    return {
      donor_name: form.donor_name.value.replace(/\s+/g, ' ').trim(),
      pan: form.pan.value.toUpperCase().replace(/\s+/g, ''),
      address: form.address.value.replace(/\s+/g, ' ').trim(),
      pincode: form.pincode.value.trim(),
      mobile: form.mobile.value.replace(/[\s-]/g, ''),
      amount: form.amount_rupees.value.replace(/[,\s]/g, ''),
      donation_type: form.donation_type.value,
      consent: form.consent.checked,
      utr: form.utr.value.replace(/\s+/g, '').toUpperCase(),
      paid_on: form.paid_on.value,
    };
  }

  function dateOk(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && s <= isoToday() && s >= isoDaysAgo(60);
  }

  function validate(v) {
    var e = {};
    if (v.donor_name.length < 2) e.donor_name = 'Enter your full name as it appears on your PAN card.';
    if (!PAN_RE.test(v.pan)) e.pan = 'Enter a valid 10-character PAN, like ABCPS1234D.';
    if (v.address.length < 8) e.address = 'Enter your full postal address.';
    if (!PIN_RE.test(v.pincode)) e.pincode = 'Enter a 6-digit pincode.';
    if (!MOBILE_RE.test(v.mobile)) e.mobile = 'Enter a 10-digit Indian mobile number.';
    var n = Number(v.amount);
    if (!/^[0-9]+$/.test(v.amount) || n < 1 || n > 10000000) e.amount_rupees = 'Enter an amount in whole rupees.';
    if (v.donation_type !== 'SG' && v.donation_type !== 'VC') e.donation_type = 'Choose what your gift is for.';
    if (mode === 'bank') {
      if (!dateOk(v.paid_on)) e.paid_on = 'Pick the date of your transfer (within the last 60 days).';
      if (!UTR_RE.test(v.utr)) e.utr = 'Enter the UTR from your bank app: 6 to 35 letters and numbers.';
    }
    if (!v.consent) e.consent = 'Please tick to agree before you continue.';
    return e;
  }

  var FIELDS = ['donor_name', 'pan', 'mobile', 'address', 'pincode', 'amount_rupees', 'paid_on', 'utr', 'donation_type', 'consent'];

  function finish(btn, label) {
    btn.disabled = false;
    btn.textContent = label;
  }

  function submit(e) {
    e.preventDefault();
    var v = read();
    var errors = validate(v);
    FIELDS.forEach(function (k) {
      setFieldError(k, errors[k]);
    });
    var status = $('direct-status');
    show(status, false);
    var first = FIELDS.filter(function (k) {
      return errors[k];
    })[0];
    if (first) {
      var el = form.querySelector('[name="' + first + '"]');
      if (el) el.focus();
      return;
    }
    var btn = $('direct-submit');
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';

    var body = {
      donor_name: v.donor_name,
      pan: v.pan,
      address: v.address,
      pincode: v.pincode,
      mobile: v.mobile,
      amount_rupees: Number(v.amount),
      donation_type: v.donation_type,
      consent: true,
    };
    var path = '/upi-intent';
    if (mode === 'bank') {
      path = '/bank-transfer';
      body.utr = v.utr;
      body.paid_on = v.paid_on;
    }

    post(path, body)
      .then(function (out) {
        if (out.ok) {
          if (mode === 'bank') return renderDone(out.body);
          return renderPay(out.body);
        }
        (out.body.fields || []).forEach(function (f) {
          setFieldError(f, 'Please check this.');
        });
        status.textContent = sentence(out);
        show(status, true);
      })
      .catch(function () {
        status.textContent = FALLBACK;
        show(status, true);
      })
      .then(function () {
        finish(btn, label);
      });
  }
  form.addEventListener('submit', submit);

  function renderDone(res) {
    show(form, false);
    $('done-ref').textContent = res.reference;
    show($('done-company'), res.individual_pan === false);
    show($('direct-done'), true);
    $('direct-done').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---- UPI -----------------------------------------------------------------

  function isPhone() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  }

  function renderPay(res) {
    upiState = { reference: res.reference, intent_token: res.intent_token };
    show(form, false);
    $('upi-ref').textContent = res.reference;
    $('upi-amount').textContent = '₹' + formatInr(res.amount_rupees);
    $('upi-payee').textContent = res.payee_name;
    $('upi-id').textContent = res.upi_id;
    $('upi-open').setAttribute('href', res.upi_link);
    show($('upi-open'), isPhone());
    var img = $('upi-qr');
    img.setAttribute('src', res.qr_data_url);
    img.setAttribute('alt', 'UPI QR code to pay ₹' + formatInr(res.amount_rupees) + ' to ' + res.payee_name);
    show($('upi-company'), res.individual_pan === false);
    $('upi-copy-id').onclick = function () {
      copy(res.upi_id, this);
    };
    var pd = $('utr-form').paid_on;
    pd.max = isoToday();
    pd.min = isoDaysAgo(60);
    show($('upi-pay'), true);
    $('upi-pay').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('utr-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target;
    var utr = f.utr.value.replace(/\s+/g, '').toUpperCase();
    var paidOn = f.paid_on.value;
    var bad = false;
    setFieldError('utr2', '');
    setFieldError('paid_on2', '');
    if (!UTR_RE.test(utr)) {
      setFieldError('utr2', 'Enter the UTR from your bank app: 6 to 35 letters and numbers.');
      bad = true;
    }
    if (!dateOk(paidOn)) {
      setFieldError('paid_on2', 'Pick the date you paid (within the last 60 days).');
      bad = true;
    }
    if (bad || !upiState) return;
    var status = $('utr-status');
    show(status, false);
    var btn = $('utr-submit');
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    post('/utr', {
      reference: upiState.reference,
      intent_token: upiState.intent_token,
      utr: utr,
      paid_on: paidOn,
    })
      .then(function (out) {
        if (out.ok) {
          show(f, false);
          show($('utr-done'), true);
          return;
        }
        status.textContent = sentence(out);
        show(status, true);
      })
      .catch(function () {
        status.textContent = FALLBACK;
        show(status, true);
      })
      .then(function () {
        finish(btn, label);
      });
  });

  setMode('bank');

  fetch(API + '/fund-donations/config', { headers: { Accept: 'application/json' } })
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (cfg) {
      if (cfg) applyConfig(cfg);
    })
    .catch(function () {
      /* API unreachable: the page's own bank details stay, and a submit says "try again in a few minutes" */
    });
})();
