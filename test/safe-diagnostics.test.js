import fumifier from '../dist/index.mjs';
import * as chai from 'chai';
import { FhirStructureNavigator } from '@outburn/structure-navigator';
import { FhirSnapshotGenerator } from 'fhir-snapshot-generator';
import { FhirTerminologyRuntime } from 'fhir-terminology-runtime';
import { FhirPackageExplorer } from 'fhir-package-explorer';

const { expect } = chai;

const input = [
  { ID: '1234', STATUS: 'finished' },
  { ID: '1235', STATUS: 'invalid-status' }
];

const encounterBody = `
  Instance: ID
  InstanceOf: Encounter
  * status = STATUS
  * class.code = 'AMB'
`;

describe('$safe and verbose diagnostics', function() {
  let navigator;
  let terminologyRuntime;

  before(async function() {
    const fpe = await FhirPackageExplorer.create({
      context: ['il.core.fhir.r4#0.21.0', 'fumifier.test.pkg#0.1.0'],
      cachePath: './test/.test-cache',
      fhirVersion: '4.0.1',
      cacheMode: 'lazy'
    });
    const fsg = await FhirSnapshotGenerator.create({ fpe, fhirVersion: '4.0.1', cacheMode: 'lazy' });
    navigator = new FhirStructureNavigator(fsg);
    terminologyRuntime = await FhirTerminologyRuntime.create({ fpe });
  });

  const compile = (expression) => fumifier(expression, { navigator, terminologyRuntime });
  const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

  it('does not report an error that $safe caught', async function() {
    const expr = await compile(`(
      $generateEncounter := function($entry) { $entry.(${encounterBody}) }.$safe();
      $.$generateEncounter($)
    )`);
    const report = await expr.evaluateVerbose(input, undefined, { logger: silentLogger });

    expect(report.status).to.equal(200);
    expect(report.ok).to.equal(true);
    expect(report.diagnostics.error).to.deep.equal([]);
    expect(report.result).to.have.length(2);
    expect(report.result[0].ok).to.equal(true);
    expect(report.result[0].result.status).to.equal('finished');
    expect(report.result[1].ok).to.equal(false);
    expect(report.result[1].error.code).to.equal('F5120');
  });

  it('does not report caught errors from concurrent $safe calls', async function() {
    const bad = [
      { ID: '1', STATUS: 'bad-1' },
      { ID: '2', STATUS: 'bad-2' },
      { ID: '3', STATUS: 'finished' },
      { ID: '4', STATUS: 'bad-4' }
    ];
    const expr = await compile(`(
      $generateEncounter := function($entry) { $entry.(${encounterBody}) }.$safe();
      $pMap($, $generateEncounter)
    )`);
    const report = await expr.evaluateVerbose(bad, undefined, { logger: silentLogger });

    expect(report.status).to.equal(200);
    expect(report.diagnostics.error).to.deep.equal([]);
    expect(report.result.map(r => r.ok)).to.deep.equal([false, false, true, false]);
  });

  it('keeps warnings that the failed $safe call made before the error', async function() {
    const expr = await compile(`(
      $generateEncounter := function($entry) { $entry.($warn('before ' & ID); ${encounterBody}) }.$safe();
      $.$generateEncounter($)
    )`);
    const report = await expr.evaluateVerbose(input, undefined, { logger: silentLogger });

    expect(report.diagnostics.error).to.deep.equal([]);
    const warnings = report.diagnostics.warning.map(w => w.message);
    expect(warnings).to.include('before 1234');
    expect(warnings).to.include('before 1235');
  });

  it('still reports the same error when it is not caught by $safe', async function() {
    const expr = await compile(`(
      $generateEncounter := function($entry) { $entry.(${encounterBody}) };
      $.$generateEncounter($)
    )`);
    const report = await expr.evaluateVerbose(input, undefined, { logger: silentLogger });

    expect(report.ok).to.equal(false);
    expect(report.status).to.equal(206);
    expect(report.diagnostics.error.map(e => e.code)).to.include('F5120');
  });

  it('reports an uncaught error even when $safe caught the same error before', async function() {
    const expr = await compile(`(
      $make := function($entry) { $entry.(${encounterBody}) };
      $safeMake := $make.$safe();
      $first := $safeMake($[1]);
      $make($[1])
    )`);
    const report = await expr.evaluateVerbose(input, undefined, { logger: silentLogger });

    expect(report.ok).to.equal(false);
    expect(report.diagnostics.error.map(e => e.code)).to.include('F5120');
  });
});
