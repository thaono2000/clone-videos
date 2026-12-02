import importlib.util
import json
import sqlite3
import tempfile
import unittest
import wave
import array
from pathlib import Path

spec=importlib.util.spec_from_file_location('dubbing_lab', Path(__file__).resolve().parents[1]/'scripts'/'dubbing_lab.py')
lab=importlib.util.module_from_spec(spec);spec.loader.exec_module(lab)

class DubbingLabTest(unittest.TestCase):
    def test_duplicate_coverage(self):
        cue={'start':0,'end':2}
        turns=[{'start':0,'end':1,'speaker':'A'},{'start':0,'end':1,'speaker':'A'}]
        self.assertEqual(lab.coverage(cue,turns),{'A':.5})
    def test_union(self):
        self.assertEqual(lab.union_length([(0,1),(.5,2),(3,4)]),3)
    def test_diagnose(self):
        cp={'cues':[{'start':0,'end':1,'speakerConfidenceStatus':'HIGH_CONFIDENCE'},{'start':1,'end':2,'speakerConfidenceStatus':'LOW_CONFIDENCE','speakerConfidenceReason':'no_diarized_speech'}]}
        r=lab.diagnose(cp)
        self.assertEqual(r['total'],2);self.assertEqual(r['counts']['LOW_CONFIDENCE'],1);self.assertEqual(r['review'][0]['index'],2)
    def test_windows_do_not_bridge_competitors(self):
        turns=[{'start':0,'end':1,'speaker':'A'},{'start':1.05,'end':1.1,'speaker':'B'},{'start':1.2,'end':2,'speaker':'A'}]
        self.assertEqual([w['speakerId'] for w in lab.build_windows(turns,2)],['A','B','A'])
    def test_windows_merge_and_bound(self):
        turns=[{'start':0,'end':1,'speaker':'A'},{'start':1.1,'end':2,'speaker':'A'},{'start':3,'end':30,'speaker':'B'}]
        w=lab.build_windows(turns,24,max_seconds=10)
        self.assertEqual(w[0],{'start':0,'end':2,'speakerId':'A'});self.assertEqual(w[-1]['end'],24);self.assertTrue(all(x['end']-x['start']<=10 for x in w))
    def test_read_job_read_only(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'state.sqlite'
            with sqlite3.connect(path) as db:
                db.execute('CREATE TABLE studio_jobs(id,kind,media,status,checkpoint)')
                db.execute('INSERT INTO studio_jobs VALUES(?,?,?,?,?)',('test','dub-auto','a.mp4','needs_review',json.dumps({'cues':[{'start':0,'end':1}]})))
            self.assertEqual(lab.read_job(path,'test')[0],'a.mp4')
            with self.assertRaises(ValueError): lab.read_job(path,'unknown')
    def test_invalid_spans(self):
        self.assertFalse(lab.valid_span({'start':2,'end':1}));self.assertFalse(lab.valid_span({'start':None,'end':2}))

    def test_energy_vad_detects_silence_and_speech_in_requested_windows(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('speaker_pipeline', Path(__file__).resolve().parents[1]/'scripts'/'speaker_pipeline.py')
        pipeline = importlib.util.module_from_spec(spec); spec.loader.exec_module(pipeline)
        with tempfile.TemporaryDirectory() as folder:
            audio_path = Path(folder)/'vad.wav'
            frames = array.array('h')
            for second in range(3):
                for index in range(16000):
                    frames.append(9000 if second == 1 and (index // 160) % 2 == 0 else (-9000 if second == 1 else 0))
            with wave.open(str(audio_path), 'wb') as audio:
                audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(16000); audio.writeframes(frames.tobytes())
            results = pipeline.detect_vad_segments(audio_path, [{'start':0,'end':1},{'start':1,'end':2},{'start':2,'end':3}])
            self.assertEqual([item['speechCoverage'] for item in results], [0.0, 1.0, 0.0])

if __name__=='__main__': unittest.main()
