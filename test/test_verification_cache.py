import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from verification_cache import TranscriptCache


class CacheTests(unittest.TestCase):
    def test_identical_pcm_reuses_transcript_but_changed_pcm_does_not(self):
        cache = TranscriptCache(None, None)
        calls = []
        def infer(pcm):
            calls.append(pcm)
            return 'Xin chào'
        self.assertEqual(cache.transcribe(b'\x01\x00', infer), 'Xin chào')
        self.assertEqual(cache.transcribe(b'\x01\x00', infer), 'Xin chào')
        cache.transcribe(b'\x02\x00', infer)
        self.assertEqual(len(calls), 2)
        self.assertEqual((cache.hits, cache.misses), (1, 2))

    def test_disk_reuse_is_bound_to_model_revision(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'qa.json'
            first = TranscriptCache(path, 'model-a')
            first.transcribe(b'abc', lambda _: 'Xin chào')
            first.save()
            second = TranscriptCache(path, 'model-a')
            self.assertEqual(second.transcribe(b'abc', lambda _: self.fail('unexpected inference')), 'Xin chào')
            third = TranscriptCache(path, 'model-b')
            self.assertEqual(third.transcribe(b'abc', lambda _: 'Khác'), 'Khác')

    def test_corrupt_cache_and_empty_or_failed_inference(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'qa.json'
            path.write_text('{broken')
            cache = TranscriptCache(path, 'model-a')
            self.assertEqual(cache.transcribe(b'x', lambda _: ''), '')
            with self.assertRaises(RuntimeError):
                cache.transcribe(b'x', lambda _: (_ for _ in ()).throw(RuntimeError('failed')))
            self.assertEqual(cache.transcribe(b'x', lambda _: 'Mới'), 'Mới')
            self.assertEqual(cache.misses, 3)
            self.assertEqual(cache.hits, 0)

    def test_unpinned_model_never_persists(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'qa.json'
            cache = TranscriptCache(path, None)
            cache.transcribe(b'x', lambda _: 'Mới')
            cache.save()
            self.assertFalse(path.exists())


if __name__ == '__main__':
    unittest.main()
