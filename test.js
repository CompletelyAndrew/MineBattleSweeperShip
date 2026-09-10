'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML_PATH = path.join(__dirname, 'line-load.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.log('  ✗ ' + name);
    console.log('      ' + (err && err.message ? err.message : err));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg || 'values differ') + ' (expected ' + expected + ', got ' + actual + ')');
  }
}

// ---------------------------------------------------------------------
// 1. The full inline script must compile without syntax errors.
// ---------------------------------------------------------------------

console.log('\n1. Syntax check (full inline <script>)');

function extractInlineScripts(source) {
  const scripts = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    scripts.push(m[1]);
  }
  return scripts;
}

const inlineScripts = extractInlineScripts(html);

check('found exactly one inline <script> block', () => {
  assertEqual(inlineScripts.length, 1, 'expected a single inline script block');
});

check('inline script compiles with no syntax errors', () => {
  const src = inlineScripts[0];
  assert(src && src.trim().length > 0, 'inline script is empty');
  // vm.Script performs a full parse; throws SyntaxError on malformed JS.
  new vm.Script(src, { filename: 'line-load.html:inline-script' });
});

// ---------------------------------------------------------------------
// 2. Extract the PURE LOGIC block and load it headlessly.
// ---------------------------------------------------------------------

console.log('\n2. Extract & load PURE LOGIC block');

function extractPureLogic(source) {
  const startMarker = '// ===== PURE LOGIC START =====';
  const endMarker = '// ===== PURE LOGIC END =====';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('could not locate PURE LOGIC markers in line-load.html');
  }
  return source.slice(start, end + endMarker.length);
}

let pureLogicSrc = null;
check('PURE LOGIC block markers found', () => {
  pureLogicSrc = extractPureLogic(inlineScripts[0]);
  assert(pureLogicSrc.length > 100, 'pure logic block looks suspiciously small');
});

// Load the extracted block into a fresh CommonJS module so it can be
// required headlessly, exactly like a Node module.
const moduleWrapper =
  pureLogicSrc +
  '\nmodule.exports = { SHAPES, CONFIG, resetIdCounter, nextId, distance, ' +
  'createHub, createLine, createCarrier, createInitialState, findHub, findLine, ' +
  'pickDestShape, spawnParcel, reachableShapesOnLine, isDestinationReachable, ' +
  'handleHubArrival, moveCarrier, updateHubCapacity, tick, lineHasHub, ' +
  'extendPath, reconcileCarrierToLine };';

let Logic = null;
check('PURE LOGIC block executes headlessly and exports API', () => {
  const sandboxModule = { exports: {} };
  const sandbox = {
    module: sandboxModule,
    exports: sandboxModule.exports,
    console,
    Math,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleWrapper, { filename: 'pure-logic.js' }).runInContext(sandbox);
  Logic = sandbox.module.exports;
  assert(typeof Logic.tick === 'function', 'tick() not exported');
  assert(typeof Logic.createHub === 'function', 'createHub() not exported');
});

if (!Logic) {
  console.log('\nCannot continue: PURE LOGIC block failed to load.');
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(1);
}

// ---------------------------------------------------------------------
// Helpers for building small test scenarios.
// ---------------------------------------------------------------------

function freshScenario() {
  Logic.resetIdCounter();
  return {};
}

function runFor(state, seconds, dtStep) {
  const dt = dtStep || (1 / 60);
  let elapsed = 0;
  while (elapsed < seconds) {
    Logic.tick(state, dt);
    elapsed += dt;
    if (state.gameOver) break;
  }
  return state;
}

// ---------------------------------------------------------------------
// 3. Core rule tests.
// ---------------------------------------------------------------------

console.log('\n3. Core simulation rules');

check('a parcel on a connected line reaches a matching hub', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(200, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  const carrier = Logic.createCarrier(line.id, 3);
  state.carriers.push(carrier);

  const parcel = Logic.spawnParcel(state, hubA.id, 'square', 0);
  assertEqual(parcel.state, 'waiting', 'parcel should start waiting');

  runFor(state, 15);

  assertEqual(parcel.state, 'delivered', 'parcel should have been delivered');
  assert(hubB.queue.indexOf(parcel) === -1, 'delivered parcel should not remain queued');
  assert(hubA.queue.indexOf(parcel) === -1, 'delivered parcel should not remain at origin');
});

