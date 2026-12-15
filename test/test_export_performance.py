import array
import contextlib
import io
import json
import os
import random
import shutil
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import create_dub_audio as dub
import verify_dub_track as qa
from benchmark_audio_pipeline import tone
from verification_cache import TranscriptCache
from voxcpm_runtime import ReferenceEncoder, reference_encoder


class PipelineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_numpy_equals_scalar_for_boundaries_overlap_silence_and_rounding(self):
        try:
            import numpy
        except ImportError:
            self.skipTest('Requires NumPy')
        rng = random.Random(42)
        clips = [(start, array.array('h', [25, -25, 75, -75, 32767, -32768] +
                                     [rng.randint(-32768, 32767) for _ in range(5100)]))
                 for start in (0, .98, .99, 1, 1, 1.01, 3.998, 7)]
        for path, module in [('scalar', None), ('numpy', numpy)]:
            dub.write_track(self.root / path, clips, 4.002, numpy=module)
        self.assertEqual((self.root / 'scalar').read_bytes(), (self.root / 'numpy').read_bytes())

    def test_direct_pcm_does_not_spawn_ffmpeg_and_rejects_truncated_or_silent_cache(self):
        raw, cache = self.root / 'raw.wav', self.root / 'cache.wav'
        tone(raw, .8, 400)
        with patch.object(dub, 'run', side_effect=AssertionError):
            samples, _, direct = dub.normalize_clip('ffmpeg', raw, None, cache)
            self.assertTrue(direct)
            self.assertEqual(samples, dub.read_clip(cache))
            saved = cache.read_bytes()
            raw.write_bytes(saved[:-8])
            with self.assertRaises(RuntimeError):
                dub.normalize_clip('ffmpeg', raw, None, cache)
            tone(raw, .8, 0)
            with self.assertRaises(RuntimeError):
                dub.normalize_clip('ffmpeg', raw, None, cache)
            self.assertEqual(saved, cache.read_bytes())

    @unittest.skipUnless(shutil.which('ffmpeg'), 'Requires FFmpeg')
    def test_stereo_resampling_fallback_and_speed_guard(self):
        path = self.root / 'raw.wav'
        with wave.open(str(path), 'wb') as audio:
            audio.setparams((2, 2, 24000, 0, 'NONE', ''))
            audio.writeframes(b'\x00\x20' * 48000)
        pcm, _, direct = dub.normalize_clip('ffmpeg', path, self.root / 'mono.wav', None)
        self.assertFalse(direct)
        self.assertEqual(len(pcm), dub.RATE)
        task = dict(index=2, cache=path, start=0, end=.5)
        with self.assertRaisesRegex(RuntimeError, 'Cue 2'):
            dub.fit_clips([task], self.root, 'ffmpeg', 'voxcpm2-multi', None, None, pcm)

    @unittest.skipUnless(shutil.which('ffmpeg'), 'Requires FFmpeg')
    @patch("sys.platform", "darwin")
    def test_cold_dedup_mixed_models_warm_cache_repair_and_output_order(self):
        ref = self.root / 'tone.wav'
        tone(ref, .5, 300)
        manifest, output = self.root / 'manifest.json', self.root / 'track.wav'
        profiles = {key: dict(id=key, model=model, referenceAudio=str(ref), referenceText='tone')
                    for key, model in [('a', '4bit'), ('b', '8bit')]}
        cues = [dict(start=i, end=i+window, speakerId=key, text=text)
                for i, (key, text, window) in enumerate([
                    ('a', 'one', .8), ('b', 'two', 1), ('a', 'one', .5), ('a', 'three', 1)])]
        manifest.write_text(json.dumps(dict(duration=4, cues=cues, profiles=profiles,
                                            cacheDir=str(self.root / 'cache'))))
        generated = []
        class Fake:
            def generate(self, text, **kwargs):
                generated.append(text)
                yield types.SimpleNamespace(audio=[{'one': 300, 'two': 400, 'three': 500}[text]] * 28800,
                                            sample_rate=48000)
        mx = types.SimpleNamespace(reset_peak_memory=lambda: None, get_peak_memory=lambda: 0,
                                   get_active_memory=lambda: 0, clear_cache=lambda: None, eval=lambda x: x)
        modules = {'mlx': types.SimpleNamespace(core=mx), 'mlx.core': mx,
                   'mlx_audio.audio_io': types.SimpleNamespace(write=lambda path, a, rate: tone(path, .6, a[0])),
                   'mlx_audio.tts.utils': types.SimpleNamespace(load_model=lambda name: Fake())}

        def render():
            with contextlib.redirect_stdout(io.StringIO()):
                dub.create_audio(manifest, output, 'voxcpm2-multi')
            return json.loads(Path(str(output) + '.metrics.json').read_text())

        with patch.dict(sys.modules, modules), patch.dict(os.environ, {
                'STUDIO_RUST_MIXER': '', 'STUDIO_VOXCPM_COMPILE': '0', 'STUDIO_REFERENCE_CACHE': '1'}):
            cold = render()
            self.assertEqual(generated, ['one', 'three', 'two'])
            self.assertEqual((cold['direct_pcm_clips'], cold['deduplicated_segments']), (3, 1))
            self.assertEqual((cold['cues_in_output'], cold['generation_calls']), (4, 3))
            before = output.read_bytes()
            with wave.open(str(output), 'rb') as audio:
                for i, freq in [(0, 300), (1, 400), (3, 500)]:
                    audio.setpos(i * 48000 + 4800)
                    data = array.array('h', audio.readframes(4800))[::2]
                    self.assertEqual(sum(a <= 0 < b for a, b in zip(data, data[1:])), freq // 10)
            warm = render()
            self.assertEqual((warm['cache_hits'], warm['generation_calls']), (4, 0))
            self.assertEqual(before, output.read_bytes())
            next((self.root / 'cache').glob('b-*.wav')).write_bytes(b'bad')
            self.assertEqual(render()['generation_calls'], 1)
            self.assertEqual(generated[-1], 'two')
            self.assertEqual(before, output.read_bytes())

    def test_reference_encoder_scoped_by_profile_model_content_and_settings(self):
        class Fake:
            def _encode_wav(self, path, **kwargs):
                return object()
            def generate(self, ref_audio):
                return self._encode_wav(ref_audio)
        model = Fake()
        self.assertIsNone(reference_encoder(model, None))
        evaluate = Mock()
        encoder = ReferenceEncoder(model, evaluate)
        task = dict(config=dict(model='4bit', inference_timesteps=5, cfg_value=2.0),
                    profile=dict(id='A'), reference_hash='x', reference_text='a')
        def run(item):
            return encoder.for_task(item).generate(ref_audio='ref.wav')
        first = run(task)
        self.assertIs(first, run(task))
        for change in [dict(reference_hash='new'), dict(reference_text='b'), dict(profile=dict(id='B')),
                       dict(config={**task['config'], 'inference_timesteps': 7})]:
            self.assertIsNot(first, run({**task, **change}))
        self.assertEqual(evaluate.call_count, 5)
        self.assertEqual(encoder.encode.cache_info().hits, 1)
        self.assertNotIn('_encode_wav', vars(model))


class VerificationTests(unittest.TestCase):
    def test_sweep_matches_pairwise_including_short_cues_and_boundaries(self):
        rng = random.Random(17)
        for _ in range(50):
            intervals = [(0, 1), (.95, 1.1), (1.04, 1.05)]
            for _ in range(80):
                start = rng.randint(0, 1000) / 20
                intervals.append((start, start + rng.choice([.04, .05, .06, .8, 1.1, 2])))
            expected = {i for i, (a, b) in enumerate(intervals)
                        if any(i != j and min(b, y) - max(a, x) > .05
                               for j, (x, y) in enumerate(intervals))}
            self.assertEqual(qa.overlaps(intervals), expected)

    def test_batch_exact_hits_order_rescore_and_cardinality(self):
        cache = TranscriptCache(None, None)
        cache.transcribe(b'a', lambda _: 'one')
        infer = Mock(return_value=['two', 'three'])
        result = cache.transcribe_many([b'b', b'', b'a', b'c', b'b'], infer)
        self.assertEqual(result, ['two', '', 'one', 'three', 'two'])
        infer.assert_called_once_with([b'b', b'c'])
        with self.assertRaises(ValueError):
            cache.transcribe_many([b'd', b'e'], lambda items: ['partial'])
        with self.assertRaises(ValueError):
            qa.verify([dict(start=0, end=1, text='one')], 2, None, transcribe_many=lambda _: [])
        cues = [dict(start=i, end=i+1, text=w) for i, w in enumerate(['one', 'wrong', 'three'])]
        report = qa.verify(cues, 3, None, batch_size=2, transcribe_many=lambda windows:
                           cache.transcribe_many([bytes([97+int(i)]) for i, _ in windows], self.fail))
        self.assertEqual([r['status'] for r in report['rows']], ['pass', 'review', 'pass'])

    def test_only_simple_first_pass_is_accepted(self):
        clean = dict(text='Xin chào', tokens=[100, 1, 2, 110], compression_ratio=1,
                     no_speech_prob=.05, avg_logprob=-.4, temperature=0)
        self.assertEqual(qa.simple_transcript(types.SimpleNamespace(**clean), 100), 'Xin chào')
        for change in [dict(temperature=.2), dict(tokens=[100, 2, 105, 106, 3, 120]),
                       dict(compression_ratio=2.41), dict(no_speech_prob=.61),
                       dict(avg_logprob=-1.01), dict(text='')]:
            self.assertIsNone(qa.simple_transcript(types.SimpleNamespace(**{**clean, **change}), 100))

    @patch("sys.platform", "darwin")
    def test_batch_fallback_preserves_each_window_and_disables_broken_backend(self):
        try:
            import numpy
        except ImportError:
            self.skipTest('Requires NumPy')
        single = Mock(return_value={'text': 'retry'})
        verifier = qa.Verifier('tiny')
        with patch.dict(sys.modules, {'mlx_whisper': types.SimpleNamespace(transcribe=single)}), \
                patch.object(qa, 'decode_batch', side_effect=[['ok', None], RuntimeError()]) as batch:
            windows = [b'\x01\x00' * 32000, b'\x02\x00' * 16000]
            self.assertEqual(verifier.infer(windows), ['ok', 'retry'])
            self.assertEqual(len(single.call_args.args[0]), 16000)
            self.assertEqual(verifier.infer(windows), ['retry', 'retry'])
            self.assertEqual(verifier.infer(windows), ['retry', 'retry'])
            self.assertEqual(batch.call_count, 2)
            self.assertEqual(single.call_count, 5)
