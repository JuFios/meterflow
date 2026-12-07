import { processTimeZone } from './support/time-zone';

const itIfExpected = process.env.EXPECT_TZ ? it : it.skip;

describe('test environment time zone', () => {
  itIfExpected('runs in the zone requested by EXPECT_TZ', () => {
    expect(processTimeZone()).toBe(process.env.EXPECT_TZ);
  });
});
