import importlib.util, pathlib, unittest, sys, types, tempfile, wave, shutil
from unittest.mock import patch
ROOT=pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
def load(name):
    spec=importlib.util.spec_from_file_location(name, ROOT/'scripts'/f'{name}.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
v=load('verify_dub_track');fast=load('transcribe_targeted_fast')
class TestQuality(unittest.TestCase):
    def test_text_similarity(self):
        self.assertEqual(v.similarity('Xin chào!', 'xin chào'),1)
        self.assertEqual(v.similarity('xin chào',''),0)
    def test_review_flags(self):
        r=v.verify([{'start':0,'end':1,'text':'xin chào'},{'start':2,'end':2.1,'text':'a'},{'start':3,'end':4,'text':'khác'}],4,lambda a,b:'xin chào')
        self.assertEqual((r['pass'],r['review']),(1,2))
    def test_overlap_not_automatic_pass(self):
        r=v.verify([{'start':0,'end':1,'text':'a'},{'start':0.5,'end':1.5,'text':'b'}],2,lambda a,b: self.fail('overlap ASR called'))
        self.assertEqual(r['review'],2)
    @unittest.skipUnless(shutil.which('ffmpeg'),'ffmpeg required')
    @patch("sys.platform", "darwin")
    def test_fast_targeted_windows(self):
        try:import numpy
        except ImportError:self.skipTest('numpy required')
        with tempfile.TemporaryDirectory() as d:
            p=pathlib.Path(d)/'x.wav'
            with wave.open(str(p),'wb') as f:f.setnchannels(1);f.setsampwidth(2);f.setframerate(16000);f.writeframes(b'\0\0'*32000)
            calls=[]
            def fake(audio,**opts):
                calls.append(len(audio));return {'segments':[{'text':'邻居你好','start':0,'end':.6,'words':[{'word':'邻居','start':0,'end':.2},{'word':'你好','start':.4,'end':.6}]}]}
            with patch.dict(sys.modules,{'mlx_whisper':types.SimpleNamespace(transcribe=fake)}):
                r=fast.transcribe_targets({'tracks':{'source':str(p),'vocals':str(p)},'targets':[{'index':0,'start':1,'end':1.5},{'index':1,'start':1,'end':1.5}]},'test','zh')
            self.assertEqual(len(calls),2);self.assertEqual(len(r['targets']),4);self.assertTrue(all(x['transcript']=='你好' for x in r['targets']))
if __name__=='__main__':unittest.main()
