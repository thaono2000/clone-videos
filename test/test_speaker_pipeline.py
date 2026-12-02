import math
import sys
import tempfile
import unittest
import wave
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from speaker_pipeline import audio_quality, embedding_spans, extract_embedding_audio, make_windows, select_reference, stitched_reference
from create_dub_audio import RATE, cache_key, crossfade, generate_clone, write_track


class SpeakerPipelineTests(unittest.TestCase):
    def test_voxcpm_receives_the_reference_audio_and_exact_transcript(self):
        class Model:
            def __init__(self):
                self.kwargs = None
                self.result = object()

            def generate(self, **kwargs):
                self.kwargs = kwargs
                return iter([self.result])

        model = Model()
        with tempfile.TemporaryDirectory(prefix='speaker-clone-call-') as folder:
            reference = Path(folder) / 'reference.wav'
            reference.write_bytes(b'licensed reference fixture')
            result = generate_clone(model, 'Xin chào', str(reference), '你好，这是准确的参考文本。')
        self.assertIs(result, model.result)
        self.assertEqual(model.kwargs['ref_audio'], str(reference))
        self.assertEqual(model.kwargs['ref_text'], '你好，这是准确的参考文本。')
        self.assertEqual(model.kwargs['text'], 'Xin chào')

    def test_clone_cache_changes_when_reference_audio_or_transcript_changes(self):
        base = cache_key('profile', 'Xin chào', 'audio-hash', '你好')
        self.assertNotEqual(base, cache_key('profile', 'Xin chào', 'other-audio-hash', '你好'))
        self.assertNotEqual(base, cache_key('profile', 'Xin chào', 'audio-hash', '你好，我叫小明'))

    def test_reference_windows_are_long_enough_and_exclude_other_speakers(self):
        turns = [
            {'start': 0.0, 'end': 6.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 2.0, 'end': 2.6, 'speaker_id': 'SPEAKER_01'},
        ]
        self.assertEqual(make_windows('SPEAKER_00', turns), [])
        clean = [turns[0]]
        windows = make_windows('SPEAKER_00', clean)
        self.assertEqual(len(windows), 1)
        self.assertGreaterEqual(windows[0]['duration'], 5)
        self.assertLessEqual(windows[0]['duration'], 15)

    def test_reference_windows_avoid_silence_between_speaker_turns(self):
        turns = [
            {'start': 0.0, 'end': 3.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 4.0, 'end': 7.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 12.0, 'end': 14.0, 'speaker_id': 'SPEAKER_00'},
        ]
        windows = make_windows('SPEAKER_00', turns)
        best = max(windows, key=lambda window: window['speech_seconds'] / window['duration'])
        self.assertEqual(best['duration'], 7.0)
        self.assertEqual(best['speech_seconds'], 6.0)
        self.assertGreaterEqual(best['speech_seconds'] / best['duration'], 0.65)

    def test_embedding_spans_exclude_overlaps_and_respect_duration_limit(self):
        turns = [
            {'start': 0.0, 'end': 2.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 1.0, 'end': 1.4, 'speaker_id': 'SPEAKER_01'},
            {'start': 3.0, 'end': 8.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 9.0, 'end': 15.0, 'speaker_id': 'SPEAKER_00'},
        ]
        spans = embedding_spans('SPEAKER_00', turns, maximum=7.0)
        self.assertEqual(spans, [
            {'start': 3.0, 'end': 8.0},
            {'start': 9.0, 'end': 11.0},
        ])

    def test_embedding_audio_concatenates_clean_turns(self):
        sample_rate = 16000
        samples = array('h', (int(5000 * math.sin(2 * math.pi * 220 * i / sample_rate)) for i in range(sample_rate * 2)))
        with tempfile.TemporaryDirectory(prefix='speaker-embedding-') as folder:
            source = Path(folder) / 'source.wav'
            output = Path(folder) / 'embedding.wav'
            with wave.open(str(source), 'wb') as audio:
                audio.setnchannels(1)
                audio.setsampwidth(2)
                audio.setframerate(sample_rate)
                audio.writeframes(samples.tobytes())
            duration = extract_embedding_audio(source, output, [{'start': 0.0, 'end': 0.5}, {'start': 1.0, 'end': 1.5}])
            self.assertEqual(duration, 1.0)
            with wave.open(str(output), 'rb') as audio:
                self.assertEqual(audio.getnchannels(), 1)
                self.assertAlmostEqual(audio.getnframes() / audio.getframerate(), 1.08, places=2)

    def test_selected_candidates_are_ranked_and_kept_for_review(self):
        with tempfile.TemporaryDirectory(prefix='speaker-reference-') as folder:
            root = Path(folder)
            selected_candidate = root / 'candidate-best.wav'
            other_candidate = root / 'candidate-other.wav'
            selected_candidate.write_bytes(b'best')
            other_candidate.write_bytes(b'other')
            references = select_reference([
                {'score': 90, 'path': str(selected_candidate)},
                {'score': 80, 'path': str(other_candidate)},
            ], root, 0)
            self.assertEqual(Path(references[0]['path']).read_bytes(), b'best')
            self.assertEqual([candidate['candidate_id'] for candidate in references], ['c00', 'c01'])
            self.assertTrue(selected_candidate.exists())
            self.assertTrue(other_candidate.exists())

    def test_stitched_reference_combines_clean_turns_only(self):
        sample_rate = 16000
        samples = array('h', (int(5000 * math.sin(2 * math.pi * 220 * i / sample_rate)) for i in range(sample_rate * 8)))
        turns = [
            {'start': 0.0, 'end': 3.0, 'speaker_id': 'SPEAKER_00'},
            {'start': 3.1, 'end': 3.5, 'speaker_id': 'SPEAKER_01'},
            {'start': 4.0, 'end': 7.0, 'speaker_id': 'SPEAKER_00'},
        ]
        with tempfile.TemporaryDirectory(prefix='speaker-stitched-') as folder:
            root = Path(folder)
            source = root / 'source.wav'
            with wave.open(str(source), 'wb') as audio:
                audio.setnchannels(1)
                audio.setsampwidth(2)
                audio.setframerate(sample_rate)
                audio.writeframes(samples.tobytes())
            reference = stitched_reference(source, 'SPEAKER_00', turns, root, 0)
            self.assertIsNotNone(reference)
            self.assertEqual(reference['source_spans'], [{'start': 0.0, 'end': 3.0}, {'start': 4.0, 'end': 7.0}])
            self.assertTrue(reference['stitched'])
            self.assertEqual(reference['issues'], [])

    def test_audio_quality_accepts_clear_nonclipped_reference(self):
        sample_rate, duration = 16000, 8
        samples = array('h', (int(5000 * math.sin(2 * math.pi * 220 * i / sample_rate)) for i in range(sample_rate * duration)))
        with tempfile.TemporaryDirectory(prefix='speaker-quality-') as folder:
            path = Path(folder) / 'sample.wav'
            with wave.open(str(path), 'wb') as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(sample_rate)
                output.writeframes(samples.tobytes())
            quality = audio_quality(path, speech_seconds=7.5)
        self.assertGreaterEqual(quality['score'], 70)
        self.assertEqual(quality['issues'], [])
        self.assertIn('speech_ratio', quality)
        self.assertIsNone(quality['snr_db'])

    def test_audio_quality_scores_vad_speech_against_background_noise(self):
        sample_rate = 16000
        with tempfile.TemporaryDirectory(prefix='speaker-snr-') as folder:
            path = Path(folder) / 'sample.wav'
            samples = array('h')
            for index in range(sample_rate * 8):
                second = index / sample_rate
                noise = int(120 * math.sin(2 * math.pi * 70 * second))
                voice = int(5000 * math.sin(2 * math.pi * 220 * second)) if 1 <= second < 7 else 0
                samples.append(max(-32768, min(32767, noise + voice)))
            with wave.open(str(path), 'wb') as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(sample_rate)
                output.writeframes(samples.tobytes())
            quality = audio_quality(path, speech_seconds=6, speech_spans=[{'start': 1, 'end': 7}])
        self.assertGreater(quality['snr_db'], 20)
        self.assertNotIn('too_noisy', quality['issues'])

    def test_voice_track_is_timestamp_aligned_with_silence_and_overlap_headroom(self):
        clip = array('h', [12000] * RATE)
        clips = [(1.0, crossfade(clip)), (1.4, crossfade(clip))]
        with tempfile.TemporaryDirectory(prefix='dub-sync-') as folder:
            path = Path(folder) / 'voice.wav'
            write_track(path, clips, 3.0)
            with wave.open(str(path), 'rb') as output:
                self.assertEqual(output.getnframes(), RATE * 3)
                self.assertEqual(output.getnchannels(), 2)
                samples = array('h')
                samples.frombytes(output.readframes(output.getnframes()))
        self.assertEqual(samples[0], 0)
        self.assertEqual(samples[int(0.9 * RATE) * 2], 0)
        self.assertNotEqual(samples[int(1.2 * RATE) * 2], 0)
        self.assertEqual(samples[int(2.5 * RATE) * 2], 0)
        self.assertLessEqual(max(abs(sample) for sample in samples), 32767)


if __name__ == '__main__':
    unittest.main()
