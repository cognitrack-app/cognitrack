import { readFileSync } from 'fs';
import { join } from 'path';
import {
  evaluateAndroidCapability,
  evaluateDesktopCapability,
  evaluateIosCapability,
  parsePlatformCapability,
  qualifyObservations,
  verifyTimeAuthorityEvidence,
} from '../src';

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/evidence-contract-v1.json'), 'utf8'),
);
const clockFixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/clock-provenance-v1.json'), 'utf8'),
);

describe('platform capability and evidence contract (Phase 5B.3A)', () => {
  for (const c of fixture.androidCases) {
    test('android: ' + c.name, () => {
      expect(evaluateAndroidCapability(c.input)).toEqual(c.expected);
    });
  }

  for (const c of fixture.iosCases) {
    test('ios: ' + c.name, () => {
      expect(evaluateIosCapability(c.input)).toEqual(c.expected);
    });
  }

  for (const c of fixture.desktopCases) {
    test('desktop: ' + c.name, () => {
      expect(evaluateDesktopCapability(c.input)).toEqual(c.expected);
    });
  }

  for (const c of fixture.invalidReports) {
    test('rejects invalid report: ' + c.name, () => {
      expect(() => parsePlatformCapability(c.report)).toThrow();
    });
  }

  test('device-state-interactive is never promoted to foreground-active or confirmed-inactive', () => {
    const anchorResult = verifyTimeAuthorityEvidence(
      clockFixture.anchor,
      'boot-A',
      clockFixture.policy,
    );
    if (!anchorResult.accepted) throw new Error('Expected valid anchor');

    const result = qualifyObservations({
      device: { deviceId: 'phone-A', deviceType: 'phone' },
      window: { startMs: 1734998400000, endMs: 1735084800000 },
      revision: 1,
      anchor: anchorResult.verified,
      policy: clockFixture.policy,
      observations: [
        {
          source: 'android',
          kind: 'device-state-interactive',
          evidenceQuality: 'monotonic-bracketed',
          clockId: 'boot-A',
          monoStartMs: 2100,
          monoEndMs: 12100,
          captureLatencyMs: 5,
          samplingUncertaintyMs: 0,
          extraRoundingMs: 0,
          reason: 'screen-interactive',
        },
      ],
    });

    expect(result).toEqual({
      status: 'unavailable',
      snapshot: null,
      diagnostics: {
        acceptedObservationCount: 0,
        unknownObservationCount: 1,
        rejectedReasons: ['interactive-not-user-activity'],
        boundaryClipped: false,
        maxUncertaintyMs: null,
        worstCaseUncertainty: null,
      },
    });
  });
  test('unverified Android wall projection is never qualified even with an anchor', () => {
    const anchorResult = verifyTimeAuthorityEvidence(clockFixture.anchor, 'boot-A', clockFixture.policy);
    if (!anchorResult.accepted) throw new Error('Expected valid anchor');
    const result = qualifyObservations({device: {deviceId:'phone-A',deviceType:'phone'}, window:{startMs:1734998400000,endMs:1735084800000},revision:1,anchor:anchorResult.verified,policy:clockFixture.policy,observations:[{source:'android',kind:'foreground-active',evidenceQuality:'monotonic-mapped',clockId:'boot-A',monoStartMs:2100,monoEndMs:12100,captureLatencyMs:5,samplingUncertaintyMs:0,extraRoundingMs:0,reason:null}]});
    expect(result.status).toBe('unaligned');
    expect(result.snapshot).toBeNull();
  });

});
