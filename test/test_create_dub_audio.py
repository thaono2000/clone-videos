import importlib.util
import unittest
import array
import os
import tempfile
from unittest.mock import patch
from pathlib import Path

spec = importlib.util.spec_from_file_location('create_dub_audio', Path(__file__).resolve().parents[1] / 'scripts' / 'create_dub_audio.py')
dub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dub)


class CreateDubAudioTest(unittest.TestCase):
    @patch("sys.platform", "darwin")
    def test_mode_defaults_and_explicit_per_speaker_model(self):
        self.assertEqual((dub.model_config({}, 'fast')['model_key'], dub.model_config({}, 'fast')['inference_timesteps']), ('4bit', 5))
        self.assertEqual((dub.model_config({}, 'quality')['model_key'], dub.model_config({}, 'quality')['inference_timesteps']), ('8bit', 7))
        self.assertEqual((dub.model_config({}, 'adaptive')['model_key'], dub.model_config({}, 'adaptive')['inference_timesteps']), ('4bit', 7))
        self.assertEqual(dub.model_config({'model': '8bit'}, 'fast')['model_key'], '8bit')
        self.assertEqual(dub.model_config({'model': '4bit'}, 'quality')['model_key'], '4bit')

    def test_cache_key_separates_model_reference_transcript_and_inference_parameters(self):
        base = dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 5, 2.0)
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-8bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-b', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'transcript khác', 'mlx-community/VoxCPM2-4bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 7, 2.0))

    def test_invalid_mode_and_parameters_fail_closed(self):
        with self.assertRaises(RuntimeError):
            dub.model_config({}, 'unknown')
        with self.assertRaises(RuntimeError):
            dub.model_config({'model': 'preset'}, 'fast')
        with self.assertRaises(RuntimeError):
            dub.model_config({'inferenceTimesteps': 0}, 'fast')

    def test_only_manually_confirmed_no_speech_is_excluded_from_voice_generation(self):
        cues = [
            {'text': 'Xin chào'},
            {'text': 'Caption maybe speech', 'groundTruthReviewed': False, 'groundTruthStatus': 'no_speech'},
            {'text': 'Sound effect caption', 'groundTruthReviewed': True, 'groundTruthStatus': 'no_speech'},
        ]
        speech, skipped = dub.filter_confirmed_non_speech(cues, 2)
        self.assertEqual([cue['text'] for cue in speech], ['Xin chào', 'Caption maybe speech'])
        self.assertEqual(skipped, 3)


    def test_model_store_reuses_only_one_model(self):
        store = dub.ModelStore()
        loader = unittest.mock.Mock(side_effect=lambda name: object())
        first, reused = store.acquire('4bit', loader)
        self.assertFalse(reused)
        self.assertEqual(store.acquire('4bit', loader), (first, True))
        self.assertFalse(store.acquire('8bit', loader)[1])
        self.assertEqual(loader.call_count, 2)
        store.clear()
        self.assertIsNone(store.model)

    def test_mixer_python_default_and_native_failure_preserves_output(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "track.wav"
            clips = [(0, array.array("h", [1000, -1000]))]
            with patch.dict(os.environ, {"STUDIO_RUST_MIXER": "", "STUDIO_NUMPY_MIXER": "0"}):
                self.assertEqual(dub.write_track_selected(output, clips, 0.01), "python")
            original = output.read_bytes()
            with patch.dict(os.environ, {"STUDIO_RUST_MIXER": str(Path(folder) / "missing")}):
                with self.assertRaises(OSError):
                    dub.write_track_selected(output, clips, 0.01)
            self.assertEqual(output.read_bytes(), original)

    @unittest.skipUnless(os.environ.get("STUDIO_RUST_MIXER"), "Rust mixer not configured")
    def test_rust_mixer_matches_reference_pcm(self):
        clips = [
            (0.0001, array.array("h", [1000, -1000, 32767, -32768])),
            (0.000125, array.array("h", [2000, -2000])),
            (0.9999, array.array("h", [101] * 20)),
            (2.0, array.array("h", [500])),
        ]
        with tempfile.TemporaryDirectory() as folder:
            py = Path(folder) / "python.wav"
            rust = Path(folder) / "rust.wav"
            dub.write_track(py, clips, 1.0001)
            self.assertEqual(dub.write_track_selected(rust, clips, 1.0001), "rust")
            self.assertEqual(py.read_bytes(), rust.read_bytes())


if __name__ == '__main__':
    unittest.main()
