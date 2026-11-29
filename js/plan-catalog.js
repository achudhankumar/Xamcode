/* Single catalog shared by the server and pricing view. */
(function (root) {
  'use strict';
  const plan = (id, name, pricePaise, pdfs, lessons, aura) => Object.freeze({
    id, name, pricePaise, allowances: Object.freeze({ pdfs, lessons, aura })
  });
  const catalog = Object.freeze({
    version: 'india-intro-2026-11',
    currency: 'INR',
    renewal: 'monthly',
    plans: Object.freeze([
      plan('normal', 'Normal', 0, 5, 10, 20),
      plan('pro', 'Pro', 19900, 15, 50, 100),
      plan('plus', 'Plus', 39900, 40, 150, 300),
      plan('premium', 'Premium', 79900, 100, 400, 800)
    ])
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = catalog;
  else { root.XC ||= {}; root.XC.planCatalog = catalog; }
})(typeof window !== 'undefined' ? window : null);
