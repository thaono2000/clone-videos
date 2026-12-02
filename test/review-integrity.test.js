import test from 'node:test';
import assert from 'node:assert/strict';
import { originalPrediction, evaluationBaseline, baselineMatches, editedMapping, isNoSpeech, validateTimelineIdentity } from '../src/review-integrity.js';
const status = c => c.speakerConfidenceStatus || 'LOW_CONFIDENCE';
const cue = {cueId:'cue-0',start:1,end:2,sourceText:'你好',speakerId:'A',speakerConfidenceStatus:'HIGH_CONFIDENCE'};
test('explicit null model prediction survives human corrections',()=>{
 const c={...cue,modelSuggestedSpeakerId:null,modelConfidenceStatus:'LOW_CONFIDENCE'};
 assert.equal(originalPrediction(c,status).modelSuggestedSpeakerId,null);
 assert.equal(evaluationBaseline(c,0,status).modelSuggestedSpeakerId,null);
});
test('changing HIGH speaker or timestamps requires explicit confirmation',()=>{
 assert.equal(editedMapping(cue,{...cue,speakerId:'B'},status).speakerConfidenceStatus,'LOW_CONFIDENCE');
 assert.equal(editedMapping(cue,{...cue,start:1.1},status).speakerConfidenceStatus,'LOW_CONFIDENCE');
 assert.equal(editedMapping(cue,cue,status).speakerConfidenceStatus,'HIGH_CONFIDENCE');
 assert.equal(editedMapping(cue,{...cue,speakerId:'B',speakerConfirmed:true},status).speakerConfidenceStatus,'MANUALLY_CONFIRMED');
});
test('removing confirmation invalidates manually confirmed cue',()=>{
 assert.equal(editedMapping({...cue,speakerConfidenceStatus:'MANUALLY_CONFIRMED'},{...cue,speakerConfirmed:false},status).speakerConfidenceStatus,'LOW_CONFIDENCE');
});
test('evaluation baseline survives split and timestamp edits',()=>{
 const b=evaluationBaseline(cue,0,status);
 assert.equal(baselineMatches(cue,b),true);
 assert.equal(baselineMatches({...cue,start:1.1},b),false);
 assert.equal(baselineMatches({...cue,cueId:'cue-0:split-0'},b),false);
 assert.equal(evaluationBaseline({...cue,evaluationBaseline:b,speakerId:'B'},0,status),b);
});
test('only reviewed no-speech may skip synthesis',()=>{
 assert.equal(isNoSpeech({groundTruthReviewed:true,groundTruthStatus:'no_speech'}),true);
 assert.equal(isNoSpeech({groundTruthReviewed:false,groundTruthStatus:'no_speech'}),false);
});
test('timeline rejects missing and duplicate original cues but permits explicit splits',()=>{
 const cues=[cue,{...cue,cueId:'cue-1'}];
 assert.throws(()=>validateTimelineIdentity(cues,[{originalIndex:0,cueId:'cue-0'}]),/thiếu/);
 assert.throws(()=>validateTimelineIdentity(cues,[{originalIndex:0,cueId:'cue-0'},{originalIndex:0,cueId:'cue-0'}]),/trùng/);
 assert.doesNotThrow(()=>validateTimelineIdentity(cues,[{originalIndex:0,cueId:'cue-0:split-0'},{originalIndex:0,cueId:'cue-0:split-1'},{originalIndex:1,cueId:'cue-1'}]));
});