check('an unreachable parcel never delivers', () => {
  freshScenario();
  // Line only connects A (circle) and B (square). A triangle-destined
  // parcel spawned at A has nowhere to be dropped on this line.
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(200, 0, 'square');
  const hubC = Logic.createHub(400, 0, 'triangle'); // not on the line
  const state = Logic.createInitialState([hubA, hubB, hubC], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  const carrier = Logic.createCarrier(line.id, 3);
  state.carriers.push(carrier);

  const parcel = Logic.spawnParcel(state, hubA.id, 'triangle', 0);

  runFor(state, 20);

  assertEqual(parcel.state, 'waiting', 'unreachable parcel should still be waiting');
  assert(hubA.queue.indexOf(parcel) !== -1, 'unreachable parcel should remain queued at its origin');
  assert(carrier.cargo.indexOf(parcel) === -1, 'carrier should never have picked up an unreachable parcel');
});

check('a hub over capacity for N seconds triggers game over', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle', 2); // tiny capacity
  const hubB = Logic.createHub(500, 0, 'square');  // far away so carrier can't drain the queue in time
  const state = Logic.createInitialState([hubA, hubB], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  const carrier = Logic.createCarrier(line.id, 1); // tiny cargo capacity too
  state.carriers.push(carrier);

  // Flood hubA with parcels destined for a shape not reachable on the
  // line, so they pile up and are never drained.
  for (let i = 0; i < 6; i++) {
    Logic.spawnParcel(state, hubA.id, 'triangle', 0);
  }

  assertEqual(state.gameOver, false, 'should not be over immediately');

  runFor(state, Logic.CONFIG.OVERFLOW_LIMIT_SECONDS + 2);

  assertEqual(state.gameOver, true, 'game should be over after sustained overflow');
  assertEqual(state.gameOverReason, hubA.id, 'game over should be attributed to the overflowing hub');
});

check('a hub that dips back under capacity resets its overflow timer', () => {
  freshScenario();
  const hub = Logic.createHub(0, 0, 'circle', 3);
  const state = Logic.createInitialState([hub], [], []);

  for (let i = 0; i < 5; i++) Logic.spawnParcel(state, hub.id, 'square', 0);
  const wentOver = Logic.updateHubCapacity(hub, 1, Logic.CONFIG.OVERFLOW_LIMIT_SECONDS);
  assertEqual(wentOver, false, 'should not overflow immediately');
  assert(hub.overCapacitySince !== null, 'overCapacitySince should be set while over capacity');

  hub.queue.length = 1; // simulate draining below capacity
  Logic.updateHubCapacity(hub, 2, Logic.CONFIG.OVERFLOW_LIMIT_SECONDS);
  assertEqual(hub.overCapacitySince, null, 'overCapacitySince should reset once back under capacity');
});

check('score increments on delivery', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(150, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  const carrier = Logic.createCarrier(line.id, 3);
  state.carriers.push(carrier);

  assertEqual(state.score, 0, 'score should start at zero');

  Logic.spawnParcel(state, hubA.id, 'square', 0);
  runFor(state, 10);
  assertEqual(state.score, 1, 'score should increment after first delivery');
  assertEqual(state.delivered, 1, 'delivered count should also increment');

  Logic.spawnParcel(state, hubA.id, 'square', state.time);
  runFor(state, 10);
  assertEqual(state.score, 2, 'score should increment again after second delivery');
});

check('score never increments while a parcel is unreachable', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(150, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  state.carriers.push(Logic.createCarrier(line.id, 3));

  Logic.spawnParcel(state, hubA.id, 'triangle', 0); // triangle not on line
  runFor(state, 12);
  assertEqual(state.score, 0, 'score should stay zero when nothing can be delivered');
});

check('paused simulation does not advance time or move carriers', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(150, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB], [], []);
  const line = Logic.createLine([hubA.id, hubB.id]);
  state.lines.push(line);
  state.carriers.push(Logic.createCarrier(line.id, 3));
  state.paused = true;

  const before = JSON.stringify(state);
  Logic.tick(state, 1);
  const after = JSON.stringify(state);
  assertEqual(before, after, 'state should be unchanged while paused');
});

