import test from 'node:test';
import assert from 'node:assert/strict';
import { uniqueAutomaticMatches } from '../src/profile-matching.js';
const best = matches => matches?.[0] || null;
test('two episode speakers competing for same profile remain unconfirmed', () => {
  const rows = [{speaker_id:'A',matches:[{profileId:'p1',score:.95}]},{speaker_id:'B',matches:[{profileId:'p1',score:.92}]},{speaker_id:'C',matches:[{profileId:'p2',score:.89}]}];
  const results=uniqueAutomaticMatches(rows,best);
  assert.equal(results.get('A'),null);assert.equal(results.get('B'),null);assert.equal(results.get('C').profileId,'p2');
});
test('no match does not interfere with unrelated unique matches',()=>{
  const results=uniqueAutomaticMatches([{speaker_id:'A',matches:[]},{speaker_id:'B',matches:[{profileId:'p1',score:.9}]}],best);
  assert.equal(results.get('A'),null);assert.equal(results.get('B').profileId,'p1');
});
