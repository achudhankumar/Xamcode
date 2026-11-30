/* Single catalog shared by the server and pricing view. */
(function (root) {
  'use strict';
  const plan = (id, name, pricePaise, pdfs, lessons, aura, savedStudies) => Object.freeze({
    id, name, pricePaise, savedStudies, allowances: Object.freeze({ pdfs, lessons, aura })
  });
  const catalog = Object.freeze({
    version: 'india-intro-2026-11',
    currency: 'INR',
    renewal: 'monthly',
    plans: Object.freeze([
      plan('normal', 'Normal', 0, 5, 10, 20, 50),
      plan('pro', 'Pro', 19900, 15, 50, 100, 150),
      plan('plus', 'Plus', 39900, 40, 150, 300, 400),
      plan('premium', 'Premium', 79900, 100, 400, 800, 1000)
    ])
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = catalog;
  else { root.XC ||= {}; root.XC.planCatalog = catalog; }
})(typeof window !== 'undefined' ? window : null);
