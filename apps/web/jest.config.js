const nextJest = require('next/jest');

// Component tests run the dashboard's pages in jsdom with `fetch` replaced, so no API or browser is needed.
module.exports = nextJest({ dir: './' })({
  testEnvironment: 'jsdom',
  testMatch: ['<rootDir>/test/**/*.spec.ts?(x)'],
});