check('extendPath trims the path when dragging back over an earlier stop', () => {
  const path1 = Logic.extendPath([], 'h1');
  const path2 = Logic.extendPath(path1, 'h2');
  const path3 = Logic.extendPath(path2, 'h3');
  assertEqual(path3.join(','), 'h1,h2,h3', 'path should extend forward');
  const trimmed = Logic.extendPath(path3, 'h1');
  assertEqual(trimmed.join(','), 'h1', 'dragging back to h1 should trim path to just h1');
});

// ---------------------------------------------------------------------
// 4. Multi-line rules (multiple simultaneous lines/carriers)
// ---------------------------------------------------------------------

console.log('\n4. Multi-line rules');

check('two independent lines each deliver on their own coverage', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(200, 0, 'square');
  const hubD = Logic.createHub(600, 0, 'circle');
  const hubE = Logic.createHub(800, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB, hubD, hubE], [], []);

  const line1 = Logic.createLine([hubA.id, hubB.id]);
  const line2 = Logic.createLine([hubD.id, hubE.id]);
  state.lines.push(line1, line2);
  state.carriers.push(Logic.createCarrier(line1.id, 3));
  state.carriers.push(Logic.createCarrier(line2.id, 3));

  const p1 = Logic.spawnParcel(state, hubA.id, 'square', 0);
  const p2 = Logic.spawnParcel(state, hubD.id, 'square', 0);

  runFor(state, 15);

  assertEqual(p1.state, 'delivered', 'line 1 parcel should deliver via its own carrier');
  assertEqual(p2.state, 'delivered', 'line 2 parcel should deliver via its own carrier');
  assertEqual(state.delivered, 2, 'both independent lines should count toward delivered total');
});

check('a hub shared by two lines is served by whichever line covers the destination', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(200, 0, 'square');   // interchange: on both lines
  const hubC = Logic.createHub(400, 0, 'triangle');
  const state = Logic.createInitialState([hubA, hubB, hubC], [], []);

  const line1 = Logic.createLine([hubA.id, hubB.id]);   // reachable shapes: circle, square
  const line2 = Logic.createLine([hubB.id, hubC.id]);   // reachable shapes: square, triangle
  state.lines.push(line1, line2);
  const carrier1 = Logic.createCarrier(line1.id, 3);
  const carrier2 = Logic.createCarrier(line2.id, 3);
  state.carriers.push(carrier1, carrier2);

  // Parcel waits at the shared hub for a shape only line2 can reach.
  const parcel = Logic.spawnParcel(state, hubB.id, 'triangle', 0);

  runFor(state, 15);

  assertEqual(parcel.state, 'delivered', 'shared-hub parcel should be delivered by the line that covers it');
  assert(carrier1.cargo.indexOf(parcel) === -1, 'the line that cannot reach the destination should never carry it');
});

check('clearing one line does not disrupt deliveries on another', () => {
  freshScenario();
  const hubA = Logic.createHub(0, 0, 'circle');
  const hubB = Logic.createHub(200, 0, 'square');
  const hubD = Logic.createHub(600, 0, 'circle');
  const hubE = Logic.createHub(800, 0, 'square');
  const state = Logic.createInitialState([hubA, hubB, hubD, hubE], [], []);

  const line1 = Logic.createLine([hubA.id, hubB.id]);
  const line2 = Logic.createLine([hubD.id, hubE.id]);
  state.lines.push(line1, line2);
  const carrier1 = Logic.createCarrier(line1.id, 3);
  const carrier2 = Logic.createCarrier(line2.id, 3);
  state.carriers.push(carrier1, carrier2);

  // Simulate the player clearing line 2 (as the UI's clearLineSlot does).
  state.lines = state.lines.filter(l => l !== line2);
  state.carriers = state.carriers.filter(c => c !== carrier2);

  const parcel = Logic.spawnParcel(state, hubA.id, 'square', 0);
  runFor(state, 15);

  assertEqual(parcel.state, 'delivered', 'line 1 should keep working after line 2 is cleared');
  assertEqual(state.lines.length, 1, 'only line 1 should remain');
  assertEqual(state.carriers.length, 1, 'only line 1\'s carrier should remain');
});

// ---------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed > 0) {
  process.exit(1);
}
