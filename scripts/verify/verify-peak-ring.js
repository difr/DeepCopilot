// Renders the pricing-hours marker against a DOM stub. The data now arrives as
// whole minutes (`window` / `windowLeft`), so the stub feeds minutes directly.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');
const blkEls = src.slice(src.indexOf('  var ftHours = document.getElementById("ft-hours");'),
    src.indexOf('  var todoPop = document.getElementById("todo-pop");'));
const blkFns = src.slice(src.indexOf('  /* Peak / off-peak marker:'), src.indexOf('  function askPricingMode('));
if (!blkEls || !blkFns) throw new Error('pricing marker blocks not found');

const make = new Function('document', blkEls + blkFns + `
    return { setPricingMode,
             setEls: (o) => { ftHours = o.btn; ftHoursRing = o.ring; ftHoursBgPeak = o.peak; ftHoursBgOffPeak = o.off; } };`);

const mkEl = (id) => ({
    id, style: {}, title: '', textContent: '',
    dataset: { peak: 'Peak hours', offPeak: 'Off-peak hours ({0} discount)', left: '{0} left' },
    setAttribute(k, v) { this[k] = v; },
});
const btn = mkEl('ft-hours'), ring = mkEl('ft-hours-ring'), peak = mkEl('bg-peak'), off = mkEl('bg-off');
const api = make({ getElementById: () => null });
api.setEls({ btn, ring, peak, off });

const C = 50.265;
const mode = (isOff, windowMin, leftMin) => ({
    hourly: true, off_peak: isOff, multiplier: 0.5, when: Date.now(),
    window: windowMin, windowLeft: leftMin,
});

// 1. Off-peak weekend just started: green in full, grey absent.
api.setPricingMode(mode(true, 3600, 3599));
console.log('off-peak start ->', 'display:', JSON.stringify(btn.style.display),
    '| green bg:', JSON.stringify(off.style.display), '| red bg hidden:', JSON.stringify(peak.style.display),
    '| grey offset:', Number(ring['stroke-dashoffset']).toFixed(2), '(expect ~' + C.toFixed(2) + ' = no grey)');

// 2. A quarter gone: grey covers exactly that quarter.
api.setPricingMode(mode(true, 60, 45));
console.log('quarter gone   ->', 'grey offset:', Number(ring['stroke-dashoffset']).toFixed(2),
    '(expect ~' + (C * 0.75).toFixed(2) + ', grey = 25%)');

// 3. Peak, three quarters gone: red background, grey nearly complete.
api.setPricingMode(mode(false, 60, 15));
console.log('peak 3/4       ->', 'green bg hidden:', JSON.stringify(off.style.display), '| red bg:', JSON.stringify(peak.style.display),
    '| grey offset:', Number(ring['stroke-dashoffset']).toFixed(2), '(expect ~' + (C * 0.25).toFixed(2) + ')',
    '| title:', JSON.stringify(btn.title));

// 4. Window over: grey closes the ring completely.
api.setPricingMode(mode(false, 60, 0));
console.log('window over    ->', 'grey offset:', Number(ring['stroke-dashoffset']).toFixed(2), '(expect 0 = fully grey)');

// 5. Hourly policy without a drawn window: no grey at all, tooltip refreshed anyway.
api.setPricingMode({ hourly: true, off_peak: true, multiplier: 0.5, window: 0, windowLeft: 0 });
console.log('no window      ->', 'display:', JSON.stringify(btn.style.display),
    '| grey offset:', Number(ring['stroke-dashoffset']).toFixed(2), '(expect ~' + C.toFixed(2) + ' = no grey)',
    '| title:', JSON.stringify(btn.title));
api.setPricingMode({ hourly: false });
console.log('not hourly     ->', 'display:', JSON.stringify(btn.style.display));
